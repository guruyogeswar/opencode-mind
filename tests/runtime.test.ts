import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { openStore, type Store } from "../src/store/store.ts"
import { openCheckpointer, type BunSqliteSaver } from "../src/orchestration/checkpointer.ts"
import { createRuntime } from "../src/orchestration/runtime.ts"
import type { Step } from "../src/orchestration/interpreter.ts"
import { invokeStep } from "../src/capabilities/invoke.ts"
import { testRegistry } from "./fixtures/caps.ts"
import { runWorker } from "./fixtures/worker.ts"

let dir: string
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "mind-rt-"))))
afterEach(() => rmSync(dir, { recursive: true, force: true }))
const execLog = () => (existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8").trim().split("\n") : [])

const AGENDA: Step[] = [
  { key: "s1", cap: "test.echo", input: { text: "one" } },
  { key: "s2", cap: "test.upper", input: { text: { $from: "s1", path: "text" } } },
  { key: "s3", cap: "test.echo", input: { text: "three" } },
]

describe("in-process", () => {
  let store: Store, saver: BunSqliteSaver
  beforeEach(() => {
    store = openStore(join(dir, "mind.db"))
    saver = openCheckpointer(join(dir, "mind.lg.db"))
  })
  afterEach(() => (store.close(), saver.close()))
  const rt = () => createRuntime({ store, checkpointer: saver, registry: testRegistry(join(dir, "log")) })
  const goal = () => store.createGoal({ project: "p", title: "g" })

  test("agenda runs in order, outputs wire into later inputs, trace + evidence land in our db", async () => {
    const run = await rt().start({ goalId: goal(), strategy: "test", agenda: AGENDA })
    expect(run.status).toBe("done")
    expect(run.agenda).toEqual(AGENDA)
    const inv = store.listInvocations(run.id)
    expect(inv.map((i) => [i.step_key, i.capability, i.status, i.selected_by])).toEqual([
      ["s1", "test.echo", "ok", "template"], ["s2", "test.upper", "ok", "template"], ["s3", "test.echo", "ok", "template"],
    ])
    expect(inv[1]!.input).toEqual({ text: "one" })
    expect(inv[1]!.output).toEqual({ text: "ONE" })
    expect(store.evidenceFor(inv[0]!.id)[0]!.content).toBe("echo one")
  })

  test("LangGraph state never carries capability outputs, only ids and control data", async () => {
    const run = await rt().start({ goalId: goal(), strategy: "test", agenda: AGENDA })
    const outputs = store.listInvocations(run.id).map((i) => JSON.stringify(i.output))
    for await (const t of saver.list({ configurable: { thread_id: run.lg_thread_id } })) {
      const { agenda, current, ...rest } = t.checkpoint.channel_values as any // agenda/current = submitted control data
      const blob = JSON.stringify(rest) + JSON.stringify((t.pendingWrites ?? []).filter(([, ch]) => ch !== "agenda" && ch !== "current"))
      for (const o of outputs) expect(blob).not.toContain(o)
      expect(blob).not.toContain("ONE") // s2's output value
    }
  })

  test("a capability failure ends the run, is recorded with its evidence, later steps never run", async () => {
    const run = await rt().start({
      goalId: goal(), strategy: "test",
      agenda: [{ key: "a", cap: "test.fail", input: { why: "tests red" } }, { key: "b", cap: "test.echo", input: { text: "x" } }],
    })
    expect(run.status).toBe("failed")
    const [a, ...rest] = store.listInvocations(run.id)
    expect(rest).toEqual([])
    expect(a!.failure).toMatchObject({ kind: "check_failed", detail: "tests red" })
    expect(store.evidenceFor(a!.id).map((e) => e.ok)).toEqual([0])
  })

  test("contract violations are typed failures, not crashes", async () => {
    const reg = testRegistry(join(dir, "log"))
    const goalId = goal()
    const { id: runId } = store.createRun({ goalId, strategy: "t" })
    const bad = await invokeStep(store, reg, { runId, stepKey: "x", attempt: 0, capability: "test.echo", input: { text: 5 }, selectedBy: "t" })
    expect(bad.ok === false && bad.failure.kind).toBe("invalid_input")
    const liar = await invokeStep(store, reg, { runId, stepKey: "y", attempt: 0, capability: "test.liar", input: {}, selectedBy: "t" })
    expect(liar.ok === false && liar.failure.kind).toBe("invalid_output")
  })

  test("invokeStep is idempotent: a completed step is returned from the Store, not re-executed", async () => {
    const reg = testRegistry(join(dir, "log"))
    const { id: runId } = store.createRun({ goalId: goal(), strategy: "t" })
    const s = { runId, stepKey: "k", attempt: 0, capability: "test.echo", input: { text: "hi" }, selectedBy: "t" }
    const first = await invokeStep(store, reg, s)
    const second = await invokeStep(store, reg, s)
    expect(second).toEqual({ ...first, replayed: true })
    expect(execLog()).toEqual(["exec:test.echo:hi"])
  })
})

describe("crash / resume across processes", () => {
  test("SIGKILL while s3 executes → new process: s1/s2 not re-run, s3 re-run, run completes", async () => {
    const { proc, json } = await runWorker(dir, "start", { agenda: AGENDA, hangOn: "three" }, "HANGING")
    const runId = json[0].runId
    proc.kill(9)
    await proc.exited
    expect(execLog()).toEqual(["exec:test.echo:one", "exec:test.upper:one", "exec:test.echo:three"])

    // between processes: our DB alone says exactly where the run is
    const s = openStore(join(dir, "mind.db"))
    expect(s.getRun(runId)!.status).toBe("running") // owner is dead but nobody has noticed yet
    expect(s.listInvocations(runId).map((i) => [i.step_key, i.status])).toEqual([["s1", "ok"], ["s2", "ok"], ["s3", "running"]])
    s.close()

    const r = await runWorker(dir, "resume", { runId })
    const final = r.json.at(-1)
    expect(final.orphans).toEqual([runId])
    expect(final.status).toBe("done")
    expect(execLog().slice(3)).toEqual(["exec:test.echo:three"]) // only s3 re-executed

    const s2 = openStore(join(dir, "mind.db"))
    expect(s2.listInvocations(runId).map((i) => [i.step_key, i.status, i.selected_by])).toEqual([
      ["s1", "ok", "template"], ["s2", "ok", "template"], ["s3", "interrupted", "template"], ["s3", "ok", "replay"],
    ])
    s2.close()
  })

  test("die after our commit but before the LangGraph checkpoint → resume uses the Store's result, no re-execution", async () => {
    const { proc, json } = await runWorker(dir, "start", { agenda: AGENDA, dieAfter: "s2" }, "DYING")
    await proc.exited
    const runId = json[0].runId
    expect(execLog()).toEqual(["exec:test.echo:one", "exec:test.upper:one"])

    const r = await runWorker(dir, "resume", { runId })
    expect(r.json.at(-1).status).toBe("done")
    expect(execLog().slice(2)).toEqual(["exec:test.echo:three"]) // s2 memoized from the Store, not re-run
    // and it was the Store that answered: LangGraph re-entered s2, invokeStep returned the recorded result
    expect(r.steps.map((j) => [j.stepKey, j.replayed])).toEqual([["s2", true], ["s3", false]])
    const s = openStore(join(dir, "mind.db"))
    expect(s.listInvocations(runId).map((i) => [i.step_key, i.status])).toEqual([["s1", "ok"], ["s2", "ok"], ["s3", "ok"]])
    s.close()
  })

  test("a capability with workspace effects is NOT blindly replayed after a crash", async () => {
    const agenda: Step[] = [{ key: "w", cap: "test.workspace", input: { text: "edit" } }, { key: "z", cap: "test.echo", input: { text: "after" } }]
    const { proc, json } = await runWorker(dir, "start", { agenda, hangOn: "edit" }, "HANGING")
    const runId = json[0].runId
    proc.kill(9)
    await proc.exited

    const blocked = await runWorker(dir, "resume", { runId })
    expect(blocked.json.at(-1).status).toBe("paused")
    expect(blocked.json.at(-1).status_reason).toMatch(/^unsafe_replay/)
    expect(execLog()).toEqual(["exec:test.workspace:edit"]) // not re-run

    const allowed = await runWorker(dir, "resume", { runId, allowUnsafeReplay: true })
    expect(allowed.json.at(-1).status).toBe("done")
    expect(execLog().slice(1)).toEqual(["exec:test.workspace:edit", "exec:test.echo:after"])
  })

  test("deleting all LangGraph checkpoints loses no history: trace, evidence, agenda are all in our db", async () => {
    const r = await runWorker(dir, "start", { agenda: AGENDA })
    const runId = r.json.at(-1).id
    rmSync(join(dir, "mind.lg.db"), { force: true })
    rmSync(join(dir, "mind.lg.db-wal"), { force: true })
    rmSync(join(dir, "mind.lg.db-shm"), { force: true })
    const s = openStore(join(dir, "mind.db"))
    const run = s.getRun(runId)!
    expect(run.status).toBe("done")
    expect(run.agenda).toEqual(AGENDA)
    const inv = s.listInvocations(runId)
    expect(inv.map((i) => i.output)).toEqual([
      { text: "one", evidenceId: expect.any(String) }, { text: "ONE" }, { text: "three", evidenceId: expect.any(String) },
    ])
    expect(s.why(inv[1]!.id)!.before.map((b) => b.capability)).toEqual(["test.echo"])
    s.close()
  })
})
