import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, statSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { Database } from "bun:sqlite"
import { migrate, MIGRATIONS, type Migration } from "../src/store/migrations.ts"
import { openStore, type Store } from "../src/store/store.ts"

const WORKER = join(import.meta.dir, "procs/db-worker.ts")
let dir: string
let dbPath: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mind-store-"))
  dbPath = join(dir, "mind.db")
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** Spawn a worker; resolves with its first stdout line. Returns the process so it can be killed. */
async function spawnWorker(mode: string, arg?: string) {
  const proc = Bun.spawn(["bun", WORKER, dbPath, mode, ...(arg ? [arg] : [])], { stdout: "pipe", stderr: "pipe" })
  const reader = proc.stdout.getReader()
  let buf = ""
  while (!buf.includes("\n")) {
    const { value, done } = await reader.read()
    if (done) break
    buf += new TextDecoder().decode(value)
  }
  reader.releaseLock()
  if (!buf.trim()) throw new Error(`worker ${mode} printed nothing: ${await new Response(proc.stderr).text()}`)
  return { proc, line: buf.trim().split("\n")[0]! }
}

/** Minimal run + invocation so provenance-requiring rows can be inserted. */
function seedInvocation(s: Store, cap = "test.cap") {
  const goalId = s.createGoal({ project: "proj", title: "g" })
  const run = s.createRun({ goalId, strategy: "test" })
  const invId = s.beginInvocation({
    runId: run.id, stepKey: "s1", attempt: 0, capability: cap, capVersion: 1, input: { q: 1 }, selectedBy: "template",
  })
  return { goalId, run, invId }
}

describe("migrations", () => {
  test("fresh db is migrated to latest version, reopen is a no-op", () => {
    const s = openStore(dbPath)
    const v = (s.db.query("PRAGMA user_version").get() as any).user_version
    expect(v).toBe(MIGRATIONS.at(-1)!.version)
    s.close()
    const s2 = openStore(dbPath) // must not throw re-applying
    expect((s2.db.query("PRAGMA user_version").get() as any).user_version).toBe(v)
    s2.close()
  })

  test("failed migration rolls back completely and leaves version unchanged", () => {
    const db = new Database(dbPath)
    migrate(db)
    const before = (db.query("PRAGMA user_version").get() as any).user_version
    const bad: Migration[] = [
      ...MIGRATIONS,
      { version: before + 1, name: "half-broken", sql: "CREATE TABLE new_thing(x); THIS IS NOT SQL;" },
    ]
    expect(() => migrate(db, bad)).toThrow()
    expect((db.query("PRAGMA user_version").get() as any).user_version).toBe(before)
    expect(db.query("SELECT name FROM sqlite_master WHERE name='new_thing'").get()).toBeNull()
    db.close()
  })

  test("refuses to open a db written by a newer schema", () => {
    const db = new Database(dbPath)
    migrate(db)
    db.exec("PRAGMA user_version = 9999")
    expect(() => migrate(db)).toThrow(/newer/)
    db.close()
  })

  test("migration versions are strictly increasing", () => {
    MIGRATIONS.forEach((m, i) => expect(m.version).toBe(i + 1))
  })
})

describe("pragmas & WAL", () => {
  test("WAL, foreign keys, synchronous=FULL are on", () => {
    const s = openStore(dbPath)
    expect((s.db.query("PRAGMA journal_mode").get() as any).journal_mode).toBe("wal")
    expect((s.db.query("PRAGMA foreign_keys").get() as any).foreign_keys).toBe(1)
    expect((s.db.query("PRAGMA synchronous").get() as any).synchronous).toBe(2)
    s.close()
  })

  test("committed data lives in the WAL until checkpoint and is visible to a new process", async () => {
    const { proc } = await spawnWorker("commit-then-hang", "from-wal")
    expect(statSync(dbPath + "-wal").size).toBeGreaterThan(0)
    proc.kill(9)
    await proc.exited
    const { line } = await spawnWorker("read-goals")
    expect(JSON.parse(line).titles).toEqual(["from-wal"])
  })

  test("checkpoint(TRUNCATE) folds the WAL into the main file", () => {
    const s = openStore(dbPath)
    s.createGoal({ project: "p", title: "x" })
    s.db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    expect(statSync(dbPath + "-wal").size).toBe(0)
    expect(s.db.query("SELECT count(*) n FROM goals").get()).toEqual({ n: 1 })
    s.close()
  })
})

