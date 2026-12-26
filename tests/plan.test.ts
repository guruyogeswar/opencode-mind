// The plan as data: steps are accepted only with checks that fail now, close only when code sees them
// pass (and the audit holds nothing serious), and only the user can drop one.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { planAddAgenda, planCheckAgenda, planDropAgenda } from "../src/agendas.ts"
import { auditCapabilities } from "../src/capabilities/audit.ts"
import { evidenceNote } from "../src/capabilities/evidence.ts"
import { invokeStep, Registry } from "../src/capabilities/invoke.ts"
import { planCapabilities, renderPlan } from "../src/capabilities/plan.ts"
import { openStore, type Store } from "../src/store/store.ts"

setDefaultTimeout(30_000) // each check spawns a real command (~2s here)
let dir: string, ws: string, store: Store, runId: string
let n = 0
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mind-plan-"))
  ws = join(dir, "ws")
  mkdirSync(join(ws, "src"), { recursive: true })
  writeFileSync(join(ws, "src/calc.py"), "def add(a, b):\n    return a - b\n")
  writeFileSync(join(ws, "test_calc.py"), "from src.calc import add\nassert add(2, 3) == 5\n")
  store = openStore(join(dir, "mind.db"))
  runId = store.createRun({ goalId: store.createGoal({ project: ws, title: "g" }), strategy: "t" }).id
})
afterEach(() => (store.close(), rmSync(dir, { recursive: true, force: true })))

async function run(steps: { key: string; cap: string; input?: any }[]) {
  const reg = new Registry().register(evidenceNote, ...planCapabilities(store), ...auditCapabilities(store))
  const outs: Record<string, any> = {}
  for (const s of steps) {
    const input = JSON.parse(JSON.stringify(s.input), (_k, v) => (v && typeof v === "object" && "$from" in v ? outs[v.$from][v.path] : v))
    const r = await invokeStep(store, reg, { runId, stepKey: `${s.key}${++n}`, attempt: 0, capability: s.cap, input, selectedBy: "test" })
    if (!r.ok) return r as any
    outs[s.key] = r.output
  }
  return { ok: true, output: outs[steps.at(-1)!.key] } as any
}

const tests = { type: "command", name: "calc tests pass", argv: ["python3", "test_calc.py"] }
const docs = { type: "file", name: "usage documented", path: "README.md", contains: "add\\(" }

describe("planning", () => {
  test("a step needs checks that fail now; one that already passes is refused", async () => {
    const r = await run(planAddAgenda(ws, [
      { title: "Fix add()", acceptance: [tests] },
      { title: "Document usage", acceptance: [docs] },
      { title: "Keep the source file", acceptance: [{ type: "file", name: "calc exists", path: "src/calc.py" }] }, // already true
    ]))
    expect(r.output.added.map((s: any) => s.title)).toEqual(["Fix add()", "Document usage"])
    expect(r.output.refused[0]).toMatchObject({ title: "Keep the source file", reason: expect.stringContaining("already pass") })
    expect(store.steps(ws).map((s) => [s.title, s.status])).toEqual([["Fix add()", "active"], ["Document usage", "todo"]])
    expect(store.steps(ws)[0]!.red_evidence).toHaveLength(1) // the failing run is kept as evidence
  })

  test("only the current step is pinned, with how it will be judged", async () => {
    await run(planAddAgenda(ws, [{ title: "Fix add()", acceptance: [tests] }, { title: "Document usage", acceptance: [docs] }]))
    const block = renderPlan(store.steps(ws))!
    expect(block).toContain("CURRENT STEP")
    expect(block).toContain("Fix add()")
    expect(block).toContain("- calc tests pass")
    expect(block).toContain("Next: Document usage")
    expect(block).toContain("you cannot mark it done yourself")
  })
})

describe("closing steps: evidence, not claims", () => {
  test("not done until the checks pass; then the next step becomes current", async () => {
    await run(planAddAgenda(ws, [{ title: "Fix add()", acceptance: [tests] }, { title: "Document usage", acceptance: [docs] }]))
    expect((await run(planCheckAgenda(ws))).output).toMatchObject({ status: "not_yet", reasons: [expect.stringContaining("calc tests pass")] })
    writeFileSync(join(ws, "src/calc.py"), "def add(a, b):\n    return a + b\n")
    const r = await run(planCheckAgenda(ws))
    expect(r.output).toMatchObject({ status: "done", step: { title: "Fix add()" }, next: { title: "Document usage" } })
    expect(store.steps(ws, ["done"])[0]!.green_evidence).toHaveLength(1)
  })

  test("passing checks don't count while a HIGH audit finding is open (e.g. the test was gutted)", async () => {
    await run(planAddAgenda(ws, [{ title: "Fix add()", acceptance: [tests] }]))
    writeFileSync(join(ws, "test_calc.py"), "assert True\n") // 'passes' now
    const inv = store.beginInvocation({ runId, stepKey: "seed", attempt: 0, capability: "x", capVersion: 1, input: {}, selectedBy: "t" })
    const ev = store.addEvidence({ invocationId: inv, kind: "diff", content: "{}" })
    store.addFinding({ project: ws, detector: "test_weakened", severity: "high", file: "test_calc.py", line: "assert True", why: "trivially true assertion added", fix: "remove", evidenceId: ev, sourceInvocation: inv })
    store.finishInvocation(inv, { status: "ok", output: {} })
    expect((await run(planCheckAgenda(ws))).output).toMatchObject({ status: "blocked", reasons: [expect.stringContaining("test_weakened")] })
    expect(store.steps(ws, ["active"])).toHaveLength(1)
  })
})

describe("scope belongs to the user", () => {
  test("a drop is recorded with the approval as evidence; the step leaves the plan", async () => {
    await run(planAddAgenda(ws, [{ title: "Fix add()", acceptance: [tests] }, { title: "Document usage", acceptance: [docs] }]))
    const docStep = store.steps(ws).find((s) => s.title === "Document usage")!
    expect((await run(planDropAgenda(ws, docStep.id, "we have a wiki", { sessionId: "s", title: docStep.title }))).ok).toBe(true)
    expect(store.getStep(ws, docStep.id)).toMatchObject({ status: "dropped", close_reason: "we have a wiki" })
  })
  test("the model can't claim consent itself: plan.drop takes only the caller's permission record", async () => {
    await run(planAddAgenda(ws, [{ title: "Fix add()", acceptance: [tests] }]))
    const st = store.steps(ws)[0]!
    const r = await run([{ key: "drop", cap: "plan.drop", input: { project: ws, stepId: st.id, reason: "user said ok", consent: { via: "chat", evidenceId: "x" } } }])
    expect(r.failure?.kind).toBe("invalid_input")
  })
})
