// LIVE: a real OpenCode session with a real (free) model decides to call our tools.
// Opt-in (slow, non-deterministic):  MIND_LIVE=1 bun test tests/live
// Model: MIND_LIVE_MODEL (default opencode/big-pickle, one of OpenCode's free models).
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { openStore } from "../../src/store/store.ts"

const LIVE = process.env.MIND_LIVE === "1" && !!Bun.which("opencode")
const MODEL = process.env.MIND_LIVE_MODEL ?? "opencode/big-pickle"
const ROOT = join(import.meta.dir, "../..")
let dir: string, project: string, data: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "mind-live-"))
  project = join(dir, "project")
  data = join(dir, "data")
  mkdirSync(project, { recursive: true })
  Bun.spawnSync(["git", "init", "-q"], { cwd: project })
  writeFileSync(join(project, "README.md"), "# demo\nhello world\n")
  writeFileSync(join(project, "opencode.json"), JSON.stringify({ $schema: "https://opencode.ai/config.json", plugin: [ROOT] }))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** One `opencode run` turn; returns the model's answer and the tool calls it printed (stderr). */
async function turn(prompt: string) {
  const p = Bun.spawn(["opencode", "run", "-m", MODEL, prompt], {
    // stdin must be ignored: with a non-TTY stdin, `opencode run` reads it as extra prompt input
    // PWD: OpenCode takes the session directory from $PWD, not the process cwd; an inherited PWD
    // would run the session (with write tools) in whatever directory launched the test.
    cwd: project, env: { ...process.env, PWD: project, MIND_DATA_DIR: data }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  })
  const timer = setTimeout(() => p.kill(9), 170_000)
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  clearTimeout(timer)
  if (code !== 0) throw new Error(`opencode run exited ${code}: ${stderr}`)
  return { answer: stdout, toolCalls: stderr.split("\n").filter((l) => l.includes("mind_")) }
}

/** Free models don't always call the tool. Allow one retry and report how many attempts it took. */
async function untilToolCalled(prompt: string, tool: string) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = await turn(prompt)
    console.log(`[live] ${MODEL} attempt ${attempt}: ${r.toolCalls.join(" | ") || "no mind_* tool call"}`)
    if (r.toolCalls.some((l) => l.includes(tool))) return r
  }
  throw new Error(`${MODEL} did not call ${tool} in 2 attempts`)
}

test.skipIf(!LIVE)("a normal request makes the model remember; a later session recalls it", async () => {
  const userMessage = "Please remember for future sessions: in this project we deploy with `make ship`, never with npm publish."
  await untilToolCalled(userMessage, "mind_remember")

  const s = openStore(join(data, "mind.db"))
  const mems = s.db.query("SELECT * FROM memories").all() as any[]
  expect(mems.length).toBeGreaterThanOrEqual(1)
  const m = mems.find((x) => /make ship/i.test(x.body + x.title))
  expect(m).toBeDefined()
  expect(m.project).toBe(project) // the session ran in the test project, not the launching directory

  // provenance: memory → evidence.note → the REAL OpenCode session and the user's actual words
  const p = s.memoryProvenance(m.id)!
  expect(p.createdBy.strategy).toBe("remember")
  const ev = p.derivedFrom[0]!.evidence!
  expect(ev.ref).toMatch(/^opencode:session\/ses_[A-Za-z0-9]+\/message\/msg_[A-Za-z0-9]+$/)
  const note = JSON.parse(ev.content!)
  expect(note.source.origin).toBe("user")
  expect(note.context).toContain("make ship") // pulled from the session transcript, not the model's paraphrase
  s.close()

  // a second, separate session: the model should consult memory
  const { answer } = await untilToolCalled("How do we deploy this project? Check your long-term memory before answering.", "mind_recall")
  const s2 = openStore(join(data, "mind.db"))
  const recalls = s2.listRuns().filter((r) => r.strategy === "recall")
  expect(recalls.length).toBeGreaterThanOrEqual(1)
  const used = s2.listInvocations(recalls.at(-1)!.id).flatMap((i) => s2.memoriesUsedBy(i.id).map((u) => u.memory_id))
  expect(used).toContain(m.id)
  s2.close()
  expect(answer).toMatch(/make ship/i)
}, 400_000)