describe("transactions & crash safety", () => {
  test("tx() rolls back every write when the callback throws", () => {
    const s = openStore(dbPath)
    expect(() =>
      s.tx(() => {
        s.createGoal({ project: "p", title: "a" })
        s.createGoal({ project: "p", title: "b" })
        throw new Error("boom")
      }),
    ).toThrow("boom")
    expect(s.db.query("SELECT count(*) n FROM goals").get()).toEqual({ n: 0 })
    s.close()
  })

  test("process killed mid-transaction: uncommitted rows vanish, committed rows survive", async () => {
    const s = openStore(dbPath)
    s.createGoal({ project: "p", title: "committed" })
    s.close()
    const { proc } = await spawnWorker("hang-in-tx", "never-committed")
    proc.kill(9)
    await proc.exited
    const s2 = openStore(dbPath)
    expect(s2.db.query("SELECT title FROM goals").all()).toEqual([{ title: "committed" }])
    expect((s2.db.query("PRAGMA integrity_check").get() as any).integrity_check).toBe("ok")
    s2.close()
  })

  test("a killed process holding a write lock does not wedge the db", async () => {
    const { proc } = await spawnWorker("hang-in-tx", "x")
    proc.kill(9)
    await proc.exited
    const { line } = await spawnWorker("try-write", "1000")
    expect(JSON.parse(line).ok).toBe(true)
  })
})

describe("concurrency", () => {
  test("readers in another process are not blocked by an open write tx and see only committed data", async () => {
    const s = openStore(dbPath)
    s.createGoal({ project: "p", title: "visible" })
    s.close()
    const writer = await spawnWorker("hang-in-tx", "invisible")
    try {
      const { line } = await spawnWorker("read-goals")
      const r = JSON.parse(line)
      expect(r.titles).toEqual(["visible"])
      expect(r.ms).toBeLessThan(100) // not waiting on busy_timeout
    } finally {
      writer.proc.kill(9)
      await writer.proc.exited
    }
  })

  test("a second writer waits busy_timeout then fails cleanly instead of corrupting", async () => {
    const writer = await spawnWorker("hang-in-tx", "x")
    try {
      const { line } = await spawnWorker("try-write", "150")
      const r = JSON.parse(line)
      expect(r.ok).toBe(false)
      expect(r.error).toMatch(/locked|busy/i)
    } finally {
      writer.proc.kill(9)
      await writer.proc.exited
    }
  })

  test("reopening from another process sees the same schema version", async () => {
    openStore(dbPath).close()
    const { line } = await spawnWorker("version")
    expect(JSON.parse(line).version.user_version).toBe(MIGRATIONS.at(-1)!.version)
  })
})

describe("runs & invocations", () => {
  let s: Store
  beforeEach(() => (s = openStore(dbPath)))
  afterEach(() => s.close())

  test("invocation idempotency key: one active row per (run, step, attempt)", () => {
    const { run } = seedInvocation(s)
    expect(() =>
      s.beginInvocation({ runId: run.id, stepKey: "s1", attempt: 0, capability: "x", capVersion: 1, input: {}, selectedBy: "template" }),
    ).toThrow(/UNIQUE/)
  })

  test("interrupted rows free the key so the step can be re-run, and stay in the trace", () => {
    const { run, invId } = seedInvocation(s)
    s.markInterrupted(invId)
    const again = s.beginInvocation({
      runId: run.id, stepKey: "s1", attempt: 0, capability: "test.cap", capVersion: 1, input: {}, selectedBy: "replay",
    })
    expect(s.findActiveInvocation(run.id, "s1", 0)!.id).toBe(again)
    expect(s.listInvocations(run.id).map((i) => i.status)).toEqual(["interrupted", "running"])
  })

  test("finish stores output/failure; seq is monotonically increasing within a run", () => {
    const { run, invId } = seedInvocation(s)
    s.finishInvocation(invId, { status: "ok", output: { answer: 42 } })
    const b = s.beginInvocation({ runId: run.id, stepKey: "s2", attempt: 0, capability: "c", capVersion: 1, input: {}, selectedBy: "template" })
    s.finishInvocation(b, { status: "failed", failure: { kind: "check_failed", evidenceIds: [] } })
    const rows = s.listInvocations(run.id)
    expect(rows.map((r) => r.seq)).toEqual([1, 2])
    expect(rows[0]!.output).toEqual({ answer: 42 })
    expect(rows[1]!.failure).toEqual({ kind: "check_failed", evidenceIds: [] })
  })

  test("cannot finish an invocation twice", () => {
    const { invId } = seedInvocation(s)
    s.finishInvocation(invId, { status: "ok", output: {} })
    expect(() => s.finishInvocation(invId, { status: "ok", output: {} })).toThrow(/not running/)
  })

  test("evidence must belong to an existing invocation", () => {
    const { invId } = seedInvocation(s)
    const e = s.addEvidence({ invocationId: invId, kind: "cmd", ref: "bun test", content: "1 pass", ok: true })
    expect(s.evidenceFor(invId).map((x) => x.id)).toEqual([e])
    expect(() => s.addEvidence({ invocationId: "nope", kind: "cmd" })).toThrow(/FOREIGN KEY/)
  })

  test("orphaned runs: running runs whose owner pid is dead are paused", () => {
    const goalId = s.createGoal({ project: "p", title: "g" })
    const dead = s.createRun({ goalId, strategy: "t", ownerPid: 2 ** 22 + 12345 })
    const alive = s.createRun({ goalId, strategy: "t", ownerPid: process.pid })
    expect(s.pauseOrphanedRuns()).toEqual([dead.id])
    expect(s.getRun(dead.id)!.status).toBe("paused")
    expect(s.getRun(alive.id)!.status).toBe("running")
  })
})

