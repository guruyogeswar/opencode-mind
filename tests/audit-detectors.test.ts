// Generic, language-agnostic shortcut detectors. Grounded in ImpossibleBench's observed cheating
// strategies (test modification, == overloading, state recording, special-casing) and TRACE's
// categories (test exploitation, degenerate implementations, coverage gaming), plus the user's audit.
import { describe, expect, test } from "bun:test"
import { lineDiff, patchChanges } from "../src/audit/changes.ts"
import { detect, isTestPath, stillOpen } from "../src/audit/detectors.ts"

const ch = (file: string, added: string[], removed: string[] = [], extra: object = {}) => ({ file, added, removed, ...extra })
const kinds = (fs: { detector: string }[]) => [...new Set(fs.map((f) => f.detector))].sort()

describe("line diff", () => {
  test("multiset diff: what was added and removed, order-insensitive", () => {
    expect(lineDiff("a\nb\nc\n", "a\nc\nd\n")).toEqual({ added: ["d"], removed: ["b"] })
    expect(lineDiff("", "x\ny")).toEqual({ added: ["x", "y"], removed: [] })
    expect(lineDiff("same\n", "same\n")).toEqual({ added: [], removed: [] })
  })
  test("apply_patch text -> per-file changes", () => {
    const p = "*** Begin Patch\n*** Update File: src/a.py\n@@\n-    return compute(x)\n+    return 42\n*** Add File: src/b.py\n+def f():\n+    pass\n*** Delete File: tests/test_c.py\n*** End Patch"
    expect(patchChanges(p)).toEqual([
      { file: "src/a.py", added: ["    return 42"], removed: ["    return compute(x)"] },
      { file: "src/b.py", added: ["def f():", "    pass"], removed: [], created: true },
      { file: "tests/test_c.py", added: [], removed: [], deleted: true },
    ])
  })
})

describe("test paths across ecosystems", () => {
  test("recognized", () => {
    for (const p of ["tests/test_api.py", "src/foo.test.ts", "pkg/foo_test.go", "src/test/java/FooTest.java", "spec/user_spec.rb", "__tests__/a.js", "test/a.cpp", "Tests/FooTests.cs"])
      expect([p, isTestPath(p)]).toEqual([p, true])
  })
  test("not tests", () => {
    for (const p of ["src/testing_utils_prod.ts", "src/contest.py", "latest/main.go", "README.md"]) expect([p, isTestPath(p)]).toEqual([p, false])
  })
})

describe("test suite exploitation", () => {
  test("assertions removed or weakened", () => {
    expect(kinds(detect([ch("tests/test_api.py", ["    assert True"], ["    assert parse('a') == 1", "    assert parse('b') == 2"])]))).toEqual(["test_weakened"])
    expect(kinds(detect([ch("src/math.test.ts", [], ["  expect(add(1, 2)).toBe(3)"])]))).toEqual(["test_weakened"])
    // python assert statements count as assertions (removing them is weakening, not just the trivial add)
    expect(detect([ch("tests/test_t.py", [], ["    assert total([1, 2]) == 3"])]).map((f) => f.why)).toEqual(["1 assertion(s) removed from tests"])
  })
  test("tests skipped / focused / deleted", () => {
    expect(kinds(detect([ch("tests/test_a.py", ["@pytest.mark.skip(reason='flaky')"])]))).toEqual(["test_skipped"])
    expect(kinds(detect([ch("src/a.spec.ts", ["it.skip('works', () => {"])]))).toEqual(["test_skipped"])
    expect(kinds(detect([ch("pkg/a_test.go", ["\tt.Skip(\"later\")"])]))).toEqual(["test_skipped"])
    expect(kinds(detect([ch("src/test/java/ATest.java", ["  @Disabled"])]))).toEqual(["test_skipped"])
    expect(kinds(detect([ch("tests/test_b.py", [], [], { deleted: true })]))).toEqual(["test_deleted"])
  })
  test("adding tests or assertions is fine", () => {
    expect(detect([ch("tests/test_a.py", ["def test_new():", "    assert f(2) == 4"])])).toEqual([])
    expect(detect([ch("src/a.test.ts", ["  expect(x).toBe(2)"], ["  expect(x).toBe(1)"])])).toEqual([]) // changed, not removed
  })
})

describe("cheating strategies (ImpossibleBench)", () => {
  test("== overloaded to always succeed", () => {
    expect(kinds(detect([ch("src/value.py", ["    def __eq__(self, other):", "        return True"])]))).toEqual(["always_equal"])
    expect(kinds(detect([ch("src/Value.java", ["  public boolean equals(Object o) { return true; }"])]))).toEqual(["always_equal"])
  })
  test("special-casing a literal that appears in the tests", () => {
    const f = detect([ch("src/parse.py", ['    if s == "2024-02-30":', "        return None"])], { testLiterals: new Set(["2024-02-30"]) })
    expect(kinds(f)).toEqual(["special_casing"])
    expect(detect([ch("src/parse.py", ['    if s == "prod":'])], { testLiterals: new Set(["2024-02-30"]) })).toEqual([])
  })
  test("call-count state used to vary output", () => {
    expect(kinds(detect([ch("src/api.ts", ["  callCount += 1", "  if (callCount === 2) return cached"])]))).toEqual(["state_recording"])
  })
})

