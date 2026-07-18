import { NextRequest, NextResponse } from "next/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { requireAdminSecret } from "@/lib/admin/auth"
import { CURRENT_VERSIONS } from "@/lib/storage/algorithm-versions"
import type { ProcessingStage } from "@/lib/storage/processing-events"
import {
  diffSnapshot,
  EXPECTED_MANIFEST,
  type SchemaSnapshot,
} from "@/lib/schema/expected-manifest"
import {
  aggregateProcessingEvents,
  clampWindowHours,
  coverageOf,
  PROCESSING_STAGES,
  type PipelineHealthReport,
  type RecentFailure,
  type StageLatestRow,
} from "@/lib/admin/pipeline-health"
import { logServerError } from "@/lib/error-tracking/server-logger"

// One-shot aggregate for the admin Pipeline Health tab: per-stage
// coverage at CURRENT algorithm versions, processing_events failure
// rollup, scrape-run recency, MV freshness, and schema drift. Counts
// only (head:true) — the whole report is a handful of index-served
// queries fired in one parallel batch.
//
// Resilience posture matches computePrerequisites in
// app/api/classifications/stats/route.ts: any single sub-query failure
// degrades that field to null (+ error string), never a 500 — during an
// incident this endpoint must stay readable, that's its whole point.
//
// Known limitation, by design: processing_events has no Stage-1
// (derivations) stage, so Stage 1 failures (e.g. record_impact
// constraint violations) surface here through the coverage gap, not the
// event feed — which is why both live on one tab.
export const maxDuration = 30

// Row cap for the windowed events fetch. When hit, counts are lower
// bounds and the report says so via events.truncated.
const EVENTS_WINDOW_CAP = 10_000
const RECENT_FAILURES_CAP = 25
const FAILING_CHECKS_CAP = 20

type CountResult = { count: number | null; error: { message: string } | null }

function countOf(res: PromiseSettledResult<CountResult>): {
  value: number | null
  error?: string
} {
  if (res.status === "rejected") {
    return { value: null, error: String(res.reason) }
  }
  if (res.value.error) {
    return { value: null, error: res.value.error.message }
  }
  return { value: res.value.count ?? 0 }
}