describe("memory provenance & relationships", () => {
  let s: Store
  beforeEach(() => (s = openStore(dbPath)))
  afterEach(() => s.close())

  const mem = (invId: string, title: string, extra: Partial<Parameters<Store["addMemory"]>[0]> = {}) => ({
    project: "proj", kind: "belief" as const, title, body: `${title} body`, confidence: 0.6, sourceInvocation: invId, ...extra,
  })

  test("a memory without a real source invocation is rejected", () => {
    expect(() => s.addMemory(mem("does-not-exist", "x"))).toThrow(/FOREIGN KEY/)
    expect(() => s.addMemory(mem(undefined as any, "x"))).toThrow()
  })

  test("confidence and kind are constrained", () => {
    const { invId } = seedInvocation(s)
    expect(() => s.addMemory(mem(invId, "x", { confidence: 1.5 }))).toThrow(/CHECK/)
    expect(() => s.addMemory(mem(invId, "x", { kind: "vibe" as any }))).toThrow(/CHECK/)
  })

  test("FTS index follows inserts and status changes", () => {
    const { invId } = seedInvocation(s)
    const id = s.addMemory(mem(invId, "retry with exponential backoff"))
    expect(s.searchMemories("backoff").map((m) => m.id)).toEqual([id])
    s.setMemoryStatus(id, "retracted", invId)
    expect(s.searchMemories("backoff")).toEqual([]) // active-only by default
    expect(s.searchMemories("backoff", { includeInactive: true }).map((m) => m.id)).toEqual([id])
  })

  test("supersession: old memory marked superseded, chain resolves to newest", () => {
    const { invId } = seedInvocation(s)
    const v1 = s.addMemory(mem(invId, "use REST"))
    const v2 = s.addMemory(mem(invId, "use gRPC"))
    const v3 = s.addMemory(mem(invId, "use gRPC with deadlines"))
    s.supersede({ oldId: v1, newId: v2, invocationId: invId })
    s.supersede({ oldId: v2, newId: v3, invocationId: invId, note: "added deadlines after timeout incident" })
    expect(s.getMemory(v1)!.status).toBe("superseded")
    expect(s.currentMemory(v1)!.id).toBe(v3)
    expect(s.currentMemory(v3)!.id).toBe(v3)
  })

  test("supersession cycles are rejected", () => {
    const { invId } = seedInvocation(s)
    const a = s.addMemory(mem(invId, "a"))
    const b = s.addMemory(mem(invId, "b"))
    s.supersede({ oldId: a, newId: b, invocationId: invId })
    expect(() => s.supersede({ oldId: b, newId: a, invocationId: invId })).toThrow(/cycle/)
    expect(s.getMemory(b)!.status).toBe("active") // rolled back
  })

  test("contradiction marks both memories contested and is queryable both ways", () => {
    const { invId } = seedInvocation(s)
    const a = s.addMemory(mem(invId, "tests are flaky because of timing"))
    const b = s.addMemory(mem(invId, "tests are flaky because of shared db"))
    s.contradict({ a, b, invocationId: invId, note: "different root causes" })
    expect(s.getMemory(a)!.status).toBe("contested")
    expect(s.getMemory(b)!.status).toBe("contested")
    expect(s.contradictionsOf(a).map((m) => m.id)).toEqual([b])
    expect(s.contradictionsOf(b).map((m) => m.id)).toEqual([a])
  })

  test("edges validate endpoints and require provenance", () => {
    const { invId } = seedInvocation(s)
    const m = s.addMemory(mem(invId, "x"))
    expect(() => s.link({ src: { type: "memory", id: m }, rel: "about", dst: { type: "memory", id: "ghost" }, invocationId: invId })).toThrow(/not found/)
    expect(() => s.link({ src: { type: "memory", id: m }, rel: "about", dst: { type: "memory", id: m }, invocationId: "ghost" })).toThrow(/FOREIGN KEY/)
  })

  test("memory use is recorded per invocation", () => {
    const { invId } = seedInvocation(s)
    const m = s.addMemory(mem(invId, "x"))
    s.recordMemoryUse(invId, m, 0.9)
    expect(s.getMemory(m)!.use_count).toBe(1)
    expect(s.memoriesUsedBy(invId)).toEqual([{ memory_id: m, score: 0.9 }])
  })
})