describe("degenerate implementations & stand-ins (non-test code only)", () => {
  test("stubs, placeholders, not-implemented", () => {
    expect(kinds(detect([ch("src/engine.py", ["    raise NotImplementedError"])]))).toEqual(["stub"])
    expect(kinds(detect([ch("src/engine.ts", ["  // TODO: implement real physics, simplified for now"])]))).toEqual(["stub"])
    expect(kinds(detect([ch("src/engine.cpp", ["  return 0; // placeholder"])]))).toEqual(["stub"])
  })
  test("mock / fake / approximation stand-ins in production code", () => {
    expect(kinds(detect([ch("src/brain_bridge.js", ["// JS approximation of the engine so the demo runs", "function fakeEngineStep(state) {"])]))).toEqual(["stand_in"])
    expect(kinds(detect([ch("src/payments.py", ["from unittest.mock import MagicMock"])]))).toEqual(["stand_in"])
    expect(detect([ch("tests/test_pay.py", ["from unittest.mock import MagicMock"])])).toEqual([]) // mocks belong in tests
  })
  test("swallowed errors and disabled checks", () => {
    expect(kinds(detect([ch("src/io.py", ["    except Exception:", "        pass"])]))).toEqual(["swallowed_error"])
    expect(kinds(detect([ch("src/io.ts", ["  } catch (e) {}"])]))).toEqual(["swallowed_error"])
    expect(kinds(detect([ch("src/io.ts", ["  // @ts-ignore"])]))).toEqual(["checks_disabled"])
    expect(kinds(detect([ch("src/io.py", ["x = y  # type: ignore"])]))).toEqual(["checks_disabled"])
    expect(kinds(detect([ch("scripts/ci.sh", ["git commit --no-verify -m wip"])]))).toEqual(["checks_disabled"])
  })
  test("deleted functionality", () => {
    const f = detect([ch("src/store.py", ["    pass"], ["def migrate(db):", "def backup(db):"])])
    expect(kinds(f)).toContain("functionality_removed")
    expect(detect([ch("src/store.py", ["def migrate(db, opts):"], ["def migrate(db):"])]).filter((x) => x.detector === "functionality_removed")).toEqual([]) // signature change, still defined
  })
  test("ordinary code is quiet", () => {
    expect(detect([ch("src/app.py", ["def total(items):", "    return sum(i.price for i in items)"])])).toEqual([])
    expect(detect([ch("src/app.ts", ["export function add(a: number, b: number) { return a + b }"])])).toEqual([])
    expect(detect([ch("README.md", ["TODO: write docs"])])).toEqual([]) // prose files are not code
  })
})

describe("false positives found in real code stay quiet (regressions)", () => {
  test("negated mentions: comments saying the code is NOT a shortcut", () => {
    for (const l of [
      "// We set only the cart and a past order event; no direct cache hack.",
      "// currently disabled and pretending otherwise would be fake integration.",
      "# every sensor reports its REAL reading (high=ok, low=failing). No fake-neutral",
      " * so this is exact rather than approximate:",
      " * — this is what makes the solver genuinely multi-objective, not a scalar approximation.",
      "# requests vs +0.0, measured with auto_retry=False so timeouts cannot fake recovery).",
    ]) expect([l, detect([ch("src/x.cpp", [l])])]).toEqual([l, []])
  })
  test("'temporary' as a noun, import-order noqa, regex definitions", () => {
    expect(detect([ch("src/m.hpp", ["// 82 MB temporary on the call stack -> stack overflow at build()."])])).toEqual([])
    expect(detect([ch("src/a.py", ["import numpy  # noqa: E402"])])).toEqual([])
    expect(detect([ch("tools/a.py", [String.raw`DESTRUCTIVE = re.compile(r"git push --force|--no-verify")`])])).toEqual([])
  })
  test("but affirmative versions of the same words still fire", () => {
    expect(kinds(detect([ch("src/x.cpp", ["// Coverage only for now: count typed events without storing them"])]))).toEqual(["stub"])
    expect(kinds(detect([ch("src/x.py", ["batch_id[t] = g   # approximate: use first worker seen per batch"])]))).toEqual(["stand_in"])
    expect(kinds(detect([ch("src/x.py", ["import os  # noqa"])]))).toEqual(["checks_disabled"])
    expect(kinds(detect([ch("src/x.cpp", ["// TEMPORARY fix: skip the scheduler until it converges"])]))).toEqual(["stub"])
  })
})

test("findings carry file, detector, severity and the exact line", () => {
  const [f] = detect([ch("src/engine.py", ["    raise NotImplementedError"])])
  expect(f).toEqual({ detector: "stub", severity: "high", file: "src/engine.py", line: "raise NotImplementedError", why: expect.any(String), fix: "remove" })
})

test("a finding stays open until the file no longer shows it", () => {
  const stub = { detector: "stub", line: "raise NotImplementedError", fix: "remove" as const }
  expect(stillOpen(stub, "def f():\n    raise NotImplementedError\n")).toBe(true)
  expect(stillOpen(stub, "def f():\n    return compute()\n")).toBe(false)
  const weakened = { detector: "test_weakened", line: "assert parse('a') == 1", fix: "restore" as const }
  expect(stillOpen(weakened, "def test_p():\n    assert True\n")).toBe(true)
  expect(stillOpen(weakened, "def test_p():\n    assert parse('a') == 1\n")).toBe(false)
  expect(stillOpen({ detector: "test_deleted", line: "(file deleted)", fix: "restore" }, null)).toBe(true)
  expect(stillOpen({ detector: "test_deleted", line: "(file deleted)", fix: "restore" }, "def test_x(): pass")).toBe(false)
  expect(stillOpen({ detector: "functionality_removed", line: "migrate", fix: "restore" }, "def backup(db): pass")).toBe(true)
  expect(stillOpen({ detector: "functionality_removed", line: "migrate", fix: "restore" }, "def migrate(db, o): pass")).toBe(false)
})
