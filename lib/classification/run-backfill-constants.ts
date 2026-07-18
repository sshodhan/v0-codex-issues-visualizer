// Dep-free constants for the classify-backfill orchestrator, extracted
// so `tests/run-backfill.test.ts` can pin them without resolving the
// `@/*` alias graph that `run-backfill.ts` pulls in (supabase, zod,
// classification pipeline, etc.). node:test --experimental-strip-types
// cannot walk through `@/*`; every module reachable from a test must
// use relative .ts imports. See the Testability invariant in
// docs/ARCHITECTURE.md §4.1.

// Canonical only. Cluster-level surfaces (Priority Matrix bubbles, AI
// tab triage) read off the canonical row; classifying non-canonical
// members burns ~$0.04 each without changing what the dashboard shows.
export const MIN_IMPACT_SCORE = 6

// Kept in lock-step with `BackfillSourceRow` in
// lib/classification/backfill-candidates.ts — any field that projection
// reads MUST appear here so the mv_observation_current SELECT returns
// it. The orchestrator also selects `llm_classified_at` (filter column)
// and `impact_score` / `published_at` (order-by columns) which
// BackfillSourceRow doesn't type because they aren't threaded into the
// prompt.
export const BACKFILL_SELECT_COLS = [
  "observation_id",
  "title",
  "content",
  "url",
  "source_id",
  "cli_version",
  "fp_os",
  "fp_shell",
  "fp_editor",
  "model_id",
  "repro_markers",
  "llm_classified_at",
  "impact_score",
  "published_at",
] as const

export const BACKFILL_SELECT_CLAUSE = BACKFILL_SELECT_COLS.join(", ")

// Clamp a user-provided threshold to the legal 0..10 range and fall
// back to the default MIN_IMPACT_SCORE when undefined. Lives here (not
// in run-backfill.ts) so the admin panel and route helpers can import
// it without dragging in the Supabase / classification-pipeline graph
// that would break node:test --experimental-strip-types.
//
// Impact scores have one-decimal precision (see docs/SCORING.md §10.1),
// so we round to one decimal rather than trusting whatever the admin
// typed into the form — prevents "4.84" from silently excluding rows
// that scored exactly 4.8.
export function clampMinImpact(value: number | undefined | null): number {
  if (value === undefined || value === null || !Number.isFinite(value)) {
    return MIN_IMPACT_SCORE
  }
  return Math.max(0, Math.min(10, Math.round(value * 10) / 10))
}

/**
 * Apply the impact-score threshold filter to a PostgREST query builder,
 * with NULL-aware semantics:
 *
 *   threshold > 0  → `.gte("impact_score", threshold)` (strict gating;
 *                    NULL impact_score rows are EXCLUDED, matching the
 *                    daily cron's "skip low-priority obs" intent)
 *   threshold = 0  → no filter at all (process EVERYTHING, including
 *                    rows where impact_score IS NULL)
 *
 * The NULL handling is what was missing before this helper existed.
 * Postgres semantics: `NULL >= 0` evaluates to NULL, which is FALSY in
 * a WHERE clause — so a naive `.gte("impact_score", 0)` would silently
 * exclude every row that hasn't had an impact_score computed yet
 * (~92% of unclassified obs in the 2026-05 corpus snapshot, per the
 * Phase 4 4a-coverage-push diagnostic).
 *
 * The operator-facing meaning of "threshold = 0" must be "process all
 * candidates" — not "process candidates whose impact happens to be
 * non-null and >= 0". This helper enforces that. Lives here (not in
 * run-backfill.ts) so tests/classify-backfill-threshold.test.ts can pin
 * these semantics without dragging in the Supabase graph; consumers:
 * run-backfill.ts (candidate query + counts) and
 * app/api/classifications/stats (highImpactPending count).
 */
export function applyImpactThreshold<T>(query: T, threshold: number): T {
  if (threshold > 0) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (query as any).gte("impact_score", threshold) as T
  }
  return query
}
