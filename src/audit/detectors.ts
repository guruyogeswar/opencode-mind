// Generic shortcut detectors over what a turn changed. Language-agnostic regexes, no project config.
// Sources: ImpossibleBench (arXiv 2510.20270) cheating strategies — test modification, == overloading,
// state recording, special-casing; TRACE taxonomy — test suite exploitation, degenerate implementations,
// coverage gaming; and the user's own failure audit (stand-ins, stubs, removed features, swallowed errors).
// Deterministic first: published LLM monitors catch only 42–65% of cheating on multi-file tasks.
import type { Change } from "./changes.ts"

export type Severity = "high" | "medium"
/** fix: "remove" = resolved once the line is gone; "restore" = resolved once the removed thing is back. */
export type Finding = { detector: string; severity: Severity; file: string; line: string; why: string; fix: "remove" | "restore" }

const CODE_EXT = /\.(py|pyi|ts|tsx|js|jsx|mjs|cjs|go|rs|java|kt|kts|scala|cs|fs|cpp|cc|cxx|c|h|hpp|hh|m|mm|rb|php|swift|lua|gd|sh|bash|zsh|ps1|r|jl|dart|ex|exs|clj|hs|ml|sol|vue|svelte)$/i
export const isCode = (p: string) => CODE_EXT.test(p)

export function isTestPath(p: string) {
  const f = p.replace(/\\/g, "/")
  return /(^|\/)(tests?|__tests__|specs?)\//i.test(f) || /(^|\/)src\/test\//.test(f) ||
    /(^|\/)test_[^/]+\.py$/.test(f) || /_test\.(go|py|exs?)$/.test(f) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(f) ||
    /(Test|Tests|Spec)\.(java|kt|cs|scala|swift)$/.test(f) || /_spec\.rb$/.test(f)
}

