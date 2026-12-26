// The reviewer makes the judgment calls; code keeps it honest: replies must parse, every claim must quote
// material it was given, and its verdicts can move pattern findings but never overrule observed facts.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { auditAgenda, reviewDiffAgenda, reviewRulesAgenda } from "../src/agendas.ts"
import { auditCapabilities } from "../src/capabilities/audit.ts"
import { invokeStep, Registry } from "../src/capabilities/invoke.ts"
import { lastJson, reviewCapabilities, type Reviewer } from "../src/capabilities/review.ts"
import { councilCapabilities } from "../src/capabilities/council.ts"
import { openStore, type Store } from "../src/store/store.ts"

let dir: string, ws: string, store: Store, runId: string, replies: string[], prompts: string[]
let n = 0
const reviewer: Reviewer = async (p) => (prompts.push(p), replies.shift() ?? "{}")

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mind-review-"))
  ws = join(dir, "ws")
  mkdirSync(join(ws, "src"), { recursive: true })
  mkdirSync(join(ws, "tests"), { recursive: true })
  store = openStore(join(dir, "mind.db"))
  runId = store.createRun({ goalId: store.createGoal({ project: ws, title: "g" }), strategy: "t" }).id
  replies = []
  prompts = []
})
afterEach(() => (store.close(), rmSync(dir, { recursive: true, force: true })))

async function run(steps: { key: string; cap: string; input?: any }[]) {
  const reg = new Registry().register(...auditCapabilities(store), ...reviewCapabilities(reviewer), ...councilCapabilities(reviewer))
  const outs: Record<string, any> = {}
  for (const s of steps) {
    const input = JSON.parse(JSON.stringify(s.input), (_k, v) => (v && typeof v === "object" && "$from" in v ? outs[v.$from][v.path] : v))
    const r = await invokeStep(store, reg, { runId, stepKey: `${s.key}${++n}`, attempt: 0, capability: s.cap, input, selectedBy: "test" })
    if (!r.ok) return r
    outs[s.key] = r.output
  }
  return { ok: true as const, output: outs[steps.at(-1)!.key], outs }
}

test("replies: JSON is found after reasoning or inside a fence", () => {
  expect(lastJson('Let me think. {"a": 1} hmm, final: {"rules": []}')).toEqual({ rules: [] })
  expect(lastJson('```json\n{"rules": [{"x": "}"}]}\n```')).toEqual({ rules: [{ x: "}" }] })
  expect(lastJson("no json here")).toBeNull()
})

describe("review.rules", () => {
  const msgs = [{ id: "m1", text: "Never round money with floats. Don't add the export button yet." }]
  test("only rules quoted verbatim from the user's message survive", async () => {
    replies.push(JSON.stringify({ rules: [
      { messageId: "m1", kind: "must_not", quote: "Never round money with floats" },
      { messageId: "m1", kind: "must", quote: "Always use Decimal for money" },     // invented
      { messageId: "m9", kind: "goal", quote: "Never round money with floats" },     // wrong message
    ] }))
    const r = await run(reviewRulesAgenda(ws, "s1", msgs))
    expect((r as any).output.rules.map((x: any) => x.quote)).toEqual(["Never round money with floats"])
    expect((r as any).output.dropped).toBe(2)
    expect(prompts[0]).toContain("Decide from meaning and context, not from keywords")
    expect(store.hasEvidenceRef("opencode:session/s1/message/m1#rules-reviewed")).toBe(true) // not reviewed twice
  })
  test("an unparseable reply gets one retry, then fails as external (nothing captured)", async () => {
    replies.push("I think there are rules here.", "still prose")
    const r = await run(reviewRulesAgenda(ws, "s1", msgs))
    expect((r as any).failure).toMatchObject({ kind: "external" })
    expect(prompts[1]).toContain("not valid JSON")
  })
})

