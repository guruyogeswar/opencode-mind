// Run lifecycle: start / resume. Mirrors the run status into the Store; the Store
// stays authoritative, the LangGraph thread is just how we pick up where we left off.
import type { Store } from "../store/store.ts"
import { UnsafeReplayError, type Registry, type StepResult } from "../capabilities/invoke.ts"
import type { BunSqliteSaver } from "./checkpointer.ts"
import { buildInterpreter, type RunState, type Step } from "./interpreter.ts"

// Each step is select → invoke → gate (3 super-steps); LangGraph's default limit of 25 would cap runs at ~8 steps.
const RECURSION_LIMIT = 10_000

export function createRuntime(deps: {
  store: Store
  registry: Registry
  checkpointer: BunSqliteSaver
  onStep?: (r: StepResult & { stepKey: string; runId: string }) => void | Promise<void>
}) {
  const { store } = deps
  const graph = buildInterpreter(deps)

  async function drive(runId: string, input: Partial<RunState> | null, allowUnsafeReplay = false) {
    const run = store.getRun(runId)!
    try {
      const final = (await graph.invoke(input, {
        configurable: { thread_id: run.lg_thread_id, allowUnsafeReplay },
        recursionLimit: RECURSION_LIMIT,
      })) as RunState
      store.setRunStatus(runId, final.status === "failed" ? "failed" : "done")
    } catch (e) {
      // Not a capability failure (those are results); the engine or a replay guard stopped us.
      store.setRunStatus(runId, "paused", e instanceof UnsafeReplayError ? `unsafe_replay: ${e.message}` : `error: ${String(e)}`)
    }
    return store.getRun(runId)!
  }

  return {
    start(r: { goalId: string; strategy: string; agenda: Step[] }) {
      const run = store.createRun({ goalId: r.goalId, strategy: r.strategy, agenda: r.agenda })
      return drive(run.id, { runId: run.id, agenda: r.agenda, current: null, last: null, status: "running" })
    },
    /** Continue a paused run from its last checkpoint. */
    resume(runId: string, o: { allowUnsafeReplay?: boolean } = {}) {
      const run = store.getRun(runId)
      if (!run) throw new Error(`run ${runId} not found`)
      if (run.status !== "paused") throw new Error(`run ${runId} is ${run.status}, not paused`)
      store.claimRun(runId)
      return drive(runId, null, o.allowUnsafeReplay)
    },
  }
}

export type Runtime = ReturnType<typeof createRuntime>
