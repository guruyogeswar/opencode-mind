// mind_remember / mind_recall / mind_why through the real plugin in real OpenCode processes.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { openStore } from "../../src/store/store.ts"
import { makeProject, OPENCODE } from "./harness.ts"

let dir: string
let h: ReturnType<typeof makeProject>
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "mind-e2e-rem-"))
  h = makeProject(dir)
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

test.skipIf(!OPENCODE)("remember in one OpenCode process, recall + trace in another", async () => {
  // process 1: remember (twice: the second identical statement must merge, not duplicate)
  const statement = "This project deploys with `make ship`; never run npm publish directly."
  await h.run([
    { tool: "mind_remember", args: { statement, kind: "preference", title: "deploy with make ship" } },
    { tool: "mind_remember", args: { statement, kind: "preference", title: "deploy with make ship" } },
  ])
  const [loaded, first, second] = h.reports()
  // capture before asserting: Bun 1.3.14's toMatchObject replaces values matched by expect.any() with the matcher
  const { memoryId, evidenceId } = first.result
  expect(loaded.tools).toEqual(expect.arrayContaining(["mind_remember", "mind_recall", "mind_why"]))
  expect(first.result).toMatchObject({ ok: true, action: "created" })
  expect([typeof memoryId, typeof evidenceId]).toEqual(["string", "string"])
  expect(second.result).toMatchObject({ ok: true, action: "merged", memoryId })

  // process 2: recall finds it; why traces memory → evidence → the session/message it came from
  await h.run([
    { tool: "mind_recall", args: { query: "how do we deploy" } },
    { tool: "mind_why", args: { id: memoryId } },
    { tool: "mind_why", args: { id: evidenceId } },
  ])
  const later = h.reports().slice(3)
  expect(later.filter((r) => r.error)).toEqual([])
  const [, recall, whyMem, whyEv] = later
  expect(recall.result.memories.map((m: any) => m.id)).toEqual([memoryId])

  const w = whyMem.result
  expect(w.type).toBe("memory")
  expect(w.memory.project).toBe(h.project) // scoped to the project OpenCode ran in
  expect(w.memory).toMatchObject({ kind: "preference", title: "deploy with make ship", body: statement, confidence: 0.8, status: "active" })
  expect(w.createdBy).toMatchObject({ capability: "memory.write", strategy: "remember" })
  // both statements are evidence for the one memory (the second remember merged into it)
  expect(w.derivedFrom.map((d: any) => d.id).sort()).toEqual([evidenceId, second.result.evidenceId].sort())
  for (const d of w.derivedFrom) {
    expect(d.evidence.ref).toBe("opencode:session/ses_e2e/message/msg_e2e")
    expect(JSON.parse(d.evidence.content)).toMatchObject({ text: statement, source: { origin: "user", sessionId: "ses_e2e" } })
  }
  expect(w.supportedBy).toHaveLength(1) // the second, merged remember
  expect(w.usedBy.map((u: any) => u.capability)).toEqual(["memory.recall"])

  expect(whyEv.result).toMatchObject({ type: "evidence", citedBy: [{ type: "memory", id: memoryId, rel: "derived_from" }] })
  expect(whyEv.result.recordedBy.invocation.capability).toBe("evidence.note")

  // the runs are in the trace like any other: remember = evidence.note → memory.write
  const s = openStore(join(h.dataDir, "mind.db"))
  const runs = s.listRuns()
  expect(runs.map((r) => [r.strategy, r.status])).toEqual([["remember", "done"], ["remember", "done"], ["recall", "done"]])
  expect(s.listInvocations(runs[0]!.id).map((i) => i.capability)).toEqual(["evidence.note", "memory.write"])
  s.close()
}, 120_000)

test.skipIf(!OPENCODE)("invalid remember fails cleanly and writes no memory", async () => {
  await h.run([{ tool: "mind_remember", args: { statement: "x", cite: ["no-such-evidence"] } }])
  const r = h.reports().at(-1)
  expect(r.result).toMatchObject({ ok: false, status: "failed", failure: { kind: "precondition" } })
  const s = openStore(join(h.dataDir, "mind.db"))
  expect((s.db.query("SELECT count(*) n FROM memories WHERE title = 'x'").get() as any).n).toBe(0)
  s.close()
}, 60_000)
