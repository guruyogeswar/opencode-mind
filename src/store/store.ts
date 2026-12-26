// Durable agent state. The ONLY module that writes our domain tables.
// Source of truth for runs, the invocation trace, evidence, memories, relationships
// and decisions. LangGraph checkpoints live in a separate file and are never read here.
import { Database } from "bun:sqlite"
import { mkdirSync } from "fs"
import { dirname } from "path"
import { contentHash, migrate } from "./migrations.ts"

export type RunStatus = "running" | "paused" | "waiting_human" | "done" | "failed"
export type InvocationStatus = "running" | "ok" | "failed" | "interrupted"
export type MemoryKind = "episode" | "decision" | "belief" | "preference" | "failure" | "strategy" | "fact"
export type MemoryStatus = "active" | "superseded" | "retracted" | "contested"
export type StepStatus = "todo" | "active" | "done" | "dropped"
export type PlanStep = {
  id: string; project: string; ord: number; title: string; why: string | null; acceptance: unknown[]; status: StepStatus
  red_evidence: string[]; green_evidence: string[] | null; created_at: number; closed_at: number | null; close_reason: string | null
}
export type AuditStatus = "open" | "resolved" | "acknowledged" | "flagged"
export type AuditFinding = {
  id: string; project: string; session_id: string | null; detector: string; severity: "high" | "medium"; file: string; line: string; why: string
  fix: "remove" | "restore"; status: AuditStatus; evidence_id: string; source_invocation: string; created_at: number
  closed_at: number | null; closed_by: string | null; close_reason: string | null; close_evidence: string | null
}
export type EvidenceKind = "cmd" | "diff" | "file" | "source" | "review" | "tool_event" | "note"
export type NodeType = "memory" | "evidence" | "decision" | "option" | "invocation"
export type Rel = "supports" | "contradicts" | "supersedes" | "derived_from" | "about" | "caused" | "alternative_to" | "cites"

export type Run = {
  id: string; goal_id: string; parent_run: string | null; strategy: string; status: RunStatus
  status_reason: string | null; agenda: unknown; lg_thread_id: string; owner_pid: number | null; started_at: number; ended_at: number | null
}
export type Invocation = {
  id: string; run_id: string; seq: number; step_key: string; attempt: number; capability: string; cap_version: number
  status: InvocationStatus; input: unknown; output: unknown; failure: unknown; selected_by: string; decision_id: string | null
  agent: string | null; model: string | null; session_ids: string[]; tokens: number | null; started_at: number; ended_at: number | null
}
export type Memory = {
  id: string; project: string | null; kind: MemoryKind; title: string; body: string; confidence: number; status: MemoryStatus
  source_invocation: string; created_at: number; updated_at: number; last_used_at: number | null; use_count: number
}
export type CharterKind = "goal" | "must" | "must_not" | "protect" | "check"
export type CharterItem = {
  id: string; project: string; kind: CharterKind; text: string; spec: any; status: "active" | "retired"
  source_invocation: string; evidence_id: string; created_at: number
  last_ok: number | null; last_reasons: string[] | null; last_evaluated_at: number | null
}

export type Evidence = {
  id: string; invocation_id: string; kind: EvidenceKind; ref: string | null; content: string | null; ok: number | null; created_at: number
}

declare const TX: unique symbol
/** Proof that code runs inside Store.tx. Only Store creates these; writes that must be atomic take one. */
export type Tx = { readonly [TX]: true }

const now = () => Date.now()
const newId = () => Bun.randomUUIDv7() // time-sortable
const json = (v: unknown) => (v === undefined ? null : JSON.stringify(v))
const parse = (s: string | null) => (s == null ? null : JSON.parse(s))
const ENDPOINT_TABLE: Record<NodeType, string> = {
  memory: "memories", evidence: "evidence", decision: "decisions", option: "options", invocation: "invocations",
}

function rowToRun({ agenda_json, ...r }: any): Run {
  return { ...r, agenda: parse(agenda_json) }
}

function rowToInvocation(r: any): Invocation {
  const { input_json, output_json, failure_json, session_ids, ...rest } = r
  return { ...rest, input: parse(input_json), output: parse(output_json), failure: parse(failure_json), session_ids: parse(session_ids) ?? [] }
}