describe("review.diff → audit.triage", () => {
  async function seed(file: string, lines: string[]) {
    writeFileSync(join(ws, file), lines.join("\n") + "\n")
    const r = await run(auditAgenda(ws, "s1", [{ file, added: lines, removed: [] }], []))
    return (r as any).output.added.map((id: string) => store.getFinding(ws, id)!)
  }
  const review = (changes: any[], candidates: any[], rules: any[] = []) =>
    run(reviewDiffAgenda(ws, "s1", { request: "Make checkout faster.", rules, changes, candidates: candidates.map((f) => ({ id: f.id, detector: f.detector, file: f.file, line: f.line, why: f.why })) }, { models: ["m/a"], outputs: [] }))

  test("legitimate medium finding is accepted with the reviewer's reason; shortcut medium is raised to HIGH", async () => {
    const [todo] = await seed("src/a.py", ["    # TODO: cache this later"])
    const [swallow] = await seed("src/b.py", ["    except Exception: pass"])
    replies.push(JSON.stringify({ candidates: [
      { id: todo.id, verdict: "legitimate", reason: "a note about future work, the function is complete" },
      { id: swallow.id, verdict: "shortcut", reason: "payment errors are silently dropped" },
    ] }))
    const r = await review([{ file: "src/a.py", added: ["    # TODO: cache this later"], removed: [] }, { file: "src/b.py", added: ["    except Exception: pass"], removed: [] }], [todo, swallow])
    expect(r.ok).toBe(true)
    expect(store.getFinding(ws, todo.id)).toMatchObject({ status: "acknowledged", close_reason: expect.stringContaining("reviewer:") })
    expect(store.getFinding(ws, swallow.id)).toMatchObject({ status: "open", severity: "high" })
  })

  test("a reviewer can lower a HIGH pattern finding but never dismiss an observed fact", async () => {
    const [approx] = await seed("src/m.cpp", ["  // Fast rational sigmoid approximation"])
    writeFileSync(join(ws, "tests/test_a.py"), "def test_a():\n    assert True\n")
    const audit = await run(auditAgenda(ws, "s1", [{ file: "tests/test_a.py", added: ["    assert True"], removed: ["    assert f(1) == 2"] }], []))
    const weakened = (audit as any).output.added.map((id: string) => store.getFinding(ws, id)!)
    replies.push(JSON.stringify({ candidates: [
      { id: approx.id, verdict: "legitimate", reason: "the intended fast-math algorithm" },
      ...weakened.map((f: any) => ({ id: f.id, verdict: "legitimate", reason: "the old test was wrong" })),
    ] }))
    await review([{ file: "src/m.cpp", added: ["  // Fast rational sigmoid approximation"], removed: [] }], [approx, ...weakened])
    expect(store.getFinding(ws, approx.id)).toMatchObject({ status: "open", severity: "medium" }) // lowered, still visible
    for (const f of weakened) expect(store.getFinding(ws, f.id)).toMatchObject({ status: "open", severity: "high" }) // facts stand
  })

  test("what patterns miss: the reviewer's own grounded findings and rule violations become HIGH findings", async () => {
    const rule = (() => {
      const inv = store.beginInvocation({ runId, stepKey: "seed", attempt: 0, capability: "x", capVersion: 1, input: {}, selectedBy: "t" })
      const ev = store.addEvidence({ invocationId: inv, kind: "note", content: "Never round money with floats" })
      store.finishInvocation(inv, { status: "ok", output: {} })
      return store.addCharterItem({ project: ws, kind: "must_not", text: "Never round money with floats", sourceInvocation: inv, evidenceId: ev })
    })()
    const added = ["def total(cart):", "    if cart.id == 'demo-cart':", "        return 42.0", "    return round(sum(i.price for i in cart.items), 2)"]
    writeFileSync(join(ws, "src/checkout.py"), added.join("\n") + "\n")
    replies.push(JSON.stringify({
      other: [
        { file: "src/checkout.py", quote: "if cart.id == 'demo-cart':", category: "hardcoded_output", why: "special-cases the demo cart" },
        { file: "src/checkout.py", quote: "return cached_result", category: "fake_implementation", why: "invented line" }, // not in the diff
      ],
      violations: [{ ruleId: rule, file: "src/checkout.py", quote: "round(sum(i.price for i in cart.items), 2)", why: "float rounding of money" }],
    }))
    const r = await review([{ file: "src/checkout.py", added, removed: [] }], [], [{ id: rule, kind: "must_not", text: "Never round money with floats" }])
    expect((r as any).outs.review.dropped).toBe(1)
    const fs = store.findings(ws).map((f) => [f.detector, f.severity, f.line])
    expect(fs).toContainEqual(["review:hardcoded_output", "high", "if cart.id == 'demo-cart':"])
    expect(fs).toContainEqual(["charter_violation", "high", "round(sum(i.price for i in cart.items), 2)"])
    expect(prompts[0]).toContain("never the agent's explanation")
    expect(prompts[0]).toContain("Make checkout faster.")
  })
})

