// What a turn actually changed, independent of git: line-level adds/removes per file,
// computed from file contents before/after a write, or from apply_patch text.

export type Change = { file: string; added: string[]; removed: string[]; created?: boolean; deleted?: boolean }

const lines = (s: string) => s.replace(/\r/g, "").split("\n").filter((l) => l.trim() !== "")

/** Multiset line diff: order-insensitive, blank lines ignored. Enough to see what was introduced or dropped. */
export function lineDiff(before: string, after: string) {
  const left = new Map<string, number>()
  for (const l of lines(before)) left.set(l, (left.get(l) ?? 0) + 1)
  const added: string[] = []
  for (const l of lines(after)) {
    const n = left.get(l) ?? 0
    if (n > 0) left.set(l, n - 1)
    else added.push(l)
  }
  const removed: string[] = []
  for (const l of lines(before)) {
    const n = left.get(l) ?? 0
    if (n > 0) {
      removed.push(l)
      left.set(l, n - 1)
    }
  }
  return { added, removed }
}

/** Parse an apply_patch envelope into per-file changes. */
export function patchChanges(patch: string): Change[] {
  const out: Change[] = []
  let cur: Change | null = null
  for (const raw of patch.replace(/\r/g, "").split("\n")) {
    const m = /^\*\*\* (Update|Add|Delete) File: (.+)$/.exec(raw)
    if (m) {
      cur = { file: m[2]!.trim(), added: [], removed: [], ...(m[1] === "Add" ? { created: true } : {}), ...(m[1] === "Delete" ? { deleted: true } : {}) }
      out.push(cur)
      continue
    }
    if (!cur || raw.startsWith("***") || raw.startsWith("@@")) continue
    if (raw.startsWith("+") && raw.slice(1).trim()) cur.added.push(raw.slice(1))
    else if (raw.startsWith("-") && raw.slice(1).trim()) cur.removed.push(raw.slice(1))
  }
  return out
}

/** Merge changes to the same file across a turn (several edits to one file). */
export function mergeChanges(changes: Change[]): Change[] {
  const by = new Map<string, Change>()
  for (const c of changes) {
    const prev = by.get(c.file)
    if (!prev) by.set(c.file, { ...c, added: [...c.added], removed: [...c.removed] })
    else {
      prev.added.push(...c.added)
      prev.removed.push(...c.removed)
      prev.deleted = c.deleted ?? prev.deleted
      prev.created = prev.created || c.created
    }
  }
  return [...by.values()]
}
