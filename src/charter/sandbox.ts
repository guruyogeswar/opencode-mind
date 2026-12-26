// OS-level enforcement for the agent's shell: every bash command runs inside bubblewrap with the
// protected paths (charter `protect` globs, the mind's own state, OpenCode's config) mounted
// read-only. The kernel refuses the write, whatever program attempts it (python -c, a script, a
// build tool), which is what the substring heuristics in rules.ts cannot promise.
// Same mechanism Anthropic's sandbox-runtime uses on Linux; we use bwrap directly because we only
// need a deny-list (everything else stays writable, so package caches and builds keep working).
import { existsSync } from "fs"
import { join } from "path"
import { globStem } from "./rules.ts"

let available: boolean | undefined

/** Is bwrap installed and allowed to create namespaces here? Checked once. */
export function sandboxAvailable() {
  if (available === undefined) {
    if (process.env.MIND_SANDBOX === "off" || !Bun.which("bwrap")) available = false
    else available = Bun.spawnSync(["bwrap", "--dev-bind", "/", "/", "--ro-bind", "/etc", "/etc", "--", "true"], { stderr: "ignore" }).exitCode === 0
  }
  return available
}

const MAX_MATCHES = 200

/** Existing paths to mount read-only: guard paths, plus every charter glob resolved inside the project. */
export function readOnlyPaths(project: string, globs: string[], guard: string[]) {
  const out = new Set(guard.filter((p) => existsSync(p)))
  for (const g of globs) {
    const stem = globStem(g)
    const plainDir = /^[^*?[{]+\/\*\*$/.test(g) || !/[*?[{]/.test(g)
    if (plainDir) {
      if (stem && existsSync(join(project, stem))) out.add(join(project, stem))
      continue
    }
    // a pattern like src/**/*.sql: protect the files that match now
    // ponytail: files created later that match the pattern aren't covered; the audit still reports them
    let n = 0
    for (const f of new Bun.Glob(g).scanSync({ cwd: project, onlyFiles: true, dot: true })) {
      out.add(join(project, f))
      if (++n >= MAX_MATCHES) break
    }
  }
  return [...out]
}

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/** The command, run by bash inside bwrap with `ro` mounted read-only. cwd and environment are kept. */
export function wrapCommand(command: string, ro: string[]) {
  const binds = ro.map((p) => `--ro-bind ${sq(p)} ${sq(p)}`).join(" ")
  return `bwrap --dev-bind / / ${binds} --die-with-parent --chdir "$PWD" -- /bin/bash -c ${sq(command)}`
}

const WRAPPED = /^bwrap --dev-bind \/ \/ (?:--ro-bind '(?:[^']|'\\'')*' '(?:[^']|'\\'')*' )*--die-with-parent --chdir "\$PWD" -- \/bin\/bash -c '((?:[^']|'\\'')*)'\s*$/s

/**
 * OpenCode stores the wrapped command in the conversation, so the model often sends it back verbatim.
 * Recover the original (repeatedly, in case it was wrapped twice) so it's checked and wrapped afresh.
 */
export function unwrapCommand(command: string) {
  let c = command.trim()
  for (let m = WRAPPED.exec(c); m; m = WRAPPED.exec(c)) c = m[1]!.replace(/'\\''/g, "'")
  return c
}