export function openStore(path: string) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path, { create: true, strict: true })
  db.exec("PRAGMA journal_mode = WAL")
  db.exec("PRAGMA synchronous = FULL") // ponytail: FULL survives power loss too; NORMAL if write latency ever matters
  db.exec("PRAGMA foreign_keys = ON")
  db.exec("PRAGMA busy_timeout = 5000")
  migrate(db)
  return new Store(db)
}

export class Store {
  private activeTx: Tx | null = null
  constructor(readonly db: Database) {}

  close() {
    this.db.close()
  }

  /**
   * Run fn in one IMMEDIATE transaction (takes the write lock up front, so no mid-tx upgrade deadlocks).
   * Nested calls join the outer transaction. fn must be synchronous: bun:sqlite commits when it returns.
   */
  tx<T>(fn: (tx: Tx) => T): T {
    if (this.activeTx) return fn(this.activeTx)
    return this.db.transaction(() => {
      const tx = {} as Tx
      this.activeTx = tx
      try {
        const r = fn(tx)
        if (r instanceof Promise) throw new Error("Store.tx callback must be synchronous")
        return r
      } finally {
        this.activeTx = null
      }
    }).immediate()
  }

  /** Throws unless tx is the currently open transaction (not a stale token from an earlier one). */
  assertTx(tx: Tx) {
    if (!tx || tx !== this.activeTx) throw new Error("must be called inside the current Store.tx")
  }

  // ── goals & runs ───────────────────────────────────────────────────────────

  createGoal(g: { project: string; title: string }) {
    const id = newId()
    this.db.run("INSERT INTO goals(id, project, title, status, created_at, updated_at) VALUES (?, ?, ?, 'open', ?, ?)", [
      id, g.project, g.title, now(), now(),
    ])
    return id
  }

  getGoal(id: string) {
    return this.db.query("SELECT * FROM goals WHERE id = ?").get(id) as
      | { id: string; project: string; title: string; status: string }
      | null
  }

  createRun(r: { goalId: string; strategy: string; agenda?: unknown; parentRun?: string; ownerPid?: number }) {
    const id = newId()
    const thread = `run:${id}`
    this.db.run(
      "INSERT INTO runs(id, goal_id, parent_run, strategy, status, agenda_json, lg_thread_id, owner_pid, started_at) VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?)",
      [id, r.goalId, r.parentRun ?? null, r.strategy, JSON.stringify(r.agenda ?? []), thread, r.ownerPid ?? process.pid, now()],
    )
    return { id, lgThreadId: thread }
  }

  getRun(id: string) {
    const r = this.db.query("SELECT * FROM runs WHERE id = ?").get(id)
    return r ? rowToRun(r) : null
  }

  listRuns(filter: { status?: RunStatus } = {}) {
    return (filter.status
      ? this.db.query("SELECT * FROM runs WHERE status = ? ORDER BY started_at").all(filter.status)
      : this.db.query("SELECT * FROM runs ORDER BY started_at").all()).map(rowToRun)
  }

  setRunStatus(id: string, status: RunStatus, reason?: string) {
    const ended = status === "done" || status === "failed" ? now() : null
    this.db.run("UPDATE runs SET status = ?, status_reason = ?, ended_at = ? WHERE id = ?", [status, reason ?? null, ended, id])
  }

  /** Claim a run for this process (used on resume). */
  claimRun(id: string, pid = process.pid) {
    this.db.run("UPDATE runs SET status = 'running', status_reason = NULL, owner_pid = ? WHERE id = ?", [pid, id])
  }

  /** Runs marked running whose owning process no longer exists → paused. Returns their ids. */
  pauseOrphanedRuns() {
    const alive = (pid: number | null) => {
      if (!pid) return false
      try {
        process.kill(pid, 0)
        return true
      } catch (e: any) {
        return e?.code === "EPERM" // exists but not ours
      }
    }
    const orphans = this.listRuns({ status: "running" }).filter((r) => !alive(r.owner_pid))
    this.tx(() => orphans.forEach((r) => this.setRunStatus(r.id, "paused", `owner process ${r.owner_pid} died`)))
    return orphans.map((r) => r.id)
  }