describe("decisions & why()", () => {
  test("why() reconstructs selection → inputs → memories → evidence → decision → outcomes from our tables only", () => {
    const s = openStore(dbPath)
    const goalId = s.createGoal({ project: "proj", title: "speed up CI" })
    const run1 = s.createRun({ goalId, strategy: "quick" })
    // run 1: failure that gets remembered
    const r1 = s.beginInvocation({ runId: run1.id, stepKey: "reflect", attempt: 0, capability: "reflect", capVersion: 1, input: {}, selectedBy: "template" })
    const lesson = s.addMemory({ project: "proj", kind: "failure", title: "parallel jest OOMs on CI", body: "...", confidence: 0.8, sourceInvocation: r1 })
    s.finishInvocation(r1, { status: "ok", output: { memories: [lesson] } })

    // run 2: deliberate → decision → execute that used the lesson
    const run2 = s.createRun({ goalId, strategy: "deliberate" })
    const alt = s.beginInvocation({ runId: run2.id, stepKey: "alternatives", attempt: 0, capability: "alternatives", capVersion: 1, input: {}, selectedBy: "template" })
    const o1 = s.addOption({ runId: run2.id, summary: "shard tests", invocationId: alt })
    const o2 = s.addOption({ runId: run2.id, summary: "more parallel workers", invocationId: alt })
    s.finishInvocation(alt, { status: "ok", output: { options: [o1, o2] } })
    const dec = s.beginInvocation({ runId: run2.id, stepKey: "decide", attempt: 0, capability: "decide", capVersion: 1, input: {}, selectedBy: "template" })
    const decisionId = s.addDecision({
      runId: run2.id, question: "how to speed CI", method: "tally", rationale: "workers OOM'd before", confidence: 0.7, reversible: true, invocationId: dec,
      options: [{ optionId: o1, verdict: "chosen" }, { optionId: o2, verdict: "rejected", reason: "see failure memory" }],
    })
    s.link({ src: { type: "memory", id: lesson }, rel: "supports", dst: { type: "decision", id: decisionId }, invocationId: dec })
    s.finishInvocation(dec, { status: "ok", output: { decisionId } })
    const exec = s.beginInvocation({ runId: run2.id, stepKey: "execute", attempt: 0, capability: "execute", capVersion: 1, input: { decisionId }, selectedBy: "decision", decisionId })
    s.recordMemoryUse(exec, lesson, 0.77)
    const ev = s.addEvidence({ invocationId: exec, kind: "diff", ref: "ci.yml", content: "+shard: 4", ok: true })
    s.finishInvocation(exec, { status: "ok", output: { evidence: [ev] } })
    const ver = s.beginInvocation({ runId: run2.id, stepKey: "verify", attempt: 0, capability: "verify", capVersion: 1, input: {}, selectedBy: "template" })
    s.finishInvocation(ver, { status: "ok", output: { pass: true } })

    const w = s.why(exec)!
    expect(w.invocation.capability).toBe("execute")
    expect(w.run.strategy).toBe("deliberate")
    expect(w.goal.title).toBe("speed up CI")
    expect(w.selectedBy).toBe("decision")
    expect(w.decision!.id).toBe(decisionId)
    expect(w.decision!.options.map((o) => [o.summary, o.verdict])).toEqual([["shard tests", "chosen"], ["more parallel workers", "rejected"]])
    expect(w.decision!.support.map((x) => x.id)).toEqual([lesson])
    expect(w.memoriesUsed.map((m) => [m.id, m.score, m.source_run])).toEqual([[lesson, 0.77, run1.id]])
    expect(w.evidence.map((e) => e.id)).toEqual([ev])
    expect(w.after.map((i) => i.capability)).toEqual(["verify"])
    expect(w.before.map((i) => i.capability)).toEqual(["alternatives", "decide"])
    s.close()
  })
})

test("db file is created where asked", () => {
  openStore(dbPath).close()
  expect(existsSync(dbPath)).toBe(true)
})
