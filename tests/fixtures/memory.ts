// Memory fixtures:
//  - ScanMemory: a deliberately different MemoryProvider (substring scan, no FTS, no dedupe),
//    used to prove orchestration is backend-agnostic.
//  - crash injectors that block *synchronously inside the write transaction*, so a SIGKILL
//    lands mid-transaction exactly where the test wants it.
import { writeSync } from "fs"
import type { Store, Tx } from "../../src/store/store.ts"
import type { MemoryHit, MemoryProvider, RecallQuery, WriteRequest, WriteResult } from "../../src/memory/types.ts"

/** Block the whole thread forever (can't await inside a sync transaction). */
export function hangSync(marker: string) {
  writeSync(1, marker + "\n")
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
}

export class ScanMemory implements MemoryProvider<WriteRequest> {
  readonly name = "scan"
  constructor(private store: Store) {}
  async recall(q: RecallQuery): Promise<MemoryHit[]> {
    const words = q.query.toLowerCase().split(/\W+/).filter((w) => w.length > 2)
    const rows = this.store.db.query("SELECT * FROM memories WHERE status = 'active' AND (project = ? OR project IS NULL)").all(q.project ?? null) as any[]
    return rows
      .map((m) => ({ m, n: words.filter((w) => `${m.title} ${m.body}`.toLowerCase().includes(w)).length }))
      .filter((x) => x.n > 0)
      .sort((a, b) => b.n - a.n || a.m.id.localeCompare(b.m.id))
      .slice(0, q.k ?? 5)
      .map(({ m, n }) => ({ id: m.id, kind: m.kind, title: m.title, body: m.body, status: m.status, confidence: m.confidence, score: n, why: { matchedWords: n } }))
  }
  async prepare(req: WriteRequest) {
    return req
  }
  commit(tx: Tx, req: WriteRequest): WriteResult[] {
    this.store.assertTx(tx)
    return req.memories.map((m, index) => {
      const id = this.store.addMemory({ project: m.project === undefined ? req.project : m.project, kind: m.kind, title: m.title, body: m.body, confidence: m.confidence, sourceInvocation: req.sourceInvocation })
      for (const c of m.derivedFrom) this.store.link({ src: { type: "memory", id }, rel: "derived_from", dst: c, invocationId: req.sourceInvocation })
      return { index, action: "created", id, superseded: [], contested: [], neighbors: [] }
    })
  }
}

/** Kill points inside memory.write's transaction. */
export type MemoryCrash = "mid-write" | "after-write"

export function withCrash<P>(inner: MemoryProvider<P>, store: Store, at: MemoryCrash): MemoryProvider<P> {
  return {
    name: inner.name,
    recall: (q) => inner.recall(q),
    prepare: (r) => inner.prepare(r),
    commit(tx, p) {
      if (at === "mid-write") {
        // first memory row inserted, then die before the rest of the write
        const orig = store.addMemory.bind(store)
        store.addMemory = (m) => {
          const id = orig(m)
          hangSync("HANGING")
          return id
        }
      }
      const r = inner.commit(tx, p)
      if (at === "after-write") hangSync("HANGING") // all memory rows written; invocation not yet marked finished
      return r
    },
  }
}
