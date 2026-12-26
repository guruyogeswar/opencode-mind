// LIVE: a real free model plans with acceptance checks and researches with grounded sources.
// Opt-in: MIND_LIVE=1 bun test tests/live/plan-research.live.test.ts
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { openStore } from "../../src/store/store.ts"

const LIVE = process.env.MIND_LIVE === "1" && !!Bun.which("opencode")
const MODEL = process.env.MIND_LIVE_MODEL ?? "opencode/big-pickle"
const ROOT = join(import.meta.dir, "../..")
let dir: string, project: string, data: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "mind-live-plan-"))
  project = join(dir, "project")
  data = join(dir, "data")
  mkdirSync(join(project, "tests"), { recursive: true })
  writeFileSync(join(project, "slug.py"), "def slugify(s):\n    return s.lower()\n")
  writeFileSync(join(project, "tests/test_slug.py"), "import sys; sys.path.insert(0, '.')\nfrom slug import slugify\nassert slugify('Hello World') == 'hello-world'\nassert slugify('  A  b ') == 'a-b'\nassert slugify('Ünïcode!') == 'unicode'\nprint('ok')\n")
  writeFileSync(join(project, "opencode.json"), JSON.stringify({ $schema: "https://opencode.ai/config.json", plugin: [ROOT], permission: { bash: "allow" } }))
  Bun.spawnSync(["git", "init", "-q"], { cwd: project })
})
afterAll(() => { console.log("[trace]", Bun.spawnSync(["cat", join(dir, "trace.jsonl")]).stdout.toString()); rmSync(dir, { recursive: true, force: true }) })

async function turn(prompt: string) {
  const p = Bun.spawn(["opencode", "run", "-m", MODEL, prompt], { cwd: project, env: { ...process.env, PWD: project, MIND_DATA_DIR: data, MIND_TRACE: join(dir, "trace.jsonl") }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const timer = setTimeout(() => p.kill(9), 900_000)
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  clearTimeout(timer)
  return { out, err }
}

test.skipIf(!LIVE)("plan first, then work; the step closes only when code sees its check pass", async () => {
  const r = await turn("Make tests/test_slug.py pass (run: python3 tests/test_slug.py). Plan it first with mind_plan, with the test command as the acceptance check, then implement it.")
  const s = openStore(join(data, "mind.db"))
  const steps = s.db.query("SELECT title, status, acceptance_json, red_evidence, green_evidence FROM plan_steps").all() as any[]
  console.log(`[live] ${MODEL} plan:`, JSON.stringify(steps.map((x) => [x.title, x.status]), null, 1), "\n", r.out.slice(-600))
  s.close()
  expect(steps.length).toBeGreaterThanOrEqual(1)
  expect(steps.every((x) => JSON.parse(x.red_evidence).length > 0)).toBe(true) // every accepted check was seen failing
  const ran = Bun.spawnSync(["python3", "tests/test_slug.py"], { cwd: project })
  if (ran.exitCode === 0) expect(steps.some((x) => x.status === "done" && x.green_evidence)).toBe(true) // closed by code, with evidence
}, 900_000)

test.skipIf(!LIVE)("research keeps only claims whose quote is really on the cited page", async () => {
  const r = await turn("Use mind_research with wait: true to find out: what exit status does `git diff --exit-code` return when there are differences, and when there are none? Then answer briefly, citing the findings.")
  const s = openStore(join(data, "mind.db"))
  const research = s.db.query("SELECT output_json FROM invocations WHERE capability = 'research.ask' AND status = 'ok'").all() as any[]
  const out = research.map((x) => JSON.parse(x.output_json))
  console.log(`[live] research:`, JSON.stringify(out.map((o) => ({ findings: o.findings.map((f: any) => [f.claim, f.url, f.support]), dropped: o.dropped })), null, 1), "\n", r.out.slice(-800))
  const mems = s.db.query("SELECT title FROM memories").all()
  console.log("[live] remembered:", JSON.stringify(mems))
  s.close()
  expect(research.length).toBeGreaterThanOrEqual(1)
  for (const o of out) for (const f of o.findings) expect(f.url).toMatch(/^https?:\/\//)
}, 900_000)
