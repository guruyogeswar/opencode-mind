// verify: deterministic checks against the real workspace. Usable on its own (no planner needed).
// It observes (commands, files, diffs), records one evidence row per check, and judges each check
// against explicit expectations. It has no input for anyone's claim of success: the input schema
// is strict, so "the executor says it's done" cannot even be passed in.
import { isAbsolute } from "path"
import { existsSync, statSync } from "fs"
import { z } from "zod"
import { fileFacts, gitDiff, runCommand } from "../exec/run.ts"
import { CapFailure, type Capability } from "./types.ts"

const Regex = z.string().refine((s) => {
  try {
    new RegExp(s)
    return true
  } catch {
    return false
  }
}, "invalid regular expression")

const CommandCheck = z.strictObject({
  type: z.literal("command"),
  name: z.string().min(1),
  argv: z.array(z.string()).min(1).describe('run without a shell; for shell syntax use ["bash","-c","..."]'),
  expectExit: z.number().int().default(0),
  stdoutMatches: Regex.optional(),
  outputExcludes: Regex.optional().describe("fail if stdout or stderr matches"),
  timeoutMs: z.number().int().min(100).max(30 * 60_000).default(120_000),
})
const FileCheck = z.strictObject({
  type: z.literal("file"),
  name: z.string().min(1),
  path: z.string().min(1),
  exists: z.boolean().default(true),
  contains: Regex.optional(),
  notContains: Regex.optional(),
})
const DiffCheck = z.strictObject({
  type: z.literal("diff"),
  name: z.string().min(1),
  paths: z.array(z.string()).default([]),
  expect: z.enum(["changed", "unchanged"]),
  contains: Regex.optional().describe("the diff must match"),
  notContains: Regex.optional().describe("the diff must NOT match (e.g. added magic numbers: ^\\+.*\\b\\d+\\.\\d+)"),
})
export const Check = z.discriminatedUnion("type", [CommandCheck, FileCheck, DiffCheck])
export type Check = z.input<typeof Check>

const VerifyIn = z.strictObject({
  cwd: z.string().refine((p) => isAbsolute(p) && existsSync(p) && statSync(p).isDirectory(), "cwd must be an existing absolute directory"),
  checks: z.array(Check).min(1),
})
const CheckResult = z.object({
  name: z.string(), type: z.enum(["command", "file", "diff"]), pass: z.boolean(), reasons: z.array(z.string()), evidenceId: z.string(),
  exitCode: z.number().nullable().optional(),
})
const VerifyOut = z.object({ pass: z.literal(true), checks: z.array(CheckResult), evidenceIds: z.array(z.string()) })
export type CheckResult = z.infer<typeof CheckResult>

export const verify: Capability<z.infer<typeof VerifyIn>, z.infer<typeof VerifyOut>> = {
  name: "verify", version: 1, effects: ["workspace"], cost: "cheap", // commands may touch the workspace
  input: VerifyIn, output: VerifyOut,
  async run({ cwd, checks }, ctx) {
    const results = await runChecks(cwd, checks, ctx.evidence)
    const evidenceIds = results.map((r) => r.evidenceId)
    const failed = results.filter((r) => !r.pass)
    if (failed.length)
      throw new CapFailure({ kind: "check_failed", detail: failed.map((r) => `${r.name}: ${r.reasons.join("; ")}`).join(" | "), evidenceIds })
    return { pass: true as const, checks: results, evidenceIds }
  },
}

type EvidenceSink = (e: { kind: "cmd" | "file" | "diff"; ref: string; content: string; ok: boolean }) => string

/** Run checks against the workspace, recording one evidence row per check. Shared by verify and charter.check. */
export async function runChecks(cwd: string, checks: z.output<typeof Check>[], evidence: EvidenceSink): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  for (const c of checks) {
    const reasons: string[] = []
    if (c.type === "command") {
      const r = await runCommand(c.argv, { cwd, timeoutMs: c.timeoutMs })
      if (r.timedOut) reasons.push(`timed out after ${c.timeoutMs}ms`)
      else if (r.exitCode !== c.expectExit) reasons.push(`exit code ${r.exitCode ?? `signal ${r.signal}`}, expected ${c.expectExit}`)
      if (c.stdoutMatches && !new RegExp(c.stdoutMatches).test(r.stdout)) reasons.push(`stdout does not match /${c.stdoutMatches}/`)
      if (c.outputExcludes && new RegExp(c.outputExcludes).test(r.stdout + r.stderr)) reasons.push(`output matches excluded /${c.outputExcludes}/`)
      const pass = reasons.length === 0
      const evidenceId = evidence({ kind: "cmd", ref: `${c.argv.join(" ")} (in ${cwd})`, content: JSON.stringify({ check: c, result: r, reasons }), ok: pass })
      results.push({ name: c.name, type: "command", pass, reasons, evidenceId, exitCode: r.exitCode })
    } else if (c.type === "file") {
      const f = fileFacts(cwd, c.path)
      if (f.exists !== c.exists) reasons.push(c.exists ? "file does not exist" : "file exists but should not")
      if (f.exists && c.contains && !new RegExp(c.contains).test(f.text!)) reasons.push(`does not contain /${c.contains}/`)
      if (f.exists && c.notContains && new RegExp(c.notContains).test(f.text!)) reasons.push(`contains forbidden /${c.notContains}/`)
      const pass = reasons.length === 0
      const { text: _omit, ...facts } = f
      const evidenceId = evidence({ kind: "file", ref: f.path, content: JSON.stringify({ check: c, facts, reasons }), ok: pass })
      results.push({ name: c.name, type: "file", pass, reasons, evidenceId })
    } else {
      const d = await gitDiff(cwd, c.paths)
      if (!d.isRepo) reasons.push("not a git repository")
      else if (c.expect === "changed" && d.changedFiles.length === 0) reasons.push("no changes found")
      else if (c.expect === "unchanged" && d.changedFiles.length > 0) reasons.push(`unexpected changes: ${d.changedFiles.join(", ")}`)
      if (d.isRepo && c.contains && !new RegExp(c.contains).test(d.diff)) reasons.push(`diff does not match /${c.contains}/`)
      if (d.isRepo && c.notContains) {
        const hit = d.diff.split("\n").find((l) => new RegExp(c.notContains!).test(l))
        if (hit) reasons.push(`diff contains forbidden /${c.notContains}/: ${hit.slice(0, 120)}`)
      }
      const pass = reasons.length === 0
      const evidenceId = evidence({
        kind: "diff", ref: `git diff HEAD -- ${c.paths.join(" ") || "."} (in ${cwd})`,
        content: JSON.stringify({ check: c, changedFiles: d.changedFiles, stat: d.stat, diff: d.diff, truncated: d.truncated, reasons }), ok: pass,
      })
      results.push({ name: c.name, type: "diff", pass, reasons, evidenceId })
    }
  }
  return results
}
