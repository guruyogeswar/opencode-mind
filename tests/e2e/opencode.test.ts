// End-to-end inside a real OpenCode process:
//   OpenCode loads plugin → mind_run → LangGraph → checkpoint + Store → SIGKILL OpenCode
//   → new OpenCode process loads plugin (orphan detected, paused) → mind_resume → done.
// Tools are invoked directly by a harness plugin (no LLM in this phase).
import { afterAll, beforeAll, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { openStore } from "../../src/store/store.ts"
import { seedPluginDeps } from "./harness.ts"

const OPENCODE = Bun.which("opencode")
const ROOT = join(import.meta.dir, "../..")
let dir: string
const data = () => join(dir, "data")
const report = () => join(dir, "report.jsonl")
const execLog = () => (existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8").trim().split("\n") : [])
const reports = () => (existsSync(report()) ? readFileSync(report(), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [])

const AGENDA = [
  { key: "s1", cap: "test.echo", input: { text: "one" } },
  { key: "s2", cap: "test.upper", input: { text: { $from: "s1", path: "text" } } },
  { key: "s3", cap: "test.echo", input: { text: "three" } },
]

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "mind-e2e-"))
  mkdirSync(join(dir, "project/.opencode/plugins"), { recursive: true })
  seedPluginDeps(join(dir, "project"))
  writeFileSync(
    join(dir, "project/.opencode/plugins/harness.ts"),
    `import { appendFileSync } from "fs"
import { createMindPlugin } from ${JSON.stringify(join(ROOT, "src/plugin.ts"))}
import { testRegistry } from ${JSON.stringify(join(ROOT, "tests/fixtures/caps.ts"))}
const report = (x) => appendFileSync(${JSON.stringify(report())}, JSON.stringify(x) + "\\n")
export const Harness = async (input) => {
  const hooks = await createMindPlugin({
    dataDir: ${JSON.stringify(data())},
    registry: testRegistry(${JSON.stringify(join(dir, "log"))}, { hangOn: process.env.MIND_E2E_HANG }),
  })(input)
  globalThis.__pin = hooks
  const ctx = { sessionID: "e2e", messageID: "e2e", agent: "e2e", directory: input.directory, worktree: input.worktree,
                abort: new AbortController().signal, metadata() {}, ask: async () => {} }
  const t = hooks.tool
  report({ phase: "loaded", pid: process.pid, bun: Bun.version, status: JSON.parse(await t.mind_status.execute({}, ctx)) })
  if (process.env.MIND_E2E === "run")
    report({ phase: "run", result: JSON.parse(await t.mind_run.execute({ goal: "e2e", agenda: ${JSON.stringify(JSON.stringify(AGENDA))} }, ctx)) })
  if (process.env.MIND_E2E === "resume")
    report({ phase: "resume", result: JSON.parse(await t.mind_resume.execute({ runId: process.env.MIND_E2E_RUN }, ctx)) })
  return {}
}
`,
  )
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const opencode = (env: Record<string, string>) =>
  Bun.spawn([OPENCODE!, "debug", "config"], { cwd: join(dir, "project"), env: { ...process.env, PWD: join(dir, "project"), ...env }, stdout: "ignore", stderr: "pipe" })

async function until(cond: () => boolean, ms = 60_000) {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timeout waiting for condition")
    await Bun.sleep(50)
  }
}

test.skipIf(!OPENCODE)("OpenCode plugin → LangGraph → checkpoint → SIGKILL → new OpenCode process → resume", async () => {
  // process 1: start the run, hang inside s3, then get killed
  const p1 = opencode({ MIND_E2E: "run", MIND_E2E_HANG: "three" })
  await until(() => execLog().includes("exec:test.echo:three"))
  const loaded1 = reports().find((r) => r.phase === "loaded")
  expect(loaded1.bun).toBe("1.3.14") // running in OpenCode's embedded Bun
  p1.kill(9)
  await p1.exited
  expect(reports().some((r) => r.phase === "run")).toBe(false) // never finished

  const s = openStore(join(data(), "mind.db"))
  const [run] = s.listRuns()
  expect(run!.status).toBe("running")
  expect(run!.owner_pid).toBe(loaded1.pid) // the plugin ran in the process we killed
  expect(s.listInvocations(run!.id).map((i) => [i.step_key, i.status])).toEqual([["s1", "ok"], ["s2", "ok"], ["s3", "running"]])
  s.close()

  // process 2: plugin load notices the orphan; resume completes it
  const p2 = opencode({ MIND_E2E: "resume", MIND_E2E_RUN: run!.id })
  const code = await p2.exited
  if (code !== 0) throw new Error(await new Response(p2.stderr).text())
  const loaded2 = reports().filter((r) => r.phase === "loaded")[1]
  expect(loaded2.pid).not.toBe(loaded1.pid)
  expect(loaded2.status.orphanedAtStartup).toEqual([run!.id])
  const resumed = reports().find((r) => r.phase === "resume").result
  expect(resumed.status).toBe("done")
  expect(execLog()).toEqual(["exec:test.echo:one", "exec:test.upper:one", "exec:test.echo:three", "exec:test.echo:three"])

  const s2 = openStore(join(data(), "mind.db"))
  expect(s2.listInvocations(run!.id).map((i) => [i.step_key, i.status, i.selected_by])).toEqual([
    ["s1", "ok", "template"], ["s2", "ok", "template"], ["s3", "interrupted", "template"], ["s3", "ok", "replay"],
  ])
  s2.close()
}, 120_000)
