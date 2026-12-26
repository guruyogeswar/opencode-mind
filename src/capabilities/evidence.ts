// evidence.note: record an external statement (something a user or model said, or a captured
// session excerpt) as evidence, so memories and decisions can cite it.
import { z } from "zod"
import type { Capability } from "./types.ts"

const Source = z.object({
  origin: z.enum(["user", "model", "capture"]),
  sessionId: z.string().optional(),
  messageId: z.string().optional(),
  agent: z.string().optional(),
  rule: z.string().optional(), // which capture rule matched, for origin=capture
})
const NoteIn = z.object({
  text: z.string().min(1).max(10_000),
  source: Source,
  /** Surrounding text that shows where the statement came from (e.g. the user message that triggered it). */
  context: z.string().max(4_000).optional(),
})
const NoteOut = z.object({ evidenceId: z.string() })

export type NoteSource = z.infer<typeof Source>

/** Stable reference to where a statement was observed. */
export const noteRef = (s: NoteSource) =>
  s.sessionId ? `opencode:session/${s.sessionId}${s.messageId ? `/message/${s.messageId}` : ""}` : `origin:${s.origin}`

export const evidenceNote: Capability<z.infer<typeof NoteIn>, z.infer<typeof NoteOut>> = {
  name: "evidence.note", version: 1, effects: ["writes_state"], cost: "free",
  input: NoteIn, output: NoteOut,
  async run({ text, source, context }, ctx) {
    // Evidence is written immediately by design (an observation stays true even if a later step fails).
    const evidenceId = ctx.evidence({ kind: "note", ref: noteRef(source), content: JSON.stringify({ text, source, context }) })
    return { evidenceId }
  },
}