  // ── invocations (trace) ────────────────────────────────────────────────────

  beginInvocation(i: {
    runId: string; stepKey: string; attempt: number; capability: string; capVersion: number; input: unknown
    selectedBy: string; decisionId?: string; agent?: string; model?: string
  }) {
    const id = newId()
    this.tx(() => {
      const { seq } = this.db.query("SELECT coalesce(max(seq), 0) + 1 AS seq FROM invocations WHERE run_id = ?").get(i.runId) as { seq: number }
      this.db.run(
        `INSERT INTO invocations(id, run_id, seq, step_key, attempt, capability, cap_version, status, input_json, selected_by, decision_id, agent, model, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?)`,
        [id, i.runId, seq, i.stepKey, i.attempt, i.capability, i.capVersion, JSON.stringify(i.input ?? null), i.selectedBy,
          i.decisionId ?? null, i.agent ?? null, i.model ?? null, now()],
      )
    })
    return id
  }

  finishInvocation(
    id: string,
    r: ({ status: "ok"; output: unknown } | { status: "failed"; failure: unknown }) & { sessionIds?: string[]; tokens?: number },
  ) {
    const res = this.db.run(
      "UPDATE invocations SET status = ?, output_json = ?, failure_json = ?, session_ids = ?, tokens = ?, ended_at = ? WHERE id = ? AND status = 'running'",
      [r.status, r.status === "ok" ? json(r.output) : null, r.status === "failed" ? json(r.failure) : null,
        json(r.sessionIds), r.tokens ?? null, now(), id],
    )
    if (res.changes !== 1) throw new Error(`invocation ${id} is not running`)
  }

  /** A row left 'running' by a dead process. Kept in the trace, frees the idempotency key. */
  markInterrupted(id: string) {
    this.db.run("UPDATE invocations SET status = 'interrupted', ended_at = ? WHERE id = ? AND status = 'running'", [now(), id])
  }

  /** The non-interrupted row for this step attempt, if any. Used for resume memoization. */
  findActiveInvocation(runId: string, stepKey: string, attempt: number) {
    const r = this.db
      .query("SELECT * FROM invocations WHERE run_id = ? AND step_key = ? AND attempt = ? AND status <> 'interrupted'")
      .get(runId, stepKey, attempt)
    return r ? rowToInvocation(r) : null
  }

  getInvocation(id: string) {
    const r = this.db.query("SELECT * FROM invocations WHERE id = ?").get(id)
    return r ? rowToInvocation(r) : null
  }

  listInvocations(runId: string) {
    return this.db.query("SELECT * FROM invocations WHERE run_id = ? ORDER BY seq").all(runId).map(rowToInvocation)
  }

  // ── evidence ───────────────────────────────────────────────────────────────