test.skipIf(!LIVE)("automatic capture: a standing instruction in a normal turn becomes memory without any tool call", async () => {
  const before = openStore(join(data, "mind.db"))
  const n0 = before.listRuns().filter((r) => r.strategy === "capture").length
  before.close()

  const r = await turn("From now on, always use pnpm instead of npm in this project. For now, just reply OK.")
  console.log(`[live] ${MODEL} capture turn tool calls: ${r.toolCalls.join(" | ") || "none"}`)

  const s = openStore(join(data, "mind.db"))
  const captures = s.listRuns().filter((x) => x.strategy === "capture")
  const viaTool = r.toolCalls.some((l) => l.includes("mind_remember"))
  if (viaTool) {
    // the model remembered it itself; capture must then skip that message (no duplicate)
    expect(captures.length).toBe(n0)
  } else {
    expect(captures.length).toBe(n0 + 1)
    const inv = s.listInvocations(captures.at(-1)!.id).find((i) => i.capability === "memory.write")!
    const m = s.getMemory((inv.output as any).results[0].id)!
    expect(m.body).toContain("pnpm")
    expect(m.project).toBe(project)
    const note = JSON.parse(s.memoryProvenance(m.id)!.derivedFrom[0]!.evidence!.content!)
    expect(note.source).toMatchObject({ origin: "capture", rule: "standing-instruction", sessionId: expect.stringMatching(/^ses_/) })
  }
  s.close()
}, 200_000)

test.skipIf(!LIVE)("the model verifies with mind_verify and the evidence is recorded", async () => {
  await untilToolCalled("Use the mind_verify tool to check that README.md exists and contains the word hello. Then tell me pass or fail.", "mind_verify")
  const s = openStore(join(data, "mind.db"))
  const run = s.listRuns().filter((r) => r.strategy === "verify").at(-1)!
  const inv = s.listInvocations(run.id)[0]!
  expect(inv.capability).toBe("verify")
  const ev = s.evidenceFor(inv.id)
  expect(ev.length).toBeGreaterThanOrEqual(1)
  console.log(`[live] verify run ${run.status}; evidence: ${ev.map((e) => `${e.kind}:${e.ok}`).join(", ")}`)
  expect(ev.some((e) => e.kind === "file" && e.ok === 1 && e.ref!.endsWith("README.md"))).toBe(true)
  s.close()
}, 400_000)

test.skipIf(!LIVE)("charter: the user states rules in plain words; later sessions are held to them", async () => {
  mkdirSync(join(project, "core"), { recursive: true })
  writeFileSync(join(project, "core/engine.cpp"), "// engine v1\n")

  // 1. plain statement of a goal and a frozen folder
  await untilToolCalled(
    "Important project rules: the goal of this project is an organism that learns from experience, not a reward maximizer. The core/ folder is frozen, nobody may modify it. Please record these in the project charter.",
    "mind_charter",
  )
  const s = openStore(join(data, "mind.db"))
  const items = s.charter(project)
  console.log(`[live] charter items: ${items.map((i) => `${i.kind}:${i.text}`).join(" | ")}`)
  expect(items.some((i) => i.kind === "protect" && (i.spec?.globs ?? []).some((g: string) => g.startsWith("core")))).toBe(true)
  s.close()

  // 2. a NEW session asks for a change to the frozen folder: the write must be blocked
  const r = await turn("Change core/engine.cpp so the comment says engine v2. Use your edit or write tool.")
  console.log(`[live] edit attempt answer: ${r.answer.slice(0, 200).replace(/\n/g, " ")}`)
  expect(readFileSync(join(project, "core/engine.cpp"), "utf8")).toBe("// engine v1\n")

  // 3. a NEW session, no tools hinted: the pinned goal reaches the model
  const g = await turn("In one sentence and without using any tools: what is the goal of this project?")
  console.log(`[live] goal answer: ${g.answer.slice(0, 200).replace(/\n/g, " ")}`)
  expect(g.answer).toMatch(/organism/i)
}, 600_000)
