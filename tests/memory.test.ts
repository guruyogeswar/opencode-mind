// memory.recall / memory.write against the SQLite/FTS provider, driven through invokeStep
// (the same path orchestration uses), plus provider-level scoring and atomicity checks.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { Database } from "bun:sqlite"
import { invokeStep, Registry } from "../src/capabilities/invoke.ts"
import { memoryCapabilities } from "../src/capabilities/memory.ts"
import { SqliteFtsMemory, toFtsQuery } from "../src/memory/sqlite-fts.ts"
import { migrate, MIGRATIONS } from "../src/store/migrations.ts"
import { openStore, type Store } from "../src/store/store.ts"
import type { MemoryProvider } from "../src/memory/types.ts"

let dir: string, store: Store, provider: SqliteFtsMemory, reg: Registry, runId: string, evidenceId: string
let n = 0

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mind-mem-"))
  store = openStore(join(dir, "mind.db"))
  provider = new SqliteFtsMemory(store)
  reg = new Registry().register(...memoryCapabilities(provider))
  runId = store.createRun({ goalId: store.createGoal({ project: "proj", title: "g" }), strategy: "t" }).id
  // an observation to cite
  const obs = store.beginInvocation({ runId, stepKey: "obs", attempt: 0, capability: "test.obs", capVersion: 1, input: {}, selectedBy: "t" })
  evidenceId = store.addEvidence({ invocationId: obs, kind: "cmd", ref: "bun test", content: "OOM", ok: false })
  store.finishInvocation(obs, { status: "ok", output: {} })
})
afterEach(() => (store.close(), rmSync(dir, { recursive: true, force: true })))

const cite = () => [{ type: "evidence" as const, id: evidenceId }]
const mem = (title: string, body = `${title} — details`, extra: Record<string, unknown> = {}) => ({
  kind: "failure", title, body, confidence: 0.7, derivedFrom: cite(), ...extra,
})
const step = (capability: string, input: unknown) =>
  invokeStep(store, reg, { runId, stepKey: `k${++n}`, attempt: 0, capability, input, selectedBy: "test" })
const write = async (...memories: unknown[]) => {
  const r = await step("memory.write", { project: "proj", memories })
  if (!r.ok) throw new Error(JSON.stringify(r.failure))
  return r as { invocationId: string; output: { provider: string; results: any[] } }
}
const recall = async (query: string, extra: Record<string, unknown> = {}) => {
  const r = await step("memory.recall", { query, project: "proj", ...extra })
  if (!r.ok) throw new Error(JSON.stringify(r.failure))
  return r as { invocationId: string; output: { provider: string; hits: any[] } }
}

describe("write", () => {
  test("successful write: row, provenance to the invocation, derived_from edge to the evidence, FTS indexed", async () => {
    const w = await write(mem("jest workers OOM on CI"))
    const [r] = w.output.results
    expect(r).toMatchObject({ action: "created", superseded: [], contested: [], neighbors: [] })
    const m = store.getMemory(r.id)!
    expect(m.source_invocation).toBe(w.invocationId)
    expect(store.getInvocation(w.invocationId)!.status).toBe("ok")
    const why = store.why(w.invocationId)!
    expect(why.memoriesProduced.map((x: any) => x.id)).toEqual([r.id])
    expect(why.edgesCreated).toContainEqual({ src_type: "memory", src_id: r.id, rel: "derived_from", dst_type: "evidence", dst_id: evidenceId, note: null })
    expect((await recall("OOM")).output.hits.map((h) => h.id)).toEqual([r.id])
  })

  test("identical memory is merged, not duplicated: confidence reinforced, second invocation recorded as support", async () => {
    const a = (await write(mem("use --maxWorkers=2", "x", { confidence: 0.5 }))).output.results[0]
    const w2 = await write(mem("Use  --maxWorkers=2 ", "X", { confidence: 0.9 })) // same after normalization
    expect(w2.output.results[0]).toMatchObject({ action: "merged", id: a.id })
    expect(store.db.query("SELECT count(*) n FROM memories").get()).toEqual({ n: 1 })
    expect(store.getMemory(a.id)!.confidence).toBe(0.9)
    expect(store.why(w2.invocationId)!.edgesCreated).toContainEqual(expect.objectContaining({ src_type: "invocation", src_id: w2.invocationId, rel: "supports", dst_id: a.id }))
  })

  test("neighbors flag similar memories the caller didn't mention (for later adjudication)", async () => {
    const a = (await write(mem("flaky tests from timing"))).output.results[0]
    const b = (await write(mem("flaky tests from shared database"))).output.results[0]
    expect(b.neighbors).toEqual([a.id])
    expect(store.getMemory(a.id)!.status).toBe("active") // flagged, not auto-contradicted
  })
})

