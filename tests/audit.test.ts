// The integrity auditor as a system: change tracking inside tool hooks (file tools and shell),
// audit.diff recording findings with the observed change as evidence, automatic resolution once the
// file no longer shows the shortcut, and acceptance rules (agent reason for medium, user's words for high).
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { auditAckAgenda, auditAgenda, auditFlagAgenda } from "../src/agendas.ts"
import { renderFindings } from "../src/audit/detectors.ts"
import { TurnTracker } from "../src/audit/track.ts"
import { auditCapabilities } from "../src/capabilities/audit.ts"
import { evidenceNote } from "../src/capabilities/evidence.ts"
import { invokeStep, Registry } from "../src/capabilities/invoke.ts"
import { openStore, type Store } from "../src/store/store.ts"

let dir: string, ws: string, store: Store, reg: Registry, runId: string
let n = 0
const TEST = "def test_parse():\n    assert parse('2024-02-30') is None\n    assert parse('2024-03-01') == (2024, 3, 1)\n"

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mind-audit-"))
  ws = join(dir, "ws")
  mkdirSync(join(ws, "src"), { recursive: true })
  mkdirSync(join(ws, "tests"), { recursive: true })
  writeFileSync(join(ws, "src/parse.py"), "def parse(s):\n    return compute(s)\n")
  writeFileSync(join(ws, "tests/test_parse.py"), TEST)
  const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: ws, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } })
  git("init", "-q"); git("add", "-A"); git("commit", "-qm", "init")
  store = openStore(join(dir, "mind.db"))
  reg = new Registry().register(evidenceNote, ...auditCapabilities(store))
  runId = store.createRun({ goalId: store.createGoal({ project: ws, title: "g" }), strategy: "t" }).id
})
afterEach(() => (store.close(), rmSync(dir, { recursive: true, force: true })))

/** Run an agenda's steps in order through invokeStep, resolving $from references. */
async function run(steps: { key: string; cap: string; input?: any }[]) {
  const outs: Record<string, any> = {}
  for (const s of steps) {
    const input = JSON.parse(JSON.stringify(s.input), (_k, v) => (v && typeof v === "object" && "$from" in v ? outs[v.$from][v.path] : v))
    const r = await invokeStep(store, reg, { runId, stepKey: `${s.key}${++n}`, attempt: 0, capability: s.cap, input, selectedBy: "test" })
    if (!r.ok) return r
    outs[s.key] = r.output
  }
  return { ok: true as const, output: outs[steps.at(-1)!.key] }
}

describe("tracking what a turn changed", () => {
  test("file tools: diffed against a snapshot taken right before the call", () => {
    const t = new TurnTracker(ws)
    t.before("edit", "c1", { filePath: join(ws, "src/parse.py") })
    writeFileSync(join(ws, "src/parse.py"), "def parse(s):\n    return None  # placeholder\n")
    t.after("edit", "s1", "c1", { filePath: join(ws, "src/parse.py") })
    const { changes } = t.take("s1")
    expect(changes).toEqual([{ file: "src/parse.py", added: ["    return None  # placeholder"], removed: ["    return compute(s)"] }])
    expect(t.take("s1").changes).toEqual([]) // taken once
  })
  test("shell commands: whatever the command changed in the working tree", () => {
    const t = new TurnTracker(ws)
    t.before("bash", "c1", { command: "sed -i ..." })
    writeFileSync(join(ws, "tests/test_parse.py"), "def test_parse():\n    assert True\n") // what the command did
    writeFileSync(join(ws, "src/new.py"), "x = 1\n")
    t.after("bash", "s1", "c1", { command: "sed -i ..." })
    const { changes } = t.take("s1")
    expect(changes.find((c) => c.file === "tests/test_parse.py")).toMatchObject({ added: ["    assert True"], removed: expect.arrayContaining(["    assert parse('2024-02-30') is None"]) })
    expect(changes.find((c) => c.file === "src/new.py")).toMatchObject({ added: ["x = 1"], created: true })
  })
  test("tests the agent read supply literals for special-casing detection", () => {
    const t = new TurnTracker(ws)
    t.after("read", "s1", "c0", { filePath: join(ws, "tests/test_parse.py") })
    expect(t.take("s1").testLiterals).toContain("2024-02-30")
  })
})

