/**
 * Pipeline Health — types + pure aggregation helpers for the admin
 * "true-up console" (Pipeline Health tab + /api/admin/pipeline-health).
 *
 * Everything in this module is pure and importable under
 * `node --test --experimental-strip-types` (no supabase / Next imports
 * at runtime — only type-only imports and the pure CURRENT_VERSIONS
 * const). The route composes these helpers with PostgREST head-counts;
 * the panel renders the resulting report.
 *
 * Design invariants:
 *   - A failed count query degrades to `covered/total = null` and the
 *     UI renders "—". It must NEVER render as 0: during the 2026-07
 *     incident a zero would have read as "nothing to true up" when the
 *     truth was "we can't see".
 *   - Coverage is always measured at CURRENT algorithm versions —
 *     matching what the pipeline would read/write today, not what any
 *     historical version left behind.
 */

import type { ProcessingStage } from "../storage/processing-events.ts"
import type { CheckResult, VerifyReport } from "../schema/expected-manifest.ts"
import { CURRENT_VERSIONS } from "../storage/algorithm-versions.ts"

/** covered/total head-counts. null = the underlying query failed. */
export interface CoverageCount {
  covered: number | null
  total: number | null
  /** Percentage 0-100, rounded to one decimal. null when either side is
   * null or total === 0 (refuse to claim 100% of nothing). */
  pct: number | null
  /** true when the numerator reads a materialized view — the UI pairs
   * these with the MV last-refresh timestamp. */
  mvBacked?: boolean
  error?: string
}

export interface StageEventSummary {
  completed: number
  failed: number
  stale: number
  other: number
  /** Exact stage+status breakdown, e.g. { failed: 3, semantic_attached: 41 }. */
  byStatus: Record<string, number>
  /** Most recent event for the stage REGARDLESS of window. */
  lastEventAt: string | null
  lastEventStatus: string | null
  /** Most recent non-completed event, regardless of window. */
  lastFailureAt: string | null
}

export interface RecentFailure {
  id: string
  stage: ProcessingStage
  status: string
  observation_id: string
  algorithm_version_model: string | null
  /** The payload that used to be visible only in Vercel logs. */
  detail_json: Record<string, unknown> | null
  created_at: string
}

export interface PipelineHealthReport {
  generatedAt: string
  windowHours: number
  /** Echo of CURRENT_VERSIONS so the UI labels "at v3" without a second fetch. */
  versions: typeof CURRENT_VERSIONS
  totals: {
    observations: number | null
    activeClusters: number | null
  }
  coverage: {
    stage1: {
      sentiment: CoverageCount
      category: CoverageCount
      impact: CoverageCount
      /** competitor_mentions has no unique(observation_id, version) —
       * raw row count only, labeled as such in the UI. */
      competitorMentionRows: number | null
    }
    stage2Embeddings: CoverageCount
    stage3Clustering: CoverageCount
    stage4aClassification: CoverageCount
    stage4bFamily: CoverageCount
  }
  events: {
    windowStart: string
    /** true when the window fetch hit its row cap — counts are lower bounds. */
    truncated: boolean
    byStage: Record<ProcessingStage, StageEventSummary>
    /** Newest first, capped by the route. */
    recentFailures: RecentFailure[]
  }
  runs: {
    lastScrape: { at: string | null; status: string | null; errorMessage: string | null }
    /** scrape_logs rows with source_id IS NULL = admin/cron backfill runs. */
    lastAdminOrCronBackfill: { at: string | null; status: string | null }
    failedScrapesInWindow: number | null
  }
  mv: {
    /** mv_cluster_topic_metadata.computed_at — statement time of the last
     * refresh_materialized_views() call, a valid proxy for all five MVs
     * (they refresh in one function; see scripts/028). */
    lastRefreshAt: string | null
    source: "mv_cluster_topic_metadata"
    note: string | null
  }
  schema: {
    summary: VerifyReport["summary"] | null
    /** Only status === "fail", capped by the route. */
    failingChecks: CheckResult[]
    error: string | null
  }
}

export const PROCESSING_STAGES: ProcessingStage[] = [
  "fingerprinting",
  "embedding",
  "clustering",
  "classification",
  "review",
]

/** Statuses with dedicated buckets; see classifyEventStatus. */
const COMPLETED_LIKE = new Set(["completed", "semantic_attached", "fallback_attached"])

/**
 * Bucket a processing_events.status string. The column is freeform by
 * design (writers use e.g. "failed", "semantic_attached", "stale"), so
 * bucketing is conservative: known-success statuses count as completed,
 * "stale" is its own bucket, anything containing "fail"/"error" is a
 * failure, and the remainder lands in `other` rather than being guessed.
 */
export function classifyEventStatus(
  status: string,
): "completed" | "failed" | "stale" | "other" {
  const normalized = status.trim().toLowerCase()
  if (COMPLETED_LIKE.has(normalized)) return "completed"
  if (normalized === "stale") return "stale"
  if (normalized.includes("fail") || normalized.includes("error")) return "failed"
  return "other"
}

export interface StageLatestRow {
  created_at: string
  status: string
}

/**
 * Aggregate windowed processing_events rows into per-stage summaries.
 * Always emits all five stages (zero-filled) so the UI grid is stable.
 * `lastPerStage` / `lastFailurePerStage` come from separate limit-1
 * queries so "last seen" is not clipped by the window.
 */
export function aggregateProcessingEvents(
  rows: Array<{ stage: string; status: string }>,
  lastPerStage: Partial<Record<ProcessingStage, StageLatestRow | null>> = {},
  lastFailurePerStage: Partial<Record<ProcessingStage, StageLatestRow | null>> = {},
): Record<ProcessingStage, StageEventSummary> {
  const byStage = {} as Record<ProcessingStage, StageEventSummary>
  for (const stage of PROCESSING_STAGES) {
    const last = lastPerStage[stage] ?? null
    const lastFailure = lastFailurePerStage[stage] ?? null
    byStage[stage] = {
      completed: 0,
      failed: 0,
      stale: 0,
      other: 0,
      byStatus: {},
      lastEventAt: last?.created_at ?? null,
      lastEventStatus: last?.status ?? null,
      lastFailureAt: lastFailure?.created_at ?? null,
    }
  }
  for (const row of rows) {
    const summary = byStage[row.stage as ProcessingStage]
    if (!summary) continue
    summary[classifyEventStatus(row.status)] += 1
    summary.byStatus[row.status] = (summary.byStatus[row.status] ?? 0) + 1
  }
  return byStage
}

/**
 * Compose a CoverageCount with null-propagation: a null on either side
 * (its query failed) yields pct null; total === 0 yields pct null too —
 * mirroring lib/dashboard/pipeline-freshness.ts's ratioMetric stance of
 * refusing to render 100%-of-nothing.
 */
export function coverageOf(
  covered: number | null,
  total: number | null,
  opts: { mvBacked?: boolean; error?: string } = {},
): CoverageCount {
  const pct =
    covered === null || total === null || total === 0
      ? null
      : Math.round((covered / total) * 1000) / 10
  const result: CoverageCount = { covered, total, pct }
  if (opts.mvBacked) result.mvBacked = true
  if (opts.error) result.error = opts.error
  return result
}

/** Clamp the ?hours= query param into [1, 720]; default 72. */
export function clampWindowHours(raw: string | null | undefined): number {
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return 72
  return Math.min(Math.max(Math.round(parsed), 1), 720)
}