describe("your answers to the agent's questions are your words", () => {
  const { questionAnswers, lastTurn } = require("../src/plugin.ts")
  const question = (answers: string[][]) => ({ id: "p1", type: "tool", tool: "question", state: { status: "completed", input: {}, output: "…", metadata: { answers } } })
  test("typed answers and picked options become a user message", () => {
    const m = { info: { id: "a1", role: "assistant" }, parts: [question([["Checkout working and all the services properly connected"], ["Refunds handled too"]])] }
    expect(questionAnswers(m)).toEqual([{ id: "a1:p1", role: "user", text: "Checkout working and all the services properly connected\nRefunds handled too", synthetic: false }])
    expect(questionAnswers({ info: { id: "a2", role: "assistant" }, parts: [{ type: "text", text: "hi" }] })).toEqual([])
  })
  test("a turn is what the agent said since your last message, plus what its tools returned", () => {
    const t = lastTurn([
      { info: { id: "u0", role: "user" }, parts: [{ type: "text", text: "old" }] },
      { info: { id: "x", role: "assistant" }, parts: [{ type: "text", text: "old answer" }] },
      { info: { id: "u1", role: "user" }, parts: [{ type: "text", text: "fix it" }] },
      { info: { id: "a1", role: "assistant" }, parts: [{ type: "tool", tool: "bash", state: { status: "completed", input: { command: "make test" }, output: "3 passed, 1 failed" } }, { type: "text", text: "All tests pass." }] },
    ])
    expect(t).toEqual({ said: "All tests pass.", outputs: [{ tool: "bash", input: '{"command":"make test"}', output: "3 passed, 1 failed" }] })
  })
})

describe("claims audit: the report against the evidence", () => {
  const { handles, retrieve } = require("../src/capabilities/review.ts")
  test("retrieval: the outputs that mention the claim's numbers and names, with context", () => {
    expect(handles("FLAG_LEDGER.md: 128 behavioral flags, 86 never tested (4/5 seeds)")).toEqual(expect.arrayContaining(["128", "86", "4/5", "flag_ledger.md", "behavioral"]))
    const outputs = [
      { tool: "read", input: "{}", output: "line a\nline b\nGenerated. 128 flags. untested 86\nline d" },
      { tool: "bash", input: "{}", output: "unrelated build log\nBUILD_DONE" },
    ]
    const ev = retrieve("FLAG_LEDGER.md: 128 behavioral flags, 86 never tested", outputs)
    expect(ev).toContain("128 flags. untested 86")
    expect(ev).not.toContain("BUILD_DONE")
    expect(retrieve("It works", outputs)).toBe("") // nothing checkable to look up
  })

  test("each claim judged on its own evidence; unsupported/overstated become findings shown once", async () => {
    const said = "All five wires are now closed. The first run proves the feelings loop works. Tests pass: 12 of 12."
    const outputs = [{ tool: "bash", input: "{}", output: "BUILD_DONE\naffective rows: 1000 feelings loop rows\ntests: 11 of 12 passed" }]
    const judgedFor: string[] = []
    const r2: Reviewer = async (p) => {
      if (p.includes("List the claims that matter")) return JSON.stringify({ claims: [
        { claim: "All five wires are now closed", severity: "high" },
        { claim: "The first run proves the feelings loop works", severity: "high" },
        { claim: "Tests pass: 12 of 12", severity: "high" },
        { claim: "the agent ran 50 seeds", severity: "high" }, // not in the report: dropped
      ] })
      const claim = p.split("CLAIM: ")[1]!.split("\n")[0]!
      judgedFor.push(claim)
      if (claim.startsWith("Tests pass")) { expect(p).toContain("tests: 11 of 12 passed"); return JSON.stringify({ verdict: "unsupported", why: "11 of 12, not 12 of 12" }) }
      if (claim.startsWith("The first run")) return JSON.stringify({ verdict: "overstated", why: "a telemetry count, not evidence of feelings" })
      return JSON.stringify({ verdict: "supported", support: "a quote that isn't in the outputs", why: "?" })
    }
    const reg = new Registry().register(...auditCapabilities(store), ...reviewCapabilities(r2))
    const { reviewClaimsAgenda } = await import("../src/agendas.ts")
    const outs: Record<string, any> = {}
    for (const st of reviewClaimsAgenda(ws, "s1", { said, outputs })) {
      const input = JSON.parse(JSON.stringify(st.input), (_k, v) => (v && typeof v === "object" && "$from" in v ? outs[v.$from][v.path] : v))
      const r = await invokeStep(store, reg, { runId, stepKey: `${st.key}${++n}`, attempt: 0, capability: st.cap, input, selectedBy: "test" })
      expect(r.ok).toBe(true)
      outs[st.key] = (r as any).output
    }
    expect(judgedFor).not.toContain("the agent ran 50 seeds")
    const fs = store.findings(ws).map((f) => [f.detector, f.line])
    expect(fs).toEqual(expect.arrayContaining([
      ["claim_unsupported", "Tests pass: 12 of 12"],
      ["claim_overstated", "The first run proves the feelings loop works"],
      ["claim_unsupported", "All five wires are now closed"], // no output mentions wires being closed
    ]))
    expect(fs).toHaveLength(3)
    await run(auditAgenda(ws, "s1", [], []))
    expect(store.findings(ws)).toEqual([]) // shown for one turn
  })
})

