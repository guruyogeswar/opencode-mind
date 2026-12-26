// Memory under crash/replay across real processes, cross-run recall, and backend-agnostic orchestration.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { openStore } from "../src/store/store.ts"
import type { Step } from "../src/orchestration/interpreter.ts"
import { runWorker } from "./fixtures/worker.ts"

let dir: string
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "mind-memx-"))))
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const fromObs = [{ type: "evidence", id: { $from: "obs", path: "evidenceId" } }]
const WRITE_AGENDA: Step[] = [
  { key: "obs", cap: "test.echo", input: { text: "jest with 8 workers OOMs on the 4GB CI runner" } },
  {
    key: "remember", cap: "memory.write",
    input: {
      project: "proj",
      memories: [
        { kind: "failure", title: "parallel jest OOMs on CI", body: "8 workers exhausted the 4GB runner", confidence: 0.8, derivedFrom: fromObs },
        { kind: "strategy", title: "cap jest workers on CI", body: "use --maxWorkers=2 on CI runners", confidence: 0.7, derivedFrom: fromObs },
      ],
    },
  },
]
const RECALL_AGENDA: Step[] = [{ key: "recall", cap: "memory.recall", input: { query: "why does jest fail on CI", project: "proj" } }]

const counts = () => {
  const s = openStore(join(dir, "mind.db"))
  const n = (t: string) => (s.db.query(`SELECT count(*) n FROM ${t}`).get() as { n: number }).n
  const r = { memories: n("memories"), edges: n("edges"), memoryUse: n("invocation_memories") }
  s.close()
  return r
}
const writeRows = (runId: string) => {
  const s = openStore(join(dir, "mind.db"))
  const rows = s.listInvocations(runId).filter((i) => i.step_key === "remember").map((i) => [i.status, i.selected_by])
  s.close()
  return rows
}

describe("crash during memory.write", () => {
  for (const at of ["mid-write", "after-write"] as const) {
    test(`killed ${at === "mid-write" ? "during the write (1st of 2 rows inserted)" : "after the memory rows, before invocation completion"}: nothing persists; replay writes exactly once`, async () => {
      const { proc, json } = await runWorker(dir, "start", { agenda: WRITE_AGENDA, memoryCrash: at }, "HANGING")
      const runId = json[0].runId
      proc.kill(9)
      await proc.exited

      expect(counts()).toEqual({ memories: 0, edges: 0, memoryUse: 0 }) // the transaction never committed
      expect(writeRows(runId)).toEqual([["running", "template"]]) // invocation began, never finished

      const r = await runWorker(dir, "resume", { runId })
      expect(r.json.at(-1).status).toBe("done")
      expect(counts()).toEqual({ memories: 2, edges: 2, memoryUse: 0 }) // 2 memories × 1 derived_from edge each
      expect(writeRows(runId)).toEqual([["interrupted", "template"], ["ok", "replay"]])
    })
  }

  test("killed after the write committed but before LangGraph checkpointed: resume returns the recorded result, no duplicates", async () => {
    const { proc, json } = await runWorker(dir, "start", { agenda: WRITE_AGENDA, dieAfter: "remember" }, "DYING")
    await proc.exited
    const runId = json[0].runId
    expect(counts().memories).toBe(2)

    const r = await runWorker(dir, "resume", { runId })
    expect(r.json.at(-1).status).toBe("done")
    expect(r.steps.map((s: any) => [s.stepKey, s.replayed])).toEqual([["remember", true]]) // answered by the Store
    expect(counts()).toEqual({ memories: 2, edges: 2, memoryUse: 0 })
    expect(writeRows(runId)).toEqual([["ok", "template"]])
  })

  test("the same lesson written again by a later run merges instead of duplicating", async () => {
    await runWorker(dir, "start", { agenda: WRITE_AGENDA })
    const again = await runWorker(dir, "start", { agenda: WRITE_AGENDA })
    const s = openStore(join(dir, "mind.db"))
    const out = s.listInvocations(again.json.at(-1).id).find((i) => i.step_key === "remember")!.output as any
    expect(out.results.map((r: any) => r.action)).toEqual(["merged", "merged"])
    expect((s.db.query("SELECT count(*) n FROM memories").get() as any).n).toBe(2)
    s.close()
  })
})

describe("cross-run, cross-process recall", () => {
  test("run 1 (process A) writes a lesson; run 2 (process B) recalls it, and the trace links run 2's step back to run 1", async () => {
    const run1 = (await runWorker(dir, "start", { agenda: WRITE_AGENDA, goal: "make CI green" })).json.at(-1)
    expect(run1.status).toBe("done")

    const run2 = (await runWorker(dir, "start", { agenda: RECALL_AGENDA, goal: "speed up CI" })).json.at(-1)
    expect(run2.status).toBe("done")

    const s = openStore(join(dir, "mind.db"))
    const recallInv = s.listInvocations(run2.id)[0]!
    const hits = (recallInv.output as any).hits
    expect(hits.map((h: any) => h.title).sort()).toEqual(["cap jest workers on CI", "parallel jest OOMs on CI"])

    const why = s.why(recallInv.id)!
    expect(why.memoriesUsed.map((m) => m.source_run)).toEqual([run1.id, run1.id])
    expect(why.memoriesUsed.map((m) => m.source_capability)).toEqual(["memory.write", "memory.write"])
    // and from the memory back to the observation it was derived from
    const writeInv = s.listInvocations(run1.id).find((i) => i.step_key === "remember")!
    const obsInv = s.listInvocations(run1.id).find((i) => i.step_key === "obs")!
    expect(s.why(writeInv.id)!.edgesCreated.map((e: any) => [e.rel, e.dst_type, e.dst_id])).toEqual([
      ["derived_from", "evidence", s.evidenceFor(obsInv.id)[0]!.id], ["derived_from", "evidence", s.evidenceFor(obsInv.id)[0]!.id],
    ])
    s.close()
  })
})

describe("orchestration is backend-agnostic", () => {
  test("identical agendas, interpreter and runtime work over two different memory providers", async () => {
    const results: Record<string, any> = {}
    for (const provider of ["fts", "scan"]) {
      const sub = join(dir, provider)
      await runWorker(sub, "start", { agenda: WRITE_AGENDA, provider })
      const run2 = (await runWorker(sub, "start", { agenda: RECALL_AGENDA, provider })).json.at(-1)
      const s = openStore(join(sub, "mind.db"))
      const inv = s.listInvocations(run2.id)[0]!
      results[provider] = { status: run2.status, output: inv.output, used: s.memoriesUsedBy(inv.id).length }
      s.close()
    }
    expect(results.fts.output.provider).toBe("sqlite-fts")
    expect(results.scan.output.provider).toBe("scan")
    for (const r of Object.values(results)) {
      expect(r.status).toBe("done")
      expect(r.output.hits.map((h: any) => h.title)).toContain("parallel jest OOMs on CI")
      expect(r.used).toBe(r.output.hits.length) // provenance recorded the same way regardless of backend
    }
    // backends differ in how they score; orchestration didn't need to know
    expect(Object.keys(results.fts.output.hits[0].why)).toContain("bm25")
    expect(Object.keys(results.scan.output.hits[0].why)).toEqual(["matchedWords"])
  })
})
