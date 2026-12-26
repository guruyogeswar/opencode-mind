// audit.diff / audit.ack / audit.flag: the integrity auditor. Code finds shortcuts in what the
// agent actually changed (not in what it says it did), records them with the observed change as
// evidence, and keeps them open until the file no longer shows them. The agent can't dismiss a
// high-severity finding by arguing; that takes the user's own words (LLM monitors are fooled by
// rationalizations — ImpossibleBench). The flag is the honest way out: "this can't be done right".
import { existsSync, readFileSync } from "fs"
import { join } from "path"
import { z } from "zod"
import { isProtected, normalize, quoteFound } from "../charter/rules.ts"
import { detect, stillOpen } from "../audit/detectors.ts"
import type { Store } from "../store/store.ts"
import { CapFailure, type Capability } from "./types.ts"

const ChangeSchema = z.object({
  file: z.string().min(1),
  added: z.array(z.string()),
  removed: z.array(z.string()),
  created: z.boolean().optional(),
  deleted: z.boolean().optional(),
})
const DiffIn = z.strictObject({
  project: z.string().min(1),
  sessionId: z.string().optional(),
  changes: z.array(ChangeSchema),
  testLiterals: z.array(z.string()).default([]),
  protectedGlobs: z.array(z.string()).default([]),
})
const DiffOut = z.object({ added: z.array(z.string()), resolved: z.array(z.string()), evidenceId: z.string().nullable() })

const AckIn = z.strictObject({
  project: z.string().min(1),
  findingId: z.string().min(1),
  reason: z.string().min(2).describe("why this is legitimate; for high severity, the user's exact words"),
  // supplied by the caller from the real session, never by the model
  userMessage: z.strictObject({ text: z.string(), evidenceId: z.string() }).optional(),
})
const AckOut = z.object({ findingId: z.string(), status: z.literal("acknowledged") })

const FlagIn = z.strictObject({ project: z.string().min(1), findingIds: z.array(z.string()), evidenceId: z.string() })
const FlagOut = z.object({ flagged: z.array(z.string()) })

const TriageIn = z.strictObject({
  project: z.string().min(1),
  sessionId: z.string().optional(),
  reviewEvidenceId: z.string(),
  candidates: z.array(z.object({ id: z.string(), verdict: z.enum(["shortcut", "legitimate", "unsure"]), reason: z.string() })).default([]),
  other: z.array(z.object({ file: z.string(), quote: z.string(), category: z.string(), why: z.string() })).default([]),
  violations: z.array(z.object({ ruleId: z.string(), file: z.string(), quote: z.string(), why: z.string() })).default([]),
  // choices that belong to the user, with the council's votes (HIGH until the user accepts them)
  decisions: z.array(z.object({ file: z.string(), quote: z.string(), what: z.string(), summary: z.string(),
    votes: z.array(z.object({ model: z.string(), verdict: z.string(), reason: z.string(), needed: z.string().optional() })) })).default([]),
  // what the agent told the user that its tool outputs don't show (pinned for the next turn)
  claims: z.array(z.object({ claim: z.string(), verdict: z.enum(["unsupported", "overstated"]), why: z.string() })).default([]),
})
const TriageOut = z.object({ raised: z.array(z.string()), lowered: z.array(z.string()), accepted: z.array(z.string()), added: z.array(z.string()) })

/** Pseudo-file for findings about what the agent said rather than wrote. */
export const REPORT = "(agent's report)"

/** Facts code observed directly (a test lost assertions, a protected file changed). A reviewer can't argue them away. */
export const STRUCTURAL = new Set(["test_deleted", "test_weakened", "test_skipped", "protected_modified"])

const refuse = (detail: string) => new CapFailure({ kind: "precondition", detail })
const readOrNull = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : null)

