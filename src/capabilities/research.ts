// research.ask: answer a question from sources, keeping only claims code could ground.
// Grounding: deep-research agents keep links valid (>94%) but only 39–77% of cited claims are actually
// supported by the source, and more retrieval doesn't help ("Cited but Not Verified", arXiv 2605.06635).
// So: a researcher session (web tools, no write tools) proposes claim + URL + verbatim quote; code fetches
// every URL itself and keeps a finding only if the quote is on the page (link works + quote exists); then
// an independent judge, seeing only claim and quote, decides whether the quote supports the claim (their
// FACT check). Everything else is reported as dropped, with the reason.
import { z } from "zod"
import { CapFailure, type Capability } from "./types.ts"
import { lastJson, type Reviewer } from "./review.ts"

/** Fetch a URL as plain text. Swappable for tests. */
export type Fetcher = (url: string) => Promise<{ ok: boolean; status: number; text: string }>

const MAX_PAGE = 3_000_000

export const httpFetcher: Fetcher = async (url) => {
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(20_000), headers: { "user-agent": "Mozilla/5.0 (opencode-mind research check)" } })
  const raw = (await res.text()).slice(0, MAX_PAGE)
  return { ok: res.ok, status: res.status, text: /html/i.test(res.headers.get("content-type") ?? "") ? htmlText(raw) : raw }
}

export function htmlText(html: string) {
  return html
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'")
}

/** Words only: markdown/HTML conversions differ in punctuation, links and emphasis, not in words. */
const squash = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
export const quoteOnPage = (quote: string, page: string) => squash(quote).split(" ").length >= 6 && squash(page).includes(squash(quote))

const RESEARCH_PROMPT = (q: string, max: number) => `Research this question using websearch and webfetch. Prefer primary sources (papers, official documentation, source repositories, standards) over blogs and aggregators. Read the pages; do not rely on search snippets.

QUESTION: ${q}

For each finding give:
- "claim": one specific, checkable statement (numbers, names, conditions) that helps answer the question
- "url": the page you actually fetched
- "quote": 1–3 sentences copied EXACTLY from that page that support the claim (code will fetch the page and check the quote is there; paraphrases are discarded)
Report where sources disagree as separate findings. At most ${max} findings. Do not include anything you did not read.

Reply with JSON only:
{"findings": [{"claim": "...", "url": "https://...", "quote": "..."}], "open_questions": ["what the sources did not settle"]}`

const JUDGE_PROMPT = `For each item, decide whether the QUOTE, on its own, supports the CLAIM: every specific fact, number, name and condition in the claim must be stated or directly implied by the quote. Judge only the text given.
Reply with JSON only: {"verdicts": [{"i": 0, "support": "supported|partial|unsupported", "why": "..."}]}

`

const Finding = z.object({ claim: z.string().min(5), url: z.string().url(), quote: z.string().min(10) })
const ResearchReply = z.object({ findings: z.array(Finding), open_questions: z.array(z.string()).default([]) })
const JudgeReply = z.object({ verdicts: z.array(z.object({ i: z.number().int(), support: z.enum(["supported", "partial", "unsupported"]), why: z.string() })) })

const In = z.strictObject({ project: z.string(), question: z.string().min(10).max(2000), maxFindings: z.number().int().min(1).max(20).default(8) })
const Kept = Finding.extend({ evidenceId: z.string(), support: z.enum(["supported", "partial"]), why: z.string() })
const Out = z.object({
  question: z.string(),
  findings: z.array(Kept),
  dropped: z.array(z.object({ url: z.string(), claim: z.string(), reason: z.string() })),
  openQuestions: z.array(z.string()),
})

async function askJson<T>(model: Reviewer, prompt: string, title: string, schema: z.ZodType<T>, web: boolean) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let reply: string
    try {
      reply = await model(attempt ? `${prompt}\n\nYour previous reply was not valid JSON for the schema. Reply with the JSON object only.` : prompt, { title, web })
    } catch (e) {
      throw new CapFailure({ kind: "external", detail: `${title}: ${String(e)}`, retryable: true })
    }
    const p = schema.safeParse(lastJson(reply))
    if (p.success) return { value: p.data, reply }
  }
  throw new CapFailure({ kind: "external", detail: `${title}: reply did not match the schema twice`, retryable: true })
}

export function researchCapabilities(model: Reviewer, fetcher: Fetcher = httpFetcher): Capability[] {
  const ask: Capability<z.infer<typeof In>, z.infer<typeof Out>> = {
    name: "research.ask", version: 1, effects: ["external"], cost: "multi_llm",
    input: In, output: Out,
    async run({ question, maxFindings }, ctx) {
      const { value, reply } = await askJson(model, RESEARCH_PROMPT(question, maxFindings), "opencode-mind: research", ResearchReply, true)
      ctx.evidence({ kind: "review", ref: "research.ask", content: JSON.stringify({ question, reply }) })
      const dropped: z.infer<typeof Out>["dropped"] = []
      const grounded: (z.infer<typeof Finding> & { evidenceId: string })[] = []
      // every cited page fetched once, in parallel (6 at a time): checking stays complete, just not sequential
      const list = value.findings.slice(0, maxFindings)
      const urls = [...new Set(list.map((f) => f.url))]
      const pages = new Map<string, Awaited<ReturnType<Fetcher>> | Error>()
      for (let i = 0; i < urls.length; i += 6)
        await Promise.all(urls.slice(i, i + 6).map(async (u) => pages.set(u, await fetcher(u).catch((e) => (e instanceof Error ? e : new Error(String(e)))))))
      for (const f of list) {
        const page = pages.get(f.url)!
        if (page instanceof Error || !page.ok) { dropped.push({ url: f.url, claim: f.claim, reason: page instanceof Error ? `fetch failed: ${page.message}` : `HTTP ${page.status}` }); continue }
        if (!quoteOnPage(f.quote, page.text)) { dropped.push({ url: f.url, claim: f.claim, reason: "quote not found on the page (paraphrased, invented, or the page renders with JavaScript)" }); continue }
        grounded.push({ ...f, evidenceId: ctx.evidence({ kind: "source", ref: f.url, content: JSON.stringify({ claim: f.claim, quote: f.quote }) }) })
      }
      let findings: z.infer<typeof Kept>[] = []
      if (grounded.length) {
        const items = grounded.map((g, i) => `[${i}] CLAIM: ${g.claim}\n    QUOTE: ${g.quote}`).join("\n")
        const { value: j } = await askJson(model, JUDGE_PROMPT + items, "opencode-mind: claim check", JudgeReply, false)
        for (const [i, g] of grounded.entries()) {
          const v = j.verdicts.find((x) => x.i === i)
          if (v?.support === "supported" || v?.support === "partial") findings.push({ ...g, support: v.support, why: v.why })
          else dropped.push({ url: g.url, claim: g.claim, reason: `the quote doesn't support the claim${v ? `: ${v.why}` : ""}` })
        }
      }
      return { question, findings, dropped, openQuestions: value.open_questions }
    },
  }
  return [ask]
}
