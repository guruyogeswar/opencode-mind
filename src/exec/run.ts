// Execution layer: run commands and observe files/diffs. Returns raw observations only;
// judging them is the verify capability's job.
import { existsSync, readFileSync, statSync } from "fs"
import { isAbsolute, resolve } from "path"

const MAX_STREAM = 8_000 // chars kept per stream: head + tail

/** Keep the beginning and end of long output (errors tend to be at the end, context at the start). */
export function clip(s: string, max = MAX_STREAM) {
  if (s.length <= max) return { text: s, truncated: false }
  const half = Math.floor(max / 2)
  return { text: `${s.slice(0, half)}\n… [${s.length - max} chars omitted] …\n${s.slice(-half)}`, truncated: true }
}

export type CommandResult = {
  argv: string[]
  cwd: string
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  durationMs: number
  stdout: string
  stderr: string
  truncated: boolean
}

/** Run argv directly (no shell, so arguments are never interpreted). Use ["bash","-c",script] explicitly for shell syntax. */
export async function runCommand(argv: string[], o: { cwd: string; timeoutMs: number }): Promise<CommandResult> {
  const t0 = performance.now()
  let timedOut = false
  let proc: ReturnType<typeof Bun.spawn>
  try {
    // Python treats a .pyc as fresh when the source has the same size and the same mtime second, so a check re-run
    // right after a small edit could test the OLD code. Not writing .pyc files keeps our own runs from causing that.
    const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" }
    proc = Bun.spawn(argv, { cwd: o.cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  } catch (e) {
    // e.g. executable not found: an observation, not a crash
    return { argv, cwd: o.cwd, exitCode: null, signal: null, timedOut: false, durationMs: 0, stdout: "", stderr: String(e), truncated: false }
  }
  // ponytail: kills the direct child only; grandchildren of a shell script may outlive a timeout. Use a process group if that bites.
  const timer = setTimeout(() => {
    timedOut = true
    proc.kill(9)
  }, o.timeoutMs)
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout as ReadableStream).text(), new Response(proc.stderr as ReadableStream).text()])
  await proc.exited
  clearTimeout(timer)
  const out = clip(stdout)
  const err = clip(stderr)
  return {
    argv, cwd: o.cwd, exitCode: proc.exitCode, signal: proc.signalCode ?? null, timedOut,
    durationMs: Math.round(performance.now() - t0), stdout: out.text, stderr: err.text, truncated: out.truncated || err.truncated,
  }
}

export type FileFacts = { path: string; exists: boolean; size?: number; sha256?: string; text?: string }

export function fileFacts(cwd: string, path: string): FileFacts {
  const abs = isAbsolute(path) ? path : resolve(cwd, path)
  if (!existsSync(abs) || !statSync(abs).isFile()) return { path: abs, exists: false }
  const buf = readFileSync(abs)
  return { path: abs, exists: true, size: buf.length, sha256: new Bun.CryptoHasher("sha256").update(buf).digest("hex"), text: buf.toString("utf8") }
}

export type DiffFacts = { isRepo: boolean; changedFiles: string[]; stat: string; diff: string; truncated: boolean }

/** Working tree vs HEAD (staged + unstaged), plus untracked files, limited to paths if given. */
export async function gitDiff(cwd: string, paths: string[] = []): Promise<DiffFacts> {
  const git = (...args: string[]) => runCommand(["git", ...args], { cwd, timeoutMs: 30_000 })
  const inside = await git("rev-parse", "--is-inside-work-tree")
  if (inside.exitCode !== 0) return { isRepo: false, changedFiles: [], stat: "", diff: "", truncated: false }
  const scope = paths.length ? ["--", ...paths] : []
  const [status, stat, diff] = await Promise.all([
    git("status", "--porcelain=v1", "--untracked-files=all", ...scope),
    git("diff", "--stat", "HEAD", ...scope),
    git("diff", "HEAD", ...scope),
  ])
  const changedFiles = status.stdout.split("\n").filter(Boolean).map((l) => l.slice(3))
  return { isRepo: true, changedFiles, stat: stat.stdout.trim(), diff: diff.stdout, truncated: diff.truncated }
}
