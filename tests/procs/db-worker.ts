// Child process used by store tests to prove cross-process behaviour.
// Usage: bun db-worker.ts <dbPath> <mode> [arg]
// Prints "READY" when it has reached the state the parent wants to observe, then
// either exits or blocks until killed.
import { openStore } from "../../src/store/store.ts"

const [dbPath, mode, arg] = process.argv.slice(2)
const store = openStore(dbPath!)
const db = store.db
// Pin the handle: once module evaluation ends nothing else references it, Bun's GC
// finalizes the Database, and the connection silently closes, rolling back the open
// transaction and releasing its locks. (`() => void db` doesn't help; it is optimized away.)
;(globalThis as any).__pin = store
const block = () => setInterval(() => {}, 1 << 30)

switch (mode) {
  case "commit-then-hang": {
    // committed write, then die without closing / checkpointing the WAL
    store.createGoal({ project: "p", title: arg! })
    console.log("READY")
    block()
    break
  }
  case "hang-in-tx": {
    // open write transaction that never commits
    db.exec("BEGIN IMMEDIATE")
    db.run("INSERT INTO goals(id, project, title, status, created_at, updated_at) VALUES (?, 'p', ?, 'open', 0, 0)", [
      "uncommitted",
      arg!,
    ])
    console.log("READY")
    block()
    break
  }
  case "read-goals": {
    const t0 = performance.now()
    const rows = db.query("SELECT title FROM goals ORDER BY title").all() as { title: string }[]
    console.log(JSON.stringify({ titles: rows.map((r) => r.title), ms: performance.now() - t0 }))
    break
  }
  case "try-write": {
    db.exec(`PRAGMA busy_timeout = ${Number(arg ?? 200)}`)
    try {
      store.createGoal({ project: "p", title: "second-writer" })
      console.log(JSON.stringify({ ok: true }))
    } catch (e) {
      console.log(JSON.stringify({ ok: false, error: String(e) }))
    }
    break
  }
  case "version": {
    console.log(JSON.stringify({ version: db.query("PRAGMA user_version").get() }))
    break
  }
  default:
    throw new Error(`unknown mode ${mode}`)
}