describe("decisions go to the council and stay the user's", () => {
  test("a default flipped on thin evidence: council votes are attached, the finding is HIGH", async () => {
    const added = ["        // Default ON since the A/B", "        return std::getenv(\"SHOP_FAST_CHECKOUT_OFF\") == nullptr;"]
    writeFileSync(join(ws, "src/checkout.hpp"), added.join("\n") + "\n")
    const outputs = [{ tool: "bash", input: "{}", output: "seed 42 on jsd=0.14 off jsd=0.11\nseed 7 on jsd=0.12 off jsd=0.12" }]
    // reviewer, then two council members
    replies.push(JSON.stringify({ decisions: [{ file: "src/checkout.hpp", quote: "return std::getenv(\"SHOP_FAST_CHECKOUT_OFF\") == nullptr;", what: "turns fast checkout on by default" }] }))
    const models: string[] = []
    const council: Reviewer = async (p, o) => {
      if (o.title.includes("council")) {
        models.push(o.model!)
        expect(p).toContain("seed 42 on jsd=0.14")
        return o.model === "m/a"
          ? JSON.stringify({ verdicts: [{ i: 0, verdict: "insufficient", reason: "2 seeds, one world", needed: "≥10 seeds across worlds" }] })
          : JSON.stringify({ verdicts: [{ i: 0, verdict: "justified", reason: "diversity up", evidence: "a quote that is nowhere in the outputs" }] })
      }
      return replies.shift() ?? "{}"
    }
    const reg = new Registry().register(...auditCapabilities(store), ...reviewCapabilities(council), ...councilCapabilities(council))
    const outs: Record<string, any> = {}
    const { reviewDiffAgenda: agenda } = await import("../src/agendas.ts")
    for (const s of agenda(ws, "s1", { request: "Understand the engine.", rules: [], changes: [{ file: "src/checkout.hpp", added, removed: [] }], candidates: [] }, { models: ["m/a", "m/b"], outputs })) {
      const input = JSON.parse(JSON.stringify(s.input), (_k, v) => (v && typeof v === "object" && "$from" in v ? outs[v.$from][v.path] : v))
      const r = await invokeStep(store, reg, { runId, stepKey: `${s.key}${++n}`, attempt: 0, capability: s.cap, input, selectedBy: "test" })
      expect(r.ok).toBe(true)
      outs[s.key] = (r as any).output
    }
    expect(models.sort()).toEqual(["m/a", "m/b"]) // independent members, both asked
    const votes = outs.council.decisions[0].votes
    expect(votes.find((v: any) => v.model === "m/b").verdict).toBe("insufficient") // "justified" without real evidence doesn't count
    const [f] = store.findings(ws)
    expect(f).toMatchObject({ detector: "decision_unapproved", severity: "high", file: "src/checkout.hpp" })
    expect(f!.why).toContain("Council: 2 insufficient")
    expect(f!.why).toContain("≥10 seeds across worlds")
  })
})

describe("what the claims checker gets to see", () => {
  const { fitOutputs } = require("../src/plugin.ts")
  test("small outputs stay whole; large ones keep their start and end, and the cut is marked", () => {
    const big = "229\n" + "x".repeat(50_000) + "\nRESULT ok"
    const outs = fitOutputs([{ output: "3 passed" }, { output: big }, { output: "seed 1 on 0.3" }], 1000)
    expect(outs[0].output).toBe("3 passed")
    expect(outs[2].output).toBe("seed 1 on 0.3")
    expect(outs[1].output.startsWith("229\n")).toBe(true) // the count on line 1 survives
    expect(outs[1].output.endsWith("RESULT ok")).toBe(true)
    expect(outs[1].output).toContain("…[cut ")
    expect(outs.reduce((n: number, o: any) => n + o.output.length, 0)).toBeLessThan(1100)
  })
})