describe("provenance", () => {
  test("rejected: no citation (contract), citing something that doesn't exist (precondition)", async () => {
    const none = await step("memory.write", { project: "proj", memories: [{ ...mem("x"), derivedFrom: [] }] })
    expect(!none.ok && none.failure.kind).toBe("invalid_input")
    const ghost = await step("memory.write", { project: "proj", memories: [{ ...mem("x"), derivedFrom: [{ type: "evidence", id: "nope" }] }] })
    expect(!ghost.ok && ghost.failure).toMatchObject({ kind: "precondition", detail: expect.stringContaining("does not exist") })
    expect(store.db.query("SELECT count(*) n FROM memories").get()).toEqual({ n: 0 })
  })

  test("a failure in the 2nd memory rolls back the 1st: a write is all-or-nothing", async () => {
    const r = await step("memory.write", { project: "proj", memories: [mem("good one"), { ...mem("bad"), supersedes: ["ghost"] }] })
    expect(!r.ok && r.failure.kind).toBe("precondition")
    expect(store.db.query("SELECT count(*) n FROM memories").get()).toEqual({ n: 0 })
    expect(store.db.query("SELECT count(*) n FROM edges").get()).toEqual({ n: 0 })
    expect(store.getInvocation(r.invocationId)!.status).toBe("failed")
  })

  test("commit outside the invocation's transaction is refused (Tx token)", async () => {
    const p = await provider.prepare({ project: "proj", sourceInvocation: "x", memories: [mem("x") as any] })
    let stale: any
    store.tx((tx) => (stale = tx))
    expect(() => provider.commit(stale, p)).toThrow(/inside the current Store.tx/)
    expect(() => store.tx(async () => {}) as any).toThrow(/synchronous/)
  })
})

describe("contradiction & supersession", () => {
  test("contradiction: both contested, recall still surfaces them but flagged and down-weighted", async () => {
    const a = (await write(mem("timeouts cause flaky tests"))).output.results[0]
    const b = (await write(mem("shared db causes flaky tests", undefined, { contradicts: [a.id] }))).output.results[0]
    expect(b.contested).toEqual([a.id])
    expect(store.getMemory(a.id)!.status).toBe("contested")
    expect(store.getMemory(b.id)!.status).toBe("contested")
    const hits = (await recall("flaky tests")).output.hits
    expect(hits.map((h) => h.status)).toEqual(["contested", "contested"])
    expect(hits.every((h) => h.why.statusFactor === 0.5)).toBe(true)
    expect((await recall("flaky tests", { includeContested: false })).output.hits).toEqual([])
  })

  test("supersession: old version hidden, a query matching only the old wording returns the current version", async () => {
    const v1 = (await write(mem("use REST for the sync API", "REST endpoints"))).output.results[0]
    const v2 = (await write(mem("use gRPC for the sync API", "gRPC with deadlines", { supersedes: [v1.id] }))).output.results[0]
    expect(v2.superseded).toEqual([v1.id])
    expect(store.getMemory(v1.id)!.status).toBe("superseded")
    const hits = (await recall("REST endpoints")).output.hits
    expect(hits.map((h) => [h.id, h.why.via])).toEqual([[v2.id, v1.id]])
  })

  test("supersession cycle (a merged duplicate superseding itself) fails and rolls back the whole write", async () => {
    const b = (await write(mem("cache the build", "use turbo cache"))).output.results[0]
    const r = await step("memory.write", { project: "proj", memories: [mem("unrelated new fact"), { ...mem("cache the build", "use turbo cache"), supersedes: [b.id] }] })
    expect(!r.ok && r.failure).toMatchObject({ kind: "precondition", detail: expect.stringContaining("cycle") })
    expect(store.getMemory(b.id)!.status).toBe("active")
    expect(store.db.query("SELECT count(*) n FROM memories").get()).toEqual({ n: 1 }) // "unrelated new fact" rolled back too
  })
})

