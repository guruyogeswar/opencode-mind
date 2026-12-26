// LangGraph checkpoint saver on bun:sqlite. The ONLY Bun↔LangGraph compatibility code
// in the project.
//
// Vendored from @langchain/langgraph-checkpoint-sqlite 1.0.4 (MIT, © LangChain, Inc.).
// The upstream saver uses better-sqlite3, which Bun refuses to load ("not yet supported
// in Bun"), so it cannot run inside an OpenCode plugin. Changes from upstream:
//   - bun:sqlite driver (`.get` returns null rather than undefined; `transaction()` API)
//   - own file (checkpoints are resume data, kept apart from the domain db)
//   - synchronous=FULL + busy_timeout, matching the domain store
//   - dropped migratePendingSends (pre-v4 checkpoint format; we never wrote those)
//
// Checkpoint tables are an implementation detail of orchestration. Nothing outside
// src/orchestration may read them; durable truth lives in the Store.
import { Database } from "bun:sqlite"
import type { RunnableConfig } from "@langchain/core/runnables"
import {
  BaseCheckpointSaver, TASKS, WRITES_IDX_MAP, copyCheckpoint,
  type ChannelVersions, type Checkpoint, type CheckpointListOptions, type CheckpointMetadata,
  type CheckpointTuple, type PendingWrite, type SerializerProtocol,
} from "@langchain/langgraph-checkpoint"
import { mkdirSync } from "fs"
import { dirname } from "path"

type Row = {
  thread_id: string; checkpoint_ns: string; checkpoint_id: string; parent_checkpoint_id: string | null
  type: string | null; checkpoint: Uint8Array; metadata: Uint8Array; pending_writes: string; pending_sends: string
}

const SELECT = `
  SELECT thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata,
    (SELECT json_group_array(json_object('task_id', pw.task_id, 'channel', pw.channel, 'type', pw.type, 'value', CAST(pw.value AS TEXT)))
       FROM writes pw
      WHERE pw.thread_id = checkpoints.thread_id AND pw.checkpoint_ns = checkpoints.checkpoint_ns AND pw.checkpoint_id = checkpoints.checkpoint_id
    ) AS pending_writes,
    (SELECT json_group_array(json_object('type', ps.type, 'value', CAST(ps.value AS TEXT)))
       FROM writes ps
      WHERE ps.thread_id = checkpoints.thread_id AND ps.checkpoint_ns = checkpoints.checkpoint_ns
        AND ps.checkpoint_id = checkpoints.parent_checkpoint_id AND ps.channel = '${TASKS}'
      ORDER BY ps.idx
    ) AS pending_sends
  FROM checkpoints`

const SCHEMA = `
CREATE TABLE IF NOT EXISTS checkpoints (
  thread_id TEXT NOT NULL, checkpoint_ns TEXT NOT NULL DEFAULT '', checkpoint_id TEXT NOT NULL,
  parent_checkpoint_id TEXT, type TEXT, checkpoint BLOB, metadata BLOB,
  PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id)
);
CREATE TABLE IF NOT EXISTS writes (
  thread_id TEXT NOT NULL, checkpoint_ns TEXT NOT NULL DEFAULT '', checkpoint_id TEXT NOT NULL,
  task_id TEXT NOT NULL, idx INTEGER NOT NULL, channel TEXT NOT NULL, type TEXT, value BLOB,
  PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
);`

export function openCheckpointer(path: string) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path, { create: true })
  db.exec("PRAGMA journal_mode = WAL")
  db.exec("PRAGMA synchronous = FULL")
  db.exec("PRAGMA busy_timeout = 5000")
  db.exec(SCHEMA)
  return new BunSqliteSaver(db)
}

export class BunSqliteSaver extends BaseCheckpointSaver {
  constructor(readonly db: Database, serde?: SerializerProtocol) {
    super(serde)
  }

  close() {
    this.db.close()
  }

