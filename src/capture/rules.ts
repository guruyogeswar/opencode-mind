// Automatic capture: which parts of a session are worth remembering without anyone asking.
// Deliberately conservative and deterministic. Only explicit, durable statements made by the
// USER qualify; everything else (assistant text, tool output, questions, pasted code) is ignored.
// Smarter extraction (an LLM judging decisions/failures) comes later and can replace this module.

export type CaptureMessage = { id: string; role: "user" | "assistant" | string; text: string; synthetic?: boolean }

export type Candidate = {
  messageId: string
  rule: string
  sentence: string // verbatim from the user
  kind: "fact" | "preference"
  title: string
  confidence: number
}

type Rule = { name: string; pattern: RegExp; confidence: number; kind: (statement: string) => Candidate["kind"] }

const PREFERENCE_WORDS = /\b(prefer|always|never|don'?t|do not|avoid|use|instead)\b/i

export const RULES: Rule[] = [
  {
    // "Remember that X", "Note: X", "Keep in mind X", "Don't forget X": the user explicitly asks to retain it
    name: "explicit-remember",
    pattern: /^(?:please\s+)?(?:remember|note|keep in mind|don'?t forget|do not forget)(?:\s+that)?\s*[:,-]?\s+(.+)$/i,
    confidence: 0.8,
    kind: (s) => (PREFERENCE_WORDS.test(s) ? "preference" : "fact"),
  },
  {
    // "From now on X", "Always X", "Never X", "I prefer X": a standing instruction
    name: "standing-instruction",
    pattern: /^((?:from now on|going forward|in this (?:project|repo(?:sitory)?)|please always|please never|always|never|i prefer|we prefer|i'?d prefer|i'?d rather|we always|we never)\b.+)$/i,
    confidence: 0.6,
    kind: () => "preference",
  },
]

const MAX_MESSAGE = 2000 // longer = probably pasted content, not a statement
const MIN_SENTENCE = 15
const MAX_SENTENCE = 300

/** Quotes, list bullets and block-quote markers wrapping a sentence (e.g. `opencode run` quotes the prompt). */
const WRAPPER = /^[\s"'“”‘’`>*•-]+|[\s"'“”‘’`]+$/g

/** Split prose into sentences, dropping fenced code and unwrapping quotes/bullets. */
export function sentences(text: string) {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .split(/(?<=[.!?]["'”’]?)\s+|\n+/)
    .map((s) => s.replace(WRAPPER, ""))
    .filter(Boolean)
}

export function extractCandidates(messages: CaptureMessage[]): Candidate[] {
  const out: Candidate[] = []
  for (const m of messages) {
    if (m.role !== "user" || m.synthetic || m.text.length > MAX_MESSAGE) continue
    for (const sentence of sentences(m.text)) {
      if (sentence.includes("?") || sentence.length < MIN_SENTENCE || sentence.length > MAX_SENTENCE) continue
      for (const rule of RULES) {
        const hit = rule.pattern.exec(sentence)
        if (!hit) continue
        const statement = hit[1]!.trim().replace(/[.!]+$/, "")
        if (statement.split(/\s+/).length < 3) break // "always do it" carries nothing to remember
        out.push({
          messageId: m.id, rule: rule.name, sentence, kind: rule.kind(statement),
          title: statement.length > 80 ? statement.slice(0, 77) + "..." : statement,
          confidence: rule.confidence,
        })
        break // first matching rule wins
      }
    }
  }
  return out
}

