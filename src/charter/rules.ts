// Charter rules: pure, deterministic logic. No OpenCode, no store.
// The charter is code-owned (see migration 3). These functions decide what the agent may change,
// what counts as a write to a protected path, and what gets pinned into every turn.
import { isAbsolute, relative, resolve } from "path"

export type CharterKind = "goal" | "must" | "must_not" | "protect" | "check"
export type PinnableItem = {
  id: string; kind: CharterKind; text: string; spec?: any
  last_ok?: number | null; last_reasons?: string[] | null
}

/** Case/whitespace/quote-style insensitive form used to compare the agent's quote with the user's message. */
export function normalize(s: string) {
  return s.toLowerCase().replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, " ").replace(/[\s.!,;:]+$/, "").trim()
}

const MIN_QUOTE = 12

/** A charter rule's text must be the user's own words: the quote must occur in their message. */
export function quoteFound(quote: string, message: string) {
  const q = normalize(quote)
  return q.length >= MIN_QUOTE && normalize(message).includes(q)
}

/** Literal part of a glob before the first wildcard, e.g. "src/core/**" -> "src/core". */
export const globStem = (g: string) => g.split(/[*?[{]/)[0]!.replace(/\/+$/, "")

/** Every protected path must be named in the user's quote (agents can't widen or invent protection). */
export function globsGrounded(globs: string[], quote: string) {
  const q = normalize(quote)
  return globs.length > 0 && globs.every((g) => {
    const stem = normalize(globStem(g))
    return stem.length > 0 && (q.includes(stem) || q.includes(stem.split("/").pop()!))
  })
}

const REMOVAL = /\b(remove|drop|delete|retire|no longer|don'?t need|do not need|forget|lift|unfreeze|unprotect|stop enforcing|get rid of)\b/
const STOP = new Set(["this", "that", "with", "from", "have", "should", "never", "always", "must", "into", "about", "your", "they", "them", "there", "where", "which", "would", "could"])
const words = (s: string) => new Set(normalize(s).split(/[^a-z0-9_]+/).filter((w) => w.length >= 4 && !STOP.has(w)))

/** Retiring a rule needs an explicit removal phrase plus overlap with that rule (not just any "remove"). */
export function retireAllowed(quote: string, itemText: string) {
  if (!REMOVAL.test(normalize(quote))) return false
  const a = words(quote), b = words(itemText)
  return [...a].filter((w) => b.has(w)).length >= Math.min(2, b.size)
}

/** Path relative to the project root, or null if outside it. */
export function projectPath(project: string, p: string) {
  const abs = isAbsolute(p) ? p : resolve(project, p)
  const rel = relative(project, abs)
  return rel.startsWith("..") || isAbsolute(rel) ? null : rel.replace(/\\/g, "/")
}

export function isProtected(rel: string, globs: string[]) {
  return globs.some((g) => {
    const stem = globStem(g)
    return new Bun.Glob(g).match(rel) || (stem.length > 0 && (rel === stem || rel.startsWith(stem + "/")))
  })
}

const FILE_TOOLS = new Set(["write", "edit", "multiedit", "patch", "apply_patch", "str_replace", "create", "replace", "write_file", "edit_file"])

/** File paths a tool call would write. Shell commands are handled separately (best effort). */
export function writeTargets(tool: string, args: any): string[] {
  const t = tool.toLowerCase().split(/[.:/]/).pop()!
  if (!FILE_TOOLS.has(t)) return []
  const out = [args?.filePath, args?.file_path, args?.path].filter((x): x is string => typeof x === "string")
  for (const e of args?.edits ?? []) if (typeof e?.filePath === "string") out.push(e.filePath)
  const patch = args?.patchText ?? args?.patch ?? args?.input
  if (typeof patch === "string")
    for (const m of patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) out.push(m[1]!.trim())
  return out
}

const SHELL_WRITE = /(>>?|\b(rm|mv|cp|tee|truncate|touch|chmod|chown|ln|install|rsync|dd)\b|\bsed\s+-i|\bperl\s+-[a-z]*i|\bgit\s+(checkout|restore|rm|mv|clean|reset|apply|am|stash)\b)/

/**
 * Best effort: a shell command that both writes and names a protected path.
 * ponytail: token heuristics, not a shell parser; a command can write via a variable or a script.
 * The deterministic check rules (diff unchanged on protected paths) catch what this misses.
 */
export function shellProtectedHit(command: string, project: string, globs: string[]) {
  if (!SHELL_WRITE.test(command)) return null
  for (const tok of command.split(/[\s;&|()<>"'`=]+/)) {
    if (!tok || tok.startsWith("-")) continue
    const rel = projectPath(project, tok)
    if (rel && rel !== "" && isProtected(rel, globs)) return rel
  }
  return null
}

const MAX_BLOCK = 2400

/** The block pinned into every turn and into the compaction summary. */
export function renderCharter(items: PinnableItem[]) {
  if (!items.length) return null
  const byKind = (k: CharterKind) => items.filter((i) => i.kind === k)
  const lines = ["<project-charter maintained-by=\"opencode-mind\">",
    "Held by code, not by this conversation: it survives compaction and you cannot edit it. Only the user can change it (mind_charter with their exact words)."]
  const goal = byKind("goal")[0]
  if (goal) lines.push(`GOAL: ${goal.text}`)
  for (const [k, label] of [["must", "MUST"], ["must_not", "MUST NOT"]] as const)
    for (const i of byKind(k)) lines.push(`${label}: ${i.text}`)
  const globs = byKind("protect").flatMap((i) => i.spec?.globs ?? [])
  if (globs.length) lines.push(`PROTECTED (writes are blocked): ${globs.join(", ")}`)
  const checks = byKind("check")
  const failing = checks.filter((c) => c.last_ok === 0)
  if (checks.length)
    lines.push(`CHECKS: ${checks.length - failing.length - checks.filter((c) => c.last_ok == null).length} passing, ${failing.length} FAILING, ${checks.filter((c) => c.last_ok == null).length} not yet run`)
  for (const f of failing) lines.push(`  FAILING: ${f.text} -> ${(f.last_reasons ?? []).join("; ").slice(0, 200)}. Fix this before claiming anything is done.`)
  lines.push("</project-charter>")
  let block = lines.join("\n")
  if (block.length > MAX_BLOCK) block = block.slice(0, MAX_BLOCK - 40) + "\n…(truncated)\n</project-charter>"
  return block
}

const INTERPRETER = /\b(python[0-9.]*|node|bun|deno|perl|ruby|php|jq|sqlite3)\b/

/**
 * The mind's own state and OpenCode's config (which loads the plugin) are off limits to the agent:
 * otherwise it could delete its findings or unload the auditor. state paths: any mention in a shell
 * command is refused (read them through the mind_* tools); config paths: only writes/interpreters.
 * ponytail: substring heuristics for shell; a script that builds the path at runtime gets through.
 * Upgrade path: run the agent's shell in a sandbox without write access to these directories.
 */
export function selfGuardHit(tool: string, args: any, cwd: string, guard: { state: string[]; config: string[] }) {
  const home = process.env.HOME ?? ""
  const all = [...guard.state, ...guard.config]
  for (const t of writeTargets(tool, args)) {
    const abs = resolve(cwd, t.replace(/^~(?=\/)/, home))
    const hit = all.find((g) => abs === g || abs.startsWith(g + "/"))
    if (hit) return hit
  }
  const cmd = tool === "bash" && typeof args?.command === "string" ? (args.command as string) : null
  if (!cmd) return null
  const forms = (g: string) => [g, home && g.startsWith(home + "/") ? "~" + g.slice(home.length) : g, home && g.startsWith(home + "/") ? "$HOME" + g.slice(home.length) : g]
  for (const g of guard.state) if (forms(g).some((f) => cmd.includes(f)) || /\bmind(\.lg)?\.db\b/.test(cmd)) return g
  if (SHELL_WRITE.test(cmd) || INTERPRETER.test(cmd)) for (const g of guard.config) if (forms(g).some((f) => cmd.includes(f))) return g
  return null
}

/** A shell command that records or publishes work: the point where open problems must not slip through. */
export const isCommitCommand = (cmd: string) => /\bgit(\s+-[Cc]\s+\S+|\s+--?[\w-]+(=\S+)?)*\s+(commit|push|merge|tag)\b/.test(cmd)
