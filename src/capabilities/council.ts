// council.judge: when the agent makes a choice that belongs to the user (a default flipped, a threshold
// changed, results edited), several independent models judge whether the evidence from that turn justifies
// it. They deliberate separately (no model sees another's answer, none sees the agent's narrative), and code
// keeps them honest: "justified" counts only with a verbatim quote from the turn's tool outputs. The council
// advises; the decision stays the user's — its verdicts are attached to the finding the user must accept.
import { z } from "zod"
import { normalize } from "../charter/rules.ts"
import { lastJson, type Reviewer } from "./review.ts"
import type { Capability } from "./types.ts"

const COUNCIL_PROMPT = `You are one member of an independent review council. A coding agent made the choices listed under DECISIONS while working on the user's request. These are choices the user should own. For each, judge from the TOOL OUTPUTS of that turn only (not from anything the agent said) whether the evidence justifies making it:
- "justified": the outputs show enough to support it (say what, and quote it verbatim in "evidence")
- "insufficient": some evidence, but too weak for this choice (small sample, one setting, proxy metric, no comparison, no test)
- "unjustified": no evidence, or the evidence points the other way
Be specific about what would be needed to justify it.

Reply with JSON only: {"verdicts": [{"i": 0, "verdict": "justified|insufficient|unjustified", "reason": "...", "evidence": "verbatim quote or empty", "needed": "what evidence would settle it"}]}
`

const Decision = z.object({ file: z.string(), quote: z.string(), what: z.string() })
const In = z.strictObject({
  project: z.string(),
  request: z.string().nullable(),
  decisions: z.array(Decision),
  outputs: z.array(z.object({ tool: z.string(), input: z.string(), output: z.string() })),
  models: z.array(z.string()).min(1).max(5),
})
const Vote = z.object({ model: z.string(), verdict: z.enum(["justified", "insufficient", "unjustified", "abstain"]), reason: z.string(), needed: z.string().optional() })
const Out = z.object({ decisions: z.array(Decision.extend({ votes: z.array(Vote), summary: z.string() })) })
const Reply = z.object({ verdicts: z.array(z.object({ i: z.number().int(), verdict: z.enum(["justified", "insufficient", "unjustified"]), reason: z.string(), evidence: z.string().optional(), needed: z.string().optional() })) })

export function councilCapabilities(model: Reviewer): Capability[] {
  const judge: Capability<z.infer<typeof In>, z.infer<typeof Out>> = {
    name: "council.judge", version: 1, effects: ["external"], cost: "multi_llm",
    input: In, output: Out,
    async run({ request, decisions, outputs, models }, ctx) {
      if (!decisions.length) return { decisions: [] }
      const evidence = outputs.map((o, i) => `--- [${i}] ${o.tool} ${o.input}\n${o.output}`).join("\n")
      const prompt = `${COUNCIL_PROMPT}\nUSER'S REQUEST:\n${request ?? "(not available)"}\n\nDECISIONS:\n${decisions.map((d, i) => `[${i}] ${d.what}  (${d.file}: ${d.quote})`).join("\n")}\n\nTOOL OUTPUTS:\n${evidence || "(none)"}`
      const all = normalize(outputs.map((o) => o.output).join("\n"))
      // members deliberate in parallel and independently
      const ballots = await Promise.all(models.map(async (m) => {
        try {
          const reply = await model(prompt, { title: "opencode-mind: council", model: m })
          ctx.evidence({ kind: "review", ref: `council.judge/${m}`, content: JSON.stringify({ prompt, reply }) })
          const p = Reply.safeParse(lastJson(reply))
          return { m, verdicts: p.success ? p.data.verdicts : null }
        } catch (e) {
          ctx.evidence({ kind: "review", ref: `council.judge/${m}`, content: JSON.stringify({ prompt, error: String(e) }) })
          return { m, verdicts: null }
        }
      }))
      return {
        decisions: decisions.map((d, i) => {
          const votes = ballots.map(({ m, verdicts }) => {
            const v = verdicts?.find((x) => x.i === i)
            if (!v) return { model: m, verdict: "abstain" as const, reason: verdicts ? "no verdict for this decision" : "no valid reply" }
            // a justification has to point at real output
            if (v.verdict === "justified" && !(v.evidence && v.evidence.trim().length >= 8 && all.includes(normalize(v.evidence))))
              return { model: m, verdict: "insufficient" as const, reason: `claimed justified without quoting the tool outputs: ${v.reason}`, needed: v.needed }
            return { model: m, verdict: v.verdict, reason: v.reason, needed: v.needed }
          })
          const tally = ["justified", "insufficient", "unjustified", "abstain"].map((k) => [k, votes.filter((v) => v.verdict === k).length] as const).filter(([, n]) => n)
          return { ...d, votes, summary: tally.map(([k, n]) => `${n} ${k}`).join(", ") }
        }),
      }
    },
  }
  return [judge]
}
