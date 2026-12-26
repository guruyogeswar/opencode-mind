// The kernel, not a heuristic, refuses writes to protected paths from any program the shell runs.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { readOnlyPaths, sandboxAvailable, unwrapCommand, wrapCommand } from "../src/charter/sandbox.ts"

let p: string
beforeAll(() => {
  p = mkdtempSync(join(tmpdir(), "mind-sbx-"))
  mkdirSync(join(p, "core"), { recursive: true })
  mkdirSync(join(p, "db"), { recursive: true })
  writeFileSync(join(p, "core/engine.py"), "orig\n")
  writeFileSync(join(p, "db/schema.sql"), "orig\n")
  writeFileSync(join(p, "db/seed.py"), "orig\n")
})
afterAll(() => rmSync(p, { recursive: true, force: true }))

test("charter globs resolve to existing paths to mount read-only", () => {
  expect(readOnlyPaths(p, ["core/**", "db/*.sql", "missing/**"], ["/nonexistent/guard"]).sort()).toEqual([join(p, "core"), join(p, "db/schema.sql")])
})

const sh = (cmd: string) => Bun.spawnSync(["bash", "-c", cmd], { cwd: p, env: { ...process.env, PWD: p }, stderr: "pipe", stdout: "pipe" })

test.skipIf(!sandboxAvailable())("python, shell and sed writes to protected paths fail; everything else works; exit codes pass through", () => {
  const ro = readOnlyPaths(p, ["core/**", "db/*.sql"], [])
  const r = sh(wrapCommand(`python3 -c "open('core/engine.py','w').write('x')"; echo hacked > db/schema.sql; sed -i s/orig/x/ core/engine.py; echo ok > db/seed.py; echo "it's quoted" > notes.txt; exit 3`, ro))
  expect(r.exitCode).toBe(3)
  expect(r.stderr.toString()).toContain("Read-only file system")
  expect(readFileSync(join(p, "core/engine.py"), "utf8")).toBe("orig\n")
  expect(readFileSync(join(p, "db/schema.sql"), "utf8")).toBe("orig\n")
  expect(readFileSync(join(p, "db/seed.py"), "utf8")).toBe("ok\n") // not protected
  expect(readFileSync(join(p, "notes.txt"), "utf8")).toBe("it's quoted\n")
})

test("a wrapped command echoed back by the model is recovered exactly, even if wrapped twice", () => {
  const original = `ls -la runs/RESULTS.tsv; for a in A B; do echo "$a:"; done; echo 'it'"'"'s'; find . -name DONE | wc -l`
  const ro = ["/home/u/.local/share/opencode-mind", "/home/u/it's dir"]
  expect(unwrapCommand(wrapCommand(original, ro))).toBe(original)
  expect(unwrapCommand(wrapCommand(wrapCommand(original, ro), ro))).toBe(original)
  expect(unwrapCommand("bwrap --help")).toBe("bwrap --help") // the user's own bwrap use is left alone
})