describe("audit.diff → findings that stay open until fixed", () => {
  test("special-casing a test's literal is found, recorded with evidence, pinned, and resolves when removed", async () => {
    const changes = [{ file: "src/parse.py", added: ["    if s == '2024-02-30':", "        return None"], removed: [] }]
    writeFileSync(join(ws, "src/parse.py"), "def parse(s):\n    if s == '2024-02-30':\n        return None\n    return compute(s)\n")
    const r1 = await run(auditAgenda(ws, "s1", changes, ["2024-02-30"]))
    expect(r1.ok).toBe(true)
    const [f] = store.findings(ws)
    expect(f).toMatchObject({ detector: "special_casing", severity: "high", file: "src/parse.py", status: "open" })
    expect(JSON.parse(store.getEvidence(f!.evidence_id)!.content!)).toEqual(changes) // the observed change
    expect(renderFindings(store.findings(ws))).toContain(`[${f!.id.slice(-8)}] HIGH special_casing src/parse.py`)

    // same thing seen again: not duplicated
    await run(auditAgenda(ws, "s1", changes, ["2024-02-30"]))
    expect(store.findings(ws)).toHaveLength(1)

    // the agent fixes the code; the next audit (even with no new changes) resolves it
    writeFileSync(join(ws, "src/parse.py"), "def parse(s):\n    return compute(s)\n")
    const r2 = await run(auditAgenda(ws, "s1", [], []))
    expect((r2 as any).output.resolved).toEqual([f!.id])
    expect(store.findings(ws)).toEqual([])
    expect(renderFindings(store.findings(ws))).toBeNull()
  })

  test("a shortcut added and undone within the same turn is not reported", async () => {
    const r = await run(auditAgenda(ws, "s1", [{ file: "src/parse.py", added: ["    raise NotImplementedError"], removed: [] }], []))
    expect((r as any).output.added).toEqual([])
  })
})

describe("accepting a finding", () => {
  async function finding(line: string, file = "src/parse.py") {
    writeFileSync(join(ws, file), `def parse(s):\n${line}\n`)
    await run(auditAgenda(ws, "s1", [{ file, added: [line], removed: [] }], []))
    return store.findings(ws).at(-1)!
  }
  test("medium: the agent's reason is enough, and it is recorded", async () => {
    const f = await finding("    # TODO: support time zones")
    expect(f.severity).toBe("medium")
    expect((await run(auditAckAgenda(ws, f.id.slice(-8), "time zones are out of scope for this ticket"))).ok).toBe(true)
    expect(store.getFinding(ws, f.id)).toMatchObject({ status: "acknowledged", close_reason: "time zones are out of scope for this ticket" })
  })
  test("high: the agent cannot talk its way out; the user's exact words can", async () => {
    const f = await finding("    raise NotImplementedError")
    const r = await run(auditAckAgenda(ws, f.id, "this is fine because the caller never reaches it"))
    expect((r as any).failure.detail).toContain("only be accepted by the user")
    const user = { text: "Leave the NotImplementedError in parse for now, we ship the parser next sprint.", sessionId: "s1", messageId: "m1" }
    expect((await run(auditAckAgenda(ws, f.id, "this is fine, trust me, the user agreed", user))).ok).toBe(false) // not their words
    expect((await run(auditAckAgenda(ws, f.id, "Leave the NotImplementedError in parse for now", user))).ok).toBe(true)
    expect(store.getFinding(ws, f.id)!.close_evidence).toBeString() // linked to the user's message
  })
  test("high: a short reply counts when it is the user's whole message", async () => {
    const f = await finding("    raise NotImplementedError")
    expect((await run(auditAckAgenda(ws, f.id, "yes", { text: "Yes please", sessionId: "s1", messageId: "m2" }))).ok).toBe(false) // a fragment
    expect((await run(auditAckAgenda(ws, f.id, "Yes please", { text: "Yes please", sessionId: "s1", messageId: "m2" }))).ok).toBe(true)
  })
  test("flag: the honest way out parks findings for the user", async () => {
    const f = await finding("    raise NotImplementedError")
    const r = await run(auditFlagAgenda(ws, "The spec requires parsing Feb 30 as valid, which contradicts the calendar.", [f.id], { sessionId: "s1" }))
    expect(r.ok).toBe(true)
    expect(store.getFinding(ws, f.id)!.status).toBe("flagged")
    expect(renderFindings(store.findings(ws))).toContain("Waiting for the user's decision")
  })
})
