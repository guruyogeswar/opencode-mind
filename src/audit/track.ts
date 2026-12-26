// Per-turn change tracking from inside OpenCode, independent of commits: file tools are diffed
// from a snapshot taken just before the call; shell commands (sed -i, cat >, git checkout …) are
// diffed through git's view of the working tree before/after the command. Test files the agent
// writes or reads are remembered so special-casing their literals can be spotted.
import { existsSync, readFileSync, statSync } from "fs"
import { isAbsolute, join, relative, resolve } from "path"
import { lineDiff, mergeChanges, type Change } from "./changes.ts"
import { isTestPath } from "./detectors.ts"
import { writeTargets } from "../charter/rules.ts"

const MAX_BYTES = 1_000_000

function readOrNull(p: string) {
  try {
    if (!existsSync(p) || statSync(p).size > MAX_BYTES) return null
    return readFileSync(p, "utf8")
  } catch {
    return null // unreadable (directory, permissions, binary race): nothing to diff
  }
}

const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "ignore" })
  return r.exitCode === 0 ? r.stdout.toString() : null
}

export function testLiterals(content: string) {
  return [...content.matchAll(/["'`]([^"'`\n]{3,80})["'`]/g)].map((m) => m[1]!)
}

export class TurnTracker {
  private pending = new Map<string, Change[]>()
  private tests = new Map<string, Set<string>>()
  private pre = new Map<string, { files: Map<string, string | null>; dirty?: Map<string, string | null> }>()
  private top: string | null | undefined

  constructor(readonly root: string) {}

  private gitTop() {
    if (this.top === undefined) this.top = git(this.root, "rev-parse", "--show-toplevel")?.trim() || null
    return this.top
  }

  /** Content of every dirty/untracked file, keyed by path relative to the git top level. */
  private dirty() {
    const top = this.gitTop()
    if (!top) return undefined
    const out = new Map<string, string | null>()
    const status = git(top, "status", "--porcelain", "-z", "--untracked-files=all") ?? ""
    const entries = status.split("\0")
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]!
      if (e.length < 4) continue
      if (e[0] === "R" || e[0] === "C") i++ // rename/copy: next entry is the old path
      out.set(e.slice(3), readOrNull(join(top, e.slice(3))))
    }
    return out
  }

  private rel(p: string) {
    const r = relative(this.root, isAbsolute(p) ? p : resolve(this.root, p))
    return r && !r.startsWith("..") ? r : null
  }

  private add(sessionID: string, file: string, before: string | null, after: string | null) {
    if (before === after) return
    const c: Change = { file, ...lineDiff(before ?? "", after ?? "") }
    if (before == null && after != null) c.created = true
    if (before != null && after == null) c.deleted = true
    if (!this.pending.has(sessionID)) this.pending.set(sessionID, [])
    this.pending.get(sessionID)!.push(c)
    if (isTestPath(file)) this.noteTest(sessionID, file)
  }

  private noteTest(sessionID: string, file: string) {
    if (!this.tests.has(sessionID)) this.tests.set(sessionID, new Set())
    this.tests.get(sessionID)!.add(file)
  }

  before(tool: string, callID: string, args: any) {
    const files = new Map<string, string | null>()
    for (const t of writeTargets(tool, args)) {
      const rel = this.rel(t)
      if (rel) files.set(rel, readOrNull(join(this.root, rel)))
    }
    const shell = tool === "bash"
    if (files.size || shell) this.pre.set(callID, { files, ...(shell ? { dirty: this.dirty() } : {}) })
  }

  after(tool: string, sessionID: string, callID: string, args: any) {
    if (tool === "read" && typeof args?.filePath === "string") {
      const rel = this.rel(args.filePath)
      if (rel && isTestPath(rel)) this.noteTest(sessionID, rel)
    }
    const snap = this.pre.get(callID)
    if (!snap) return
    this.pre.delete(callID)
    for (const [rel, before] of snap.files) this.add(sessionID, rel, before, readOrNull(join(this.root, rel)))
    const top = this.gitTop()
    if (!snap.dirty || !top) return
    const now = this.dirty()!
    for (const f of new Set([...snap.dirty.keys(), ...now.keys()])) {
      const rel = this.rel(join(top, f))
      if (!rel) continue
      const before = snap.dirty.has(f) ? snap.dirty.get(f)! : git(top, "show", `HEAD:${f}`)
      this.add(sessionID, rel, before, now.has(f) ? now.get(f)! : readOrNull(join(top, f)))
    }
  }

  hasPending(sessionID: string) {
    return !!this.pending.get(sessionID)?.length
  }

  /** Everything this session changed since the last take, plus literals from the tests it touched. */
  take(sessionID: string) {
    const changes = mergeChanges(this.pending.get(sessionID) ?? [])
    const lits = [...(this.tests.get(sessionID) ?? [])].flatMap((f) => testLiterals(readOrNull(join(this.root, f)) ?? ""))
    this.pending.delete(sessionID)
    this.tests.delete(sessionID)
    return { changes, testLiterals: [...new Set(lits)] }
  }
}