export async function GET(request: NextRequest) {
  const authErr = requireAdminSecret(request)
  if (authErr) return authErr

  const supabase = createAdminClient()
  const windowHours = clampWindowHours(request.nextUrl.searchParams.get("hours"))
  const windowStart = new Date(Date.now() - windowHours * 60 * 60 * 1000)
  const windowStartIso = windowStart.toISOString()

  const head = { count: "exact" as const, head: true }

  const [
    observationsRes,
    activeClustersRes,
    sentimentRes,
    categoryRes,
    impactRes,
    competitorRes,
    embeddingsRes,
    clusterMembersRes,
    canonicalRes,
    classifiedRes,
    familyRes,
    eventsWindowRes,
    recentFailuresRes,
    lastScrapeRes,
    lastBackfillRes,
    failedScrapesRes,
    mvFreshnessRes,
    schemaRes,
    ...perStageLatest
  ] = await Promise.allSettled([
    supabase.from("observations").select("*", head),
    supabase.from("mv_cluster_topic_metadata").select("*", head),
    supabase
      .from("sentiment_scores")
      .select("*", head)
      .eq("algorithm_version", CURRENT_VERSIONS.sentiment),
    supabase
      .from("category_assignments")
      .select("*", head)
      .eq("algorithm_version", CURRENT_VERSIONS.category),
    supabase
      .from("impact_scores")
      .select("*", head)
      .eq("algorithm_version", CURRENT_VERSIONS.impact),
    supabase
      .from("competitor_mentions")
      .select("*", head)
      .eq("algorithm_version", CURRENT_VERSIONS.competitor_mention),
    supabase
      .from("observation_embeddings")
      .select("*", head)
      .eq("algorithm_version", CURRENT_VERSIONS.observation_embedding),
    supabase.from("cluster_members").select("*", head).is("detached_at", null),
    supabase.from("mv_observation_current").select("*", head).eq("is_canonical", true),
    supabase
      .from("mv_observation_current")
      .select("*", head)
      .eq("is_canonical", true)
      .not("llm_classified_at", "is", null),
    supabase
      .from("family_classification_current")
      .select("*", head)
      .eq("algorithm_version", CURRENT_VERSIONS.family_classification),
    supabase
      .from("processing_events")
      .select("stage, status")
      .gte("created_at", windowStartIso)
      .order("created_at", { ascending: false })
      .limit(EVENTS_WINDOW_CAP),
    supabase
      .from("processing_events")
      .select("id, stage, status, observation_id, algorithm_version_model, detail_json, created_at")
      .gte("created_at", windowStartIso)
      .neq("status", "completed")
      .neq("status", "stale")
      .neq("status", "semantic_attached")
      .neq("status", "fallback_attached")
      .order("created_at", { ascending: false })
      .limit(RECENT_FAILURES_CAP),
    supabase
      .from("scrape_logs")
      .select("started_at, completed_at, status, error_message")
      .not("source_id", "is", null)
      .order("started_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
    supabase
      .from("scrape_logs")
      .select("started_at, completed_at, status")
      .is("source_id", null)
      .order("started_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
    supabase
      .from("scrape_logs")
      .select("*", head)
      .eq("status", "failed")
      .gte("started_at", windowStartIso),
    supabase.from("mv_cluster_topic_metadata").select("computed_at").limit(1).maybeSingle(),
    supabase.rpc("get_schema_snapshot"),
    // Per-stage latest event + latest failure (10 tiny index-served
    // queries) so "last seen" isn't clipped by the window.
    ...PROCESSING_STAGES.flatMap((stage) => [
      supabase
        .from("processing_events")
        .select("created_at, status")
        .eq("stage", stage)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle(),
      supabase
        .from("processing_events")
        .select("created_at, status")
        .eq("stage", stage)
        .neq("status", "completed")
        .neq("status", "semantic_attached")
        .neq("status", "fallback_attached")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]),
  ])

  const observations = countOf(observationsRes as PromiseSettledResult<CountResult>)
  const activeClusters = countOf(activeClustersRes as PromiseSettledResult<CountResult>)
  const sentiment = countOf(sentimentRes as PromiseSettledResult<CountResult>)
  const category = countOf(categoryRes as PromiseSettledResult<CountResult>)
  const impact = countOf(impactRes as PromiseSettledResult<CountResult>)
  const competitor = countOf(competitorRes as PromiseSettledResult<CountResult>)
  const embeddings = countOf(embeddingsRes as PromiseSettledResult<CountResult>)
  const clusterMembers = countOf(clusterMembersRes as PromiseSettledResult<CountResult>)
  const canonical = countOf(canonicalRes as PromiseSettledResult<CountResult>)
  const classified = countOf(classifiedRes as PromiseSettledResult<CountResult>)
  const family = countOf(familyRes as PromiseSettledResult<CountResult>)
  const failedScrapes = countOf(failedScrapesRes as PromiseSettledResult<CountResult>)

  // Windowed events → per-stage summaries.
  let eventsTruncated = false
  let eventRows: Array<{ stage: string; status: string }> = []
  if (eventsWindowRes.status === "fulfilled" && !eventsWindowRes.value.error) {
    eventRows = (eventsWindowRes.value.data ?? []) as Array<{ stage: string; status: string }>
    eventsTruncated = eventRows.length === EVENTS_WINDOW_CAP
  }

  const lastPerStage: Partial<Record<ProcessingStage, StageLatestRow | null>> = {}
  const lastFailurePerStage: Partial<Record<ProcessingStage, StageLatestRow | null>> = {}
  PROCESSING_STAGES.forEach((stage, i) => {
    const latestRes = perStageLatest[i * 2]
    const failureRes = perStageLatest[i * 2 + 1]
    lastPerStage[stage] =
      latestRes?.status === "fulfilled" && !latestRes.value.error
        ? ((latestRes.value.data as StageLatestRow | null) ?? null)
        : null
    lastFailurePerStage[stage] =
      failureRes?.status === "fulfilled" && !failureRes.value.error
        ? ((failureRes.value.data as StageLatestRow | null) ?? null)
        : null
  })

  const recentFailures: RecentFailure[] =
    recentFailuresRes.status === "fulfilled" && !recentFailuresRes.value.error
      ? ((recentFailuresRes.value.data ?? []) as RecentFailure[])
      : []

  // Scrape-run recency (same convention as computePrerequisites:
  // backfill runs are scrape_logs rows with source_id IS NULL).
  const pickTs = (row: { completed_at?: string | null; started_at?: string | null } | null) =>
    row?.completed_at ?? row?.started_at ?? null
  const lastScrapeRow =
    lastScrapeRes.status === "fulfilled" && !lastScrapeRes.value.error
      ? (lastScrapeRes.value.data as {
          started_at: string | null
          completed_at: string | null
          status: string | null
          error_message: string | null
        } | null)
      : null
  const lastBackfillRow =
    lastBackfillRes.status === "fulfilled" && !lastBackfillRes.value.error
      ? (lastBackfillRes.value.data as {
          started_at: string | null
          completed_at: string | null
          status: string | null
        } | null)
      : null

  // MV freshness proxy: computed_at is the statement time of the last
  // refresh_materialized_views() call (scripts/028 refreshes all five
  // MVs in one function, so one row speaks for all of them).
  const mvLastRefreshAt =
    mvFreshnessRes.status === "fulfilled" && !mvFreshnessRes.value.error
      ? ((mvFreshnessRes.value.data as { computed_at?: string | null } | null)?.computed_at ?? null)
      : null

  // Schema drift — degrade to an error string, never fail the report.
  let schemaSummary: PipelineHealthReport["schema"]["summary"] = null
  let failingChecks: PipelineHealthReport["schema"]["failingChecks"] = []
  let schemaError: string | null = null
  if (schemaRes.status === "fulfilled" && !schemaRes.value.error) {
    try {
      const report = diffSnapshot(schemaRes.value.data as SchemaSnapshot, EXPECTED_MANIFEST)
      schemaSummary = report.summary
      failingChecks = report.checks
        .filter((c) => c.status === "fail")
        .slice(0, FAILING_CHECKS_CAP)
    } catch (error) {
      schemaError = error instanceof Error ? error.message : String(error)
    }
  } else {
    const err =
      schemaRes.status === "fulfilled"
        ? schemaRes.value.error
        : { message: String(schemaRes.reason), code: undefined as string | undefined }
    const missingRpc =
      (err as { code?: string })?.code === "PGRST202" ||
      /function .*get_schema_snapshot.* does not exist/i.test(err?.message ?? "")
    schemaError = missingRpc
      ? "get_schema_snapshot missing — apply scripts/015_schema_verifier.sql"
      : (err?.message ?? "schema snapshot failed")
    if (!missingRpc) {
      logServerError("admin-pipeline-health", "schema_snapshot_failed", err)
    }
  }

  const report: PipelineHealthReport = {
    generatedAt: new Date().toISOString(),
    windowHours,
    versions: CURRENT_VERSIONS,
    totals: {
      observations: observations.value,
      activeClusters: activeClusters.value,
    },
    coverage: {
      stage1: {
        sentiment: coverageOf(sentiment.value, observations.value, { error: sentiment.error }),
        category: coverageOf(category.value, observations.value, { error: category.error }),
        impact: coverageOf(impact.value, observations.value, { error: impact.error }),
        competitorMentionRows: competitor.value,
      },
      stage2Embeddings: coverageOf(embeddings.value, observations.value, {
        error: embeddings.error,
      }),
      stage3Clustering: coverageOf(clusterMembers.value, observations.value, {
        error: clusterMembers.error,
      }),
      // Numerator AND denominator both read the MV — canonical rows
      // only, matching the dashboard's own read filter.
      stage4aClassification: coverageOf(classified.value, canonical.value, {
        mvBacked: true,
        error: classified.error ?? canonical.error,
      }),
      stage4bFamily: coverageOf(family.value, activeClusters.value, {
        mvBacked: true,
        error: family.error ?? activeClusters.error,
      }),
    },
    events: {
      windowStart: windowStartIso,
      truncated: eventsTruncated,
      byStage: aggregateProcessingEvents(eventRows, lastPerStage, lastFailurePerStage),
      recentFailures,
    },
    runs: {
      lastScrape: {
        at: pickTs(lastScrapeRow),
        status: lastScrapeRow?.status ?? null,
        errorMessage: lastScrapeRow?.error_message ?? null,
      },
      lastAdminOrCronBackfill: {
        at: pickTs(lastBackfillRow),
        status: lastBackfillRow?.status ?? null,
      },
      failedScrapesInWindow: failedScrapes.value,
    },
    mv: {
      lastRefreshAt: mvLastRefreshAt,
      source: "mv_cluster_topic_metadata",
      note: mvLastRefreshAt ? null : "MV empty or refresh never ran",
    },
    schema: {
      summary: schemaSummary,
      failingChecks,
      error: schemaError,
    },
  }

  return NextResponse.json(report, { headers: { "cache-control": "no-store" } })
}
