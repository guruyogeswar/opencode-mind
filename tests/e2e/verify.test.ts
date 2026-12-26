// mind_verify through the real plugin in real OpenCode processes, and verification evidence → memory → mind_why.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { makeProject, OPENCODE } from "./harness.ts"

let dir: string
let h: ReturnType<typeof makeProject>
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "mind-e2e-ver-"))
  h = makeProject(dir)
  writeFileSync(join(h.project, "README.md"), "# demo\nhello world\n")
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

test.skipIf(!OPENCODE)("verify passes and fails on observed facts; failure evidence becomes a cited memory; why traces it", async () => {
  await h.run([
    {
      tool: "mind_verify",
      args: { checks: [
        { type: "file", name: "readme greets", path: "README.md", contains: "hello" },
        { type: "command", name: "smoke", argv: ["bash", "-c", "echo ok"], stdoutMatches: "^ok" },
      ] },
    },
    {
      tool: "mind_verify",
      args: { checks: [
        { type: "file", name: "readme exists", path: "README.md" },
        { type: "command", name: "build", argv: ["bash", "-c", "echo 'TypeError: cannot read x of undefined' >&2; exit 1"] },
      ] },
    },
  ])
  const [, good, bad] = h.reports()
  expect([good.error, bad.error]).toEqual([undefined, undefined])
  expect(good.result).toMatchObject({ pass: true })
  expect(good.result.checks.map((c: any) => [c.name, c.pass])).toEqual([["readme greets", true], ["smoke", true]])

  expect(bad.result.pass).toBe(false)
  expect(bad.result.summary).toBe("build: exit code 1, expected 0")
  expect(bad.result.checks.map((c: any) => [c.name, c.pass, c.exitCode])).toEqual([["readme exists", true, undefined], ["build", false, 1]])
  const failEvidence = bad.result.checks[1].evidenceId as string

  // a later process: the model records what it learned, citing the failing check
  await h.run([
    { tool: "mind_remember", args: { statement: "The build fails with 'TypeError: cannot read x of undefined'.", kind: "failure", origin: "model", cite: [failEvidence] } },
  ])
  const remembered = h.reports().at(-1).result
  expect(remembered.ok).toBe(true)
  const memoryId = remembered.memoryId as string

  await h.run([{ tool: "mind_why", args: { id: memoryId } }, { tool: "mind_why", args: { id: failEvidence } }])
  const [whyMem, whyEv] = h.reports().slice(-2).map((r) => r.result)

  // memory rests on two pieces of evidence: the statement, and the observed failing command
  expect(whyMem.memory).toMatchObject({ kind: "failure", confidence: 0.6 }) // model origin → lower default confidence
  const cited = whyMem.derivedFrom.map((d: any) => [d.evidence.kind, d.evidence.ok])
  expect(cited.sort()).toEqual([["cmd", 0], ["note", null]])
  const cmd = whyMem.derivedFrom.find((d: any) => d.evidence.kind === "cmd").evidence
  expect(JSON.parse(cmd.content).result).toMatchObject({ exitCode: 1, stderr: "TypeError: cannot read x of undefined\n" })

  // and from the evidence side: who recorded it, and what cites it
  expect(whyEv.recordedBy.invocation.capability).toBe("verify")
  expect(whyEv.recordedBy.run.strategy).toBe("verify")
  expect(whyEv.citedBy).toEqual([expect.objectContaining({ type: "memory", id: memoryId, rel: "derived_from" })])
}, 120_000)
