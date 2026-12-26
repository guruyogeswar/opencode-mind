// Enforces the dependency rules from docs/original-design.md: who may import what.
import { expect, test } from "bun:test"
import { readFileSync } from "fs"
import { Glob } from "bun"
import { join, relative } from "path"

const ROOT = join(import.meta.dir, "..")
const files = [...new Glob("src/**/*.ts").scanSync(ROOT)]
const importsOf = (f: string) => [...readFileSync(join(ROOT, f), "utf8").matchAll(/^\s*import[^"']*["']([^"']+)["']/gm)].map((m) => m[1]!)
const importers = (pred: (spec: string) => boolean) => files.filter((f) => importsOf(f).some(pred)).sort()

test("only orchestration/{interpreter,checkpointer} import LangGraph", () => {
  expect(importers((s) => s.startsWith("@langchain/"))).toEqual(["src/orchestration/checkpointer.ts", "src/orchestration/interpreter.ts"])
})

test("bun:sqlite only in the store and the checkpointer adapter", () => {
  expect(importers((s) => s === "bun:sqlite").filter((f) => !f.startsWith("src/store/"))).toEqual(["src/orchestration/checkpointer.ts"])
})

test("capabilities import neither LangGraph, OpenCode, nor orchestration", () => {
  const caps = files.filter((f) => f.startsWith("src/capabilities/"))
  for (const f of caps) for (const s of importsOf(f)) expect(s).not.toMatch(/@langchain|@opencode-ai|orchestration/)
})

test("store imports nothing from the layers above it", () => {
  for (const f of files.filter((f) => f.startsWith("src/store/"))) for (const s of importsOf(f)) expect(s).not.toMatch(/capabilities|orchestration|plugin|@langchain|@opencode-ai/)
})

test("only plugin.ts imports OpenCode", () => {
  expect(importers((s) => s.startsWith("@opencode-ai/")).map((f) => relative(ROOT, join(ROOT, f)))).toEqual(["src/plugin.ts"])
})

test("memory providers know nothing about orchestration, capabilities, LangGraph or OpenCode", () => {
  for (const f of files.filter((f) => f.startsWith("src/memory/")))
    for (const s of importsOf(f)) expect(s).not.toMatch(/orchestration|capabilities|plugin|@langchain|@opencode-ai/)
})

test("orchestration never imports memory: it only sees capabilities by name", () => {
  for (const f of files.filter((f) => f.startsWith("src/orchestration/"))) for (const s of importsOf(f)) expect(s).not.toMatch(/memory/)
})

test("capabilities use the provider contract, never a concrete backend", () => {
  for (const f of files.filter((f) => f.startsWith("src/capabilities/"))) for (const s of importsOf(f)) expect(s).not.toMatch(/sqlite-fts/)
  expect(importers((s) => s.includes("memory/sqlite-fts"))).toEqual(["src/plugin.ts"]) // the one place a backend is chosen
})

test("capture rules are pure: no OpenCode, store, orchestration or capability imports", () => {
  for (const f of files.filter((f) => f.startsWith("src/capture/"))) expect(importsOf(f)).toEqual([])
})

test("the execution layer imports nothing from the layers above it", () => {
  for (const f of files.filter((f) => f.startsWith("src/exec/"))) for (const s of importsOf(f)) expect(s).not.toMatch(/^\.\.?\//)
})
