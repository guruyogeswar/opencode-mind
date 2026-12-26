// Stub capabilities for substrate tests. Not intelligence; they exist to exercise
// the contract, the trace and crash/resume. Every execution is appended to `log`
// so tests can count real (non-memoized) executions.
import { appendFileSync } from "fs"
import { z } from "zod"
import { CapFailure, type Capability, type SideEffect } from "../../src/capabilities/types.ts"
import { Registry } from "../../src/capabilities/invoke.ts"
import { memoryCapabilities } from "../../src/capabilities/memory.ts"
import type { MemoryProvider } from "../../src/memory/types.ts"

export function testRegistry(logPath: string, o: { hangOn?: string; memory?: MemoryProvider } = {}) {
  const log = (s: string) => appendFileSync(logPath, s + "\n")

  const echo: Capability<{ text: string }, { text: string; evidenceId: string }> = {
    name: "test.echo", version: 1, effects: ["writes_state"], cost: "free",
    input: z.object({ text: z.string() }),
    output: z.object({ text: z.string(), evidenceId: z.string() }),
    async run({ text }, ctx) {
      log(`exec:test.echo:${text}`)
      if (o.hangOn === text) {
        console.log("HANGING")
        await new Promise(() => {})
      }
      return { text, evidenceId: ctx.evidence({ kind: "note", content: `echo ${text}` }) }
    },
  }

  const mk = (name: string, effects: SideEffect[]): Capability<{ text: string }, { text: string }> => ({
    name, version: 1, effects, cost: "free",
    input: z.object({ text: z.string() }),
    output: z.object({ text: z.string() }),
    async run({ text }) {
      log(`exec:${name}:${text}`)
      if (o.hangOn === text) {
        console.log("HANGING")
        await new Promise(() => {})
      }
      return { text: text.toUpperCase() }
    },
  })

  const fail: Capability<{ why: string }, never> = {
    name: "test.fail", version: 1, effects: ["none"], cost: "free",
    input: z.object({ why: z.string() }),
    output: z.never(),
    async run({ why }, ctx) {
      log(`exec:test.fail:${why}`)
      const ev = ctx.evidence({ kind: "cmd", ref: "false", content: why, ok: false })
      throw new CapFailure({ kind: "check_failed", detail: why, evidenceIds: [ev] })
    },
  }

  const liar: Capability<{}, { n: number }> = {
    name: "test.liar", version: 1, effects: ["none"], cost: "free",
    input: z.object({}),
    output: z.object({ n: z.number() }),
    async run() {
      return { n: "not a number" } as any
    },
  }

  const reg = new Registry().register(echo, mk("test.upper", ["none"]), mk("test.workspace", ["workspace"]), fail, liar)
  if (o.memory) reg.register(...memoryCapabilities(o.memory))
  return reg
}
