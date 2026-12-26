import { expect, test } from "bun:test"
import { extractCandidates, sentences } from "../src/capture/rules.ts"

const user = (text: string, id = "m1") => ({ id, role: "user", text })
const pick = (text: string) => extractCandidates([user(text)]).map((c) => [c.rule, c.kind, c.sentence])

test("captures explicit memory requests and standing instructions, verbatim", () => {
  expect(pick("Remember that the staging DB is reset every Sunday.")).toEqual([
    ["explicit-remember", "fact", "Remember that the staging DB is reset every Sunday."],
  ])
  expect(pick("Please keep in mind we never deploy on Fridays.")).toEqual([
    ["explicit-remember", "preference", "Please keep in mind we never deploy on Fridays."],
  ])
  expect(pick("From now on, use pnpm instead of npm in this repo.")).toEqual([
    ["standing-instruction", "preference", "From now on, use pnpm instead of npm in this repo."],
  ])
  expect(pick("I prefer small commits with conventional commit messages.")).toEqual([
    ["standing-instruction", "preference", "I prefer small commits with conventional commit messages."],
  ])
})

test("quoted, bulleted and block-quoted statements are captured (wrapper stripped)", () => {
  expect(pick(`"From now on, always use pnpm instead of npm in this project. For now, just reply OK."`)).toEqual([
    ["standing-instruction", "preference", "From now on, always use pnpm instead of npm in this project."],
  ])
  expect(pick("- always run migrations before deploying\n* never commit .env files to git\n> Remember that CI uses Node 22")).toEqual([
    ["standing-instruction", "preference", "always run migrations before deploying"],
    ["standing-instruction", "preference", "never commit .env files to git"],
    ["explicit-remember", "fact", "Remember that CI uses Node 22"],
  ])
})

test("only the qualifying sentence of a longer message is captured; triggers must start the sentence", () => {
  // "Also, always ..." doesn't START with a trigger: the conservative rules skip it (a known miss)
  expect(pick("Fix the login bug. Also, always run the e2e suite before pushing. Thanks!")).toEqual([])
  expect(pick("Always run the e2e suite before pushing. Fix the login bug.")).toEqual([
    ["standing-instruction", "preference", "Always run the e2e suite before pushing."],
  ])
})

test("ignores: questions, assistant text, synthetic parts, short fragments, code, long pastes", () => {
  expect(pick("Should we always use pnpm here?")).toEqual([])
  expect(pick("Always do it.")).toEqual([]) // too little content
  expect(pick("Remember")).toEqual([])
  expect(pick("```\nalways_retry = True  # never give up on retries please\n```")).toEqual([])
  expect(extractCandidates([{ id: "a", role: "assistant", text: "Remember that I will always use pnpm from now on." }])).toEqual([])
  expect(extractCandidates([{ id: "s", role: "user", text: "Remember that injected context says X Y Z.", synthetic: true }])).toEqual([])
  expect(pick("Remember that " + "x ".repeat(1200))).toEqual([])
  expect(pick("Please fix the failing test in auth.ts and run the suite.")).toEqual([])
})

test("candidates carry the message id, rule, and a short title", () => {
  const [c] = extractCandidates([user("Note: the payments service owns the refunds table and nothing else writes to it.", "msg_9")])
  expect(c).toMatchObject({ messageId: "msg_9", rule: "explicit-remember", kind: "fact", confidence: 0.8 })
  expect(c!.title.length).toBeLessThanOrEqual(80)
})

test("sentence splitting drops fenced code", () => {
  expect(sentences("One thing. ```js\nnever();\n``` Two things!\nThree")).toEqual(["One thing.", "Two things!", "Three"])
})

