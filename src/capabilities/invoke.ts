// Executes one agenda step against the Store. Engine-agnostic and idempotent:
// the Store, not the workflow engine, decides whether a step already happened.
//
// Resume semantics for a given (run, step, attempt):
//   ok / failed row exists   → return the recorded result, do NOT re-run (crash after our commit,
//                              before the engine checkpointed)
//   running row exists       → the previous owner died mid-capability. Mark it 'interrupted'
//                              (kept in the trace) and re-run, unless the capability has
//                              workspace/external effects and replay wasn't explicitly allowed.
//   no row                   → run normally
import { CapFailure, UNSAFE_TO_REPLAY, type Capability, type Failure, type Staged } from "./types.ts"
import type { Store } from "../store/store.ts"

export type StepResult =
  | { ok: true; invocationId: string; output: unknown; replayed: boolean }
  | { ok: false; invocationId: string; failure: Failure; replayed: boolean }

export class UnsafeReplayError extends Error {
  constructor(readonly invocationId: string, readonly capability: string) {
    super(`step was mid-flight in ${capability} (invocation ${invocationId}) when its process died; its effects may be partial. Inspect, then resume with allowUnsafeReplay.`)
  }
}

export class Registry {
  private caps = new Map<string, Capability>()
  register(...caps: Capability[]) {
    for (const c of caps) {
      if (this.caps.has(c.name)) throw new Error(`capability ${c.name} already registered`)
      this.caps.set(c.name, c)
    }
    return this
  }
  get(name: string) {
    const c = this.caps.get(name)
    if (!c) throw new Error(`unknown capability ${name}`)
    return c
  }
  names() {
    return [...this.caps.keys()]
  }
}

export async function invokeStep(
  store: Store,
  registry: Registry,
  s: { runId: string; stepKey: string; attempt: number; capability: string; input: unknown; selectedBy: string; decisionId?: string },
  opts: { allowUnsafeReplay?: boolean; signal?: AbortSignal } = {},
): Promise<StepResult> {
  const cap = registry.get(s.capability)
  const prior = store.findActiveInvocation(s.runId, s.stepKey, s.attempt)
  if (prior?.status === "ok") return { ok: true, invocationId: prior.id, output: prior.output, replayed: true }
  if (prior?.status === "failed") return { ok: false, invocationId: prior.id, failure: prior.failure as Failure, replayed: true }
  if (prior?.status === "running") {
    if (cap.effects.some((e) => UNSAFE_TO_REPLAY.includes(e)) && !opts.allowUnsafeReplay) throw new UnsafeReplayError(prior.id, cap.name)
    store.markInterrupted(prior.id)
  }

  const invocationId = store.beginInvocation({
    runId: s.runId, stepKey: s.stepKey, attempt: s.attempt, capability: cap.name, capVersion: cap.version,
    input: s.input, selectedBy: prior ? "replay" : s.selectedBy, decisionId: s.decisionId,
  })
  const fail = (failure: Failure): StepResult => {
    store.finishInvocation(invocationId, { status: "failed", failure })
    return { ok: false, invocationId, failure, replayed: false }
  }

  const input = cap.input.safeParse(s.input)
  if (!input.success) return fail({ kind: "invalid_input", detail: input.error.message })

  const asFailure = (e: unknown): Failure =>
    e instanceof CapFailure ? e.failure : { kind: "internal", detail: String((e as Error)?.stack ?? e) }

  let raw: unknown
  try {
    raw = await cap.run(input.data, {
      runId: s.runId,
      invocationId,
      evidence: (e) => store.addEvidence({ invocationId, ...e }),
      usedMemory: (tx, memoryId, score) => {
        store.assertTx(tx)
        store.recordMemoryUse(invocationId, memoryId, score)
      },
      atomically: (commit) => ({ [STAGED]: true, commit }) as unknown as Staged<any>,
      signal: opts.signal ?? new AbortController().signal,
    })
  } catch (e) {
    return fail(asFailure(e))
  }

  // Staged writes, output validation and completion commit together or not at all.
  try {
    const output = store.tx((tx) => {
      const produced = isStaged(raw) ? raw.commit(tx) : raw
      const parsed = cap.output.safeParse(produced)
      if (!parsed.success) throw new CapFailure({ kind: "invalid_output", detail: parsed.error.message })
      store.finishInvocation(invocationId, { status: "ok", output: parsed.data })
      return parsed.data
    })
    return { ok: true, invocationId, output, replayed: false }
  } catch (e) {
    return fail(asFailure(e)) // the transaction rolled back: no staged write survives a failed invocation
  }
}

const STAGED = Symbol.for("opencode-mind.staged")
const isStaged = (v: unknown): v is Staged<unknown> => typeof v === "object" && v !== null && STAGED in v