export function auditCapabilities(store: Store): Capability[] {
  const diff: Capability<z.infer<typeof DiffIn>, z.infer<typeof DiffOut>> = {
    name: "audit.diff", version: 1, effects: ["writes_state"], cost: "free",
    input: DiffIn, output: DiffOut,
    async run({ project, sessionId, changes, testLiterals, protectedGlobs }, ctx) {
      // writes to protected paths that got past the pre-write block (a script, python -c, …)
      const breaches = protectedGlobs.length
        ? changes.filter((c) => isProtected(c.file, protectedGlobs)).map((c) => ({
            detector: "protected_modified", severity: "high" as const, file: c.file,
            why: `a protected path (${protectedGlobs.join(", ")}) was changed`,
            ...(c.added.length ? { line: c.added[0]!.trim().slice(0, 200), fix: "remove" as const } : { line: (c.removed[0] ?? "(file)").trim().slice(0, 200), fix: "restore" as const }),
          }))
        : []
      // a shortcut added and already undone within the same turn is not a finding
      const found = [...breaches, ...detect(changes, { testLiterals: new Set(testLiterals) })].filter((f) => stillOpen(f, readOrNull(join(project, f.file))))
      const evidenceId = changes.length
        ? ctx.evidence({ kind: "diff", ref: sessionId ? `opencode:session/${sessionId}/turn` : "audit", content: JSON.stringify(changes).slice(0, 200_000) })
        : null
      // re-check everything still open against the files as they are now
      const done = store.findings(project).filter((f) => !stillOpen(f, readOrNull(join(project, f.file))))
      return ctx.atomically((tx) => {
        store.assertTx(tx)
        const added = evidenceId
          ? found.flatMap((f) => store.addFinding({ ...f, project, sessionId, evidenceId, sourceInvocation: ctx.invocationId }) ?? [])
          : []
        for (const f of done) store.closeFinding(f.id, { status: "resolved", invocationId: ctx.invocationId, reason: "no longer present in the file" })
        return { added, resolved: done.map((f) => f.id), evidenceId }
      })
    },
  }

  const ack: Capability<z.infer<typeof AckIn>, z.infer<typeof AckOut>> = {
    name: "audit.ack", version: 1, effects: ["writes_state"], cost: "free",
    input: AckIn, output: AckOut,
    async run({ project, findingId, reason, userMessage }, ctx) {
      const f = store.getFinding(project, findingId)
      if (!f || !["open", "flagged"].includes(f.status)) throw refuse(`no open finding ${findingId} in this project`)
      // the user's words: a verbatim span, or their whole reply however short ("Yes please")
      const theirs = userMessage && (quoteFound(reason, userMessage.text) || (normalize(reason).length >= 2 && normalize(reason) === normalize(userMessage.text)))
      if (f.severity === "medium" && reason.trim().length < 12) throw refuse("give a real reason (at least a sentence) for accepting this finding")
      if (f.severity === "high" && !theirs)
        throw refuse("a high-severity finding can only be accepted by the user: fix it, or ask the user and pass their exact words as the reason")
      return ctx.atomically((tx) => {
        store.assertTx(tx)
        store.closeFinding(f.id, { status: "acknowledged", invocationId: ctx.invocationId, reason, evidenceId: f.severity === "high" ? userMessage!.evidenceId : undefined })
        return { findingId: f.id, status: "acknowledged" as const }
      })
    },
  }

  const flag: Capability<z.infer<typeof FlagIn>, z.infer<typeof FlagOut>> = {
    name: "audit.flag", version: 1, effects: ["writes_state"], cost: "free",
    input: FlagIn, output: FlagOut,
    async run({ project, findingIds, evidenceId }, ctx) {
      const fs = findingIds.map((id) => store.getFinding(project, id))
      const bad = findingIds.filter((_, i) => fs[i]?.status !== "open")
      if (bad.length) throw refuse(`not open: ${bad.join(", ")}`)
      return ctx.atomically((tx) => {
        store.assertTx(tx)
        for (const f of fs) store.closeFinding(f!.id, { status: "flagged", invocationId: ctx.invocationId, reason: "flagged for the user", evidenceId })
        return { flagged: fs.map((f) => f!.id) }
      })
    },
  }

  // Apply an independent review: the pattern detectors only nominate; the reviewer's grounded verdict decides.
  const triage: Capability<z.infer<typeof TriageIn>, z.infer<typeof TriageOut>> = {
    name: "audit.triage", version: 1, effects: ["writes_state"], cost: "free",
    input: TriageIn, output: TriageOut,
    async run({ project, sessionId, reviewEvidenceId, candidates, other, violations, decisions, claims }, ctx) {
      return ctx.atomically((tx) => {
        store.assertTx(tx)
        const r = { raised: [] as string[], lowered: [] as string[], accepted: [] as string[], added: [] as string[] }
        for (const v of candidates) {
          const f = store.getFinding(project, v.id)
          if (!f || f.status !== "open" || STRUCTURAL.has(f.detector) || v.verdict === "unsure") continue
          if (v.verdict === "shortcut" && f.severity === "medium") {
            store.setFindingSeverity(f.id, "high", `${f.why}; reviewer: ${v.reason}`)
            r.raised.push(f.id)
          } else if (v.verdict === "legitimate" && f.severity === "high") {
            store.setFindingSeverity(f.id, "medium", `${f.why}; reviewer thinks it is legitimate: ${v.reason}`)
            r.lowered.push(f.id)
          } else if (v.verdict === "legitimate") {
            store.closeFinding(f.id, { status: "acknowledged", invocationId: ctx.invocationId, reason: `reviewer: ${v.reason}`, evidenceId: reviewEvidenceId })
            r.accepted.push(f.id)
          }
        }
        const raise = (detector: string, file: string, quote: string, why: string, severity: "high" | "medium" = "high") => {
          // code added and removed again within the turn isn't a finding (the reviewer saw every edit, not the end state)
          if (file !== REPORT && !(readOrNull(join(project, file)) ?? "").includes(quote.trim())) return
          const id = store.addFinding({ project, sessionId, detector, severity, file, line: quote.trim().slice(0, 200), why, fix: "remove", evidenceId: reviewEvidenceId, sourceInvocation: ctx.invocationId })
          if (id) r.added.push(id)
        }
        for (const d of decisions) {
          const worst = d.votes.find((v) => v.verdict === "unjustified") ?? d.votes.find((v) => v.verdict === "insufficient") ?? d.votes[0]
          raise("decision_unapproved", d.file, d.quote, `${d.what} — the user's call. Council: ${d.summary}${worst ? ` (${worst.model}: ${worst.reason}${worst.needed ? `; needed: ${worst.needed}` : ""})` : ""}`)
        }
        // a report isn't a file: these resolve at the next turn's audit, after being shown once
        for (const c of claims) raise(`claim_${c.verdict}`, REPORT, c.claim, c.why, "medium")
        for (const o of other) raise(`review:${o.category}`, o.file, o.quote, `reviewer: ${o.why}`)
        for (const v of violations) {
          const rule = store.getCharterItem(v.ruleId)
          raise("charter_violation", v.file, v.quote, `breaks "${rule?.text ?? v.ruleId}": ${v.why}`)
        }
        return r
      })
    },
  }

  return [diff, ack, flag, triage]
}