  private async toTuple(row: Row, config: RunnableConfig): Promise<CheckpointTuple> {
    const checkpoint = (await this.serde.loadsTyped(row.type ?? "json", row.checkpoint)) as Checkpoint
    if (checkpoint.v < 4) throw new Error(`checkpoint format v${checkpoint.v} not supported`)
    const pendingWrites = await Promise.all(
      (JSON.parse(row.pending_writes) as { task_id: string; channel: string; type: string | null; value: string | null }[])
        .map(async (w) => [w.task_id, w.channel, await this.serde.loadsTyped(w.type ?? "json", w.value ?? "")] as [string, string, unknown]),
    )
    return {
      checkpoint,
      config,
      metadata: (await this.serde.loadsTyped(row.type ?? "json", row.metadata)) as CheckpointMetadata,
      parentConfig: row.parent_checkpoint_id
        ? { configurable: { thread_id: row.thread_id, checkpoint_ns: row.checkpoint_ns, checkpoint_id: row.parent_checkpoint_id } }
        : undefined,
      pendingWrites,
    }
  }

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const { thread_id, checkpoint_ns = "", checkpoint_id } = config.configurable ?? {}
    const row = (checkpoint_id
      ? this.db.query(`${SELECT} WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?`).get(thread_id, checkpoint_ns, checkpoint_id)
      : this.db.query(`${SELECT} WHERE thread_id = ? AND checkpoint_ns = ? ORDER BY checkpoint_id DESC LIMIT 1`).get(thread_id, checkpoint_ns)) as Row | null
    if (!row) return undefined
    const finalConfig = checkpoint_id ? config : { configurable: { thread_id: row.thread_id, checkpoint_ns, checkpoint_id: row.checkpoint_id } }
    return this.toTuple(row, finalConfig)
  }

  async *list(config: RunnableConfig, options?: CheckpointListOptions): AsyncGenerator<CheckpointTuple> {
    const { limit, before, filter } = options ?? {}
    const thread_id = config.configurable?.thread_id
    const checkpoint_ns = config.configurable?.checkpoint_ns
    const where: string[] = []
    const args: (string | number)[] = []
    if (thread_id) where.push("thread_id = ?"), args.push(thread_id)
    if (checkpoint_ns != null) where.push("checkpoint_ns = ?"), args.push(checkpoint_ns)
    if (before?.configurable?.checkpoint_id !== undefined) where.push("checkpoint_id < ?"), args.push(before.configurable.checkpoint_id)
    for (const [key, value] of Object.entries(filter ?? {})) {
      if (value === undefined) continue
      where.push("jsonb(CAST(metadata AS TEXT))->? = ?")
      args.push(`$.${key}`, JSON.stringify(value))
    }
    let sql = SELECT + (where.length ? ` WHERE ${where.join(" AND ")}` : "") + " ORDER BY checkpoint_id DESC"
    if (limit) sql += ` LIMIT ${Number.parseInt(String(limit), 10)}`
    for (const row of this.db.query(sql).all(...args) as Row[]) {
      yield this.toTuple(row, { configurable: { thread_id: row.thread_id, checkpoint_ns: row.checkpoint_ns, checkpoint_id: row.checkpoint_id } })
    }
  }

  async put(config: RunnableConfig, checkpoint: Checkpoint, metadata: CheckpointMetadata, _newVersions: ChannelVersions): Promise<RunnableConfig> {
    if (!config.configurable) throw new Error("Empty configuration supplied.")
    const thread_id = config.configurable.thread_id
    const checkpoint_ns = config.configurable.checkpoint_ns ?? ""
    if (!thread_id) throw new Error(`Missing "thread_id" field in passed "config.configurable".`)
    const [[type1, cp], [type2, md]] = await Promise.all([this.serde.dumpsTyped(copyCheckpoint(checkpoint)), this.serde.dumpsTyped(metadata)])
    if (type1 !== type2) throw new Error("Failed to serialize checkpoint and metadata to the same type.")
    this.db
      .query("INSERT OR REPLACE INTO checkpoints (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(thread_id, checkpoint_ns, checkpoint.id, config.configurable.checkpoint_id ?? null, type1, cp, md)
    return { configurable: { thread_id, checkpoint_ns, checkpoint_id: checkpoint.id } }
  }

  async putWrites(config: RunnableConfig, writes: PendingWrite[], taskId: string): Promise<void> {
    const c = config.configurable
    if (!c?.thread_id) throw new Error("Missing thread_id field in config.configurable.")
    if (!c.checkpoint_id) throw new Error("Missing checkpoint_id field in config.configurable.")
    const allSpecial = writes.every(([channel]) => channel in WRITES_IDX_MAP)
    const rows = await Promise.all(
      writes.map(async ([channel, value], idx) => {
        const [type, serialized] = await this.serde.dumpsTyped(value)
        return [c.thread_id, c.checkpoint_ns ?? "", c.checkpoint_id, taskId, WRITES_IDX_MAP[channel] ?? idx, channel, type, serialized] as const
      }),
    )
    const stmt = this.db.query(
      `INSERT ${allSpecial ? "OR REPLACE" : "OR IGNORE"} INTO writes (thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, type, value) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    this.db.transaction(() => rows.forEach((r) => stmt.run(...r)))()
  }

  async deleteThread(threadId: string): Promise<void> {
    this.db.transaction(() => {
      this.db.query("DELETE FROM checkpoints WHERE thread_id = ?").run(threadId)
      this.db.query("DELETE FROM writes WHERE thread_id = ?").run(threadId)
    })()
  }
}
