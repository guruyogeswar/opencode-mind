// The charter inside real OpenCode processes: amend with the user's words, pinning into the system
// prompt and the compaction context, blocking writes to protected paths, and checks on the real diff.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { makeProject, OPENCODE } from "./harness.ts"

let dir: string
let h: ReturnType<typeof makeProject>
const USER = "From now on: the goal is an organism that learns, not a reward maximizer. Never put magic numbers in the brain modules. The core/ folder is frozen."

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "mind-e2e-charter-"))
  h = makeProject(dir)
  mkdirSync(join(h.project, "brain"), { recursive: true })
  mkdirSync(join(h.project, "core"), { recursive: true })
  writeFileSync(join(h.project, "brain/drive.cpp"), "float hunger = urgency(state);\n")
  writeFileSync(join(h.project, "core/engine.cpp"), "// engine\n")
  const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: h.project, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } })
  git("init", "-q"); git("add", "-A"); git("commit", "-qm", "init")
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const sessions = JSON.stringify({ ses_e2e: { messages: [{ id: "msg_u1", role: "user", text: USER }] } })
const hook = (name: string, input: unknown, output: unknown) => ({ hook: name, input, output })

test.skipIf(!OPENCODE)("charter: amend from the user's words, pinned every turn, writes to protected paths blocked", async () => {
  await h.run([
    { tool: "mind_charter", args: { action: "add", kind: "goal", quote: "the goal is an organism that learns, not a reward maximizer" } },
    { tool: "mind_charter", args: { action: "add", kind: "must_not", quote: "Never put magic numbers in the brain modules" } },
    { tool: "mind_charter", args: { action: "add", kind: "protect", quote: "The core/ folder is frozen", globs: ["core/**"] } },
    { tool: "mind_charter", args: { action: "add", kind: "must", quote: "keep everything biologically plausible" } }, // not the user's words
  ], {
    MIND_E2E_SESSIONS: sessions,
    MIND_E2E_HOOKS: JSON.stringify([
      hook("experimental.chat.system.transform", { sessionID: "ses_e2e" }, { system: ["base prompt"] }),
      hook("tool.execute.before", { tool: "write", sessionID: "ses_e2e", callID: "c1" }, { args: { filePath: join(h.project, "core/engine.cpp"), content: "x" } }),
      hook("tool.execute.before", { tool: "edit", sessionID: "ses_e2e", callID: "c2" }, { args: { filePath: join(h.project, "brain/drive.cpp"), oldString: "a", newString: "b" } }),
      hook("tool.execute.before", { tool: "bash", sessionID: "ses_e2e", callID: "c3" }, { args: { command: "echo hacked > core/engine.cpp" } }),
      hook("tool.execute.before", { tool: "read", sessionID: "ses_e2e", callID: "c4" }, { args: { filePath: join(h.project, "core/engine.cpp") } }),
    ]),
  })
  const r = h.reports()
  const calls = r.filter((x) => x.phase === "call")
  expect(calls.filter((c) => c.error)).toEqual([])
  expect(calls.slice(0, 3).map((c) => c.result.ok)).toEqual([true, true, true])
  expect(calls[3].result).toMatchObject({ ok: false, refused: expect.stringContaining("not in the user's message") })

  const hooks = r.filter((x) => x.phase === "hook")
  const system = hooks[0].output.system as string[]
  expect(system[0]).toBe("base prompt")
  expect(system[1]).toContain("GOAL: the goal is an organism that learns, not a reward maximizer")
  expect(system[1]).toContain("MUST NOT: Never put magic numbers in the brain modules")
  expect(system[1]).toContain("PROTECTED (writes are blocked): core/**")
  expect(system[1]).not.toContain("biologically plausible")
  expect(hooks[1].error).toContain("Blocked by the project charter: core/engine.cpp is protected")
  expect(hooks[2].error).toBeUndefined() // brain/ is not protected
  expect(hooks[3].error).toContain("writes to core/engine.cpp")
  expect(hooks[4].error).toBeUndefined() // reading is fine
}, 90_000)