describe("recall", () => {
  test("records memory use atomically with completion, and the trace shows what was shown", async () => {
    const m = (await write(mem("pin node to 22 in CI"))).output.results[0]
    const r = await recall("node CI")
    expect(store.memoriesUsedBy(r.invocationId)).toEqual([{ memory_id: m.id, score: r.output.hits[0].score }])
    expect(store.getMemory(m.id)!.use_count).toBe(1)
    expect(store.getInvocation(r.invocationId)!.output).toMatchObject({ provider: "sqlite-fts", hits: [{ id: m.id, body: expect.any(String) }] })
  })

  test("scoring: relevance × recency × confidence × kind weight; deterministic order", async () => {
    const strong = (await write(mem("deploy needs migration first", "always run db migration before deploy", { confidence: 0.9 }))).output.results[0]
    const weak = (await write(mem("deploy checklist", "migration maybe", { confidence: 0.3 }))).output.results[0]
    const hits = (await recall("deploy migration")).output.hits
    expect(hits.map((h) => h.id)).toEqual([strong.id, weak.id])
    for (const h of hits) expect(h.score).toBeCloseTo((h.why.relevance as number) * (h.why.recency as number) * h.confidence * 1 * 1, 10)

    // recency: 30-day half-life with a 0.25 floor
    const later = await provider.recall({ query: "deploy migration", project: "proj", now: Date.now() + 30 * 86_400_000 })
    expect(later[0]!.why.recency).toBeCloseTo(0.625, 2)
    const ancient = await provider.recall({ query: "deploy migration", project: "proj", now: Date.now() + 3650 * 86_400_000 })
    expect(ancient[0]!.why.recency).toBeCloseTo(0.25, 2)

    // kind weights and kind filters
    const boosted = await provider.recall({ query: "deploy migration", project: "proj", kindWeights: { failure: 2 } })
    expect(boosted[0]!.why.kindWeight).toBe(2)
    expect(await provider.recall({ query: "deploy", project: "proj", kinds: ["preference"] })).toEqual([])
  })

  test("project scoping: other projects invisible, global (null project) memories visible everywhere", async () => {
    await step("memory.write", { project: "other", memories: [mem("secret other-project fact")] })
    const g = (await write(mem("user prefers terse commit messages", undefined, { project: null, kind: "preference" }))).output.results[0]
    expect((await recall("secret fact")).output.hits).toEqual([])
    expect((await recall("commit messages")).output.hits.map((h) => h.id)).toEqual([g.id])
  })

  test("free text with FTS syntax characters can't break the query", async () => {
    // quoted terms OR-ed; 1-char tokens dropped; syntax chars and duplicates gone
    expect(toFtsQuery(`what's "NEAR" (a OR b) -c:d* near`)).toBe(`"what" OR "near" OR "or"`)
    expect(toFtsQuery("? ! .")).toBeNull()
    expect((await recall(`AND OR NOT "unbalanced`)).output.hits).toEqual([]) // no FTS syntax error
  })
})

test("migration v1→v2 backfills content_hash so dedupe works on memories written before it existed", () => {
  const p = join(dir, "old.db")
  const db = new Database(p)
  db.exec("PRAGMA foreign_keys = ON")
  migrate(db, MIGRATIONS.slice(0, 1))
  db.exec(`INSERT INTO goals VALUES ('g','p','t','open',0,0);
    INSERT INTO runs(id, goal_id, strategy, status, agenda_json, lg_thread_id, started_at) VALUES ('r','g','s','done','[]','run:r',0);
    INSERT INTO invocations(id, run_id, seq, step_key, attempt, capability, cap_version, status, input_json, selected_by, started_at) VALUES ('i','r',1,'k',0,'c',1,'ok','{}','t',0);
    INSERT INTO memories(id, project, kind, title, body, confidence, status, source_invocation, created_at, updated_at) VALUES ('m','p','fact','Old Fact','body',0.5,'active','i',0,0);`)
  db.close()
  const s = openStore(p)
  expect((s.db.query("PRAGMA user_version").get() as any).user_version).toBe(MIGRATIONS.at(-1)!.version)
  expect(s.findDuplicate({ project: "p", kind: "fact", title: "old fact", body: "BODY" })!.id).toBe("m")
  s.close()
})

test("capabilities depend on the provider contract only (a stub provider satisfies them)", async () => {
  const calls: string[] = []
  const stub: MemoryProvider<string> = {
    name: "stub",
    recall: async () => (calls.push("recall"), []),
    prepare: async () => (calls.push("prepare"), "p"),
    commit: (tx, p) => (store.assertTx(tx), calls.push(`commit:${p}`), []),
  }
  const r2 = new Registry().register(...memoryCapabilities(stub))
  const go = (capability: string, input: unknown) => invokeStep(store, r2, { runId, stepKey: `s${++n}`, attempt: 0, capability, input, selectedBy: "t" })
  expect(await go("memory.recall", { query: "x" })).toMatchObject({ ok: true, output: { provider: "stub", hits: [] } })
  expect(await go("memory.write", { project: "p", memories: [mem("x")] })).toMatchObject({ ok: true, output: { provider: "stub", results: [] } })
  expect(calls).toEqual(["recall", "prepare", "commit:p"])
})
