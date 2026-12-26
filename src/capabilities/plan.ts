// plan.add / plan.check / plan.drop: the plan is data held by code, closed only by evidence.
// Grounding: agents follow plans given as context in only 22–45% of trajectories, worse as plans grow
// ("Do LLM Agents Execute the Plans They Declare?", arXiv 2609.38108) — so the plan lives here and only
// the current step is pinned. Anthropic's long-running harness: requirements start failing and are
// marked passing only after testing — so a step closes only when its acceptance checks pass, run by
// code, never on the agent's say-so. Reproduction-first lifted success 24%→77% on fix tasks — so a
// check that already passes when the step is planned is refused: it couldn't show the work happened.
import { z } from "zod"
import type { Store } from "../store/store.ts"
import { CapFailure, type Capability } from "./types.ts"
import { Check, runChecks } from "./verify.ts"

const StepIn = z.strictObject({
  title: z.string().min(3).max(200),
  why: z.string().max(1000).optional(),
  acceptance: z.array(Check).min(1).describe("checks that FAIL now and must PASS when the step is done"),
})
const AddIn = z.strictObject({ project: z.string().min(1), cwd: z.string().min(1), steps: z.array(StepIn).min(1).max(20) })
const AddOut = z.object({
  added: z.array(z.object({ id: z.string(), title: z.string() })),
  refused: z.array(z.object({ title: z.string(), reason: z.string() })),
  active: z.string().nullable(),
})

const CheckIn = z.strictObject({ project: z.string().min(1), cwd: z.string().min(1) })
const CheckOut = z.object({
  step: z.object({ id: z.string(), title: z.string() }).nullable(),
  status: z.enum(["none", "done", "not_yet", "blocked"]),
  reasons: z.array(z.string()),
  next: z.object({ id: z.string(), title: z.string() }).nullable(),
})

const DropIn = z.strictObject({
  project: z.string().min(1),
  stepId: z.string(),
  reason: z.string().min(3),
  // the user approved this exact drop in OpenCode's permission prompt (the caller asks; the model can't answer it)
  consent: z.strictObject({ via: z.literal("permission"), evidenceId: z.string() }),
})
const DropOut = z.object({ dropped: z.string(), next: z.string().nullable() })

const refuse = (detail: string) => new CapFailure({ kind: "precondition", detail })

export function planCapabilities(store: Store): Capability[] {
  const add: Capability<z.infer<typeof AddIn>, z.infer<typeof AddOut>> = {
    name: "plan.add", version: 1, effects: ["workspace"], cost: "cheap", // acceptance commands run once here
    input: AddIn, output: AddOut,
    async run({ project, cwd, steps }, ctx) {
      const planned: { title: string; why?: string; acceptance: unknown[]; red: string[] }[] = []
      const refused: { title: string; reason: string }[] = []
      for (const st of steps) {
        const checks = st.acceptance.map((c) => Check.parse(c))
        const results = await runChecks(cwd, checks, ctx.evidence)
        const vacuous = results.filter((r) => r.pass)
        if (vacuous.length)
          refused.push({ title: st.title, reason: `acceptance check(s) already pass before any work: ${vacuous.map((r) => r.name).join(", ")} — they can't show this step got done; write a check that fails now` })
        else planned.push({ title: st.title, why: st.why, acceptance: checks, red: results.map((r) => r.evidenceId) })
      }
      return ctx.atomically((tx) => {
        store.assertTx(tx)
        const added = planned.map((p) => ({
          id: store.addStep({ project, title: p.title, why: p.why, acceptance: p.acceptance, redEvidence: p.red, sourceInvocation: ctx.invocationId }),
          title: p.title,
        }))
        return { added, refused, active: store.activateNext(project)?.id ?? null }
      })
    },
  }

  const check: Capability<z.infer<typeof CheckIn>, z.infer<typeof CheckOut>> = {
    name: "plan.check", version: 1, effects: ["workspace"], cost: "cheap",
    input: CheckIn, output: CheckOut,
    async run({ project, cwd }, ctx) {
      const [step] = store.steps(project, ["active"])
      if (!step) return { step: null, status: "none" as const, reasons: [], next: null }
      const results = await runChecks(cwd, step.acceptance.map((c) => Check.parse(c)), ctx.evidence)
      const failing = results.filter((r) => !r.pass)
      // passing checks don't count while the audit holds a HIGH finding (e.g. the test was weakened to pass)
      const high = store.findings(project, ["open"]).filter((f) => f.severity === "high")
      const short = { id: step.id, title: step.title }
      if (failing.length) return { step: short, status: "not_yet" as const, reasons: failing.flatMap((r) => r.reasons.map((x) => `${r.name}: ${x}`)), next: null }
      if (high.length) return { step: short, status: "blocked" as const, reasons: high.map((f) => `open HIGH finding ${f.detector} in ${f.file}`), next: null }
      return ctx.atomically((tx) => {
        store.assertTx(tx)
        store.closeStep(step.id, { status: "done", invocationId: ctx.invocationId, reason: "acceptance checks passed", greenEvidence: results.map((r) => r.evidenceId) })
        const next = store.activateNext(project)
        return { step: short, status: "done" as const, reasons: [], next: next ? { id: next.id, title: next.title } : null }
      })
    },
  }

  const drop: Capability<z.infer<typeof DropIn>, z.infer<typeof DropOut>> = {
    name: "plan.drop", version: 1, effects: ["writes_state"], cost: "free",
    input: DropIn, output: DropOut,
    async run({ project, stepId, reason }, ctx) {
      const st = store.getStep(project, stepId)
      if (!st || !["todo", "active"].includes(st.status)) throw refuse(`no open step ${stepId}`)
      return ctx.atomically((tx) => {
        store.assertTx(tx)
        store.closeStep(st.id, { status: "dropped", invocationId: ctx.invocationId, reason })
        return { dropped: st.id, next: store.activateNext(project)?.id ?? null }
      })
    },
  }

  return [add, check, drop]
}

/** Only the current step is pinned, with its acceptance checks; the rest is a count. */
export function renderPlan(steps: { id: string; title: string; status: string; acceptance: unknown[] }[]) {
  if (!steps.length) return null
  const active = steps.find((s) => s.status === "active")
  const todo = steps.filter((s) => s.status === "todo")
  const done = steps.filter((s) => s.status === "done").length
  const lines = [`<plan maintained-by="opencode-mind"> ${done} done, ${todo.length + (active ? 1 : 0)} open.`]
  if (active) {
    lines.push(`CURRENT STEP [${active.id.slice(-8)}]: ${active.title}`)
    lines.push(`It is done when these pass (code runs them when your turn ends; you cannot mark it done yourself):`)
    for (const c of active.acceptance as { name: string }[]) lines.push(`  - ${c.name}`)
    lines.push("Work on this step only. Don't edit tests or checks to make them pass. To drop or reorder steps, ask the user.")
  } else lines.push("No open steps. If the work isn't finished, plan the remaining steps with mind_plan add.")
  if (todo.length) lines.push(`Next: ${todo.slice(0, 2).map((s) => s.title).join("; ")}${todo.length > 2 ? ` (+${todo.length - 2} more)` : ""}`)
  lines.push("</plan>")
  return lines.join("\n")
}
