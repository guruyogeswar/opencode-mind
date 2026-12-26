// Child process for runtime crash/resume tests.
// Usage: bun run-worker.ts <dir> <mode> <json-args>
//   start  {agenda, hangOn?, dieAfter?}  → prints {runId} first, then the final run
//   resume {runId, allowUnsafeReplay?}   → pauses orphans, resumes, prints final run
import { join } from "path"
import { openStore } from "../../src/store/store.ts"
import { openCheckpointer } from "../../src/orchestration/checkpointer.ts"
import { createRuntime } from "../../src/orchestration/runtime.ts"
import { testRegistry } from "../fixtures/caps.ts"
import { ScanMemory, withCrash } from "../fixtures/memory.ts"
import { SqliteFtsMemory } from "../../src/memory/sqlite-fts.ts"
import type { MemoryProvider } from "../../src/memory/types.ts"

const [dir, mode, argJson] = process.argv.slice(2)
const args = JSON.parse(argJson ?? "{}")
const store = openStore(join(dir!, "mind.db"))
const checkpointer = openCheckpointer(join(dir!, "mind.lg.db"))
;(globalThis as any).__pin = [store, checkpointer]
const out = (x: unknown) => console.log(JSON.stringify(x))
let memory: MemoryProvider = args.provider === "scan" ? new ScanMemory(store) : new SqliteFtsMemory(store)
if (args.memoryCrash) memory = withCrash(memory, store, args.memoryCrash)

const runtime = createRuntime({
  store,
  checkpointer,
  registry: testRegistry(join(dir!, "log"), { hangOn: args.hangOn, memory }),
  onStep: (r) => {
    console.log(JSON.stringify({ event: "step", stepKey: r.stepKey, ok: r.ok, replayed: r.replayed }))
    // simulate dying in the window AFTER our Store committed the result but BEFORE LangGraph checkpointed it
    if (r.stepKey === args.dieAfter && !r.replayed) {
      console.log("DYING")
      process.kill(process.pid, "SIGKILL")
    }
  },
})

if (mode === "start") {
  const goalId = store.createGoal({ project: "proj", title: args.goal ?? "substrate test" })
  const origCreate = store.createRun.bind(store)
  store.createRun = (r) => {
    const run = origCreate(r)
    out({ runId: run.id })
    return run
  }
  out(await runtime.start({ goalId, strategy: "test", agenda: args.agenda }))
} else if (mode === "resume") {
  const orphans = store.pauseOrphanedRuns()
  out(await runtime.resume(args.runId, { allowUnsafeReplay: args.allowUnsafeReplay }).then((run) => ({ ...run, orphans })))
}
