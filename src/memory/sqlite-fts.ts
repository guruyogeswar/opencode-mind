// MemoryProvider over our SQLite store using FTS5. No embeddings.
import type { Memory, MemoryKind, Store, Tx } from "../store/store.ts"
import { MemoryWriteError, type MemoryHit, type MemoryIn, type MemoryProvider, type RecallQuery, type WriteRequest, type WriteResult } from "./types.ts"

export type FtsOptions = {
  halfLifeDays: number // recency halves every N days
  recencyFloor: number // old memories never drop below this recency factor
  contestedFactor: number // contested memories are surfaced, but down-weighted
  candidatePool: number // FTS rows considered before re-ranking
}
const DEFAULTS: FtsOptions = { halfLifeDays: 30, recencyFloor: 0.25, contestedFactor: 0.5, candidatePool: 50 }
const DAY = 86_400_000

/** Free text → safe FTS5 query: quoted terms OR-ed (FTS syntax chars in user text can't break the query). */
export function toFtsQuery(text: string) {
  const terms = [...new Set((text.toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? []).slice(0, 32))]
  return terms.length ? terms.map((t) => `"${t}"`).join(" OR ") : null
}

type Prepared = { project: string; sourceInvocation: string; memories: MemoryIn[] }

export class SqliteFtsMemory implements MemoryProvider<Prepared> {
  readonly name = "sqlite-fts"
  private o: FtsOptions
  constructor(private store: Store, opts: Partial<FtsOptions> = {}) {
    this.o = { ...DEFAULTS, ...opts }
  }

  async recall(q: RecallQuery): Promise<MemoryHit[]> {
    const match = toFtsQuery(q.query)
    if (!match) return []
    const now = q.now ?? Date.now()
    const rows = this.store.searchMemories(match, { project: q.project, limit: this.o.candidatePool, includeInactive: true })
    if (!rows.length) return []
    // bm25 is negative, lower = better. ponytail: relevance is relative to the best hit of THIS query,
    // so scores rank within a query but aren't comparable across queries; calibrate when hybrid retrieval lands.
    const best = Math.min(...rows.map((r) => r.rank))

    const byTarget = new Map<string, MemoryHit>()
    for (const row of rows) {
      let target: Memory | null = row
      let via: string | undefined
      if (row.status === "superseded") {
        target = this.store.currentMemory(row.id) // a hit on an old version surfaces the current one
        via = row.id
      }
      if (!target || target.status === "retracted" || target.status === "superseded") continue
      if (target.status === "contested" && q.includeContested === false) continue
      if (q.kinds && !q.kinds.includes(target.kind)) continue

      const relevance = best < 0 ? row.rank / best : 1
      const ageDays = Math.max(0, now - target.created_at) / DAY
      const recency = this.o.recencyFloor + (1 - this.o.recencyFloor) * 2 ** (-ageDays / this.o.halfLifeDays)
      const statusFactor = target.status === "contested" ? this.o.contestedFactor : 1
      const kindWeight = q.kindWeights?.[target.kind as MemoryKind] ?? 1
      const score = relevance * recency * target.confidence * statusFactor * kindWeight

      const prev = byTarget.get(target.id)
      if (prev && prev.score >= score) continue
      byTarget.set(target.id, {
        id: target.id, kind: target.kind, title: target.title, body: target.body, status: target.status,
        confidence: target.confidence, score,
        why: { bm25: row.rank, relevance, recency, confidence: target.confidence, statusFactor, kindWeight, ...(via ? { via } : {}) },
      })
    }
    return [...byTarget.values()].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, q.k ?? 5)
  }

  async prepare(req: WriteRequest): Promise<Prepared> {
    req.memories.forEach((m, i) => {
      if (!m.title.trim() || !m.body.trim()) throw new MemoryWriteError(`memory ${i}: title and body are required`)
      if (!(m.confidence >= 0 && m.confidence <= 1)) throw new MemoryWriteError(`memory ${i}: confidence must be in [0,1]`)
      if (!m.derivedFrom?.length) throw new MemoryWriteError(`memory ${i}: derivedFrom must cite at least one source`)
    })
    return { project: req.project, sourceInvocation: req.sourceInvocation, memories: req.memories }
  }

  commit(tx: Tx, p: Prepared): WriteResult[] {
    const s = this.store
    s.assertTx(tx)
    return p.memories.map((m, index) => {
      const project = m.project === undefined ? p.project : m.project
      for (const c of m.derivedFrom) if (!s.exists(c.type, c.id)) throw new MemoryWriteError(`memory ${index}: cited ${c.type} ${c.id} does not exist`)
      for (const id of [...(m.supersedes ?? []), ...(m.contradicts ?? [])])
        if (!s.getMemory(id)) throw new MemoryWriteError(`memory ${index}: referenced memory ${id} does not exist`)

      const dup = s.findDuplicate({ project, kind: m.kind, title: m.title, body: m.body })
      let id: string
      if (dup) {
        // Same claim again: reinforce instead of duplicating. ponytail: confidence = max; a noisy-OR
        // would over-count repeats from the same underlying source.
        id = dup.id
        if (m.confidence > dup.confidence) s.setMemoryConfidence(id, m.confidence)
        s.link({ src: { type: "invocation", id: p.sourceInvocation }, rel: "supports", dst: { type: "memory", id }, invocationId: p.sourceInvocation })
      } else {
        id = s.addMemory({ project, kind: m.kind, title: m.title, body: m.body, confidence: m.confidence, sourceInvocation: p.sourceInvocation })
      }
      for (const c of m.derivedFrom)
        s.link({ src: { type: "memory", id }, rel: "derived_from", dst: c, invocationId: p.sourceInvocation })

      const superseded: string[] = []
      for (const old of m.supersedes ?? []) {
        try {
          s.supersede({ oldId: old, newId: id, invocationId: p.sourceInvocation })
        } catch (e) {
          throw new MemoryWriteError(`memory ${index}: cannot supersede ${old}: ${(e as Error).message}`)
        }
        superseded.push(old)
      }
      const contested: string[] = []
      for (const other of m.contradicts ?? []) {
        s.contradict({ a: id, b: other, invocationId: p.sourceInvocation })
        contested.push(other)
      }

      const mentioned = new Set([id, ...superseded, ...contested])
      const q = toFtsQuery(m.title)
      const neighbors = q
        ? s.searchMemories(q, { project: project ?? undefined, limit: 10 })
            .filter((n) => n.kind === m.kind && !mentioned.has(n.id))
            .slice(0, 3)
            .map((n) => n.id)
        : []
      return { index, action: dup ? "merged" : "created", id, superseded, contested, neighbors }
    })
  }
}
