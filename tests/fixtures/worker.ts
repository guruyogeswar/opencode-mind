// Spawns tests/procs/run-worker.ts and collects its JSON lines.
import { join } from "path"

const WORKER = join(import.meta.dir, "../procs/run-worker.ts")

/** Spawn a worker. If waitFor is given, resolve once that line appears (process still running). */
export async function runWorker(dir: string, mode: string, args: unknown, waitFor?: string) {
  const proc = Bun.spawn(["bun", WORKER, dir, mode, JSON.stringify(args)], { stdout: "pipe", stderr: "pipe" })
  const lines: string[] = []
  const reader = proc.stdout.getReader()
  let buf = ""
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buf += new TextDecoder().decode(value)
    const parts = buf.split("\n")
    buf = parts.pop()!
    lines.push(...parts)
    if (waitFor && lines.includes(waitFor)) break
  }
  if (!waitFor) await proc.exited
  const all = lines.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l))
  const json = all.filter((j) => j.event !== "step")
  const steps = all.filter((j) => j.event === "step")
  if (!waitFor && proc.exitCode !== 0 && proc.signalCode !== "SIGKILL") throw new Error(await new Response(proc.stderr).text())
  return { proc, json, steps, lines }
}