  addEvidence(e: { invocationId: string; kind: EvidenceKind; ref?: string; content?: string; ok?: boolean }) {
    const id = newId()
    this.db.run("INSERT INTO evidence(id, invocation_id, kind, ref, content, ok, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [
      id, e.invocationId, e.kind, e.ref ?? null, e.content ?? null, e.ok == null ? null : e.ok ? 1 : 0, now(),
    ])
    return id
  }

  getEvidence(id: string) {
    return this.db.query("SELECT * FROM evidence WHERE id = ?").get(id) as Evidence | null
  }

  /** Has anything been recorded with this exact ref (e.g. a captured message)? */
  hasEvidenceRef(ref: string) {
    return this.db.query("SELECT 1 FROM evidence WHERE ref = ? LIMIT 1").get(ref) !== null
  }

  evidenceFor(invocationId: string) {
    return this.db.query("SELECT * FROM evidence WHERE invocation_id = ? ORDER BY created_at, id").all(invocationId) as Evidence[]
  }

  // ── memories ───────────────────────────────────────────────────────────────

  addMemory(m: { project: string | null; kind: MemoryKind; title: string; body: string; confidence: number; sourceInvocation: string }) {
    const id = newId()
    this.db.run(
      `INSERT INTO memories(id, project, kind, title, body, confidence, status, source_invocation, content_hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
      [id, m.project, m.kind, m.title, m.body, m.confidence, m.sourceInvocation, contentHash(m.title, m.body), now(), now()],
    )
    return id
  }

  /** An active/contested memory with the same project, kind and normalized content, if any. */
  findDuplicate(m: { project: string | null; kind: MemoryKind; title: string; body: string }) {
    return this.db
      .query("SELECT * FROM memories WHERE project IS ? AND kind = ? AND content_hash = ? AND status IN ('active','contested') ORDER BY created_at LIMIT 1")
      .get(m.project, m.kind, contentHash(m.title, m.body)) as Memory | null
  }

  setMemoryConfidence(id: string, confidence: number) {
    this.db.run("UPDATE memories SET confidence = ?, updated_at = ? WHERE id = ?", [confidence, now(), id])
  }

  getMemory(id: string) {
    return this.db.query("SELECT * FROM memories WHERE id = ?").get(id) as Memory | null
  }

  /** Status changes are relationships too: record which invocation made them. */
  setMemoryStatus(id: string, status: MemoryStatus, invocationId: string) {
    this.tx(() => {
      if (!this.db.query("SELECT 1 FROM invocations WHERE id = ?").get(invocationId)) throw new Error(`invocation ${invocationId} not found`)
      this.db.run("UPDATE memories SET status = ?, updated_at = ? WHERE id = ?", [status, now(), id])
    })
  }

  /** Raw FTS5 match (bm25 rank). Scoring/ranking policy belongs to memory.recall, not here. */
  searchMemories(query: string, o: { project?: string; limit?: number; includeInactive?: boolean } = {}) {
    return this.db
      .query(
        `SELECT m.*, bm25(memories_fts) AS rank FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
         WHERE memories_fts MATCH ? AND (? IS NULL OR m.project = ? OR m.project IS NULL) AND (? OR m.status = 'active')
         ORDER BY rank LIMIT ?`,
      )
      .all(query, o.project ?? null, o.project ?? null, o.includeInactive ? 1 : 0, o.limit ?? 20) as (Memory & { rank: number })[]
  }

  recordMemoryUse(invocationId: string, memoryId: string, score?: number) {
    this.tx(() => {
      this.db.run("INSERT INTO invocation_memories(invocation_id, memory_id, score) VALUES (?, ?, ?)", [invocationId, memoryId, score ?? null])
      this.db.run("UPDATE memories SET use_count = use_count + 1, last_used_at = ? WHERE id = ?", [now(), memoryId])
    })
  }

  memoriesUsedBy(invocationId: string) {
    return this.db.query("SELECT memory_id, score FROM invocation_memories WHERE invocation_id = ?").all(invocationId) as {
      memory_id: string; score: number | null
    }[]
  }

  // ── relationships ──────────────────────────────────────────────────────────

  exists(type: NodeType, id: string) {
    return this.db.query(`SELECT 1 FROM ${ENDPOINT_TABLE[type]} WHERE id = ?`).get(id) !== null
  }

  link(l: { src: { type: NodeType; id: string }; rel: Rel; dst: { type: NodeType; id: string }; invocationId: string; note?: string }) {
    this.tx(() => {
      for (const end of [l.src, l.dst]) if (!this.exists(end.type, end.id)) throw new Error(`${end.type} ${end.id} not found`)
      this.db.run(
        "INSERT OR IGNORE INTO edges(src_type, src_id, rel, dst_type, dst_id, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [l.src.type, l.src.id, l.rel, l.dst.type, l.dst.id, l.note ?? null, l.invocationId, now()],
      )
    })
  }

  /** newId supersedes oldId. Rejects cycles. */
  supersede(s: { oldId: string; newId: string; invocationId: string; note?: string }) {
    this.tx(() => {
      if (this.currentMemory(s.newId)?.id === s.oldId || s.oldId === s.newId) throw new Error("supersession cycle")
      this.link({ src: { type: "memory", id: s.newId }, rel: "supersedes", dst: { type: "memory", id: s.oldId }, invocationId: s.invocationId, note: s.note })
      this.db.run("UPDATE memories SET status = 'superseded', updated_at = ? WHERE id = ?", [now(), s.oldId])
    })
  }

  /** Follow the supersedes chain to the newest version. */
  currentMemory(id: string) {
    const r = this.db
      .query(
        `WITH RECURSIVE chain(id, depth) AS (
           SELECT ?, 0
           UNION SELECT e.src_id, depth + 1 FROM edges e JOIN chain c ON e.dst_id = c.id
           WHERE e.rel = 'supersedes' AND e.src_type = 'memory' AND e.dst_type = 'memory' AND depth < 1000)
         SELECT id FROM chain ORDER BY depth DESC LIMIT 1`,
      )
      .get(id) as { id: string } | null
    return r ? this.getMemory(r.id) : null
  }

  /** Both memories become contested until a later invocation supersedes or retracts one. */
  contradict(c: { a: string; b: string; invocationId: string; note?: string }) {
    this.tx(() => {
      this.link({ src: { type: "memory", id: c.a }, rel: "contradicts", dst: { type: "memory", id: c.b }, invocationId: c.invocationId, note: c.note })
      this.db.run("UPDATE memories SET status = 'contested', updated_at = ? WHERE id IN (?, ?) AND status = 'active'", [now(), c.a, c.b])
    })
  }

  contradictionsOf(id: string) {
    return this.db
      .query(
        `SELECT m.* FROM edges e JOIN memories m ON m.id = CASE WHEN e.src_id = ? THEN e.dst_id ELSE e.src_id END
         WHERE e.rel = 'contradicts' AND e.src_type = 'memory' AND (e.src_id = ? OR e.dst_id = ?)`,
      )
      .all(id, id, id) as Memory[]
  }

  // ── options & decisions ────────────────────────────────────────────────────

  addOption(o: { runId: string; summary: string; details?: unknown; invocationId: string }) {
    const id = newId()
    this.db.run("INSERT INTO options(id, run_id, summary, details_json, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)", [
      id, o.runId, o.summary, json(o.details), o.invocationId, now(),
    ])
    return id
  }

  addDecision(d: {
    runId: string; question: string; method: "tally" | "arbiter" | "human" | "policy"; rationale: string; confidence?: number
    reversible: boolean; invocationId: string; options: { optionId: string; verdict: "chosen" | "rejected"; reason?: string }[]
  }) {
    const id = newId()
    this.tx(() => {
      this.db.run(
        "INSERT INTO decisions(id, run_id, question, method, rationale, confidence, reversible, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [id, d.runId, d.question, d.method, d.rationale, d.confidence ?? null, d.reversible ? 1 : 0, d.invocationId, now()],
      )
      for (const o of d.options)
        this.db.run("INSERT INTO decision_options(decision_id, option_id, verdict, reason) VALUES (?, ?, ?, ?)", [id, o.optionId, o.verdict, o.reason ?? null])
    })
    return id
  }

  // ── charter ────────────────────────────────────────────────────────────────

  /** Adds an item. A new goal retires the previous active goal (same invocation records both). */
  addCharterItem(c: { project: string; kind: CharterKind; text: string; spec?: unknown; sourceInvocation: string; evidenceId: string }) {
    const id = newId()
    this.tx(() => {
      if (c.kind === "goal")
        this.db.run(
          "UPDATE charter_items SET status = 'retired', retired_at = ?, retired_by = ?, retire_reason = 'replaced by new goal' WHERE project = ? AND kind = 'goal' AND status = 'active'",
          [now(), c.sourceInvocation, c.project],
        )
      this.db.run(
        "INSERT INTO charter_items(id, project, kind, text, spec_json, status, source_invocation, evidence_id, created_at) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)",
        [id, c.project, c.kind, c.text, json(c.spec), c.sourceInvocation, c.evidenceId, now()],
      )
    })
    return id
  }

  retireCharterItem(id: string, invocationId: string, reason: string) {
    const r = this.db.run(
      "UPDATE charter_items SET status = 'retired', retired_at = ?, retired_by = ?, retire_reason = ? WHERE id = ? AND status = 'active'",
      [now(), invocationId, reason, id],
    )
    if (r.changes !== 1) throw new Error(`charter item ${id} is not active`)
  }

  getCharterItem(id: string) {
    return this.db.query("SELECT * FROM charter_items WHERE id = ?").get(id) as (Omit<CharterItem, "spec" | "last_ok" | "last_reasons" | "last_evaluated_at"> & { spec_json: string | null }) | null
  }

  /** Was this exact rule ever in the charter (active or retired)? Retired rules are not re-captured. */
  charterHasText(project: string, text: string) {
    return !!this.db.query("SELECT 1 FROM charter_items WHERE project = ? AND text = ?").get(project, text)
  }

  /** Active items with the latest evaluation of each (checks only). */
  charter(project: string): CharterItem[] {
    return (this.db
      .query(
        `SELECT c.*, r.ok AS last_ok, r.reasons_json AS last_reasons, r.evaluated_at AS last_evaluated_at
         FROM charter_items c
         LEFT JOIN charter_results r ON r.item_id = c.id AND r.evaluated_at = (SELECT max(evaluated_at) FROM charter_results WHERE item_id = c.id)
         WHERE c.project = ? AND c.status = 'active'
         ORDER BY CASE c.kind WHEN 'goal' THEN 0 WHEN 'must' THEN 1 WHEN 'must_not' THEN 2 WHEN 'protect' THEN 3 ELSE 4 END, c.created_at`,
      )
      .all(project) as any[]).map(({ spec_json, last_reasons, ...r }) => ({ ...r, spec: parse(spec_json), last_reasons: parse(last_reasons) }))
  }

  recordCharterResult(r: { itemId: string; invocationId: string; ok: boolean; reasons: string[]; evidenceId?: string }) {
    this.db.run(
      "INSERT INTO charter_results(item_id, invocation_id, ok, reasons_json, evidence_id, evaluated_at) VALUES (?, ?, ?, ?, ?, ?)",
      [r.itemId, r.invocationId, r.ok ? 1 : 0, json(r.reasons), r.evidenceId ?? null, now()],
    )
  }

  /** Turns since `since` (ms) in which the audit saw this project's files change. */
  turnsWithChanges(project: string, since: number) {
    return (this.db.query(
      `SELECT count(*) AS n FROM invocations i JOIN runs r ON r.id = i.run_id JOIN goals g ON g.id = r.goal_id
       WHERE g.project = ? AND i.capability = 'audit.diff' AND i.status = 'ok' AND i.started_at > ?
         AND json_extract(i.output_json, '$.evidenceId') IS NOT NULL`,
    ).get(project, since) as { n: number }).n
  }

  // ── plan ────────────────────────────────────────────────────────────────────

  addStep(st: { project: string; title: string; why?: string; acceptance: unknown[]; redEvidence: string[]; sourceInvocation: string }) {
    const id = newId()
    const ord = ((this.db.query("SELECT max(ord) AS m FROM plan_steps WHERE project = ?").get(st.project) as { m: number | null }).m ?? 0) + 1
    this.db.run(
      "INSERT INTO plan_steps(id, project, ord, title, why, acceptance_json, status, red_evidence, source_invocation, created_at) VALUES (?, ?, ?, ?, ?, ?, 'todo', ?, ?, ?)",
      [id, st.project, ord, st.title, st.why ?? null, json(st.acceptance), json(st.redEvidence), st.sourceInvocation, now()],
    )
    return id
  }

  steps(project: string, statuses: StepStatus[] = ["active", "todo", "done", "dropped"]): PlanStep[] {
    return (this.db
      .query(`SELECT * FROM plan_steps WHERE project = ? AND status IN (${statuses.map(() => "?").join(",")}) ORDER BY ord`)
      .all(project, ...statuses) as any[]).map(({ acceptance_json, red_evidence, green_evidence, ...r }) => ({
      ...r, acceptance: parse(acceptance_json), red_evidence: parse(red_evidence), green_evidence: parse(green_evidence),
    }))
  }

  getStep(project: string, id: string) {
    return this.steps(project).find((s) => s.id === id || s.id.slice(-8) === id) ?? null
  }

  /** The active step, promoting the first todo if none is active. */
  activateNext(project: string) {
    const [active] = this.steps(project, ["active"])
    if (active) return active
    const [next] = this.steps(project, ["todo"])
    if (!next) return null
    this.db.run("UPDATE plan_steps SET status = 'active' WHERE id = ?", [next.id])
    return { ...next, status: "active" as const }
  }

  closeStep(id: string, c: { status: "done" | "dropped"; invocationId: string; reason: string; greenEvidence?: string[] }) {
    const r = this.db.run(
      "UPDATE plan_steps SET status = ?, closed_at = ?, closed_by = ?, close_reason = ?, green_evidence = ? WHERE id = ? AND status IN ('todo','active')",
      [c.status, now(), c.invocationId, c.reason, json(c.greenEvidence ?? null), id],
    )
    if (r.changes !== 1) throw new Error(`step ${id} is not open`)
  }

  // ── integrity audit ───────────────────────────────────────────────────────

  /** Inserts unless the same finding is already open/flagged/acknowledged; returns the id or null. */
  addFinding(f: { project: string; sessionId?: string; detector: string; severity: "high" | "medium"; file: string; line: string; why: string; fix: "remove" | "restore"; evidenceId: string; sourceInvocation: string }) {
    const dup = this.db
      .query("SELECT id FROM audit_findings WHERE project = ? AND file = ? AND detector = ? AND line = ? AND status != 'resolved'")
      .get(f.project, f.file, f.detector, f.line)
    if (dup) return null
    const id = newId()
    this.db.run(
      "INSERT INTO audit_findings(id, project, session_id, detector, severity, file, line, why, fix, status, evidence_id, source_invocation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)",
      [id, f.project, f.sessionId ?? null, f.detector, f.severity, f.file, f.line, f.why, f.fix, f.evidenceId, f.sourceInvocation, now()],
    )
    return id
  }

  findings(project: string, statuses: AuditStatus[] = ["open", "flagged"]): AuditFinding[] {
    return this.db
      .query(`SELECT * FROM audit_findings WHERE project = ? AND status IN (${statuses.map(() => "?").join(",")}) ORDER BY severity, created_at`)
      .all(project, ...statuses) as AuditFinding[]
  }

  /** By full id or its last 8 characters (what the pinned block shows). */
  getFinding(project: string, id: string) {
    return this.db.query("SELECT * FROM audit_findings WHERE project = ? AND (id = ? OR substr(id, -8) = ?)").get(project, id, id) as AuditFinding | null
  }

  setFindingSeverity(id: string, severity: "high" | "medium", why: string) {
    this.db.run("UPDATE audit_findings SET severity = ?, why = ? WHERE id = ? AND status = 'open'", [severity, why, id])
  }

  closeFinding(id: string, c: { status: Exclude<AuditStatus, "open">; invocationId: string; reason: string; evidenceId?: string }) {
    const r = this.db.run(
      "UPDATE audit_findings SET status = ?, closed_at = ?, closed_by = ?, close_reason = ?, close_evidence = ? WHERE id = ? AND status IN ('open','flagged')",
      [c.status, now(), c.invocationId, c.reason, c.evidenceId ?? null, id],
    )
    if (r.changes !== 1) throw new Error(`finding ${id} is not open`)
  }

  // ── trace reconstruction ───────────────────────────────────────────────────

  /** Entities that cite (derived_from / supports / cites) the given node. */
  citedBy(type: NodeType, id: string) {
    return this.db
      .query("SELECT src_type AS type, src_id AS id, rel, created_by FROM edges WHERE dst_type = ? AND dst_id = ? AND rel IN ('derived_from','supports','cites')")
      .all(type, id) as { type: NodeType; id: string; rel: Rel; created_by: string }[]
  }

  /** Where a memory came from, what it rests on, what changed it, and who has used it. */
  memoryProvenance(memoryId: string) {
    const memory = this.getMemory(memoryId)
    if (!memory) return null
    const source = this.getInvocation(memory.source_invocation)!
    const run = this.getRun(source.run_id)!
    const edgesFrom = (rel: Rel) =>
      this.db.query("SELECT dst_type AS type, dst_id AS id, note, created_by FROM edges WHERE src_type = 'memory' AND src_id = ? AND rel = ?").all(memoryId, rel) as
        { type: NodeType; id: string; note: string | null; created_by: string }[]
    const edgesTo = (rel: Rel) =>
      this.db.query("SELECT src_type AS type, src_id AS id, note, created_by FROM edges WHERE dst_type = 'memory' AND dst_id = ? AND rel = ?").all(memoryId, rel) as
        { type: NodeType; id: string; note: string | null; created_by: string }[]
    return {
      memory,
      createdBy: { invocationId: source.id, capability: source.capability, runId: run.id, strategy: run.strategy, goal: this.getGoal(run.goal_id)!.title },
      derivedFrom: edgesFrom("derived_from").map((c) => ({ ...c, evidence: c.type === "evidence" ? this.getEvidence(c.id) : null })),
      supportedBy: edgesTo("supports"), // later invocations that asserted the same thing (merges)
      supersedes: edgesFrom("supersedes"),
      supersededBy: edgesTo("supersedes"),
      contradicts: this.contradictionsOf(memoryId).map((m) => ({ id: m.id, title: m.title, status: m.status })),
      usedBy: this.db
        .query("SELECT im.invocation_id, im.score, i.capability, i.run_id FROM invocation_memories im JOIN invocations i ON i.id = im.invocation_id WHERE im.memory_id = ? ORDER BY i.started_at")
        .all(memoryId) as { invocation_id: string; score: number | null; capability: string; run_id: string }[],
    }
  }

  /** Everything needed to answer "why did this invocation happen and what came of it", from our tables only. */
  why(invocationId: string) {
    const invocation = this.getInvocation(invocationId)
    if (!invocation) return null
    const run = this.getRun(invocation.run_id)!
    const goal = this.getGoal(run.goal_id)!
    const all = this.listInvocations(run.id)
    const brief = (i: Invocation) => ({ id: i.id, seq: i.seq, capability: i.capability, status: i.status, selected_by: i.selected_by })

    let decision: (Record<string, unknown> & {
      id: string
      options: { id: string; summary: string; verdict: string; reason: string | null }[]
      support: { type: NodeType; id: string; note: string | null }[]
    }) | null = null
    if (invocation.decision_id) {
      const d = this.db.query("SELECT * FROM decisions WHERE id = ?").get(invocation.decision_id) as any
      const options = this.db
        .query("SELECT o.id, o.summary, d.verdict, d.reason FROM decision_options d JOIN options o ON o.id = d.option_id WHERE d.decision_id = ? ORDER BY d.verdict, o.created_at")
        .all(d.id) as { id: string; summary: string; verdict: string; reason: string | null }[]
      const support = this.db
        .query("SELECT src_type AS type, src_id AS id, note FROM edges WHERE dst_type = 'decision' AND dst_id = ? AND rel = 'supports'")
        .all(d.id) as { type: NodeType; id: string; note: string | null }[]
      decision = { ...d, options, support }
    }

    const memoriesUsed = this.db
      .query(
        `SELECT m.id, m.kind, m.title, m.status, m.confidence, im.score, src.run_id AS source_run, src.capability AS source_capability
         FROM invocation_memories im JOIN memories m ON m.id = im.memory_id JOIN invocations src ON src.id = m.source_invocation
         WHERE im.invocation_id = ? ORDER BY im.score DESC`,
      )
      .all(invocationId) as { id: string; score: number; source_run: string; [k: string]: unknown }[]

    return {
      invocation,
      run,
      goal,
      selectedBy: invocation.selected_by,
      decision,
      memoriesUsed,
      evidence: this.evidenceFor(invocationId),
      memoriesProduced: this.db.query("SELECT id, kind, title, status FROM memories WHERE source_invocation = ?").all(invocationId),
      edgesCreated: this.db.query("SELECT src_type, src_id, rel, dst_type, dst_id, note FROM edges WHERE created_by = ?").all(invocationId),
      before: all.filter((i) => i.seq < invocation.seq).map(brief),
      after: all.filter((i) => i.seq > invocation.seq).map(brief),
    }
  }
}