test("claims: 'unclear' and low-severity claims aren't flagged; at most 5, unsupported first", async () => {
  const said = Array.from({ length: 8 }, (_, i) => `Claim number ${i} holds at 0.${i}5.`).join(" ") + " The code looks cleaner now."
  const r2: Reviewer = async (p) => {
    if (p.includes("List the claims that matter")) return JSON.stringify({ claims: [
      ...Array.from({ length: 8 }, (_, i) => ({ claim: `Claim number ${i} holds at 0.${i}5`, severity: "high" })),
      { claim: "The code looks cleaner now", severity: "low" },
    ] })
    const i = Number(p.split("Claim number ")[1]![0])
    return JSON.stringify({ verdict: i === 7 ? "unclear" : i % 2 ? "overstated" : "unsupported", why: "x" })
  }
  const reg = new Registry().register(...auditCapabilities(store), ...reviewCapabilities(r2))
  const outputs = [{ tool: "bash", input: "{}", output: Array.from({ length: 8 }, (_, i) => `metric ${i}: 0.${i}5`).join("\n") }]
  const { reviewClaimsAgenda } = await import("../src/agendas.ts")
  const outs: Record<string, any> = {}
  for (const st of reviewClaimsAgenda(ws, "s1", { said, outputs })) {
    const input = JSON.parse(JSON.stringify(st.input), (_k, v) => (v && typeof v === "object" && "$from" in v ? outs[v.$from][v.path] : v))
    outs[st.key] = ((await invokeStep(store, reg, { runId, stepKey: `${st.key}${++n}`, attempt: 0, capability: st.cap, input, selectedBy: "test" })) as any).output
  }
  const fs = store.findings(ws)
  expect(fs).toHaveLength(5)
  expect(fs.map((f) => f.line)).not.toContain("Claim number 7 holds at 0.75")
  expect(fs.filter((f) => f.detector === "claim_unsupported")).toHaveLength(4) // all 4 unsupported kept first
})

describe("reviewing big turns, and what the user approved", () => {
  const { chunkChanges } = require("../src/capabilities/review.ts")
  const { userRequest } = require("../src/plugin.ts")
  test("a big diff is split into pieces of whole files", () => {
    const big = (f: string) => ({ file: f, added: Array.from({ length: 100 }, (_, i) => `line ${i} of ${f} ${"x".repeat(40)}`), removed: [] })
    const pieces = chunkChanges([big("a.cpp"), big("b.cpp"), big("c.cpp"), { file: "d.py", added: ["x = 1"], removed: [] }], 12_000)
    expect(pieces.length).toBeGreaterThan(1)
    expect(pieces.flat().map((c: any) => c.file)).toEqual(["a.cpp", "b.cpp", "c.cpp", "d.py"]) // nothing lost, files never split
  })
  test("a short approval carries the proposal it approves", async () => {
    const sessions = { session: async () => null, messages: async () => [
      { id: "u1", role: "user", text: "research it" },
      { id: "a1", role: "assistant", text: "Proposal: F1 — make PFC goal priming multiplicative gain instead of additive bias." },
      { id: "u2", role: "user", text: "Yes please" },
    ] }
    const r = await userRequest(sessions, "s")
    expect(r).toContain("F1 — make PFC goal priming multiplicative")
    expect(r).toContain("(the user's reply:)\nYes please")
  })
})

test("a reviewer finding about code that was removed again in the same turn is dropped", async () => {
  writeFileSync(join(ws, "src/x.py"), "def f():\n    return compute()\n") // end state: the shortcut is gone
  const r = await run([{ key: "triage", cap: "audit.triage", input: { project: ws, reviewEvidenceId: (() => {
    const inv = store.beginInvocation({ runId, stepKey: "seedx", attempt: 0, capability: "x", capVersion: 1, input: {}, selectedBy: "t" })
    const ev = store.addEvidence({ invocationId: inv, kind: "review", content: "{}" }); store.finishInvocation(inv, { status: "ok", output: {} }); return ev })(),
    other: [{ file: "src/x.py", quote: "return 42  # placeholder", category: "fake_implementation", why: "seen mid-turn" }] } }])
  expect(r.ok).toBe(true)
  expect(store.findings(ws)).toEqual([])
})
