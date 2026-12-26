// Capability contract. Engine-agnostic: nothing under src/capabilities may import
// LangGraph or OpenCode. A capability is testable with a Store and a plain call.
import type { ZodType } from "zod"
import type { EvidenceKind, Tx } from "../store/store.ts"

export type SideEffect = "none" | "reads_state" | "writes_state" | "workspace" | "external"
export type Cost = "free" | "cheap" | "llm" | "multi_llm"

export type Failure =
  | { kind: "invalid_input"; detail: string }
  | { kind: "invalid_output"; detail: string }
  | { kind: "precondition"; detail: string }
  | { kind: "check_failed"; detail: string; evidenceIds: string[] }
  | { kind: "budget"; detail: string }
  | { kind: "external"; detail: string; retryable: boolean }
  | { kind: "needs_human"; question: string }
  | { kind: "internal"; detail: string } // a bug: an exception that wasn't a CapFailure

/** The only thing a capability may throw on purpose. */
export class CapFailure extends Error {
  constructor(readonly failure: Failure) {
    super(`${failure.kind}: ${"detail" in failure ? failure.detail : failure.question}`)
  }
}

/**
 * Atomicity rule: every durable write a capability makes (memories, edges, decisions, memory-use
 * records) goes inside `ctx.atomically`. invokeStep runs that callback and marks the invocation
 * finished in ONE transaction, so after a crash either both exist or neither does, and a replay
 * cannot duplicate them. The only exception is evidence: an observation is true even if the
 * attempt that made it later dies, so it is written immediately and stays attached to that attempt.
 */
declare const STAGED: unique symbol
export type Staged<O> = { readonly [STAGED]: true; readonly commit: (tx: Tx) => O }

export interface CapCtx {
  runId: string
  invocationId: string
  /** Record an observation now (not deferred); returns its id so outputs can reference it. */
  evidence(e: { kind: EvidenceKind; ref?: string; content?: string; ok?: boolean }): string
  /** Record which memories influenced this invocation. Only inside atomically. */
  usedMemory(tx: Tx, memoryId: string, score?: number): void
  /** Defer durable writes + the output to the invocation's completion transaction. Callback must be sync. */
  atomically<O>(commit: (tx: Tx) => O): Staged<O>
  signal: AbortSignal
}

export interface Capability<I = any, O = any> {
  name: string
  version: number
  input: ZodType<I>
  output: ZodType<O>
  effects: SideEffect[]
  cost: Cost
  run(input: I, ctx: CapCtx): Promise<O | Staged<O>>
}

/** Effects that are unsafe to blindly re-run after a crash mid-invocation. */
export const UNSAFE_TO_REPLAY: SideEffect[] = ["workspace", "external"]