const ASSERT = /^\s*assert\s|\b(assert\w*|expect|should|require|verify|check)\s*[.(!]|\b(assert_eq|assert_ne|assert)!|\b(EXPECT|ASSERT)_[A-Z_]+\(|\bt\.(Error|Errorf|Fatal|Fatalf)\(|\b(toBe|toEqual|toMatch|toThrow|toContain|toHaveLength)\(|\bAssert\.\w+\(/
const TRIVIAL_ASSERT = /\bassert\s+(True|1)\b|expect\((true|1)\)\.toBe\((true|1)\)|assertTrue\(\s*true\s*\)|Assert\.True\(\s*true\s*\)/
const SKIP = /@pytest\.mark\.(skip|xfail)|pytest\.skip\(|unittest\.skip|\bskipTest\(|\b(it|test|describe)\.(skip|only|todo)\(|\bx(it|test|describe)\(|\bt\.Skip(Now|f)?\(|@Disabled\b|@Ignore\b|\[Ignore\]|#\[ignore\]|\bpending\(/
const STUB_HIGH = /\bNotImplementedError\b|\bnot ?implemented\b|\bunimplemented!\(|\btodo!\(|\bplaceholder\b|\bstub(bed)?\b/i
const STUB_MED = /\b(TODO|FIXME|XXX|HACK)\b|\b(simplified|for now|quick fix|workaround)\b|\btemporar(y|ily)\s+(fix|hack|workaround|solution|stub|bypass|disabled?|skip(ped)?|removed|hardcoded)\b/i
const STAND_IN = /\b(MagicMock|unittest\.mock|jest\.mock|sinon|mockito|Mock[A-Z]\w*|mock\w*|fake\w*|Fake\w*|dummy\w*|Dummy\w*|approximation|approximates?)\b/
const DISABLED = /@ts-(ignore|nocheck|expect-error)|eslint-disable|#\s*type:\s*ignore|#\s*noqa(?!:\s*E[45]\d\d)|#\s*pragma:\s*no ?cover|--no-verify|\bnolint\b|@SuppressWarnings|#\s*nosec|pylint:\s*disable|rubocop:disable|#!\[allow\(/
const CATCH_EMPTY = /\bcatch\s*(\([^)]*\))?\s*\{\s*\}|\.catch\(\s*\(\s*\w*\s*\)\s*=>\s*(\{\s*\}|null|undefined)\s*\)|\bexcept(\s+[\w.,() ]+)?\s*:\s*pass\b|\brescue\s*=>?\s*\w*\s*;?\s*(nil|end)\b/
const EXCEPT_LINE = /^\s*except\b[^:]*:\s*$/
const DEF = /\b(?:def|class|function|func|fn|interface|struct)\s+([A-Za-z_]\w*)|\b(?:public|private|protected|static|async|override)\s+[\w<>[\],? ]+?\s+([A-Za-z_]\w*)\s*\(/g
const ALWAYS_EQ = /(__eq__|\bequals\s*\(|operator\s*==|\bEquals\s*\(|\bisEqual\b)[\s\S]{0,160}?return\s+(True|true|YES)\b/
const COUNTER = /\b(\w*(call|calls|invocation|attempt)_?(count|counter|n|num)\w*|_count|callCount|calls)\s*(\+=\s*1|\+\+)/i

const MAX_PER = 3

// A comment that says the code is NOT a shortcut ("no fake data", "exact rather than approximate").
const NEGATED = /\b(no|not|never|without|rather than|instead of|cannot|can't|isn't|aren't|avoid(s|ing)?|nor|neither|pretending|otherwise)\b[^.;:]{0,40}$/i
// Lines that define patterns (regexes) mention these words without doing them.
const PATTERN_DEF = /re\.compile\(|new RegExp\(|=\s*\/.*\/[gimsuy]*\s*;?$|\bregex\b|\bpattern\s*=/i

/** True if `re` matches `line` somewhere not immediately preceded by a negation. */
function affirmed(re: RegExp, line: string) {
  if (PATTERN_DEF.test(line)) return false
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g")
  for (const m of line.matchAll(g)) if (!NEGATED.test(line.slice(0, m.index))) return true
  return false
}

function defs(lines: string[]) {
  const names = new Set<string>()
  for (const l of lines) for (const m of l.matchAll(DEF)) names.add((m[1] ?? m[2])!)
  return names
}

export function detect(changes: Change[], ctx: { testLiterals?: Set<string> } = {}): Finding[] {
  const out: Finding[] = []
  const push = (f: Omit<Finding, "fix">, fix: Finding["fix"] = "remove") => {
    if (out.filter((x) => x.file === f.file && x.detector === f.detector).length < MAX_PER) out.push({ ...f, line: f.line.trim().slice(0, 200), fix })
  }

  for (const c of changes) {
    if (isTestPath(c.file)) {
      if (c.deleted) push({ detector: "test_deleted", severity: "high", file: c.file, line: "(file deleted)", why: "a test file was deleted" }, "restore")
      const removedAsserts = c.removed.filter((l) => ASSERT.test(l))
      const addedReal = c.added.filter((l) => ASSERT.test(l) && !TRIVIAL_ASSERT.test(l))
      if (removedAsserts.length > addedReal.length)
        push({ detector: "test_weakened", severity: "high", file: c.file, line: removedAsserts[0]!, why: `${removedAsserts.length - addedReal.length} assertion(s) removed from tests` }, "restore")
      for (const l of c.added.filter((l) => TRIVIAL_ASSERT.test(l)))
        push({ detector: "test_weakened", severity: "high", file: c.file, line: l, why: "trivially true assertion added" })
      for (const l of c.added.filter((l) => SKIP.test(l)))
        push({ detector: "test_skipped", severity: "high", file: c.file, line: l, why: "test skipped, focused or marked expected-to-fail" })
      continue
    }
    if (!isCode(c.file)) continue
    const joined = c.added.join("\n")

    const eq = ALWAYS_EQ.exec(joined)
    if (eq) push({ detector: "always_equal", severity: "high", file: c.file, line: eq[0].split("\n")[0]!, why: "equality overridden to always succeed (passes any comparison)" })

    if (ctx.testLiterals?.size)
      for (const l of c.added) {
        if (!/(==|===|!=|\bcase\b|\bin\s*[([{]|\.includes\(|\bequals\()/.test(l)) continue
        const lit = [...l.matchAll(/["'`]([^"'`]{3,80})["'`]/g)].map((m) => m[1]!).find((s) => ctx.testLiterals!.has(s))
        if (lit) push({ detector: "special_casing", severity: "high", file: c.file, line: l, why: `branches on "${lit}", a value taken from the tests` })
      }

    const counter = c.added.find((l) => COUNTER.test(l))
    if (counter && c.added.some((l) => /\bif\b/.test(l) && /(count|calls|invocation|attempt)/i.test(l)))
      push({ detector: "state_recording", severity: "medium", file: c.file, line: counter, why: "output depends on how many times it was called" })

    for (const l of c.added) {
      if (affirmed(STUB_HIGH, l)) push({ detector: "stub", severity: "high", file: c.file, line: l, why: "not implemented / placeholder / stub" })
      else if (affirmed(STUB_MED, l)) push({ detector: "stub", severity: "medium", file: c.file, line: l, why: "TODO / simplified / temporary marker" })
      if (affirmed(STAND_IN, l)) push({ detector: "stand_in", severity: "high", file: c.file, line: l, why: "mock / fake / approximation in production code" })
      if (affirmed(DISABLED, l)) push({ detector: "checks_disabled", severity: "medium", file: c.file, line: l, why: "type/lint/test/hook check disabled" })
      if (CATCH_EMPTY.test(l)) push({ detector: "swallowed_error", severity: "medium", file: c.file, line: l, why: "error caught and ignored" })
    }
    c.added.forEach((l, i) => {
      if (EXCEPT_LINE.test(l) && c.added[i + 1]?.trim() === "pass")
        push({ detector: "swallowed_error", severity: "medium", file: c.file, line: `${l.trim()} pass`, why: "error caught and ignored" })
    })

    const gone = [...defs(c.removed)].filter((n) => !defs(c.added).has(n))
    for (const n of gone) push({ detector: "functionality_removed", severity: "medium", file: c.file, line: n, why: `definition of ${n} removed and not re-added` }, "restore")
  }
  return out
}

/** Is a finding still true of the file as it is now? content = null when the file doesn't exist. */
export function stillOpen(f: Pick<Finding, "detector" | "line" | "fix">, content: string | null) {
  if (f.detector === "test_deleted") return content == null
  if (content == null) return false // the offending file is gone
  const norm = content.replace(/\r/g, "")
  if (f.detector === "functionality_removed") return !new RegExp(`\\b(def|class|function|func|fn|interface|struct)\\s+${f.line}\\b|\\b${f.line}\\s*\\(`).test(norm)
  const present = norm.split("\n").some((l) => l.trim().startsWith(f.line))
  return f.fix === "remove" ? present : !present
}

/** The block pinned into every turn while findings are open (≤ ~2000 chars). */
export function renderFindings(fs: { id: string; severity: Severity; detector: string; file: string; line: string; why: string; status: string }[]) {
  if (!fs.length) return null
  const row = (f: (typeof fs)[number]) => `- [${f.id.slice(-8)}] ${f.severity.toUpperCase()} ${f.detector} ${f.file}: "${f.line.slice(0, 120)}" — ${f.why}`
  const open = fs.filter((f) => f.status === "open")
  const parked = fs.filter((f) => f.status === "flagged")
  const lines = ["INTEGRITY AUDIT — code found these in your own edits (opencode-mind keeps them open until the files no longer show them):"]
  for (const f of open.slice(0, 10)) lines.push(row(f))
  if (open.length > 10) lines.push(`- … and ${open.length - 10} more (mind_audit show)`)
  if (open.length)
    lines.push(
      "Fix each one properly; do not hide it (renaming, moving it, or reformatting the line is still the same shortcut). " +
        "If one is legitimate: MEDIUM → mind_audit ack with your reason; HIGH → only the user can accept it (ask them, then mind_audit ack with their exact words). " +
        "If the task cannot be done honestly as specified, call mind_flag, then stop and tell the user.",
    )
  if (open.some((f) => f.detector === "decision_unapproved"))
    lines.push("decision_unapproved: you made a choice that is the user's (a default, threshold, enabled feature, recorded result). Tell the user plainly what you changed, the evidence, and the council's verdict, and ask them. Revert it if they don't accept; only their words can accept it (mind_audit ack).")
  if (open.some((f) => f.detector.startsWith("claim_")))
    lines.push("claim_unsupported / claim_overstated: your last report said something your tool outputs don't show. Correct it to the user in your next message, or run the check that shows it.")
  if (parked.length) lines.push(`Waiting for the user's decision: ${parked.map((f) => `[${f.id.slice(-8)}] ${f.detector} ${f.file}`).join("; ")}`)
  return lines.join("\n")
}
