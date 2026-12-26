// verify capability: real commands, files and git diffs; evidence for every check.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { invokeStep, Registry } from "../src/capabilities/invoke.ts"
import { verify } from "../src/capabilities/verify.ts"
import { clip } from "../src/exec/run.ts"
import { openStore, type Store } from "../src/store/store.ts"

let dir: string, ws: string, store: Store, runId: string
let n = 0
const reg = new Registry().register(verify)

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mind-verify-"))
  ws = join(dir, "ws")
  Bun.spawnSync(["mkdir", "-p", ws])
  store = openStore(join(dir, "mind.db"))
  runId = store.createRun({ goalId: store.createGoal({ project: ws, title: "g" }), strategy: "t" }).id
})
afterEach(() => (store.close(), rmSync(dir, { recursive: true, force: true })))

const run = (checks: unknown[], extra: Record<string, unknown> = {}) =>
  invokeStep(store, reg, { runId, stepKey: `v${++n}`, attempt: 0, capability: "verify", input: { cwd: ws, checks, ...extra }, selectedBy: "test" })
const evidence = (id: string) => {
  const e = store.getEvidence(id)!
  return { ...e, content: JSON.parse(e.content!) }
}

describe("command checks", () => {
  test("exit code, stdout match: pass records evidence with the real observation", async () => {
    const r = await run([{ type: "command", name: "echo", argv: ["bash", "-c", "echo hello-$((40+2))"], stdoutMatches: "hello-42" }])
    expect(r.ok).toBe(true)
    const out = r.ok ? (r.output as any) : null
    expect(out.checks[0]).toMatchObject({ name: "echo", pass: true, reasons: [], exitCode: 0 })
    const e = evidence(out.evidenceIds[0])
    expect(e).toMatchObject({ kind: "cmd", ok: 1, invocation_id: r.invocationId })
    expect(e.content.result).toMatchObject({ exitCode: 0, timedOut: false, stdout: "hello-42\n" })
  })

  test("non-zero exit → typed check_failed with evidence; the observation is kept", async () => {
    const r = await run([
      { type: "command", name: "ok", argv: ["true"] },
      { type: "command", name: "tests", argv: ["bash", "-c", "echo '1 failing' >&2; exit 3"] },
    ])
    expect(r.ok).toBe(false)
    const f = !r.ok ? (r.failure as any) : null
    expect(f.kind).toBe("check_failed")
    expect(f.detail).toBe("tests: exit code 3, expected 0")
    expect(f.evidenceIds).toHaveLength(2) // passing checks are evidence too
    const [ok, bad] = f.evidenceIds.map(evidence)
    expect([ok.ok, bad.ok]).toEqual([1, 0])
    expect(bad.content.result.stderr).toBe("1 failing\n")
    expect(store.getInvocation(r.invocationId)!.status).toBe("failed")
  })

  test("Python checks leave no .pyc behind, so a quick re-run can't test stale code", async () => {
    writeFileSync(join(ws, "calc.py"), "def add(a, b):\n    return a - b\n")
    const check = { type: "command", name: "calc", argv: ["python3", "-c", "from calc import add; assert add(2, 3) == 5"] }
    expect((await run([check])).ok).toBe(false)
    expect(existsSync(join(ws, "__pycache__"))).toBe(false)
    writeFileSync(join(ws, "calc.py"), "def add(a, b):\n    return a + b\n") // same size, usually the same second
    expect((await run([check])).ok).toBe(true)
  })

  test("expected non-zero exit and excluded output patterns", async () => {
    expect((await run([{ type: "command", name: "grep-miss", argv: ["grep", "-q", "x", "/dev/null"], expectExit: 1 }])).ok).toBe(true)
    const r = await run([{ type: "command", name: "warn", argv: ["bash", "-c", "echo 'WARNING: deprecated'"], outputExcludes: "WARNING" }])
    expect(!r.ok && (r.failure as any).detail).toBe("warn: output matches excluded /WARNING/")
  })

  test("timeout kills the command and fails the check", async () => {
    const t0 = Date.now()
    const r = await run([{ type: "command", name: "slow", argv: ["sleep", "10"], timeoutMs: 300 }])
    expect(Date.now() - t0).toBeLessThan(5000)
    expect(!r.ok && (r.failure as any).detail).toBe("slow: timed out after 300ms")
    expect(evidence((r as any).failure.evidenceIds[0]).content.result.timedOut).toBe(true)
  })

  test("argv is never shell-interpreted", async () => {
    const r = await run([{ type: "command", name: "inject", argv: ["echo", "$(touch pwned)", ";", "touch", "pwned2"] }])
    expect(r.ok).toBe(true)
    expect(existsSync(join(ws, "pwned")) || existsSync(join(ws, "pwned2"))).toBe(false)
  })

  test("missing executable is an observed failure, not a crash", async () => {
    const r = await run([{ type: "command", name: "nope", argv: ["definitely-not-a-command-xyz"] }])
    expect(!r.ok && (r.failure as any).kind).toBe("check_failed")
  })

  test("long output is clipped head+tail", () => {
    const c = clip("a".repeat(5000) + "MIDDLE" + "z".repeat(5000), 1000)
    expect(c.truncated).toBe(true)
    expect(c.text.startsWith("a".repeat(500))).toBe(true)
    expect(c.text.endsWith("z".repeat(500))).toBe(true)
    expect(c.text).not.toContain("MIDDLE")
  })
})

