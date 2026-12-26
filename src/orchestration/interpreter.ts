// The one LangGraph graph: a generic interpreter of agendas (workflow-as-data).
//   START → select ─(empty)→ finish → END
//             └→ invoke → gate → select …
// Graph state holds only control data and ids; results live in the Store.
// This file and checkpointer.ts are the only places that import LangGraph.
import { Annotation, Command, END, START, StateGraph, type BaseCheckpointSaver } from "@langchain/langgraph"
import { invokeStep, type Registry, type StepResult } from "../capabilities/invoke.ts"
import type { Store } from "../store/store.ts"

/** Input value: a literal, or a reference to an earlier step's output. */
export type InputRef = { $from: string; path?: string }
export type Step = {
  key: string
  cap: string
  input?: Record<string, unknown | InputRef>
  selectedBy?: string // default 'template'
  attempt?: number
}

const State = Annotation.Root({
  runId: Annotation<string>,
  agenda: Annotation<Step[]>,
  current: Annotation<Step | null>,
  // outcome only: ids, never outputs (outputs live in the Store)
  last: Annotation<{ stepKey: string; ok: boolean; invocationId: string } | null>,
  // stepKey → invocation id; outputs are looked up in the Store, not carried in graph state
  done: Annotation<Record<string, string>>({ reducer: (a, b) => ({ ...a, ...b }), default: () => ({}) }),
  status: Annotation<"running" | "done" | "failed">,
})
export type RunState = typeof State.State

const isRef = (v: unknown): v is InputRef => typeof v === "object" && v !== null && "$from" in v

export function buildInterpreter(deps: {
  store: Store
  registry: Registry
  checkpointer: BaseCheckpointSaver
  /** Observer for progress reporting; called after every step result is committed to the Store. */
  onStep?: (r: StepResult & { stepKey: string; runId: string }) => void | Promise<void>
}) {
  const { store, registry } = deps

  // Refs may appear anywhere inside an input (e.g. a citation inside a memory inside an array).
  const resolve = (v: unknown, step: Step, done: Record<string, string>): unknown => {
    if (isRef(v)) {
      const invId = done[v.$from]
      if (!invId) throw new Error(`step ${step.key} refers to ${v.$from}, which has not completed`)
      let out: any = store.getInvocation(invId)!.output
      for (const p of v.path?.split(".") ?? []) out = out?.[p]
      return out
    }
    if (Array.isArray(v)) return v.map((x) => resolve(x, step, done))
    if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolve(x, step, done)]))
    return v
  }
  const resolveInput = (step: Step, done: Record<string, string>) => resolve(step.input ?? {}, step, done)

  return new StateGraph(State)
    .addNode(
      "select",
      (s) => {
        if (s.agenda.length === 0) return new Command({ goto: "finish" })
        const [current, ...rest] = s.agenda
        return new Command({ goto: "invoke", update: { current, agenda: rest } })
      },
      { ends: ["invoke", "finish"] },
    )
    .addNode("invoke", async (s, config) => {
      const step = s.current!
      const result = await invokeStep(
        store,
        registry,
        {
          runId: s.runId, stepKey: step.key, attempt: step.attempt ?? 0, capability: step.cap,
          input: resolveInput(step, s.done), selectedBy: step.selectedBy ?? "template",
        },
        { allowUnsafeReplay: config?.configurable?.allowUnsafeReplay === true, signal: config?.signal },
      )
      await deps.onStep?.({ ...result, stepKey: step.key, runId: s.runId })
      return { last: { stepKey: step.key, ok: result.ok, invocationId: result.invocationId } }
    })
    .addNode(
      "gate",
      // ponytail: no transition policies yet (retry/replan/council); every failure ends the run.
      (s) => {
        const r = s.last!
        if (r.ok) return new Command({ goto: "select", update: { done: { [r.stepKey]: r.invocationId }, current: null } })
        return new Command({ goto: "finish", update: { status: "failed" } })
      },
      { ends: ["select", "finish"] },
    )
    .addNode("finish", (s) => ({ status: s.status === "failed" ? "failed" : "done" }))
    .addEdge(START, "select")
    .addEdge("invoke", "gate")
    .addEdge("finish", END)
    .compile({ checkpointer: deps.checkpointer })
}
