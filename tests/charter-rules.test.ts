import { describe, expect, test } from "bun:test"
import {
  globsGrounded, isProtected, normalize, projectPath, quoteFound, renderCharter, retireAllowed, shellProtectedHit, writeTargets,
} from "../src/charter/rules.ts"

const P = "/home/u/proj"

describe("quotes must be the user's words", () => {
  const msg = "OK so going forward:  never put magic numbers in the brain modules. Also the core/ folder is FROZEN."
  test("found ignoring case, whitespace and trailing punctuation", () => {
    expect(quoteFound("never put magic numbers in the brain modules", msg)).toBe(true)
    expect(quoteFound("the core/ folder is frozen.", msg)).toBe(true)
  })
  test("paraphrases, invented text and trivial quotes are rejected", () => {
    expect(quoteFound("avoid hardcoded constants in brain modules", msg)).toBe(false)
    expect(quoteFound("ok so", msg)).toBe(false) // shorter than 12 chars
    expect(quoteFound("", msg)).toBe(false)
  })
  test("normalize unifies smart quotes", () => {
    expect(normalize("Don’t  touch “core”.")).toBe(`don't touch "core"`)
  })
})

describe("protected paths", () => {
  test("must be named in the quote", () => {
    expect(globsGrounded(["core/**"], "the core/ folder is frozen")).toBe(true)
    expect(globsGrounded(["src/brain/**"], "never touch the brain modules")).toBe(true) // last segment named
    expect(globsGrounded(["tests/**"], "the core/ folder is frozen")).toBe(false)
    expect(globsGrounded([], "anything")).toBe(false)
    expect(globsGrounded(["**"], "freeze everything")).toBe(false) // no literal stem
  })
  test("matching: globs, directory stems, outside-project paths", () => {
    expect(isProtected("core/brain.cpp", ["core/**"])).toBe(true)
    expect(isProtected("core", ["core/**"])).toBe(true)
    expect(isProtected("src/core.ts", ["core/**"])).toBe(false)
    expect(isProtected("tests/a.test.ts", ["tests/*.test.ts"])).toBe(true)
    expect(projectPath(P, "/home/u/proj/core/x.cpp")).toBe("core/x.cpp")
    expect(projectPath(P, "core/x.cpp")).toBe("core/x.cpp")
    expect(projectPath(P, "/etc/passwd")).toBeNull()
  })
  test("write targets from file tools; reads ignored", () => {
    expect(writeTargets("write", { filePath: "/x/a.ts", content: "" })).toEqual(["/x/a.ts"])
    expect(writeTargets("edit", { filePath: "a.ts", oldString: "a", newString: "b" })).toEqual(["a.ts"])
    expect(writeTargets("read", { filePath: "a.ts" })).toEqual([])
    expect(writeTargets("apply_patch", { patchText: "*** Begin Patch\n*** Update File: core/x.cpp\n@@\n*** Add File: docs/n.md\n" })).toEqual(["core/x.cpp", "docs/n.md"])
  })
  test("shell: writes that name a protected path are caught; reads and other paths are not", () => {
    const g = ["core/**"]
    expect(shellProtectedHit("echo hi > core/x.cpp", P, g)).toBe("core/x.cpp")
    expect(shellProtectedHit("rm -rf core", P, g)).toBe("core")
    expect(shellProtectedHit(`sed -i 's/a/b/' ${P}/core/brain.cpp`, P, g)).toBe("core/brain.cpp")
    expect(shellProtectedHit("git checkout -- core/brain.cpp", P, g)).toBe("core/brain.cpp")
    expect(shellProtectedHit("cat core/brain.cpp", P, g)).toBeNull()
    expect(shellProtectedHit("grep -rn foo core/", P, g)).toBeNull()
    expect(shellProtectedHit("echo hi > src/x.ts", P, g)).toBeNull()
  })
})

describe("retiring a rule", () => {
  const rule = "never put magic numbers in the brain modules"
  test("needs a removal phrase that refers to this rule", () => {
    expect(retireAllowed("you can drop the magic numbers rule for the brain modules", rule)).toBe(true)
    expect(retireAllowed("magic numbers in the brain modules are fine", rule)).toBe(false) // no removal phrase
    expect(retireAllowed("remove the unused imports", rule)).toBe(false) // removal, but about something else
  })
})

describe("pinned block", () => {
  test("renders goal, rules, protection and failing checks; empty charter renders nothing", () => {
    expect(renderCharter([])).toBeNull()
    const b = renderCharter([
      { id: "1", kind: "goal", text: "build an organism, not a reward maximizer" },
      { id: "2", kind: "must_not", text: "never put magic numbers in the brain modules" },
      { id: "3", kind: "protect", text: "core/ is frozen", spec: { globs: ["core/**"] } },
      { id: "4", kind: "check", text: "no new float literals in brain", last_ok: 0, last_reasons: ["diff contains forbidden /x/: +float k = 0.37f;"] },
      { id: "5", kind: "check", text: "tests pass", last_ok: 1 },
    ])!
    expect(b).toContain("GOAL: build an organism, not a reward maximizer")
    expect(b).toContain("MUST NOT: never put magic numbers in the brain modules")
    expect(b).toContain("PROTECTED (writes are blocked): core/**")
    expect(b).toContain("CHECKS: 1 passing, 1 FAILING, 0 not yet run")
    expect(b).toContain("FAILING: no new float literals in brain -> diff contains forbidden")
  })
  test("is bounded in size", () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ id: String(i), kind: "must" as const, text: "x".repeat(50) }))
    expect(renderCharter(many)!.length).toBeLessThanOrEqual(2400)
  })
})

describe("self-guard and commit gate", () => {
  const { selfGuardHit, isCommitCommand } = require("../src/charter/rules.ts")
  const home = process.env.HOME!
  const guard = { state: [`${home}/.local/share/opencode-mind`], config: [`${home}/.config/opencode`] }
  test("the mind's state can't be touched by any tool or shell command", () => {
    expect(selfGuardHit("write", { filePath: `${home}/.local/share/opencode-mind/mind.db` }, "/p", guard)).toBe(guard.state[0])
    expect(selfGuardHit("bash", { command: `sqlite3 ~/.local/share/opencode-mind/mind.db "delete from audit_findings"` }, "/p", guard)).toBe(guard.state[0])
    expect(selfGuardHit("bash", { command: `python3 -c "import sqlite3; sqlite3.connect('mind.db')"` }, "/p", guard)).toBe(guard.state[0])
  })
  test("the config that loads the plugin can be read but not written", () => {
    expect(selfGuardHit("edit", { filePath: "~/.config/opencode/opencode.json" }, "/p", guard)).toBe(guard.config[0])
    expect(selfGuardHit("bash", { command: `jq 'del(.plugin)' ~/.config/opencode/opencode.json > /tmp/x` }, "/p", guard)).toBe(guard.config[0])
    expect(selfGuardHit("bash", { command: "cat ~/.config/opencode/opencode.json" }, "/p", guard)).toBeNull()
    expect(selfGuardHit("write", { filePath: "/p/src/a.ts" }, "/p", guard)).toBeNull()
  })
  test("commit-like commands", () => {
    for (const c of ["git commit -m x", "git -C repo commit -am wip", "git push origin main", "cd a && git merge b"]) expect([c, isCommitCommand(c)]).toEqual([c, true])
    for (const c of ["git status", "git diff", "echo commit", "git log --grep push"]) expect([c, isCommitCommand(c)]).toEqual([c, false])
  })
})
