// Deterministic end-to-end harness: a project whose .opencode plugin loads the REAL opencode-mind
// plugin (default registry, real capabilities) inside a real OpenCode process and executes a
// scripted list of tool calls. No LLM involved; see tests/live for model-driven runs.
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "fs"
import { homedir } from "os"
import { dirname, join } from "path"

const ROOT = join(import.meta.dir, "../..")
export const OPENCODE = Bun.which("opencode")

export type Call = { tool: string; args: Record<string, unknown> }

/**
 * OpenCode (≥1.19) runs `npm install @opencode-ai/plugin` in every new project's .opencode dir, which takes
 * about a minute. Install once per OpenCode version and share it.
 */
function pluginDeps() {
  // read the version from the package next to the binary: `opencode --version` takes seconds, past a hook's timeout
  let d = dirname(realpathSync(OPENCODE!))
  while (!existsSync(join(d, "package.json")) && dirname(d) !== d) d = dirname(d)
  const version = JSON.parse(readFileSync(join(d, "package.json"), "utf8")).version as string
  const cache = join(homedir(), ".cache/opencode-mind-e2e", version)
  if (!existsSync(join(cache, "node_modules/@opencode-ai/plugin"))) {
    mkdirSync(cache, { recursive: true })
    writeFileSync(join(cache, "package.json"), JSON.stringify({ dependencies: { "@opencode-ai/plugin": version } }))
    const r = Bun.spawnSync(["npm", "install", "--silent", "--no-audit", "--no-fund"], { cwd: cache, stderr: "pipe" })
    if (r.exitCode !== 0) throw new Error(`npm install for the e2e harness failed: ${r.stderr.toString()}`)
  }
  return cache
}

/** Give a project's .opencode dir the shared install so OpenCode doesn't run npm for it. */
export function seedPluginDeps(project: string) {
  if (!OPENCODE) return
  const deps = pluginDeps()
  mkdirSync(join(project, ".opencode"), { recursive: true })
  for (const f of ["package.json", "package-lock.json"]) if (existsSync(join(deps, f))) copyFileSync(join(deps, f), join(project, ".opencode", f))
  symlinkSync(join(deps, "node_modules"), join(project, ".opencode/node_modules"))
}

export function makeProject(dir: string) {
  const project = join(dir, "project")
  mkdirSync(join(project, ".opencode/plugins"), { recursive: true })
  seedPluginDeps(project)
  const reportPath = join(dir, "report.jsonl")
  writeFileSync(
    join(project, ".opencode/plugins/harness.ts"),
    `import { appendFileSync } from "fs"
import { createMindPlugin } from ${JSON.stringify(join(ROOT, "src/plugin.ts"))}
const report = (x) => appendFileSync(${JSON.stringify(reportPath)}, JSON.stringify(x) + "\\n")
export const Harness = async (input) => {
  // MIND_E2E_SESSIONS: { [sessionID]: { parentID?, messages: [{id, role, text}] } } replaces the OpenCode client as session source
  const fake = process.env.MIND_E2E_SESSIONS ? JSON.parse(process.env.MIND_E2E_SESSIONS) : null
  const sessions = fake && {
    session: async (id) => (fake[id] ? { parentID: fake[id].parentID, directory: input.directory } : null),
    messages: async (id) => fake[id]?.messages ?? null,
    turn: async (id) => fake[id]?.turn ?? null,
  }
  // MIND_E2E_REVIEW: { rules?, diff?, claims?, council? } canned replies by role (no model); unset = no reviewer
  const canned = process.env.MIND_E2E_REVIEW ? JSON.parse(process.env.MIND_E2E_REVIEW) : null
  const role = (t) => (t.includes("rule") ? "rules" : t.includes("claims") ? "claims" : t.includes("council") ? "council" : "diff")
  const reviewer = canned && (async (prompt, { title, model }) => {
    report({ phase: "review", title, model, prompt })
    return canned[role(title)] ?? "{}"
  })
  const hooks = await createMindPlugin({ dataDir: ${JSON.stringify(join(dir, "data"))}, reviewer, ...(sessions ? { sessions } : {}) })(input)
  globalThis.__pin = hooks
  const ctx = { sessionID: process.env.MIND_E2E_SESSION ?? "ses_e2e", messageID: "msg_e2e", agent: "build",
                directory: input.directory, worktree: input.worktree, abort: new AbortController().signal, metadata() {}, ask: async () => {} }
  report({ phase: "loaded", pid: process.pid, bun: Bun.version, tools: Object.keys(hooks.tool) })
  for (const call of JSON.parse(process.env.MIND_E2E_CALLS ?? "[]")) {
    // OpenCode swallows exceptions thrown during plugin init (and still exits 0), so report them explicitly
    try {
      const raw = await hooks.tool[call.tool].execute(call.args, ctx)
      report({ phase: "call", tool: call.tool, result: JSON.parse(raw) })
    } catch (e) {
      report({ phase: "call", tool: call.tool, args: call.args, error: String(e?.stack ?? e) })
    }
  }
  // MIND_E2E_HOOKS: [{ hook, input, output }] -> report the mutated output, or the error the hook threw
  for (const h of JSON.parse(process.env.MIND_E2E_HOOKS ?? "[]")) {
    // { write: {path, content} } stands in for the tool itself running between before/after hooks
    if (h.write) { (await import("fs")).writeFileSync(h.write.path, h.write.content); continue }
    try {
      await hooks[h.hook](h.input, h.output)
      report({ phase: "hook", hook: h.hook, output: h.output })
    } catch (e) {
      report({ phase: "hook", hook: h.hook, error: String(e?.message ?? e) })
    }
  }
  for (const ev of JSON.parse(process.env.MIND_E2E_EVENTS ?? "[]")) {
    if (ev.type === "compacting") await hooks["experimental.session.compacting"]?.({ sessionID: ev.sessionID }, { context: [] })
    else await hooks.event?.({ event: ev })
    report({ phase: "event", type: ev.type })
  }
  return {}
}
`,
  )
  return {
    project,
    dataDir: join(dir, "data"),
    reports: () => (existsSync(reportPath) ? readFileSync(reportPath, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []),
    /** Start a fresh OpenCode process that loads the plugin and runs `calls`. */
    async run(calls: Call[], env: Record<string, string> = {}) {
      const p = Bun.spawn([OPENCODE!, "debug", "config"], {
        // PWD: OpenCode resolves the instance directory from $PWD, not the process cwd
        cwd: project, env: { ...process.env, PWD: project, MIND_CONFIG_DIR: join(dir, "mind-config"), MIND_E2E_CALLS: JSON.stringify(calls), ...env }, stdout: "ignore", stderr: "pipe",
      })
      const code = await p.exited
      if (code !== 0) throw new Error(`opencode exited ${code}: ${await new Response(p.stderr).text()}`)
    },
  }
}
