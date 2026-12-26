// memory.recall / memory.write. Depend only on the MemoryProvider contract, so the backend
// (FTS today; embeddings, graph or hybrid later) is swapped where the registry is built.
import { z } from "zod"
import { MemoryWriteError, type MemoryProvider } from "../memory/types.ts"
import { CapFailure, type Capability } from "./types.ts"

const Kind = z.enum(["episode", "decision", "belief", "preference", "failure", "strategy", "fact"])
const Status = z.enum(["active", "superseded", "retracted", "contested"])

const RecallIn = z.object({
  query: z.string().min(1),
  project: z.string().optional(),
  kinds: z.array(Kind).optional(),
  k: z.number().int().min(1).max(50).default(5),
  includeContested: z.boolean().optional(),
})
const Hit = z.object({
  id: z.string(), kind: Kind, title: z.string(), body: z.string(), status: Status,
  confidence: z.number(), score: z.number(), why: z.record(z.string(), z.union([z.number(), z.string()])),
})
const RecallOut = z.object({ provider: z.string(), hits: z.array(Hit) })

const Citation = z.object({ type: z.enum(["memory", "evidence", "decision", "invocation"]), id: z.string().min(1) })
const MemoryIn = z.object({
  kind: Kind,
  title: z.string().min(1),
  body: z.string().min(1),
  confidence: z.number().min(0).max(1),
  project: z.string().nullable().optional(),
  derivedFrom: z.array(Citation).min(1),
  supersedes: z.array(z.string()).optional(),
  contradicts: z.array(z.string()).optional(),
})
const WriteIn = z.object({ project: z.string().min(1), memories: z.array(MemoryIn).min(1) })
const WriteOut = z.object({
  provider: z.string(),
  results: z.array(z.object({
    index: z.number(), action: z.enum(["created", "merged"]), id: z.string(),
    superseded: z.array(z.string()), contested: z.array(z.string()), neighbors: z.array(z.string()),
  })),
})

export function memoryCapabilities(provider: MemoryProvider): Capability[] {
  const recall: Capability<z.infer<typeof RecallIn>, z.infer<typeof RecallOut>> = {
    name: "memory.recall", version: 1, effects: ["reads_state", "writes_state"], cost: "free",
    input: RecallIn, output: RecallOut,
    async run(input, ctx) {
      const hits = await provider.recall(input)
      // The hits (incl. bodies) are the snapshot of what this step was shown; use records commit with completion.
      return ctx.atomically((tx) => {
        for (const h of hits) ctx.usedMemory(tx, h.id, h.score)
        return { provider: provider.name, hits }
      })
    },
  }

  const write: Capability<z.infer<typeof WriteIn>, z.infer<typeof WriteOut>> = {
    name: "memory.write", version: 1, effects: ["writes_state"], cost: "free",
    input: WriteIn, output: WriteOut,
    async run(input, ctx) {
      const asPrecondition = (e: unknown) =>
        e instanceof MemoryWriteError ? new CapFailure({ kind: "precondition", detail: e.message }) : e
      let prepared: unknown
      try {
        prepared = await provider.prepare({ project: input.project, sourceInvocation: ctx.invocationId, memories: input.memories })
      } catch (e) {
        throw asPrecondition(e)
      }
      return ctx.atomically((tx) => {
        try {
          return { provider: provider.name, results: provider.commit(tx, prepared) }
        } catch (e) {
          throw asPrecondition(e)
        }
      })
    },
  }

  return [recall, write]
}