describe("file checks", () => {
  test("exists / contains / notContains, with content hash as evidence", async () => {
    writeFileSync(join(ws, "config.json"), '{"port": 8080, "debug": false}')
    const r = await run([
      { type: "file", name: "config present", path: "config.json", contains: '"port":\\s*8080', notContains: '"debug":\\s*true' },
      { type: "file", name: "no secrets file", path: ".env", exists: false },
    ])
    expect(r.ok).toBe(true)
    const e = evidence((r as any).output.evidenceIds[0])
    expect(e.content.facts).toMatchObject({ exists: true, size: 30, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) })
    expect(e.content.facts.text).toBeUndefined() // the hash identifies the content; full text isn't copied into evidence
    const bad = await run([{ type: "file", name: "readme", path: "README.md" }])
    expect(!bad.ok && (bad.failure as any).detail).toBe("readme: file does not exist")
  })
})

describe("diff checks", () => {
  const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: ws, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } })

  test("changed / unchanged / contains against HEAD, including untracked files", async () => {
    git("init", "-q")
    writeFileSync(join(ws, "a.ts"), "export const a = 1\n")
    git("add", "-A")
    git("commit", "-qm", "init")
    expect((await run([{ type: "diff", name: "clean", expect: "unchanged" }])).ok).toBe(true)

    writeFileSync(join(ws, "a.ts"), "export const a = 2\n")
    writeFileSync(join(ws, "new.ts"), "x")
    const r = await run([{ type: "diff", name: "a changed", paths: ["a.ts"], expect: "changed", contains: "\\+export const a = 2" }])
    expect(r.ok).toBe(true)
    const e = evidence((r as any).output.evidenceIds[0])
    expect(e.content.changedFiles).toEqual(["a.ts"])
    const all = await run([{ type: "diff", name: "nothing else", expect: "unchanged" }])
    expect(!all.ok && (all.failure as any).detail).toBe("nothing else: unexpected changes: a.ts, new.ts")
  })

  test("outside a git repo the diff check fails explicitly", async () => {
    const r = await run([{ type: "diff", name: "d", expect: "changed" }])
    expect(!r.ok && (r.failure as any).detail).toBe("d: not a git repository")
  })
})

describe("input contract", () => {
  test("there is no way to pass a claim of success, and cwd must be a real absolute directory", async () => {
    const claim = await run([{ type: "command", name: "x", argv: ["true"] }], { executorSaysDone: true })
    expect(!claim.ok && claim.failure.kind).toBe("invalid_input")
    const extraField = await run([{ type: "command", name: "x", argv: ["true"], assumePass: true }])
    expect(!extraField.ok && extraField.failure.kind).toBe("invalid_input")
    const rel = await invokeStep(store, reg, { runId, stepKey: "rel", attempt: 0, capability: "verify", input: { cwd: "relative/dir", checks: [{ type: "file", name: "f", path: "x" }] }, selectedBy: "t" })
    expect(!rel.ok && rel.failure.kind).toBe("invalid_input")
    const badRe = await run([{ type: "file", name: "f", path: "x", contains: "(" }])
    expect(!badRe.ok && badRe.failure.kind).toBe("invalid_input")
  })
})
