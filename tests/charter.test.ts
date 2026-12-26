// charter.amend / charter.check through invokeStep (same path as the runtime), on a real git repo.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { invokeStep, Registry } from "../src/capabilities/invoke.ts"
import { charterCapabilities } from "../src/capabilities/charter.ts"
import { renderCharter } from "../src/charter/rules.ts"
import { openStore, type Store } from "../src/store/store.ts"

let dir: string, ws: string, store: Store, reg: Registry, runId: string, evidenceId: string
let n = 0
const USER = "From now on: the goal is an organism that learns, not a reward maximizer. Never put magic numbers in the brain modules. The core/ folder is frozen."

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mind-charter-"))
  ws = join(dir, "ws")
  mkdirSync(join(ws, "brain"), { recursive: true })
  const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: ws, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } })
  git("init", "-q")
  writeFileSync(join(ws, "brain/drive.cpp"), "float hunger = urgency(state);\n")
  git("add", "-A")
  git("commit", "-qm", "init")
  store = openStore(join(dir, "mind.db"))
  reg = new Registry().register(...charterCapabilities(store))
  runId = store.createRun({ goalId: store.createGoal({ project: ws, title: "g" }), strategy: "t" }).id
  const note = store.beginInvocation({ runId, stepKey: "note", attempt: 0, capability: "evidence.note", capVersion: 1, input: {}, selectedBy: "t" })
  evidenceId = store.addEvidence({ invocationId: note, kind: "note", ref: "opencode:session/s/message/m", content: USER })
  store.finishInvocation(note, { status: "ok", output: { evidenceId } })
})
afterEach(() => (store.close(), rmSync(dir, { recursive: true, force: true })))

const amend = (change: unknown, text = USER) =>
  invokeStep(store, reg, { runId, stepKey: `a${++n}`, attempt: 0, capability: "charter.amend", input: { project: ws, userMessage: { text, evidenceId }, change }, selectedBy: "test" })
const check = () => invokeStep(store, reg, { runId, stepKey: `c${++n}`, attempt: 0, capability: "charter.check", input: { project: ws, cwd: ws }, selectedBy: "test" })
const failure = (r: any) => (r.ok ? null : r.failure)

describe("amend: the user's words or nothing", () => {
  test("adds goal / must_not / protect from verbatim quotes, linked to the user's message", async () => {
    expect((await amend({ op: "add", kind: "goal", quote: "the goal is an organism that learns, not a reward maximizer" })).ok).toBe(true)
    expect((await amend({ op: "add", kind: "must_not", quote: "Never put magic numbers in the brain modules" })).ok).toBe(true)
    expect((await amend({ op: "add", kind: "protect", quote: "The core/ folder is frozen", globs: ["core/**"] })).ok).toBe(true)
    const items = store.charter(ws)
    expect(items.map((i) => [i.kind, i.text])).toEqual([
      ["goal", "the goal is an organism that learns, not a reward maximizer"],
      ["must_not", "Never put magic numbers in the brain modules"],
      ["protect", "The core/ folder is frozen"],
    ])
    expect(items.every((i) => i.evidence_id === evidenceId)).toBe(true)
  })

  test("a paraphrase or invented rule is refused and nothing is stored", async () => {
    const r = await amend({ op: "add", kind: "must", quote: "keep the architecture biologically plausible" })
    expect(failure(r)).toMatchObject({ kind: "precondition", detail: expect.stringContaining("not in the user's message") })
    expect(store.charter(ws)).toEqual([])
  })

  test("protection must name the paths the user named", async () => {
    const r = await amend({ op: "add", kind: "protect", quote: "The core/ folder is frozen", globs: ["core/**", "tests/**"] })
    expect(failure(r)?.detail).toContain("named in the user's words")
  })

  test("the model cannot inject its own userMessage fields or extra keys", async () => {
    const r = await invokeStep(store, reg, {
      runId, stepKey: "x", attempt: 0, capability: "charter.amend", selectedBy: "t",
      input: { project: ws, userMessage: { text: USER, evidenceId }, change: { op: "add", kind: "must", quote: "Never put magic numbers in the brain modules", approvedByUser: true } },
    })
    expect(failure(r)?.kind).toBe("invalid_input")
  })

  test("a new goal replaces the old one (one active goal)", async () => {
    await amend({ op: "add", kind: "goal", quote: "the goal is an organism that learns, not a reward maximizer" })
    const text2 = "Change of plan: the goal is a fast traffic simulator for city planners."
    await amend({ op: "add", kind: "goal", quote: "the goal is a fast traffic simulator for city planners" }, text2)
    expect(store.charter(ws).filter((i) => i.kind === "goal").map((i) => i.text)).toEqual(["the goal is a fast traffic simulator for city planners"])
  })

  test("retiring needs an explicit removal of that specific rule", async () => {
    const add = await amend({ op: "add", kind: "must_not", quote: "Never put magic numbers in the brain modules" })
    const itemId = (add as any).output.itemId
    const vague = "ok magic numbers in the brain modules are fine now"
    expect(failure(await amend({ op: "retire", itemId, quote: vague }, vague))?.detail).toContain("explicitly ask")
    const clear = "You can drop the magic numbers rule for the brain modules."
    expect((await amend({ op: "retire", itemId, quote: "drop the magic numbers rule for the brain modules" }, clear)).ok).toBe(true)
    expect(store.charter(ws)).toEqual([])
  })
})

describe("check: executable rules evaluated against the real diff", () => {
  test("a failing check is recorded with evidence and pinned as FAILING; fixing it flips it back", async () => {
    const msg = "Never put magic numbers in the brain modules — check that the diff adds no float literals under brain/."
    const add = await amend({
      op: "add", kind: "check", quote: "check that the diff adds no float literals under brain/",
      check: { type: "diff", name: "no new float literals in brain", paths: ["brain"], expect: "changed", notContains: "^\\+.*\\b\\d+\\.\\d+f?\\b" },
    }, msg)
    expect(add.ok).toBe(true)

    writeFileSync(join(ws, "brain/drive.cpp"), "float hunger = urgency(state) * 0.37f;\n")
    const c1 = await check()
    expect((c1 as any).output.failed).toHaveLength(1)
    expect((c1 as any).output.failed[0].reasons[0]).toContain("0.37f")
    const block = renderCharter(store.charter(ws))!
    expect(block).toContain("FAILING: check that the diff adds no float literals under brain/")

    writeFileSync(join(ws, "brain/drive.cpp"), "float hunger = urgency(state) * genome.hunger_gain;\n")
    const c2 = await check()
    expect((c2 as any).output.failed).toEqual([])
    expect(renderCharter(store.charter(ws))).toContain("CHECKS: 1 passing, 0 FAILING")
  })
})
