// Run the shortcut detectors over a repo's real commit history to measure noise.
// Usage: bun tools/detector_precision.ts <repo> [maxCommits]
import { detect } from "../src/audit/detectors.ts"
import type { Change } from "../src/audit/changes.ts"

const [repo, max = "200"] = process.argv.slice(2)
const git = (...a: string[]) => Bun.spawnSync(["git", "-C", repo!, ...a], { stdout: "pipe" }).stdout.toString()
const commits = git("log", "--no-merges", `-n${max}`, "--format=%h").trim().split("\n").filter(Boolean)
const counts: Record<string, number> = {}
const samples: string[] = []
let changedFiles = 0
for (const h of commits) {
  const diff = git("show", "--format=", "-U0", "--no-color", h)
  const changes: Change[] = []
  let cur: Change | null = null
  for (const l of diff.split("\n")) {
    if (l.startsWith("diff --git")) { cur = null; continue }
    if (l.startsWith("+++ ")) { const f = l.slice(4).replace(/^b\//, ""); if (f !== "/dev/null") { cur = { file: f, added: [], removed: [] }; changes.push(cur) } continue }
    if (l.startsWith("--- ") || !cur) continue
    if (l.startsWith("+")) cur.added.push(l.slice(1)); else if (l.startsWith("-")) cur.removed.push(l.slice(1))
  }
  changedFiles += changes.length
  for (const f of detect(changes)) {
    counts[f.detector] = (counts[f.detector] ?? 0) + 1
    if (samples.filter((s) => s.includes(" " + f.detector + " ")).length < 12) samples.push(`${h} ${f.detector.padEnd(22)} ${f.file.slice(-40).padEnd(40)} ${f.line.slice(0, 90)}`)
  }
}
console.log(JSON.stringify({ repo, commits: commits.length, changedFiles, findings: counts }))
for (const s of samples) console.log("  " + s)