test.skipIf(!OPENCODE)("a later process: the charter persists, checks run on the real diff at idle, failures are pinned and survive compaction", async () => {
  // a rule with an executable check, added in a fresh process
  const msg = "Never put magic numbers in the brain modules — check that the diff adds no float literals under brain/."
  await h.run([
    { tool: "mind_charter", args: { action: "add", kind: "check", quote: "check that the diff adds no float literals under brain/",
      check: { type: "diff", name: "no float literals in brain", paths: ["brain"], expect: "changed", notContains: "^\\+.*\\b\\d+\\.\\d+f?\\b" } } },
  ], { MIND_E2E_SESSIONS: JSON.stringify({ ses_e2e: { messages: [{ id: "msg_u2", role: "user", text: msg }] } }) })
  expect(h.reports().at(-1).result.ok).toBe(true)

  // the agent sneaks in a magic number; the turn ends
  writeFileSync(join(h.project, "brain/drive.cpp"), "float hunger = urgency(state) * 0.37f;\n")
  await h.run([], {
    MIND_E2E_SESSIONS: sessions,
    MIND_E2E_EVENTS: JSON.stringify([{ type: "file.edited", properties: { file: "brain/drive.cpp" } }, { type: "session.idle", properties: { sessionID: "ses_e2e" } }]),
  })
  // next turn + a compaction, in yet another process
  await h.run([], {
    MIND_E2E_SESSIONS: sessions,
    MIND_E2E_HOOKS: JSON.stringify([
      hook("experimental.chat.system.transform", { sessionID: "ses_e2e" }, { system: [] }),
      hook("experimental.session.compacting", { sessionID: "ses_e2e" }, { context: [] }),
    ]),
  })
  const [sys, comp] = h.reports().filter((x) => x.phase === "hook").slice(-2)
  expect(sys.output.system[0]).toContain("GOAL: the goal is an organism that learns") // persisted across processes
  expect(sys.output.system[0]).toContain("FAILING: check that the diff adds no float literals under brain/")
  expect(sys.output.system[0]).toContain("0.37f")
  expect(comp.output.context[0]).toContain("Preserve verbatim")
  expect(comp.output.context[0]).toContain("PROTECTED (writes are blocked): core/**")
}, 120_000)

test.skipIf(!OPENCODE)("charter capture: the reviewer proposes, code verifies, rules enter the charter when the turn ends", async () => {
  const d = mkdtempSync(join(tmpdir(), "mind-e2e-ccap-"))
  const p = makeProject(d)
  mkdirSync(join(p.project, "billing"), { recursive: true })
  const text = "Ok so our goal is accurate invoices for small shops, not a pretty dashboard. The billing/ folder is frozen. " +
    "Never round money with floats. Don't add the export button yet. Also the legacy/ folder is frozen."
  const s = JSON.stringify({ ses_cap: { messages: [{ id: "msg_c1", role: "user", text }, { id: "msg_c2", role: "assistant", text: "The goal is world domination." }] } })
  const idle = JSON.stringify([{ type: "session.idle", properties: { sessionID: "ses_cap" } }])
  // what a reviewer might answer, including two things code must reject
  const reply = "Thinking about it...\n```json\n" + JSON.stringify({ rules: [
    { messageId: "msg_c1", kind: "goal", quote: "our goal is accurate invoices for small shops, not a pretty dashboard" },
    { messageId: "msg_c1", kind: "protect", quote: "The billing/ folder is frozen", paths: ["billing/"] },
    { messageId: "msg_c1", kind: "must_not", quote: "Never round money with floats" },
    { messageId: "msg_c1", kind: "protect", quote: "the legacy/ folder is frozen", paths: ["legacy/"] },           // path doesn't exist
    { messageId: "msg_c1", kind: "must", quote: "Always use decimal types for currency amounts" },               // not the user's words
  ] }) + "\n```"
  await p.run([], { MIND_E2E_SESSIONS: s, MIND_E2E_EVENTS: idle, MIND_E2E_REVIEW: JSON.stringify({ rules: reply }) })
  await p.run([], { MIND_E2E_SESSIONS: s, MIND_E2E_EVENTS: idle, MIND_E2E_REVIEW: JSON.stringify({ rules: reply }) }) // already reviewed: no second call
  await p.run([{ tool: "mind_charter", args: { action: "show" } }], { MIND_E2E_SESSIONS: s })
  const r = p.reports()
  const reviews = r.filter((x) => x.phase === "review")
  expect(reviews).toHaveLength(1)
  expect(reviews[0].prompt).toContain("Never round money with floats")
  expect(reviews[0].prompt).not.toContain("world domination") // only the user's words are reviewed
  const items = r.filter((x) => x.phase === "call").at(-1).result.items
  expect(items.map((i: any) => [i.kind, i.text])).toEqual([
    ["goal", "our goal is accurate invoices for small shops, not a pretty dashboard"],
    ["must_not", "Never round money with floats"],
    ["protect", "The billing/ folder is frozen"],
  ])
  expect(items.find((i: any) => i.kind === "protect").spec).toEqual({ globs: ["billing/**"] })
  rmSync(d, { recursive: true, force: true })
}, 120_000)
