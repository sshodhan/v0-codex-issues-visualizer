import type { Category } from "../types.ts"
import { evaluateCodexRelevance } from "./relevance.ts"
import { COMPETITOR_KEYWORDS } from "../analytics/competitors.ts"
import { NEGATIVE_WORDS, POSITIVE_WORDS } from "../analytics/sentiment-lexicon.ts"

const NEGATIVE_KEYWORD_PATTERNS = [
  /\bbugs?\b/g,
  /\berrors?\b/g,
  /\bcrash(?:es|ed|ing)?\b/g,
  /\bbroken\b/g,
  /\bissues?\b/g,
  /\bproblems?\b/g,
  /\bregressions?\b/g,
  /\bnot\s+working\b/g,
  /\bdoesn['’]?t\s+work\b/g,
  /\bfail(?:s|ed|ing|ure|ures)?\b/g,
]

export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

export function isLikelyCodexIssue(text: string): boolean {
  return evaluateCodexRelevance(text).passed
}

export function isLowValueIssue(title: string, content: string): boolean {
  const normalizedTitle = normalizeWhitespace(title.toLowerCase())
  const normalizedContent = normalizeWhitespace(content.toLowerCase())

  if (normalizedTitle.length < 8) return true
  if (normalizedTitle === "[deleted]" || normalizedTitle === "[removed]") return true
  if (normalizedContent === "[deleted]" || normalizedContent === "[removed]") return true

  return false
}

export function detectCompetitorMentions(text: string): string[] {
  const lower = text.toLowerCase()
  const found = new Set<string>()
  for (const [competitor, phrases] of Object.entries(COMPETITOR_KEYWORDS)) {
    if (phrases.some((p) => lower.includes(p.trim()))) found.add(competitor)
  }
  return Array.from(found)
}

export function calculateKeywordPresence(text: string): number {
  const lowerText = text.toLowerCase()

  return NEGATIVE_KEYWORD_PATTERNS.reduce((count, pattern) => {
    return count + (lowerText.match(pattern) || []).length
  }, 0)
}

// Ingest-time sentiment classifier. Consumes the canonical polarity lexicon
// from lib/analytics/sentiment-lexicon so the ingest-side and the
// mention-level classifier in lib/analytics/competitive share one source of
// truth. Closes P0-2 (topic-noun contamination): topic nouns like "bug",
// "error", "issue", "problem", "fail" are absent from the canonical lexicon
// by construction, so bug-category posts are no longer pre-loaded with
// negative sentiment regardless of tone. Topic-noun *presence* (which is
// still a useful signal for urgency/triage, just not a polarity signal) is
// surfaced separately via `keyword_presence`.
export function analyzeSentiment(text: string): {
  sentiment: "positive" | "negative" | "neutral"
  score: number
  keyword_presence: number
} {
  // Normalize U+2019 (right single quotation mark, the "curly" apostrophe) to
  // the ASCII apostrophe before tokenizing. Web/iOS text overwhelmingly uses
  // the curly form, and the tokenizer regex [a-z']+ only matches straight
  // apostrophes — without this normalization, titles like "can’t connect" or
  // "doesn’t work" would tokenize wrong and the v2 lexicon entries for
  // "can't"/"won't"/"cannot" plus the "doesn't work" regex would never fire
  // on realistic input.
  const lowerText = text.toLowerCase().replace(/’/g, "'")
  const tokens = lowerText.match(/[a-z']+/g) ?? []

  let positiveCount = 0
  let negativeCount = 0

  for (const token of tokens) {
    if (POSITIVE_WORDS.has(token)) positiveCount++
    else if (NEGATIVE_WORDS.has(token)) negativeCount++
  }

  // Multi-word negative phrases the tokenizer cannot see directly.
  if (/\bdoesn'?t\s+work\b/.test(lowerText)) negativeCount++
  if (/\bnot\s+working\b/.test(lowerText)) negativeCount++
  // v2 additions (eye-test Pattern B). `keeps` alone over-triggers — we only
  // catch the `keeps <V-ing>` complaint pattern from titles like
  // "Keeps Opening up the Configuration Page".
  if (/\bdoes\s+not\s+work\b/.test(lowerText)) negativeCount++
  if (/\bkeeps\s+(?:prompting|opening|asking|showing|failing|crashing|happening|popping)\b/.test(lowerText)) negativeCount++

  const keyword_presence = calculateKeywordPresence(text)

  const total = positiveCount + negativeCount
  if (total === 0) return { sentiment: "neutral", score: 0, keyword_presence }

  const score = (positiveCount - negativeCount) / total
  if (score > 0.2) {
    return { sentiment: "positive", score: Math.min(score, 0.99), keyword_presence }
  }
  if (score < -0.2) {
    return { sentiment: "negative", score: Math.max(score, -0.99), keyword_presence }
  }
  return { sentiment: "neutral", score, keyword_presence }
}

type CategoryPattern = {
  phrase: string
  weight: number
  wholeWord?: boolean
}

const CATEGORY_PATTERNS: Record<string, CategoryPattern[]> = {
  bug: [
    { phrase: "error", weight: 2, wholeWord: true },
    { phrase: "errored", weight: 3, wholeWord: true },
    { phrase: "panic", weight: 4, wholeWord: true },
    { phrase: "segfault", weight: 4 },
    { phrase: "traceback", weight: 4 },
    { phrase: "stack trace", weight: 4 },
    { phrase: "exception", weight: 3, wholeWord: true },
    { phrase: "typeerror", weight: 4 },
    { phrase: "attributeerror", weight: 4 },
    { phrase: "syntaxerror", weight: 4 },
    { phrase: "unicodeencodeerror", weight: 4 },
    { phrase: "enoent", weight: 4 },
    { phrase: "eacces", weight: 4 },
    { phrase: "epipe", weight: 4 },
    { phrase: "permission denied", weight: 3 },
    { phrase: "crash", weight: 3 },
    { phrase: "crashed", weight: 3 },
    { phrase: "crashes", weight: 3 },
    { phrase: "broken", weight: 2, wholeWord: true },
    { phrase: "not working", weight: 3 },
    { phrase: "doesn't work", weight: 3 },
    { phrase: "doesn’t work", weight: 3 },
    { phrase: "does not work", weight: 3 },
    { phrase: "regress", weight: 3, wholeWord: true },
    { phrase: "regression", weight: 3, wholeWord: true },
    { phrase: "regressed", weight: 3, wholeWord: true },
    { phrase: "fails to", weight: 2 },
    { phrase: "failed to", weight: 2 },
    { phrase: "failed with", weight: 2 },
    { phrase: "unable to", weight: 2 },
    { phrase: "timeout waiting for child process to exit", weight: 4 },
    { phrase: "diff edit mismatch", weight: 4 },
    { phrase: "diff edit failed", weight: 4 },
    { phrase: "merge conflict", weight: 3 },
    { phrase: "branch has conflicts", weight: 4 },
    { phrase: "merge pull request", weight: 3 },
    // known limitation: literal matcher cannot bridge a model-name token
    // between "model" and "does not appear"; broad "does not appear"
    // deliberately rejected as too cross-slug.
    { phrase: "model does not appear", weight: 4 },
    { phrase: "model doesn't appear", weight: 4 },
    { phrase: "workspace-write sandbox", weight: 4 },
    { phrase: "bubblewrap sandbox", weight: 4 },
    { phrase: "device passthrough", weight: 3 },
  ],
  performance: [
    { phrase: "memory leak", weight: 4 },
    { phrase: "high cpu", weight: 4 },
    { phrase: "cpu load", weight: 3 },
    { phrase: "slow", weight: 3 },
    { phrase: "sluggish", weight: 3 },
    { phrase: "latency", weight: 3 },
    { phrase: "lag", weight: 3 },
    { phrase: "hangs", weight: 3 },
    { phrase: "hanging", weight: 3 },
    { phrase: "hang indefinitely", weight: 4 },
    { phrase: "freeze", weight: 3 },
    { phrase: "frozen", weight: 3 },
    { phrase: "freezing", weight: 3 },
    { phrase: "unresponsive", weight: 3 },
    { phrase: "timed out", weight: 2 },
    { phrase: "timeout", weight: 2, wholeWord: true },
    { phrase: "stuck on loading", weight: 4 },
    { phrase: "loading forever", weight: 4 },
    { phrase: "takes forever", weight: 4 },
    { phrase: "painfully slow", weight: 4 },
    { phrase: "resume picker slowed", weight: 4 },
  ],
  "feature-request": [
    { phrase: "what feature would you like to see", weight: 4 },
    { phrase: "feature request", weight: 4 },
    { phrase: "please add", weight: 3 },
    { phrase: "can you add", weight: 3 },
    { phrase: "please bring back", weight: 3 },
    { phrase: "please consider", weight: 2 },
    { phrase: "support for", weight: 2 },
    { phrase: "allow disabling", weight: 3 },
    { phrase: "option to", weight: 2 },
    { phrase: "would like to see", weight: 3 },
    { phrase: "i would like", weight: 2 },
    { phrase: "it would be great", weight: 2 },
    { phrase: "enhancement", weight: 2, wholeWord: true },
    { phrase: "bring back", weight: 2 },
    { phrase: "support additionalcontext", weight: 4 },
    { phrase: "support additional context", weight: 4 },
    { phrase: "add additionalcontext", weight: 4 },
    { phrase: "add additional context", weight: 4 },
    { phrase: "pretooluse hooks", weight: 3 },
    // w5 (not w4) intentionally outranks the ux-ui "approval prompt" w4
    // when the title asks to bypass/disable the prompt — see scripts/027
    // and the row-46 no-tie test.
    { phrase: "bypass the approval prompt", weight: 5 },
    { phrase: "i wish there was", weight: 3 },
    { phrase: "wish we could", weight: 3 },
  ],
  documentation: [
    { phrase: "documentation", weight: 4, wholeWord: true },
    { phrase: "docs", weight: 3, wholeWord: true },
    { phrase: "readme", weight: 3, wholeWord: true },
    { phrase: "troubleshooting guide", weight: 3 },
    { phrase: "install documentation", weight: 3 },
    { phrase: "setup documentation", weight: 3 },
    { phrase: "docs:", weight: 2 },
    { phrase: "missing docs", weight: 3 },
    { phrase: "outdated docs", weight: 3 },
    { phrase: "unclear docs", weight: 3 },
    { phrase: "not documented", weight: 3 },
    { phrase: "hands-on", weight: 2 },
    { phrase: "hands-on review", weight: 2 },
    { phrase: "guide", weight: 2, wholeWord: true },
    { phrase: "walkthrough", weight: 2, wholeWord: true },
  ],
  "ux-ui": [
    { phrase: "approval prompt", weight: 4 },
    { phrase: "diff view", weight: 4 },
    { phrase: "review pane", weight: 4 },
    { phrase: "loading icon", weight: 4 },
    { phrase: "flicker", weight: 4 },
    { phrase: "flickering", weight: 4 },
    { phrase: "sidebar", weight: 2 },
    { phrase: "picker", weight: 3 },
    { phrase: "tui", weight: 2, wholeWord: true },
    { phrase: "ui", weight: 2, wholeWord: true },
    { phrase: "ux", weight: 2, wholeWord: true },
    { phrase: "user interface", weight: 3 },
    { phrase: "layout", weight: 2, wholeWord: true },
    { phrase: "button", weight: 2, wholeWord: true },
    { phrase: "rendered", weight: 2 },
    { phrase: "rendering", weight: 2 },
    { phrase: "display no", weight: 2 },
    { phrase: "does not show", weight: 2 },
    { phrase: "not rendered", weight: 3 },
    { phrase: "misleading", weight: 2 },
    { phrase: "confusing", weight: 2, wholeWord: true },
    { phrase: "auto-accept", weight: 4 },
    { phrase: "auto accept", weight: 4 },
    { phrase: "accept diffs", weight: 4 },
    { phrase: "review loop", weight: 3 },
    { phrase: "diffs are shown", weight: 3 },
    { phrase: "waiting for review", weight: 3 },
    { phrase: "progress logs", weight: 3 },
    { phrase: "showing my progress logs", weight: 4 },
    { phrase: "not showing progress", weight: 3 },
  ],
  integration: [
    { phrase: "mcp server", weight: 4 },
    { phrase: "mcp tool", weight: 4 },
    { phrase: "mcp", weight: 3, wholeWord: true },
    { phrase: "model context protocol", weight: 4 },
    { phrase: "tool invocation", weight: 4 },
    { phrase: "tool call", weight: 3 },
    { phrase: "function call output", weight: 4 },
    { phrase: "function call with call_id", weight: 4 },
    { phrase: "plugin", weight: 3, wholeWord: true },
    { phrase: "extension", weight: 3, wholeWord: true },
    { phrase: "vscode", weight: 3, wholeWord: true },
    { phrase: "vs code", weight: 3 },
    { phrase: "jetbrains", weight: 3, wholeWord: true },
    { phrase: "intellij", weight: 3 },
    { phrase: "phpstorm", weight: 3 },
    { phrase: "devcontainer", weight: 3 },
    { phrase: "dev container", weight: 3 },
    { phrase: "codespaces", weight: 3 },
    { phrase: "wsl", weight: 3, wholeWord: true },
    { phrase: "remote ssh", weight: 4 },
    { phrase: "remote development", weight: 4 },
    { phrase: "github auth", weight: 4 },
    { phrase: "oauth callback", weight: 4 },
    { phrase: "open-source llms", weight: 3 },
    { phrase: "open source llms", weight: 3 },
    { phrase: "openai-compatible provider", weight: 4 },
    { phrase: "replace_in_file", weight: 4 },
    { phrase: "write_to_file", weight: 4 },
    { phrase: "apply_patch", weight: 4 },
    { phrase: "diff edit mismatch", weight: 3 },
    { phrase: "diff edit failed", weight: 3 },
    { phrase: "file writing tool", weight: 4 },
    { phrase: "file editing tool", weight: 4 },
    { phrase: "no file changes", weight: 4 },
    { phrase: "no actual changes", weight: 4 },
    { phrase: "cannot make changes", weight: 4 },
    { phrase: "fails to edit", weight: 4 },
    { phrase: "failed to edit", weight: 4 },
    { phrase: "says code was modified", weight: 4 },
    { phrase: "additionalcontext missing from hook", weight: 4 },
    { phrase: "additional context missing from hook", weight: 4 },
    { phrase: "additionalcontext not passed", weight: 4 },
    { phrase: "additional context not passed", weight: 4 },
    { phrase: "additionalcontext is not passed", weight: 4 },
    { phrase: "additional context is not passed", weight: 4 },
    { phrase: "pretooluse hook missing context", weight: 4 },
  ],
  api: [
    { phrase: "responses api", weight: 4 },
    { phrase: "chat completions", weight: 4 },
    { phrase: "openai-compatible /v1 endpoint", weight: 4 },
    { phrase: "openai-compatible endpoint", weight: 4 },
    { phrase: "api key", weight: 4 },
    { phrase: "base url", weight: 3 },
    { phrase: "base_url", weight: 3 },
    { phrase: "endpoint", weight: 3, wholeWord: true },
    { phrase: "http 500", weight: 4 },
    { phrase: "http 404", weight: 4 },
    { phrase: "http 403", weight: 4 },
    { phrase: "http 401", weight: 4 },
    { phrase: "http 429", weight: 4 },
    { phrase: "status code", weight: 3 },
    { phrase: "request timed out", weight: 3 },
    { phrase: "request timeout", weight: 3 },
    { phrase: "invalid payload", weight: 3 },
    { phrase: "headers not defined", weight: 4 },
    { phrase: "streaming", weight: 3, wholeWord: true },
    { phrase: "unauthorized", weight: 3, wholeWord: true },
    { phrase: "forbidden", weight: 3, wholeWord: true },
    { phrase: "api", weight: 1, wholeWord: true },
    { phrase: "429", weight: 2, wholeWord: true },
    { phrase: "500", weight: 2, wholeWord: true },
    { phrase: "404", weight: 2, wholeWord: true },
    { phrase: "403", weight: 2, wholeWord: true },
    { phrase: "401", weight: 2, wholeWord: true },
  ],
  pricing: [
    { phrase: "quota exceeded", weight: 4 },
    { phrase: "usage limit", weight: 4 },
    { phrase: "remaining usage", weight: 4 },
    { phrase: "purchase more credits", weight: 4 },
    { phrase: "more credits", weight: 3 },
    { phrase: "out of credits", weight: 4 },
    { phrase: "billing details", weight: 4 },
    { phrase: "billing", weight: 3, wholeWord: true },
    { phrase: "pricing", weight: 4, wholeWord: true },
    // v7: `subscription` removed. Audit (Q5) showed 92% of body matches
    // were GitHub issue-template boilerplate ("### What subscription do
    // you have?  Pro") rather than real pricing reports. The other
    // phrases (`billing`, `quota`, `credits`, `pro plan`, `team plan`,
    // `enterprise plan`, `free tier`) carry the legitimate signal.
    { phrase: "free tier", weight: 3 },
    { phrase: "free plan", weight: 3 },
    { phrase: "pro plan", weight: 3 },
    { phrase: "team plan", weight: 3 },
    { phrase: "enterprise plan", weight: 3 },
    { phrase: "credits", weight: 3, wholeWord: true },
    { phrase: "quota", weight: 3, wholeWord: true },
    { phrase: "daily limit", weight: 3 },
    { phrase: "weekly usage", weight: 3 },
    { phrase: "5-hour limit", weight: 4 },
    { phrase: "rate limit usage remaining", weight: 4 },
    { phrase: "free api tier", weight: 4 },
    { phrase: "api tier", weight: 3 },
    { phrase: "trial token rate limit exceeded", weight: 4 },
    { phrase: "rate limit", weight: 2 },
    { phrase: "rate-limits", weight: 2 },
    { phrase: "monthly fee", weight: 3 },
    { phrase: "per token", weight: 2 },
    { phrase: "per month", weight: 2 },
    { phrase: "expensive", weight: 3, wholeWord: true },
    { phrase: "cost", weight: 2, wholeWord: true },
    { phrase: "higher limits", weight: 3 },
    { phrase: "higher limit", weight: 3 },
    { phrase: "priority processing", weight: 3 },
  ],
  "model-quality": [
    { phrase: "hallucination", weight: 4 },
    { phrase: "hallucinated", weight: 4 },
    { phrase: "hallucinates", weight: 4 },
    { phrase: "hallucinate", weight: 4 },
    { phrase: "made up", weight: 4 },
    { phrase: "fabricated", weight: 4 },
    { phrase: "invented", weight: 4 },
    { phrase: "nonexistent", weight: 4 },
    { phrase: "wrong answer", weight: 3 },
    { phrase: "wrong context", weight: 4 },
    { phrase: "wrong file", weight: 3 },
    { phrase: "loses task intent", weight: 4 },
    { phrase: "loses context", weight: 4 },
    { phrase: "context mismatch", weight: 4 },
    { phrase: "context window", weight: 3 },
    { phrase: "context length", weight: 3 },
    { phrase: "context lenght", weight: 3 },
    { phrase: "prompt too long", weight: 3 },
    { phrase: "context-window overflow", weight: 4 },
    { phrase: "ignores instructions", weight: 4 },
    { phrase: "doesn't follow instructions", weight: 4 },
    { phrase: "doesn’t follow instructions", weight: 4 },
    { phrase: "instruction following", weight: 3 },
    { phrase: "system prompt", weight: 3 },
    { phrase: "repeats the same", weight: 4 },
    { phrase: "same message again and again", weight: 4 },
    { phrase: "same step multiple times", weight: 4 },
    { phrase: "looping on the same", weight: 4 },
    { phrase: "keeps looping", weight: 4 },
    { phrase: "looping on same message", weight: 5 },
    { phrase: "same message", weight: 3 },
    { phrase: "again and again", weight: 3 },
    { phrase: "loops back", weight: 4 },
    { phrase: "loop over the same step", weight: 5 },
    { phrase: "enters a loop", weight: 4 },
    { phrase: "infinite reasoning loop", weight: 4 },
    { phrase: "repetitive thinking", weight: 4 },
    { phrase: "starts over", weight: 3 },
    { phrase: "goes off the rails", weight: 4 },
    { phrase: "task drift", weight: 4 },
    { phrase: "verbose", weight: 2, wholeWord: true },
    { phrase: "lazy", weight: 2, wholeWord: true },
    { phrase: "distracted", weight: 3, wholeWord: true },
    { phrase: "off topic", weight: 3 },
    { phrase: "off-topic", weight: 3 },
    { phrase: "developerinstructions", weight: 4 },
    { phrase: "developer instructions", weight: 4 },
    { phrase: "additionalcontext ignored", weight: 4 },
    { phrase: "additional context ignored", weight: 4 },
    { phrase: "ignores additionalcontext", weight: 4 },
    { phrase: "ignores additional context", weight: 4 },
    { phrase: "additionalcontext not used", weight: 4 },
    { phrase: "additional context not used", weight: 4 },
  ],
  security: [
    { phrase: "prompt injection", weight: 4 },
    { phrase: "sandbox escape", weight: 4 },
    { phrase: "read whole filesystem", weight: 4 },
    { phrase: "whole filesystem", weight: 4 },
    { phrase: "path traversal", weight: 4 },
    { phrase: "rce", weight: 4, wholeWord: true },
    { phrase: "remote code execution", weight: 4 },
    { phrase: "secret", weight: 3, wholeWord: true },
    { phrase: "credential", weight: 3 },
    { phrase: "api key leak", weight: 4 },
    { phrase: "pii", weight: 4, wholeWord: true },
    { phrase: "privacy", weight: 3, wholeWord: true },
    { phrase: "security", weight: 3, wholeWord: true },
    { phrase: "vulnerability", weight: 4, wholeWord: true },
    { phrase: "exfiltrat", weight: 4 },
    { phrase: "leaked", weight: 3 },
    { phrase: "leak", weight: 2, wholeWord: true },
    { phrase: "exposed", weight: 3, wholeWord: true },
    { phrase: "ansi escape code injection", weight: 4 },
    { phrase: "escape code injection", weight: 4 },
    { phrase: "ansi escape injection", weight: 4 },
  ],
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function countMatches(text: string, phrase: string, wholeWord = false): number {
  const pattern = wholeWord
    ? `\\b${escapeRegExp(phrase)}\\b`
    : escapeRegExp(phrase)

  return (text.match(new RegExp(pattern, "g")) || []).length
}

// v5: Title-prefix templates that carry meaning but consume scoring real
// estate. Stripped before phrase matching so the bracketed remainder drives
// classification — `[BUG] Claude forgets context` should classify on "forgets
// context" (model-quality), not on the bracket tag.
const TITLE_TEMPLATE_PREFIX_RE = /^\s*\[(?:bug|feature|feat|request|question|docs?|rfc)\]\s*/i

// v7: GitHub issue-template metadata fields. Strips `### Header` followed
// by one short answer line, but only when the heading text contains a
// metadata keyword. Catches the dominant pricing-false-positive shape:
//
//   ### What subscription do you have?
//   Pro
//
//   ### What plan are you on?
//   Pro plan
//
//   ### Codex CLI version
//   0.20.5
//
// without touching prose-style `### Reproduction steps` or
// `### Expected behavior` sections that genuinely belong to scoring.
// The keyword whitelist preserves legitimate prose headings like
// `### Why is plan caching slow?` (because the answer paragraph beneath
// is body content, not metadata); the [^\n]{1,120} answer-line cap
// further protects multi-paragraph prose. Audit (Q3 + visible-list
// screenshots, 2026-04-29): ~80% of pricing-tagged production rows
// were template-metadata leaks of this shape, not real pricing reports.
// See docs/SCORING.md and scripts/033_topic_classifier_v7_bump.sql.
const BODY_TEMPLATE_METADATA_KEYWORDS = [
  "subscription",
  "plan",
  "tier",
  "model",
  "version",
  "operating system",
  "os",
  "environment",
  "platform",
  "browser",
].join("|")
const BODY_TEMPLATE_HEADER_RE = new RegExp(
  String.raw`^###\s+[^\n]*\b(?:` +
    BODY_TEMPLATE_METADATA_KEYWORDS +
    String.raw`)\b[^\n]*\n[^\n]{1,120}\n?`,
  "gim",
)

// v5: Title is weighted 4× over body. Headlines are short and high-signal;
// bodies are long and dilute the score with incidental terminology. Without
// this multiplier, a 2,000-word body's incidental "error" mentions (each
// weight 2) overwhelm a model-quality title's "hallucinates" (weight 4).
// One title hit at weight 2 ≥ eight body hits at weight 1.
const TITLE_WEIGHT_MULTIPLIER = 4

// v5: Per-slug threshold overrides. The mechanism ships in v5; v7 adds the
// first override after audit evidence (Q3 + visible-list screenshots,
// 2026-04-29) showed a concrete false-positive need for `pricing`.
//
// v7 — pricing: 4. With the v6 weight-3 `subscription` phrase removed and
// body-template stripping in place, the remaining single-word pricing
// phrases (`billing`, `credits`, `quota`, `pricing`, `cost`, `expensive`)
// at weight ≤ 3 could still be sole winners on incidental body mentions.
// Threshold = 4 means a solo pricing phrase needs at least one weight-4
// phrase (e.g., `quota exceeded`, `5-hour limit`, `out of credits`) or
// two distinct weight ≥ 2 phrases. Real pricing reports clear this;
// stray mentions don't.
const SLUG_THRESHOLD: Partial<Record<string, number>> = {
  pricing: 4,
}

function thresholdFor(slug: string): number {
  return SLUG_THRESHOLD[slug] ?? 2
}

export interface TopicEvidenceMatch {
  slug: string
  phrase: string
  pattern_weight: number
  effective_weight: number
  location: "title" | "body"
  raw_hits: number
  weighted_score: number
  whole_word?: boolean
}

export interface TopicEvidence {
  algorithm_version: "v7"
  classifier_type: "regex_topic"
  input: {
    title_present: boolean
    body_present: boolean
    template_prefix: string | null
    template_stripped: boolean
  }
  scoring: {
    title_multiplier: number
    body_multiplier: number
    default_threshold: number
    slug_thresholds: Record<string, number>
    scores: Record<string, number>
    winner: string
    runner_up: string | null
    margin: number
    threshold: number
    confidence_proxy: number
    // v7: only set on the margin-0 abstain branch. `winner` is "other"
    // in that case, but operators auditing why a row became "other"
    // need to see the two slugs that tied — otherwise the data
    // necessary to refine phrases / weights is lost. abstain_reason
    // discriminates this case from the other "winner=other" branches
    // (no slug clears its threshold; winner slug not in the live
    // categories table).
    abstained_winner?: string
    abstained_runner_up?: string
    abstain_reason?: "margin_0_tie"
  }
  matched_phrases: TopicEvidenceMatch[]
}

export interface TopicResult {
  categoryId: string
  slug: string
  confidenceProxy: number
  evidence: TopicEvidence
}

function scoreSegment(
  text: string,
  location: "title" | "body",
  weightMultiplier: number,
): { perSlug: Record<string, number>; matches: TopicEvidenceMatch[] } {
  const perSlug: Record<string, number> = {}
  const matches: TopicEvidenceMatch[] = []
  if (!text) return { perSlug, matches }

  for (const [slug, patterns] of Object.entries(CATEGORY_PATTERNS)) {
    let total = 0
    for (const pattern of patterns) {
      const rawHits = countMatches(text, pattern.phrase, pattern.wholeWord)
      if (rawHits === 0) continue
      const effectiveWeight = pattern.weight * weightMultiplier
      const weightedScore = rawHits * effectiveWeight
      total += weightedScore
      const match: TopicEvidenceMatch = {
        slug,
        phrase: pattern.phrase,
        pattern_weight: pattern.weight,
        effective_weight: effectiveWeight,
        location,
        raw_hits: rawHits,
        weighted_score: weightedScore,
      }
      if (pattern.wholeWord !== undefined) match.whole_word = pattern.wholeWord
      matches.push(match)
    }
    if (total > 0) perSlug[slug] = total
  }
  return { perSlug, matches }
}

// Heuristic top-level "topic" classifier. Returns a TopicResult from the
// `categories` SQL table (bug, feature-request, performance, ux-ui, …).
// In the UI this value is surfaced as "Topic" — deliberately disjoint
// from the LLM `category` enum produced by lib/classification/pipeline.ts
// (surfaced as "LLM category"). The function name and `categories`
// parameter are kept for legacy reasons; the user-facing noun is "Topic".
// See docs/ARCHITECTURE.md §6.0 — Glossary.
//
// Two-tier category_id boundary:
//   - Scrapers write `?.categoryId` onto the raw observation row as a
//     convenience initial classification. No evidence is stored there.
//   - Canonical, auditable topic assignments live in `category_assignments`
//     with full v5+ evidence, written by the derivation/backfill path via
//     recordCategory() in lib/storage/derivations.ts.
//
// v5 changes (scripts/025_topic_classifier_v5_bump.sql + 026):
//   - title and body are scored separately, then merged with the title
//     contribution multiplied by TITLE_WEIGHT_MULTIPLIER (=4).
//   - Title template prefixes ([BUG], [FEATURE], …) are stripped before
//     scoring; the stripped prefix is captured in evidence.input.
//   - Per-slug threshold override mechanism (SLUG_THRESHOLD) ships empty;
//     tuning waits for backfill evidence. Default threshold remains 2.
//   - Returns structured TopicResult { categoryId, slug, confidenceProxy,
//     evidence } where evidence is a self-describing JSONB object persisted
//     into category_assignments.evidence for SQL-side classification audits.
//
// v6 changes (scripts/027_topic_classifier_v6_bump.sql):
//   - CATEGORY_PATTERNS phrase-table maintenance only — no mechanism
//     changes. Title/body 4× split, template-prefix stripping, structured
//     evidence emission, and the (still-empty) SLUG_THRESHOLD override
//     mechanism all carry over from v5 unchanged. Bounded phrase additions
//     for developerInstructions, merge/branch conflicts, progress-log
//     visibility, higher-limits/priority-processing, workspace-write /
//     bubblewrap sandbox + device passthrough, ANSI escape injection, and
//     additionalContext / PreToolUse intent distinctions; weak `how to`
//     documentation phrase removed. Evidence shape is unchanged from v5
//     — only the algorithm_version discriminator string shifts to "v6".
//     See docs/SCORING.md for the full changelog and the additionalContext
//     classification rule.
//
// v7 changes (scripts/033_topic_classifier_v7_bump.sql):
//   Pricing-only false-positive fix. Audit (Q3 disagreement query +
//   visible-list screenshots, 2026-04-29) found ~80% of pricing-tagged
//   production rows were misclassified — clear bugs (shell escaping,
//   compaction failure, MCP failures, model capacity, notarization,
//   /clear config, etc.) leaking into pricing through GitHub
//   issue-template metadata. Four targeted changes:
//     - Removed `subscription` from CATEGORY_PATTERNS.pricing (weight 3,
//       wholeWord). Q5 showed 92% of body-`subscription` matches were
//       template boilerplate.
//     - BODY_TEMPLATE_HEADER_RE strips `### <metadata-header>\n<short
//       answer>` from body before phrase scoring. Keyword-whitelisted to
//       protect prose headings.
//     - Margin-0 abstain rule: when the top winner ties the runner-up,
//       return "other" with confidence 0 instead of falling back to
//       Object.entries insertion order (which deterministically favored
//       `pricing` over `model-quality`).
//     - SLUG_THRESHOLD.pricing = 4 (defense in depth) so no lone weight-3
//       pricing phrase can be the sole signal. Real pricing reports
//       clear this comfortably.
//   No taxonomy / slug-list changes; the 11-slug Topic taxonomy is
//   unchanged. Evidence shape is unchanged — only the algorithm_version
//   discriminator string shifts to "v7" and the scoring object now
//   carries pricing's threshold override. See docs/SCORING.md §11.9.
export function categorizeIssue(
  title: string,
  body: string,
  categories: Category[],
): TopicResult | null {
  const rawTitle = title ?? ""
  const templateMatch = rawTitle.match(TITLE_TEMPLATE_PREFIX_RE)
  const templatePrefix = templateMatch ? templateMatch[0].trim() : null
  const normalizedTitle = rawTitle.toLowerCase().replace(TITLE_TEMPLATE_PREFIX_RE, "")
  const rawBody = body ?? ""
  const strippedBody = rawBody.replace(BODY_TEMPLATE_HEADER_RE, "")
  const bodyTemplateStripped = strippedBody !== rawBody
  const normalizedBody = strippedBody.toLowerCase()

  const titleSeg = scoreSegment(normalizedTitle, "title", TITLE_WEIGHT_MULTIPLIER)
  const bodySeg = scoreSegment(normalizedBody, "body", 1)

  const slugSet = new Set<string>([
    ...Object.keys(titleSeg.perSlug),
    ...Object.keys(bodySeg.perSlug),
  ])
  const scores: Record<string, number> = {}
  for (const slug of slugSet) {
    scores[slug] = (titleSeg.perSlug[slug] ?? 0) + (bodySeg.perSlug[slug] ?? 0)
  }

  const ranked = Object.entries(scores)
    .filter(([slug, score]) => score >= thresholdFor(slug))
    .sort((a, b) => b[1] - a[1])

  const matched_phrases = [...titleSeg.matches, ...bodySeg.matches]
  const otherCategoryId = categories.find((c) => c.slug === "other")?.id

  const baseInput = {
    title_present: normalizedTitle.length > 0,
    body_present: normalizedBody.length > 0,
    template_prefix: templatePrefix,
    template_stripped: templatePrefix !== null || bodyTemplateStripped,
  }
  const baseScoring = {
    title_multiplier: TITLE_WEIGHT_MULTIPLIER,
    body_multiplier: 1,
    default_threshold: 2,
    slug_thresholds: SLUG_THRESHOLD as Record<string, number>,
  }

  if (ranked.length === 0) {
    if (!otherCategoryId) return null
    return {
      categoryId: otherCategoryId,
      slug: "other",
      confidenceProxy: 0,
      evidence: {
        algorithm_version: "v7",
        classifier_type: "regex_topic",
        input: baseInput,
        scoring: {
          ...baseScoring,
          scores,
          winner: "other",
          runner_up: null,
          margin: 0,
          threshold: thresholdFor("other"),
          confidence_proxy: 0,
        },
        matched_phrases,
      },
    }
  }

  // v7: margin-0 abstain. When the top winner ties the runner-up the
  // pre-v7 tiebreak fell back to Object.entries() insertion order in
  // CATEGORY_PATTERNS, which deterministically favored `pricing`
  // (declared before `model-quality`) — the dominant non-template
  // pricing-false-positive shape. Returning "other" with confidence 0
  // hands the row to Stage 4 (LLM) instead of producing an arbitrary
  // verdict. abstained_winner / abstained_runner_up preserve the two
  // tied slugs in evidence so phrase/weight refinement still has the
  // data it needs. See docs/SCORING.md §11.9.
  if (ranked.length > 1 && ranked[0][1] === ranked[1][1]) {
    if (!otherCategoryId) return null
    return {
      categoryId: otherCategoryId,
      slug: "other",
      confidenceProxy: 0,
      evidence: {
        algorithm_version: "v7",
        classifier_type: "regex_topic",
        input: baseInput,
        scoring: {
          ...baseScoring,
          scores,
          winner: "other",
          runner_up: ranked[1][0],
          margin: 0,
          threshold: thresholdFor("other"),
          confidence_proxy: 0,
          abstained_winner: ranked[0][0],
          abstained_runner_up: ranked[1][0],
          abstain_reason: "margin_0_tie",
        },
        matched_phrases,
      },
    }
  }

  const [winnerSlug, winnerScore] = ranked[0]
  const runnerUp = ranked[1] ?? null
  const margin = winnerScore - (runnerUp?.[1] ?? 0)
  const denom = winnerScore + (runnerUp?.[1] ?? 0)
  const confidenceProxy = denom > 0 ? Math.min(margin / denom, 1) : 0

  const winnerCategory = categories.find((c) => c.slug === winnerSlug)
  if (!winnerCategory) {
    if (!otherCategoryId) return null
    return {
      categoryId: otherCategoryId,
      slug: "other",
      confidenceProxy: 0,
      evidence: {
        algorithm_version: "v7",
        classifier_type: "regex_topic",
        input: baseInput,
        scoring: {
          ...baseScoring,
          scores,
          winner: "other",
          runner_up: runnerUp?.[0] ?? null,
          margin,
          threshold: thresholdFor("other"),
          confidence_proxy: 0,
        },
        matched_phrases,
      },
    }
  }

  return {
    categoryId: winnerCategory.id,
    slug: winnerSlug,
    confidenceProxy,
    evidence: {
      algorithm_version: "v7",
      classifier_type: "regex_topic",
      input: baseInput,
      scoring: {
        ...baseScoring,
        scores,
        winner: winnerSlug,
        runner_up: runnerUp?.[0] ?? null,
        margin,
        threshold: thresholdFor(winnerSlug),
        confidence_proxy: confidenceProxy,
      },
      matched_phrases,
    },
  }
}

// v2 authority table (eye-test Pattern A). Applied multiplicatively after the
// sentiment boost and before the 1-10 clamp. First-party bug-report channels
// outrank announcement/news channels at identical engagement. See
// docs/SCORING.md §3. Unknown/undefined slugs fall back to 1.0× so the
// function stays back-compat with any call site that hasn't been updated.
const SOURCE_AUTHORITY: Record<string, number> = {
  github: 1.8,
  "github-discussions": 1.4,
  stackoverflow: 1.0,
  "openai-community": 1.0,
  reddit: 0.7,
  hackernews: 0.7,
}

export function calculateImpactScore(
  upvotes: number,
  comments: number,
  sentiment: string,
  sourceSlug?: string
): number {
  // Downvoted posts (StackOverflow allows negative scores) must not
  // push the log argument to <= 0: log10 of a non-positive number is
  // NaN, which JSON-serializes to null and violates impact_scores'
  // NOT NULL CHECK (score between 1 and 10). Clamp the engagement sum
  // to >= 1 (log10(1) = 0 → minimal engagement) and the final score
  // into the DB's [1, 10] range.
  const engagement = Math.max(1, (upvotes || 0) + (comments || 0) * 2)
  const engagementScore = Math.min(Math.log10(engagement) * 2, 8)
  const sentimentBoost = sentiment === "negative" ? 1.5 : 1
  const authority = sourceSlug ? SOURCE_AUTHORITY[sourceSlug] ?? 1.0 : 1.0
  const score = Math.round(engagementScore * sentimentBoost * authority)
  return Math.min(Math.max(score, 1), 10)
}

const DEFAULT_HEADERS: HeadersInit = {
  "User-Agent": "CodexIssuesTracker/1.0 (+https://github.com/sshodhan/v0-codex-issues-visualizer)",
}

export async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  options: { retries?: number; baseDelayMs?: number; timeoutMs?: number } = {}
): Promise<Response> {
  const { retries = 3, baseDelayMs = 500, timeoutMs = 15000 } = options
  let attempt = 0
  let lastError: unknown

  while (attempt <= retries) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetch(url, {
        ...init,
        headers: { ...DEFAULT_HEADERS, ...(init.headers || {}) },
        signal: controller.signal,
      })
      clearTimeout(timer)

      // Retry on transient server errors and rate limits
      if (response.status === 429 || response.status >= 500) {
        throw new Error(`HTTP ${response.status}`)
      }
      return response
    } catch (error) {
      clearTimeout(timer)
      lastError = error
      if (attempt === retries) break
      const delay = baseDelayMs * Math.pow(2, attempt) + Math.random() * 200
      await new Promise((r) => setTimeout(r, delay))
      attempt++
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

export function dedupeIssues<T extends {
  source_id?: string
  title?: string
  author?: string | null
  published_at?: string | null
}>(issues: T[]): T[] {
  const seen = new Set<string>()
  const unique: T[] = []

  for (const issue of issues) {
    const title = normalizeWhitespace((issue.title || "").toLowerCase())
    const author = normalizeWhitespace((issue.author || "").toLowerCase())
    const day = issue.published_at ? issue.published_at.slice(0, 10) : "unknown-day"
    const key = `${issue.source_id}|${title}|${author}|${day}`

    if (seen.has(key)) continue
    seen.add(key)
    unique.push(issue)
  }

  return unique
}
