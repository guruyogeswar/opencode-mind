// Memory provider contract. Orchestration never sees this; capabilities use it.
// Implementations: sqlite-fts (now). Embeddings / graph / hybrid later, same contract.
//
// Writes are two-phase because SQLite transactions are synchronous:
//   prepare(req)  async, outside any transaction (validation; later: embeddings, model calls)
//   commit(tx, p) sync, inside the caller's transaction (all row writes happen here)
// The caller commits the invocation's completion in the same transaction, so a memory
// either exists together with a finished invocation, or not at all.
import type { MemoryKind, MemoryStatus, NodeType, Tx } from "../store/store.ts"

/** A write the provider refuses for a reason the caller can fix (bad reference, cycle, missing citation). */
export class MemoryWriteError extends Error {}

export type Citation = { type: Exclude<NodeType, "option">; id: string }

export type MemoryIn = {
  kind: MemoryKind
  title: string
  body: string
  confidence: number
  /** null = global (user-level); undefined = the request's project */
  project?: string | null
  /** Where this came from: evidence, an earlier invocation, another memory, a decision. Required, ≥ 1. */
  derivedFrom: Citation[]
  /** Existing memories this one replaces (caller has decided it is newer/better). */
  supersedes?: string[]
  /** Existing memories this one conflicts with (caller has decided they are incompatible). */
  contradicts?: string[]
}

export type WriteRequest = { project: string; sourceInvocation: string; memories: MemoryIn[] }

export type WriteResult = {
  index: number
  action: "created" | "merged" // merged = identical active memory already existed; reinforced, no new row
  id: string
  superseded: string[]
  contested: string[]
  /** Similar existing memories the caller did not mention: candidates for later adjudication. */
  neighbors: string[]
}

export type RecallQuery = {
  query: string
  project?: string
  kinds?: MemoryKind[]
  k?: number
  includeContested?: boolean // default true: uncertain beliefs are worth surfacing, flagged
  kindWeights?: Partial<Record<MemoryKind, number>>
  now?: number // for deterministic tests
}

export type MemoryHit = {
  id: string
  kind: MemoryKind
  title: string
  body: string
  status: MemoryStatus
  confidence: number
  score: number
  /** Score breakdown, recorded in the trace so "why was this recalled" is answerable. */
  why: Record<string, number | string>
}

export interface MemoryProvider<Prepared = unknown> {
  /** Recorded in capability outputs so the trace says which backend answered. */
  readonly name: string
  recall(q: RecallQuery): Promise<MemoryHit[]>
  prepare(req: WriteRequest): Promise<Prepared>
  commit(tx: Tx, prepared: Prepared): WriteResult[]
}
