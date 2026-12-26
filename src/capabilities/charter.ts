// charter.amend / charter.check: the only ways the charter changes or is evaluated.
// The LLM proposes (kind + the user's quote); code disposes: the quote must be in the user's
// actual message (recorded as evidence by the caller), protected paths must be named in it,
// and retiring needs an explicit removal phrase about that rule.
import { z } from "zod"
import type { Store } from "../store/store.ts"
import { globsGrounded, quoteFound, retireAllowed } from "../charter/rules.ts"
import { CapFailure, type Capability } from "./types.ts"
import { Check, runChecks } from "./verify.ts"

const Add = z.strictObject({
  op: z.literal("add"),
  kind: z.enum(["goal", "must", "must_not", "protect", "check"]),
  quote: z.string().min(1).describe("the user's exact words this rule comes from"),
  globs: z.array(z.string().min(1)).optional().describe("protect: paths to block writes to"),
  check: Check.optional().describe("check: an executable verify check"),
})
const Retire = z.strictObject({ op: z.literal("retire"), itemId: z.string(), quote: z.string().min(1) })

const AmendIn = z.strictObject({
  project: z.string().min(1),
  // supplied by the caller from the real session, never by the model
  userMessage: z.strictObject({ text: z.string(), evidenceId: z.string() }),
  change: z.discriminatedUnion("op", [Add, Retire]),
})
const AmendOut = z.object({ op: z.enum(["add", "retire"]), itemId: z.string(), kind: z.string(), text: z.string() })

const CheckIn = z.strictObject({ project: z.string().min(1), cwd: z.string().min(1) })
const CheckOut = z.object({
  checked: z.number(),
  failed: z.array(z.object({ itemId: z.string(), text: z.string(), reasons: z.array(z.string()), evidenceId: z.string() })),
})

const refuse = (detail: string) => new CapFailure({ kind: "precondition", detail })

export function charterCapabilities(store: Store): Capability[] {
  const amend: Capability<z.infer<typeof AmendIn>, z.infer<typeof AmendOut>> = {
    name: "charter.amend", version: 1, effects: ["writes_state"], cost: "free",
    input: AmendIn, output: AmendOut,
    async run({ project, userMessage, change }, ctx) {
      if (!quoteFound(change.quote, userMessage.text))
        throw refuse("the quote is not in the user's message (it must be their exact words, at least 12 characters)")

      if (change.op === "retire") {
        const item = store.getCharterItem(change.itemId)
        if (!item || item.project !== project || item.status !== "active") throw refuse(`no active charter item ${change.itemId} in this project`)
        if (!retireAllowed(change.quote, item.text))
          throw refuse("retiring needs the user to explicitly ask to remove/drop/lift this specific rule")
        return ctx.atomically((tx) => {
          store.assertTx(tx)
          store.retireCharterItem(item.id, ctx.invocationId, change.quote)
          return { op: "retire" as const, itemId: item.id, kind: item.kind, text: item.text }
        })
      }

      let spec: unknown
      if (change.kind === "protect") {
        if (!change.globs?.length) throw refuse("protect needs globs")
        if (!globsGrounded(change.globs, change.quote)) throw refuse("every protected path must be named in the user's words")
        spec = { globs: change.globs }
      } else if (change.kind === "check") {
        if (!change.check) throw refuse("check needs an executable check")
        spec = change.check
      } else if (change.globs || change.check) {
        throw refuse(`${change.kind} takes no globs/check`)
      }
      return ctx.atomically((tx) => {
        store.assertTx(tx)
        const itemId = store.addCharterItem({
          project, kind: change.kind, text: change.quote.trim(), spec, sourceInvocation: ctx.invocationId, evidenceId: userMessage.evidenceId,
        })
        return { op: "add" as const, itemId, kind: change.kind, text: change.quote.trim() }
      })
    },
  }

  const check: Capability<z.infer<typeof CheckIn>, z.infer<typeof CheckOut>> = {
    name: "charter.check", version: 1, effects: ["workspace"], cost: "cheap",
    input: CheckIn, output: CheckOut,
    async run({ project, cwd }, ctx) {
      const items = store.charter(project).filter((i) => i.kind === "check")
      const results = await runChecks(cwd, items.map((i) => ({ ...Check.parse(i.spec), name: i.id })), ctx.evidence)
      return ctx.atomically((tx) => {
        store.assertTx(tx)
        const failed = []
        for (const r of results) {
          const item = items.find((i) => i.id === r.name)!
          store.recordCharterResult({ itemId: item.id, invocationId: ctx.invocationId, ok: r.pass, reasons: r.reasons, evidenceId: r.evidenceId })
          if (!r.pass) failed.push({ itemId: item.id, text: item.text, reasons: r.reasons, evidenceId: r.evidenceId })
        }
        return { checked: results.length, failed }
      })
    },
  }

  return [amend, check]
}
