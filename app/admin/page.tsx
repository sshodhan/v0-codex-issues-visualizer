"use client"

import Link from "next/link"
import { useSearchParams } from "next/navigation"
import { Suspense, useEffect, useMemo, useRef, useState } from "react"
import type { ReactNode } from "react"
import {
  ArrowLeft,
  Loader2,
  Play,
  RefreshCw,
  Square,
  TestTube2,
} from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import { Input } from "@/components/ui/input"
import { Progress } from "@/components/ui/progress"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ClusterLabelBackfillPanel } from "@/components/admin/label-backfill-runbook"
import { ClusterQualityBaselinePanel } from "@/components/admin/cluster-quality-baseline-panel"
import { V3EmbeddingBackfillPanel } from "@/components/admin/v3-embedding-backfill-panel"
import { FamilyClassificationPanel } from "@/components/admin/family-classification-panel"
import { PipelineHealthPanel } from "@/components/admin/pipeline-health-panel"
import { TopicReviewPanel } from "@/components/admin/topic-review-panel"
import { WhatToKnowCard } from "@/components/admin/what-to-know-card"
import {
  authHeaders,
  explainAdminFailure,
  makeAdminHttpError,
  shouldLogAdminClientError,
} from "@/components/admin/admin-fetch"
import { logClientError, logClientEvent } from "@/lib/error-tracking/client-logger"
import type {
  CheckResult,
  VerifyReport,
} from "@/lib/schema/expected-manifest"

const CHUNK_SIZE = 500

type Kind = "sentiment" | "category" | "impact" | "competitor_mention"

interface Versions {
  sentiment: string
  category: string
  impact: string
  competitor_mention: string
  classification: string
}

interface BackfillStats {
  totalObservations: number
  versions: Versions
}

interface WriteCounts {
  sentiment: number
  category: number
  impact: number
  competitor_mention: number
}

interface SampleDiff {
  observation_id: string
  title: string
  computed: {
    sentiment: { label: string; score: number; keyword_presence: number }
    category_slug: string | null
    impact: number
    competitors: string[]
  }
}

interface ClusterStats {
  observations: number
  clusters: number
  active_memberships: number
  orphans: number
  /** Distinct active cluster_ids (clusters with at least one member where
   *  detached_at is null). Always <= total `clusters` count, since the
   *  `clusters` table retains rows after redetach. `null` when the
   *  upstream join query failed (rendered as "—" rather than zero so an
   *  operator can distinguish "no data" from "actually zero clusters"). */
  active_clusters?: number | null
  /** Split of active clusters by cluster_key prefix. Surfaces the
   *  semantic-vs-fallback ratio at a glance — the single most useful
   *  number for diagnosing "is the embedding pipeline actually being
   *  used?". `null` when the upstream join query failed; `undefined`
   *  on older API versions that didn't return it. */
  cluster_path_distribution?: {
    semantic: number
    title: number
    other: number
  } | null
  /** Cluster-quality lens: do members of multi-member clusters actually
   *  share an error_code / top_stack_frame? Unweighted averages plus
   *  "perfect" and "low coherence" cluster counts so an operator can
   *  see "are clusters coherent overall, or are a few bad ones dragging
   *  the average?". `null` when the upstream MV query failed. */
  cluster_quality?: {
    multi_member_clusters: number
    avg_dominant_error_share: number
    avg_dominant_stack_frame_share: number
    clusters_with_perfect_error_share: number
    clusters_with_low_error_share: number
  } | null
  top_clusters: Array<{
    cluster_id: string
    cluster_key: string
    canonical_title: string
    frequency_count: number
  }>
}

interface ClusterEmbeddingStats {
  cached: number
  fetched: number
  failed: number
  fetchLatencyP50Ms: number | null
  fetchLatencyP95Ms: number | null
  fetchLatencyMaxMs: number | null
}

/** Per-batch v2 structured-signal coverage. Tells operators whether
 *  v2 actually delivered type-anchored embeddings (high coverage) or
 *  silently degraded to prose-only inputs (low coverage). */
interface ClusterEmbeddingSignalCoverage {
  total: number
  withType: number
  withErrorCode: number
  withComponent: number
  withTopStackFrame: number
  withPlatform: number
  withAnySignal: number
  withStrongSignal: number
}

interface ClusterSimilarityHistogram {
  buckets: Record<string, number>
  invalid: number
  totalPairs: number
}

interface SampleKey {
  id: string
  title: string
  cluster_key: string
}

interface ClusterBatchResult {
  processed: number
  attached: number
  detached?: number
  nextCursor: string | null
  done: boolean
  refreshedMvs?: boolean
  sampleKeys?: SampleKey[]
  semanticAttached?: number
  fallbackAttached?: number
  fallbackEmbeddingFailures?: number
  // Per-batch observability surfaced from the server (semantic mode only).
  embeddingStats?: ClusterEmbeddingStats | null
  embeddingSignalCoverage?: ClusterEmbeddingSignalCoverage | null
  semanticGroupsFormed?: number
  largestGroupSize?: number
  similarityHistogram?: ClusterSimilarityHistogram | null
  similarityThreshold?: number
  minClusterSize?: number
}

interface ClusterBatchRow {
  id: number
  cursor: string | null
  status: "queued" | "running" | "completed" | "failed" | "aborted"
  processed: number
  attached: number
  detached: number
  error: string | null
  sampleKeys: SampleKey[]
  embeddingStats?: ClusterEmbeddingStats | null
  embeddingSignalCoverage?: ClusterEmbeddingSignalCoverage | null
  semanticGroupsFormed?: number
  largestGroupSize?: number
  similarityHistogram?: ClusterSimilarityHistogram | null
}

interface ClassifyBackfillStats {
  /** All-time count of unclassified canonical rows at or above the
   *  effective threshold. What "Run until done" will actually
   *  process today (POST is all-time by design). Nullable when the
   *  underlying count query failed (partial-failure tolerance). */
  pendingCandidates: number | null
  /** All-time count regardless of impact score — the global deferral
   *  backlog. Preserved for back-compat with earlier panel UI. */
  pendingCandidatesAllImpact?: number
  defaultLimit: number
  maxLimit: number
  /** The effective threshold the server used to compute the counts
   *  above — echoes the admin form input (or the default when unset). */
  minImpactScore: number
  /** The hardcoded MIN_IMPACT_SCORE policy default. Reset target. */
  defaultMinImpactScore?: number
  openaiConfigured: boolean
  /** Window metadata echoed back by the server so the UI caption
   *  matches the scope of the counts. */
  window?: {
    days: number | null
    startIso: string | null
  }
  /** Full count breakdown across (threshold × window) quadrants so the
   *  panel can render a comparison matrix that aligns with the banner.
   *  Individual fields can be null when that specific count query failed
   *  (partial-failure tolerance) — the UI renders null as "—". */
  counts?: {
    atThresholdWindowed: number | null
    atDefaultWindowed: number | null
    allImpactWindowed: number | null
    atThresholdAllTime: number | null
    allImpactAllTime: number | null
  }
  /** Present when one or more count queries failed but others succeeded.
   *  Lets the admin UI surface a warning banner with the specific labels
   *  that didn't load so operators know which tiles are stale rather
   *  than silently seeing "—" everywhere. */
  warnings?: {
    failedCounts: Array<{ label: string; reason: string }>
  }
}

// Cost-per-observation estimate (gpt-5-mini rates). Documented in
// docs/ARCHITECTURE.md §3.5 and the classify-backfill panel
// description. Used to render a "lowering the threshold would cost ≈ $X"
// hint so operators can authorize spend deliberately.
const COST_PER_OBSERVATION_USD = 0.04

interface ClassifyBackfillFailure {
  observationId: string
  title: string
  reason: string
}

interface ClassifyBackfillBatchResult {
  dryRun: boolean
  candidates: number
  classified: number
  skipped: number
  failed: number
  failures: ClassifyBackfillFailure[]
  refreshedMvs: boolean
}

function dedupeClassifyFailures(items: ClassifyBackfillFailure[]): ClassifyBackfillFailure[] {
  const seen = new Set<string>()
  const deduped: ClassifyBackfillFailure[] = []
  for (const item of items) {
    const key = `${item.observationId}::${item.reason}`
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(item)
  }
  return deduped
}

interface ObservationTraceResponse {
  observation: {
    observation_id: string
    title: string
    url: string | null
    source_id: string | null
    external_id: string | null
    captured_at: string | null
    published_at: string | null
    cluster_id: string | null
    cluster_key: string | null
  }
  availability: Record<string, boolean>
  stages: {
    capture: { captured_at: string | null; published_at: string | null; source_id: string | null }
    fingerprint: { latest_computed_at: string | null; algorithm_version: string | null; total_versions: number; rows: Array<Record<string, unknown>> }
    embedding: { latest_computed_at: string | null; algorithm_version: string | null; model: string | null; dimensions: number | null; total_versions: number; rows: Array<Record<string, unknown>> }
    category: { latest_computed_at: string | null; algorithm_version: string | null; winner_slug: string | null; confidence: number | null; evidence: unknown; total_versions: number; rows: Array<Record<string, unknown>> }
    clustering: { active_cluster_id: string | null; active_cluster_key: string | null; active_cluster_size: number | null; memberships: Array<Record<string, unknown>> }
    classification: { latest_created_at: string | null; latest_algorithm_version: string | null; latest_model_used: string | null; total_versions: number; chain_head_id: string | null; lineage: Array<Record<string, unknown>> }
    review: { total_reviews: number; latest_reviewed_at: string | null }
  }
  generated_at: string
}

interface ProcessingEventItem {
  id: string
  stage: string
  status: string
  algorithm_version_model: string | null
  detail_json: Record<string, unknown> | null
  created_at: string
}

// Tab VALUES are stable URL contract — deep links like
// `/admin?tab=classify-backfill` live in lib/classification/prerequisites.ts,
// pipeline-freshness CTAs, and docs. Only LABELS carry the Stage
// nomenclature. "cluster-quality" was missing from this list even though
// its trigger existed, silently breaking its deep link (fell back to the
// default tab) — keep every trigger value present here.
const ADMIN_TAB_VALUES = ["overview", "backfill", "classify-backfill", "clustering", "cluster-quality", "trace", "topic-review", "schema", "cluster-labels", "family-classification"] as const
type AdminTab = (typeof ADMIN_TAB_VALUES)[number]

// `useSearchParams()` bails out of static prerender in Next.js 15 and
// requires a Suspense boundary, or `next build` fails with a prerender
// error on `/admin`. Keep the hook's caller inside a child component and
// wrap it below; fallback renders the default tab so the page isn't
// blank during the client-hydration round-trip.
export default function AdminPage() {
  return (
    <Suspense fallback={<AdminPageContent initialTab="overview" />}>
      <AdminPageWithTab />
    </Suspense>
  )
}

function AdminPageWithTab() {
  const searchParams = useSearchParams()
  // Deep-linkable tabs: the AI triage empty-state panel links to
  // `/admin?tab=classify-backfill` (etc.) so reviewers land directly on
  // the panel they came to run. Unknown or missing values fall back to
  // "backfill" so a stale link never produces a blank tab pane.
  const initialTab = useMemo<AdminTab>(() => {
    const raw = searchParams?.get("tab")
    return (ADMIN_TAB_VALUES as readonly string[]).includes(raw ?? "")
      ? (raw as AdminTab)
      : "overview"
  }, [searchParams])

  return <AdminPageContent initialTab={initialTab} />
}

function AdminPageContent({ initialTab }: { initialTab: AdminTab }) {
  const [secret, setSecret] = useState("")

  return (
    <div className="min-h-screen bg-background">
      <header className="sticky top-0 z-30 border-b bg-background/80 backdrop-blur">
        <div className="container mx-auto flex items-center justify-between gap-4 py-4">
          <div className="flex items-center gap-3">
            <Link
              href="/"
              className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
            >
              <ArrowLeft className="h-4 w-4" />
              Dashboard
            </Link>
            <div className="h-6 w-px bg-border" />
            <h1 className="text-lg font-semibold">Admin</h1>
          </div>
          <div className="flex items-center gap-2">
            <label
              htmlFor="admin-secret"
              className="text-xs text-muted-foreground"
            >
              x-admin-secret
            </label>
            <Input
              id="admin-secret"
              type="password"
              placeholder="optional"
              autoComplete="off"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              className="h-8 w-64 text-sm"
            />
          </div>
        </div>
      </header>

      <main className="container mx-auto space-y-6 py-6">
        <WhatToKnowCard
          title="Classification improvement pipeline"
          summary="A 5-stage learning loop: raw evidence → deterministic signals → embeddings → clustering → LLM classification + family naming → reviewer feedback. Stage 5 reviewer signals improve Stages 1–4."
          defaultOpen
          purpose={
            <div className="space-y-2">
              <p>
                Five stages, each consuming the previous and producing
                signals the next stage builds on. Stage 5 reviewer
                feedback is the learning-loop input that improves
                precision/recall in Stages 1–4 — that is what makes this
                an improvement pipeline rather than a one-way
                interpretation pipeline.
              </p>
              <ul className="list-disc space-y-1 pl-5">
                <li>
                  <strong>Raw observation</strong> — captured upstream
                  evidence in{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">observations</code>{" "}
                  /{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">observation_revisions</code>.
                  Precedes Stage 1.
                </li>
                <li>
                  <strong>Stage 1 — Regex + deterministic signals.</strong>{" "}
                  Per-observation regex/lexicon: Topic/category, sentiment,
                  impact, competitor mentions. Explainable, append-only.
                  Admin tab: <em>Stage 1 · Derivations</em> (formerly
                  Layer 0 Backfill).
                </li>
                <li>
                  <strong>Stage 2 — Embeddings.</strong> Vector
                  representation per observation
                  (<code className="rounded bg-muted px-1 py-0.5 text-xs">text-embedding-3-small</code>),
                  cached per row. Stage 3 fails or degrades when Stage 2
                  is missing or stale. Admin tab:{" "}
                  <em>Stage 2 · Embeddings &amp; Quality</em> (v3 backfill +
                  quality baseline; formerly Layer A Quality).
                </li>
                <li>
                  <strong>Stage 3 — Clustering.</strong> Groups
                  observations into recurring semantic problem families
                  via{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">runSemanticClusteringForBatch</code>{" "}
                  (similarity threshold {`>=`} 0.86, min size 2).
                  Append-only{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">cluster_members</code>.
                  Admin tab: <em>Stage 3 · Clustering</em> (formerly
                  Layer A Clustering).
                </li>
                <li>
                  <strong>Stage 4 — LLM classification + family naming
                  with fallback.</strong> Three sub-products, all
                  append-only:
                  <ul className="mt-1 list-disc space-y-1 pl-5">
                    <li>
                      Per-observation structured classification (category,
                      subcategory, severity, mechanism) via gpt-5-mini.
                      Admin tab: <em>Stage 4a · Classification</em>{" "}
                      (formerly Layer C Backfill).
                    </li>
                    <li>
                      Cluster-level family naming + interpretation
                      (<code className="rounded bg-muted px-1 py-0.5 text-xs">family_kind</code>,{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">family_title</code>,{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">family_summary</code>,
                      review safety). Heuristic-authoritative; LLM
                      enriches but cannot override. Admin tab:{" "}
                      <em>Stage 4b · Families</em>.
                    </li>
                    <li>
                      Deterministic label fallback when the LLM is weak
                      or unavailable. Admin tab: <em>Stage 4c · Labels</em>{" "}
                      (formerly Layer A Labels).
                    </li>
                  </ul>
                </li>
                <li>
                  <strong>Stage 5 — Human-in-the-loop improvement.</strong>{" "}
                  Reviewer labels, overrides, and automation feedback
                  captured in append-only review tables — the legacy{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">classification_reviews</code>{" "}
                  surface for Stage 4 LLM output, plus the new{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">topic_review_events</code>{" "}
                  surface for Stage 1 Topic decisions (admin tab:{" "}
                  <em>Stage 5 · Topic Review</em>). Stage 5 is the
                  canonical learning signal back into Stages 1–4:
                  structured error reasons inform regex tuning, threshold
                  sweeps, prompt edits, and family taxonomy revisions.
                </li>
              </ul>
              <p className="text-xs text-muted-foreground">
                <strong>Legacy vocabulary still in use</strong> — the tab
                URL values (<code className="rounded bg-muted px-1 py-0.5">?tab=backfill</code>,{" "}
                <code className="rounded bg-muted px-1 py-0.5">?tab=classify-backfill</code>, …)
                keep their original names for deep-link compatibility even
                though the visible labels now use the Stage nomenclature,
                and the dashboard&apos;s three-axis filter explainer
                (<strong>Layer A</strong> = semantic cluster filter,{" "}
                <strong>Layer B</strong> = Triage group on{" "}
                <code className="rounded bg-muted px-1 py-0.5">(category, subcategory)</code>{" "}
                over Stage 4 output, <strong>Layer C</strong> = the
                classification row) preserve operator deep-link muscle
                memory and reviewer filter-axis vocabulary. Stage model
                in{" "}
                <code className="rounded bg-muted px-1 py-0.5 text-xs">docs/ARCHITECTURE.md</code> §6.0
                is the canonical model for reasoning about precision/recall;
                letter glossary in the same section is the
                backward-compatibility vocabulary;{" "}
                <code className="rounded bg-muted px-1 py-0.5 text-xs">docs/CLUSTERING_DESIGN.md</code> §7
                covers the dashboard explainer.
              </p>
            </div>
          }
          pipelineFit={
            <ul className="list-disc space-y-1 pl-5">
              <li>
                <strong>Pipeline Health</strong> → coverage per stage,
                failure feed, and the true-up rail. Start here.
              </li>
              <li>
                <strong>Stage 1 · Derivations</strong> (formerly Layer 0
                Backfill): regex + deterministic signals (sentiment, Topic,
                impact, competitor mention).
              </li>
              <li>
                <strong>Stage 2 · Embeddings &amp; Quality</strong>{" "}
                (formerly Layer A Quality): v3 embedding backfill +
                clustering-quality baseline.
              </li>
              <li>
                <strong>Stage 3 · Clustering</strong> (formerly Layer A
                Clustering): semantic membership rebuild (similarity
                threshold {`>=`} 0.86); also exercises Stage 2 embeddings
                on cache miss.
              </li>
              <li>
                <strong>Stage 4a · Classification</strong> (formerly
                Layer C Backfill): per-observation LLM classification
                (gpt-5-mini).
              </li>
              <li>
                <strong>Stage 4b · Families</strong>: cluster-level family
                naming + interpretation with deterministic fallback.
              </li>
              <li>
                <strong>Stage 4c · Labels</strong> (formerly Layer A
                Labels): deterministic label fallback for clusters where
                the LLM labeller was weak or unavailable.
              </li>
              <li>
                <strong>Stage 5 · Topic Review</strong>: structured
                reviewer feedback on Stage 1 Topic decisions (append-only{" "}
                <code className="rounded bg-muted px-1 py-0.5 text-xs">topic_review_events</code>),
                with optional manual topic overrides on{" "}
                <code className="rounded bg-muted px-1 py-0.5 text-xs">category_assignments</code>.
                Sibling of{" "}
                <code className="rounded bg-muted px-1 py-0.5 text-xs">classification_reviews</code>{" "}
                for Stage 4 LLM output.
              </li>
              <li>
                <strong>Cross-stage Trace</strong> → diagnostic walk
                through every stage for a single observation: raw evidence
                → Stage 1 signals → Stage 2 embedding → Stage 3 cluster
                membership → Stage 4 classification + family → Stage 5
                reviewer feedback.
              </li>
              <li>
                <strong>Schema / Contracts</strong> → out-of-band
                guardrail; validates schema and algorithm-version
                contracts every stage depends on. Not a stage; no
                backfill semantics.
              </li>
            </ul>
          }
          whenToRun={
            <p>
              This card is informational — there is nothing to run from
              here. Use the per-tab cards below for the actual operations.
            </p>
          }
          impact={
            <p>
              <strong>None.</strong> This card does not write anything.
            </p>
          }
          howToRun={
            <p>
              Start with <strong>Pipeline Health</strong> to see which
              stage is behind, then open that stage&apos;s tab for full
              controls. Use <strong>Cross-stage Trace</strong> when a
              single observation looks wrong — it walks the row through
              every stage and usually identifies the source of the problem.
            </p>
          }
        />
        <Tabs defaultValue={initialTab} className="space-y-4">
          {/* Labels use the docs' Stage nomenclature in pipeline order;
              values are the stable URL contract (see ADMIN_TAB_VALUES). */}
          <TabsList>
            <TabsTrigger value="overview">Pipeline Health</TabsTrigger>
            <TabsTrigger value="backfill">Stage 1 · Derivations</TabsTrigger>
            <TabsTrigger value="cluster-quality">Stage 2 · Embeddings & Quality</TabsTrigger>
            <TabsTrigger value="clustering">Stage 3 · Clustering</TabsTrigger>
            <TabsTrigger value="classify-backfill">Stage 4a · Classification</TabsTrigger>
            <TabsTrigger value="family-classification">Stage 4b · Families</TabsTrigger>
            <TabsTrigger value="cluster-labels">Stage 4c · Labels</TabsTrigger>
            <TabsTrigger value="topic-review">Stage 5 · Topic Review</TabsTrigger>
            <TabsTrigger value="trace">Cross-stage Trace</TabsTrigger>
            <TabsTrigger value="schema">Schema / Contracts</TabsTrigger>
          </TabsList>
          <TabsContent value="overview" className="space-y-4">
            <WhatToKnowCard
              title="Pipeline Health — coverage, failures, true-up"
              summary="One screen answering: which stage is behind, what failed recently, and what to run (in what order) to true up the data."
              purpose={
                <p>
                  Aggregates per-stage coverage at current algorithm versions,
                  the processing-event failure feed, scrape/backfill recency,
                  MV freshness, and schema drift — the signals that previously
                  required reading Vercel logs during an incident. The
                  true-up rail runs the stages in dependency order (Stage 1
                  derivations → 4a classification → v3 embeddings → cluster
                  rebuild → families → MV refresh).
                </p>
              }
              pipelineFit={
                <p>
                  Cross-stage observability surface — reads every stage&apos;s
                  output tables plus{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">processing_events</code>,{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">scrape_logs</code>, and the
                  schema snapshot; writes nothing itself. The rail buttons
                  delegate to the same per-stage routes as the tabs.
                </p>
              }
              whenToRun={
                <p>
                  Start here after any algorithm-version bump, incident, or
                  whenever the dashboard looks stale/empty. Green coverage
                  bars + fresh MVs means the dashboard reflects reality.
                </p>
              }
              impact={
                <p>
                  The health report itself is <strong>read-only</strong>. The
                  true-up rail buttons write exactly what the corresponding
                  per-stage tabs write — same routes, conservative batch sizes.
                </p>
              }
              howToRun={
                <ol className="list-decimal pl-5">
                  <li>Read the coverage grid top-to-bottom; find the first stage with a gap.</li>
                  <li>Run that step (and everything after it) from the true-up rail.</li>
                  <li>Finish with <strong>Refresh materialized views</strong> so the dashboard picks it up.</li>
                </ol>
              }
            />
            <PipelineHealthPanel secret={secret} />
          </TabsContent>
          <TabsContent value="backfill" className="space-y-4">
            <WhatToKnowCard
              title="Stage 1 · Derivations — Deterministic Backfill"
              summary="Stage 1: re-run the deterministic enrichment pass (sentiment, category, impact, competitor mentions) under the current algorithm versions. Append-only, idempotent."
              purpose={
                <p>
                  Stage 1 is the deterministic-signals stage of the
                  improvement pipeline. This walks the entire{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">observations</code>{" "}
                  table and recomputes its four derivations — sentiment,
                  category (Topic), impact score, and competitor mentions
                  — under the registry versions currently configured in
                  code. Each pass inserts new rows alongside the old ones
                  rather than mutating anything, so prior readings stay
                  reproducible. Tab keeps the legacy name "Layer 0
                  Backfill" for deep-link compatibility.
                </p>
              }
              pipelineFit={
                <div className="space-y-2">
                  <p>
                    <strong>Stage 1 — Regex + deterministic signals.</strong>{" "}
                    Per-observation, regex/lexicon-driven, explainable. Same
                    enrich pass described in{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">docs/ARCHITECTURE.md</code> §3.1b
                    that runs inline during ingest. The admin button replays
                    it across existing evidence after an algorithm-version
                    bump, without waiting for new scrapes. Writes go
                    through{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">
                      lib/storage/derivations.ts
                    </code>{" "}
                    into{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">sentiment_scores</code>,{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">category_assignments</code>,{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">impact_scores</code>, and{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">competitor_mentions</code>.
                  </p>
                  <p>
                    <strong>Same orchestrator as ingest, no extra knobs.</strong>{" "}
                    Calls the same{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">analyzeSentiment</code>,{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">categorizeIssue</code>,{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">calculateImpactScore</code>, and{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">detectCompetitorMentions</code>{" "}
                    functions from{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">lib/scrapers/shared.ts</code>{" "}
                    and the same writers in{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">lib/storage/derivations.ts</code>{" "}
                    that run inline during ingest — no shortcuts. The
                    difference is timing: scrape stamps at the algorithm
                    version current at ingest; this button re-stamps at the
                    version current in code now.
                  </p>
                </div>
              }
              whenToRun={
                <ul className="list-disc space-y-1 pl-5">
                  <li>
                    After bumping a sentiment / category / impact / competitor
                    algorithm version so the new version is stamped across the
                    corpus.
                  </li>
                  <li>
                    After fixing a regex or lexicon and you want the corrected
                    output reflected in the dashboard.
                  </li>
                  <li>
                    Not needed during normal operation — fresh scrapes already
                    re-enrich every touched observation.
                  </li>
                </ul>
              }
              impact={
                <ul className="list-disc space-y-1 pl-5">
                  <li>
                    Inserts up to <strong>4 new rows per observation</strong>{" "}
                    (one per derivation kind). Old rows are preserved.
                  </li>
                  <li>
                    Refreshes <code className="rounded bg-muted px-1 py-0.5 text-xs">mv_observation_current</code>{" "}
                    and <code className="rounded bg-muted px-1 py-0.5 text-xs">mv_trend_daily</code> at the end so
                    the dashboard picks up the new versions.
                  </li>
                  <li>
                    Idempotent — re-running just appends another version
                    stamp; nothing is destroyed or overwritten.
                  </li>
                  <li>
                    Stage 1 is a broad signal, not ground truth — judge
                    quality by evidence and margins, not by the headline
                    label.
                  </li>
                </ul>
              }
              howToRun={
                <ol className="list-decimal space-y-1 pl-5">
                  <li>
                    Click <strong>Dry run</strong> first to preview a handful
                    of sample diffs without touching the database.
                  </li>
                  <li>
                    Click <strong>Apply</strong> to walk the corpus in
                    500-row chunks. The progress bar and write counters update
                    live; <strong>Stop</strong> aborts safely between chunks.
                  </li>
                  <li>
                    No scope controls needed — it always processes every
                    observation.
                  </li>
                </ol>
              }
            />
            <BackfillPanel secret={secret} />
          </TabsContent>
          <TabsContent value="classify-backfill" className="space-y-4">
            <WhatToKnowCard
              title="Stage 4a · Classification — LLM Classifier Backfill"
              summary="Stage 4 (per-observation classification): manual catch-up for the gpt-5-mini classifier (category, subcategory, severity, mechanism). Same orchestrator as the daily 03:00 UTC cron, just behind the admin secret."
              purpose={
                <p>
                  Stage 4 (per-observation LLM classification) of the
                  improvement pipeline. This routes canonical observations
                  that have never been classified through the OpenAI
                  classifier (gpt-5-mini) so they pick up
                  category, subcategory, severity, and mechanism labels. The
                  dedupe guard skips already-classified rows.
                </p>
              }
              pipelineFit={
                <div className="space-y-2">
                  <p>
                    <strong>Stage 4 — Per-observation LLM classification.</strong>{" "}
                    LLM-driven structured diagnosis (category, subcategory,
                    severity, mechanism) for one observation at a time
                    via gpt-5-mini. Sibling Stage 4 sub-products live in
                    the Family Classification tab (cluster-level family
                    naming + interpretation) and Layer A Labels (Stage 4
                    deterministic label fallback). See{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">docs/ARCHITECTURE.md</code> §3.1d / §3.5.
                    Writes land in{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">classifications</code>;
                    run summaries are recorded to{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">
                      scrape_logs(source_id = NULL)
                    </code>
                    .
                  </p>
                  <p>
                    <strong>Same orchestrator as the daily cron; admin
                    exposes one-off knobs.</strong> Both this admin route
                    and{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">
                      /api/cron/classify-backfill
                    </code>{" "}
                    delegate to{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">
                      runClassifyBackfill
                    </code>{" "}
                    in{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">
                      lib/classification/run-backfill.ts
                    </code>{" "}
                    — same orchestrator, same write paths, same dedupe
                    guard. The only knobs admin exposes that the cron does
                    not are the per-request{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">minImpactScore</code>{" "}
                    override and the per-batch MV-refresh toggle; the cron
                    keeps the policy default so ephemeral admin
                    experiments never change steady-state behavior. The
                    cron&apos;s 10-row/day cap is sized for steady-state
                    catch-up; this admin path is what you use to clear a
                    real backlog.
                  </p>
                </div>
              }
              whenToRun={
                <ul className="list-disc space-y-1 pl-5">
                  <li>
                    First time the classifier is enabled against an existing
                    corpus — the cron alone would take years to clear it.
                  </li>
                  <li>
                    After lowering the impact threshold or widening the
                    window and you want the new candidates classified
                    immediately.
                  </li>
                  <li>
                    <strong>Avoid</strong> overlapping the 03:00 UTC cron
                    tick — concurrent runs can race on the dedupe
                    SELECT-then-INSERT (BUGS.md N-9).
                  </li>
                </ul>
              }
              impact={
                <ul className="list-disc space-y-1 pl-5">
                  <li>
                    Costs <strong>~$0.04/observation</strong> at gpt-5-mini
                    rates. Dry run gives an exact budget preview with no
                    model calls.
                  </li>
                  <li>
                    Each call is ~3–5s; on Hobby keep per-batch limit
                    {" "}<strong>≤ 15</strong>{" "}so wall-clock stays under
                    the 60s function timeout.
                  </li>
                  <li>
                    "Run until done" loops batches and refreshes MVs once
                    at the end. Failures are isolated per observation —
                    one bad row will not abort the run.
                  </li>
                </ul>
              }
              howToRun={
                <ol className="list-decimal space-y-1 pl-5">
                  <li>
                    Set the <strong>impact threshold</strong> and{" "}
                    <strong>days window</strong> to scope the run. The
                    counts matrix shows what each combination would touch.
                  </li>
                  <li>
                    Click <strong>Dry run</strong> for a count + budget
                    preview.
                  </li>
                  <li>
                    Click <strong>Run one batch</strong> to test, then
                    {" "}<strong>Run until done</strong> to drain the
                    backlog. Provide the admin secret in the header field.
                  </li>
                </ol>
              }
            />
            <ClassifyBackfillPanel secret={secret} />
          </TabsContent>
          <TabsContent value="clustering" className="space-y-4">
            <WhatToKnowCard
              title="Stage 3 · Clustering — Semantic Families"
              summary="Stages 2–3: embeddings + clustering — live stats and on-demand rebuild. Stage 2 generates missing embeddings on demand, then Stage 3 groups them. Topic is not a hard membership gate. Attach-only is safe to re-run."
              purpose={
                <p>
                  Stages 2–3 answer: which reports are about the same
                  recurring problem? This panel shows live counts from the
                  aggregation storage tier (observations, clusters, active
                  memberships, orphans) and lets you trigger the same
                  embedding + clustering pass that runs after every scrape
                  — generating any missing Stage 2 embeddings, then
                  attaching observations to existing clusters or forming
                  new ones in Stage 3.
                </p>
              }
              pipelineFit={
                <div className="space-y-2">
                  <p>
                    <strong>Stages 2–3 — Embeddings + clustering.</strong> This
                    tab triggers both: Stage 2 generates any missing
                    observation embeddings
                    (<code className="rounded bg-muted px-1 py-0.5 text-xs">text-embedding-3-small</code>;
                    cached, only new rows pay), then Stage 3 groups
                    embedded observations into recurring semantic problem
                    families. Failures cleave on the seam between them: a
                    Stage 2 miss (missing/stale embedding) looks identical
                    to a Stage 3 miss (cluster did not form) in the orphans
                    tile — Cross-layer Trace breaks the tie. Implements{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">docs/ARCHITECTURE.md</code> §3.1c.
                  </p>
                  <p>
                    Cluster membership is append-only via{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">cluster_members</code>{" "}
                    (attaches and detaches both leave a row;{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">detached_at IS NULL</code>{" "}
                    is the active set). Cluster shape is independent of
                    Stage 1 evidence — observations are never mutated by
                    this step. Stage 1 Topic distribution per cluster is
                    surfaced as a downstream read model
                    (<code className="rounded bg-muted px-1 py-0.5 text-xs">mv_cluster_topic_metadata</code>),
                    not a membership gate. Semantic mode produces{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">semantic:&lt;hash&gt;</code>{" "}
                    keys; Title-hash mode (admin-only fallback when Stage 2
                    embeddings are unavailable) produces deterministic
                    title-derived keys with{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">cluster_path = &apos;fallback&apos;</code>.
                  </p>
                  <p>
                    <strong>Same orchestrator as the post-scrape pass; admin
                    exposes one-off knobs.</strong> Semantic mode calls{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">runSemanticClusteringForBatch</code>{" "}
                    in{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">lib/storage/semantic-clusters.ts</code>{" "}
                    — the same code path that runs after every scrape via{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">runPostLoopSemanticClustering</code>.
                    Production uses fixed defaults
                    (<code className="rounded bg-muted px-1 py-0.5 text-xs">similarityThreshold = 0.86</code>,{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">minClusterSize = 2</code>);
                    the admin form lets you override those for one-off
                    rebuilds without changing system policy.
                  </p>
                </div>
              }
              whenToRun={
                <ul className="list-disc space-y-1 pl-5">
                  <li>
                    Whenever the <strong>Orphans</strong> tile is non-zero —
                    these are observations that ingest captured but missed
                    the post-loop clustering call.
                  </li>
                  <li>
                    After running{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">
                      scripts/013_backfill_fingerprints.ts
                    </code>{" "}
                    so the new fingerprints can drive cluster keys.
                  </li>
                  <li>
                    When all clusters show{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">cluster_path = &apos;fallback&apos;</code>{" "}
                    in{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">mv_cluster_topic_metadata</code>:
                    rebuild in <strong>Semantic</strong> mode with{" "}
                    <strong>Re-detach first</strong> ticked to repopulate
                    embedding-based memberships.
                  </li>
                  <li>
                    Tick <strong>Re-detach first</strong> when switching
                    cluster mode or when the keying function itself has
                    changed in code.
                  </li>
                </ul>
              }
              impact={
                <ul className="list-disc space-y-1 pl-5">
                  <li>
                    Semantic mode calls OpenAI for any missing embeddings
                    (text-embedding-3-small) and the LLM cluster labeller
                    per formed group. Existing embeddings are reused.
                  </li>
                  <li>
                    Attach-only mode is a no-op for already-clustered
                    observations — safe to re-run anytime.
                  </li>
                  <li>
                    Re-detach mode rewrites cluster shape — only use when
                    switching modes or when the keying function changed.
                  </li>
                  <li>
                    <strong>Downstream: family classifications go stale.</strong>{" "}
                    A re-detach rebuild creates new cluster_ids for the
                    same observations; existing{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">family_classifications</code>{" "}
                    still reference the old (now empty) cluster_ids and
                    surface as &ldquo;Pointing to dead clusters&rdquo; in
                    the Family Classification tab. Re-classify on the new
                    cluster_ids to reconcile.
                  </li>
                  <li>
                    Inserts attach/detach rows into{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">cluster_members</code>{" "}
                    and may insert new{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">clusters</code>{" "}
                    rows. Refreshes{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">mv_observation_current</code>{" "}
                    and{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">mv_trend_daily</code>{" "}
                    at the end.
                  </li>
                </ul>
              }
              howToRun={
                <ol className="list-decimal space-y-1 pl-5">
                  <li>
                    Check the <strong>Orphans</strong> count and the top-10
                    cluster table.
                  </li>
                  <li>
                    Pick a <strong>Rebuild mode</strong>. Default is{" "}
                    <strong>Semantic</strong> — that&apos;s what you almost
                    always want.
                  </li>
                  <li>
                    Click <strong>Rebuild clusters</strong>. Watch the
                    processed / attached / detached counters and sample
                    cluster keys; refresh reloads stats.
                  </li>
                </ol>
              }
            />
            <ClusteringPanel secret={secret} />
          </TabsContent>
          <TabsContent value="cluster-quality" className="space-y-4">
            <WhatToKnowCard
              title="Stage 2 · Embeddings & Quality (Phase 3 baseline + v3 backfill)"
              summary="Read-only baseline of clustering quality. Captures singleton rate, coherent rate, and mixed rate before any Phase 4/6 behavior change."
              purpose="Lock numeric baselines so Phase 6's soft-prior experiment and Phase 11's go-live gate have a measurable success criterion to compare against. No clustering writes."
              pipelineFit="Reads from cluster_members, clusters, mv_cluster_topic_metadata, family_classification_current, family_classification_review_current, and classifications. Does not mutate any of them."
              whenToRun="Once before Phase 4 to record the baseline (paste output into docs/CLASSIFICATION_EVOLUTION_PLAN.md §3 'Phase 3 baseline snapshot'). Re-run periodically to track drift."
              impact="No production impact — read-only. Output drives Phase 6 / Phase 11 go/no-go decisions."
              howToRun={
                <ol className="list-decimal pl-5">
                  <li>Click <strong>Refresh</strong> to load latest metrics.</li>
                  <li>Click <strong>Snapshot CSV</strong> to download a single-row CSV.</li>
                  <li>Append the CSV row to the baseline table in <code>docs/CLASSIFICATION_EVOLUTION_PLAN.md</code> (see §3 &quot;Phase 3 baseline snapshot&quot;).</li>
                </ol>
              }
            />
            <ClusterQualityBaselinePanel secret={secret} />
            <V3EmbeddingBackfillPanel secret={secret} />
          </TabsContent>
          <TabsContent value="trace" className="space-y-4">
            <WhatToKnowCard
              title="Cross-layer Observation Trace"
              summary="Read-only inspector that walks one observation through every stage — raw evidence → Stage 1 signals → Stage 2 embedding → Stage 3 cluster membership → Stage 4 classification + family → Stage 5 reviewer feedback."
              purpose={
                <p>
                  Use this when a row looks wrong and you need to find the
                  responsible stage. Walks a single observation forward
                  through the improvement pipeline: the original capture
                  and revisions (raw evidence), the regex bug fingerprint
                  and Stage 1 deterministic signals, the Stage 2 embedding,
                  the Stage 3 cluster membership chain, every Stage 4
                  classification attempt (including large-model retries)
                  and the Stage 4 family classification of its cluster,
                  and any Stage 5 reviewer overrides. The append-only
                  processing event stream shows what happened to the row
                  over time so the failing stage is unambiguous.
                </p>
              }
              pipelineFit={
                <p>
                  <strong>Cross-stage debugging surface.</strong> Implements
                  the analyst-grade traceability flow in{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">docs/ARCHITECTURE.md</code> §3.4.
                  Operator-facing equivalent of joining{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">observations</code>,{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">observation_revisions</code>,{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">bug_fingerprints</code>,{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">cluster_members</code>,{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">classifications</code>,
                  and{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">classification_reviews</code>{" "}
                  by hand. Tab name keeps "Cross-layer Trace" for
                  deep-link compatibility — the underlying walk is now
                  cross-stage.
                </p>
              }
              whenToRun={
                <ul className="list-disc space-y-1 pl-5">
                  <li>
                    Debugging &quot;why did this observation cluster
                    here?&quot; (Stages 2–3) or &quot;why did it get this
                    label?&quot; (Stage 4).
                  </li>
                  <li>
                    Reproducing a dashboard number from raw evidence for
                    an audit.
                  </li>
                  <li>
                    Triaging a row that a reviewer flagged as wrong —
                    Stage 5 feedback only routes back into the right
                    upstream stage if you know which one is responsible.
                    See every prior Stage 4 classification attempt with
                    its confidence and prompt context.
                  </li>
                  <li>
                    Start here before changing classifier rules — a wrong
                    display can come from bad raw input, bad Stage 1
                    evidence, missing/stale Stage 2 embedding, bad Stage 3
                    cluster membership, weak Stage 4 diagnosis or family
                    naming, or a stale materialized view downstream.
                  </li>
                </ul>
              }
              impact={
                <p>
                  <strong>None.</strong> This panel only issues read-only
                  GETs (<code className="rounded bg-muted px-1 py-0.5 text-xs">/api/observations/&#123;id&#125;/trace</code>{" "}
                  and{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">/api/observations/&#123;id&#125;/classify</code>{" "}
                  GET, no model call). Nothing is written and no MVs are
                  refreshed.
                </p>
              }
              howToRun={
                <ol className="list-decimal space-y-1 pl-5">
                  <li>
                    Paste the observation UUID and click <strong>Load</strong>.
                  </li>
                  <li>
                    Or deep-link from the dashboard with{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">
                      ?observation=&lt;id&gt;
                    </code>{" "}
                    in the URL.
                  </li>
                  <li>
                    Provide the admin secret if the observation is
                    classification-gated.
                  </li>
                </ol>
              }
            />
            <ObservationTracePanel secret={secret} />
          </TabsContent>
          <TabsContent value="topic-review" className="space-y-4">
            <WhatToKnowCard
              title="Stage 5: Topic Review — Reviewer Feedback for Stage 1"
              summary="Stage 5 capture surface for Stage 1 (the deterministic regex Topic classifier). Reviewers inspect Stage 1 evidence, record structured review events, and optionally apply append-only manual topic overrides. Append-only; the classifier itself is unchanged — events and overrides are learning signals for future Stage 1 / golden-set / taxonomy edits."
              purpose={
                <p>
                  Stage 5: Topic Review answers: did Stage 1 get this
                  observation&apos;s Topic right, and if not, where does
                  the mistake belong (Stage 1 phrases, Stage 3 cluster
                  shape, Stage 4 LLM taxonomy, data quality, or the
                  review workflow itself)? Generates per-observation
                  review-event records with a structured reason code
                  (phrase false-positive,
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">belongs_to_clustering</code>,{" "}
                  ambiguous entity, …), a suggested stage and action,
                  and an optional candidate phrase or rationale. Manual
                  topic overrides are optional — reviewers can record a
                  structured signal without correcting the topic, and
                  the same submission can carry both. See{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">
                    docs/SCORING.md
                  </code>{" "}
                  §11.
                </p>
              }
              pipelineFit={
                <div className="space-y-2">
                  <p>
                    <strong>Stage 5 — Human-in-the-loop improvement
                    (Stage 1 surface).</strong> Sibling of the existing
                    Stage 5 surface for Stage 4 LLM output (
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">
                      classification_reviews
                    </code>
                    ). Reads Stage 1 evidence (the{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">evidence</code>{" "}
                    JSONB on{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">
                      category_assignments
                    </code>
                    ) and produces append-only review rows; does not
                    touch Stage 2 embeddings, Stage 3 membership, or
                    Stage 4 family classification. Append-only into{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">
                      topic_review_events
                    </code>
                    .
                  </p>
                  <ul className="list-disc space-y-1 pl-5">
                    <li>
                      <strong>Consumes:</strong> the latest deterministic
                      Stage 1 row from{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">
                        category_assignments
                      </code>{" "}
                      (matched phrases, scores, margin, runner-up, confidence
                      proxy, template-prefix metadata),{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">
                        mv_cluster_topic_metadata
                      </code>{" "}
                      when available (dominant topic, mixed-topic score,
                      common phrases), the observation&apos;s title /
                      body / cluster id.
                    </li>
                    <li>
                      <strong>Produces:</strong> a row in{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">
                        topic_review_events
                      </code>{" "}
                      with{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">reason_code</code>,{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">suggested_layer</code>{" "}
                      (column name kept for back-compat; values are
                      stage-named — see §11.2),{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">suggested_action</code>,{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">phrase_candidate</code>,{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">rationale</code>,{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">evidence_snapshot</code>,
                      and a copyable{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">
                        golden_set_candidate
                      </code>{" "}
                      JSONB ({"{"} title, body, expected {"}"}). When the
                      reviewer ticks <em>Apply manual topic override</em>,
                      a second row is appended into{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">
                        category_assignments
                      </code>{" "}
                      with{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">
                        algorithm_version=&apos;manual&apos;
                      </code>{" "}
                      and full override evidence preserving the original
                      deterministic verdict.
                    </li>
                    <li>
                      <strong>Trigger model:</strong> Stage 5: Topic
                      Review is admin-driven only — no cron, no
                      post-classify hook. Reviewers find candidates via
                      the <em>Queue</em> sub-tab (filter by margin,
                      confidence, topic, cluster, review status — see
                      the &quot;sampled, not exhaustive&quot; note on
                      that tab) or by direct observation id from a
                      dashboard deep link; the <em>Events</em> sub-tab
                      lists all recorded events.
                    </li>
                    <li>
                      <strong>Effective topic on read:</strong> a manual
                      override wins immediately because{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">
                        mv_observation_current
                      </code>
                      &apos;s{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">latest_category</code>{" "}
                      CTE picks{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">
                        max(computed_at)
                      </code>
                      , and the manual row is the freshest. A future
                      full-corpus Stage-1 backfill (rare; only on
                      algorithm-version bumps like v6 → v7) would write
                      a newer deterministic row that supersedes the
                      override on the dashboard — at which point the
                      reviewer can re-record the override (one click,
                      appends another manual row that becomes the
                      freshest). The override row itself is never
                      destroyed; the trace API still shows it. See
                      §11.5 for the full ordering contract and the test
                      that locks both branches.
                    </li>
                  </ul>
                </div>
              }
              whenToRun={
                <ul className="list-disc space-y-1 pl-5">
                  <li>
                    Triaging a dashboard row, alert, or Queue entry
                    flagged as a likely Stage 1 misclassification (low
                    margin, low confidence proxy, runner-up of interest,
                    Topic = <code className="rounded bg-muted px-1 py-0.5">other</code>).
                  </li>
                  <li>
                    Identifying systematic Stage 1 failure modes
                    (recurring{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">phrase_false_positive</code>{" "}
                    or{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">phrase_false_negative</code>)
                    so a future PR can update CATEGORY_PATTERNS or the
                    golden set. The Events sub-tab is the queryable
                    backbone for that automation work.
                  </li>
                  <li>
                    Building evidence for golden-set candidates that
                    drive Stage 1 quality regression coverage.
                  </li>
                  <li>
                    Recording <em>known limitations</em> — when an
                    observation is genuinely ambiguous or belongs to a
                    different layer (Layer A cluster issue, Stage 4 LLM
                    taxonomy, data quality), a review event with{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">suggested_action=known_limitation_no_action</code>{" "}
                    documents the decision without changing the
                    classifier.
                  </li>
                </ul>
              }
              impact={
                <ul className="list-disc space-y-1 pl-5">
                  <li>
                    Inserts <strong>1 row per submission</strong> into{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">topic_review_events</code>,
                    plus <strong>0 or 1 manual row</strong> into{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">category_assignments</code>{" "}
                    when the override checkbox is ticked. Append-only;
                    nothing is destroyed or overwritten.
                  </li>
                  <li>
                    Refreshes{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">mv_observation_current</code>{" "}
                    after a manual override so the dashboard reflects
                    the corrected Topic immediately. No MV refresh when
                    only a review event is recorded — review events
                    aren&apos;t denormalized into the dashboard MV.
                  </li>
                  <li>
                    <strong>No impact on the Stage 1 classifier
                    itself.</strong>{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">CATEGORY_PATTERNS</code>,{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">SLUG_THRESHOLD</code>,
                    title-multiplier, template stripping, and the v6
                    algorithm version are all untouched. Review events
                    are historical learning signals, not live
                    configuration.
                  </li>
                  <li>
                    Golden-set candidates are <strong>copyable JSONL
                    only</strong> — never auto-written to{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">tests/fixtures/topic-golden-set.jsonl</code>.
                    Promoting a candidate into the regression set is a
                    separate, human-reviewed PR.
                  </li>
                  <li>
                    Stage 5 is a learning signal, not a verdict — judge
                    Stage 1 quality by aggregate review events plus
                    Stage 1 evidence, not by any single override.
                  </li>
                </ul>
              }
              howToRun={
                <ol className="list-decimal space-y-1 pl-5">
                  <li>
                    Open the <strong>Trace</strong> sub-tab, paste an
                    observation UUID (or deep-link from the dashboard),
                    and hit <strong>Load</strong>.
                  </li>
                  <li>
                    Review the current Topic, confidence proxy, margin,
                    matched phrases, and cluster context. If evidence is
                    missing the panel says so explicitly.
                  </li>
                  <li>
                    Fill in <code className="rounded bg-muted px-1 py-0.5 text-xs">reason_code</code>,{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">suggested_layer</code>,{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">suggested_action</code>{" "}
                    (all required), plus optional{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">phrase_candidate</code>{" "}
                    and free-text rationale.
                  </li>
                  <li>
                    Optionally tick <strong>Apply manual topic
                    override</strong> and pick the corrected slug — the
                    override row is appended alongside the review event
                    in the same submission.
                  </li>
                  <li>
                    Submit. The panel returns the review event id and a
                    copyable golden-set JSONL line you can paste into a
                    future PR&apos;s fixture update.
                  </li>
                  <li>
                    Use <strong>Queue</strong> to find candidates by
                    Stage 1 weakness signals (margin ≤ 2, confidence
                    proxy ≤ 0.25, Topic = <code className="rounded bg-muted px-1 py-0.5">other</code>,
                    cluster id, dominant cluster topic, review status).
                    Use <strong>Events</strong> to audit recent reviews
                    by status, layer, action, or reason.
                  </li>
                </ol>
              }
            />
            <TopicReviewPanel secret={secret} />
          </TabsContent>
          <TabsContent value="schema" className="space-y-4">
            <WhatToKnowCard
              title="Schema and Algorithm Contracts"
              summary="Verifies that database schema, materialized views, indexes, functions, and algorithm versions match the application's expectations. Read-only guardrail."
              purpose={
                <p>
                  Protects the layered system from silent drift. Compares the
                  live{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">public</code>{" "}
                  schema against the expected manifest and reports per-object
                  pass/fail across tables, views, materialized views, indexes,
                  functions, required columns, dropped objects, and
                  algorithm-version registry rows.
                </p>
              }
              pipelineFit={
                <p>
                  <strong>Pipeline fit:</strong> out-of-band guardrail —
                  validates schema and algorithm-version contracts that
                  every stage (1–5) depends on. <strong>Not a pipeline
                  stage</strong> itself, has no backfill semantics, and
                  sits next to the pipeline rather than inside it. Backed
                  by{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">
                    lib/schema/expected-manifest.ts
                  </code>{" "}
                  and the{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">
                    /api/admin/verify-schema
                  </code>{" "}
                  endpoint. No DB writes happen. Drift here often
                  manifests as a Stage 4 or Stage 5 surface bug — run
                  this first if rows look correct upstream but render
                  wrong downstream.
                </p>
              }
              whenToRun={
                <ul className="list-disc space-y-1 pl-5">
                  <li>
                    Right after applying a migration to confirm every
                    expected object landed.
                  </li>
                  <li>
                    Before flipping a feature on in production.
                  </li>
                  <li>
                    Whenever the dashboard shows an unexplained shape change
                    — drift here often explains why.
                  </li>
                </ul>
              }
              impact={
                <div className="space-y-2">
                  <p>
                    <strong>None.</strong> Read-only catalog queries against{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">information_schema</code>{" "}
                    / <code className="rounded bg-muted px-1 py-0.5 text-xs">pg_catalog</code>.
                    Failing checks are diagnostic — fixing them means writing
                    and applying a migration script, not clicking anything in
                    this panel.
                  </p>
                  <p>
                    Schema verification checks object existence and expected
                    contracts. It does not prove the data quality of any
                    classification or family — only that the storage shape is
                    what every stage expects.
                  </p>
                </div>
              }
              howToRun={
                <ol className="list-decimal space-y-1 pl-5">
                  <li>
                    Click <strong>Re-check</strong>.
                  </li>
                  <li>
                    Inspect the failing-check list; each row shows expected
                    vs. actual for the object in question.
                  </li>
                  <li>
                    For any failures, write a migration in{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">scripts/</code>{" "}
                    or update the manifest if the object is intentionally
                    deprecated.
                  </li>
                </ol>
              }
            />
            <SchemaVerificationPanel secret={secret} />
          </TabsContent>
          <TabsContent value="cluster-labels" className="space-y-4">
            <WhatToKnowCard
              title="Stage 4c · Labels — Cluster-label Backfill"
              summary="Stage 4 (deterministic label fallback): recompute deterministic cluster labels for clusters where the LLM labeller was weak or unavailable. Display aid only — does not change Stage 3 membership or Stage 4 family classification."
              purpose={
                <p>
                  Names embedding-built clusters so the dashboard is easier to
                  read. Walks every cluster where{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">label IS NULL</code>,{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">
                    label_confidence &lt; 0.6
                  </code>
                  , or{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">
                    label_model = &apos;fallback:title&apos;
                  </code>{" "}
                  and recomputes a deterministic label via the
                  Topic+ErrorCode → Topic → ErrorCode → Title ladder shared
                  with the live producer.
                </p>
              }
              pipelineFit={
                <div className="space-y-2">
                  <p>
                    <strong>Stage 4 — Deterministic label fallback.</strong>{" "}
                    The "with fallback" piece of Stage 4: when the LLM
                    cluster-labeller is weak or unavailable, this recomputes
                    a deterministic label from cluster members and
                    representative observations. Does not change cluster
                    membership (Stage 3), does not split/merge clusters,
                    and does not override family classification (the other
                    Stage 4 sub-product). Aggregation-layer cleanup over
                    the{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">clusters</code>{" "}
                    table (§5.3). Calls the same{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">
                      composeDeterministicLabel
                    </code>{" "}
                    helper used at cluster creation, so the corpus and the
                    live producer cannot drift. The tab keeps the legacy
                    name "Layer A Labels" for deep-link compatibility.
                  </p>
                  <p>
                    <strong>Trigger model:</strong> labels are normally
                    written inline by{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">labelSemanticCluster</code>{" "}
                    during semantic clustering
                    (<code className="rounded bg-muted px-1 py-0.5 text-xs">lib/storage/semantic-clusters.ts</code>).
                    This admin tool
                    (<code className="rounded bg-muted px-1 py-0.5 text-xs">runClusterLabelBackfill</code>{" "}
                    in{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">lib/storage/run-cluster-label-backfill.ts</code>)
                    is the only path that recomputes labels for clusters that
                    landed with a weak or fallback label — there is no
                    scheduled cron equivalent.
                  </p>
                </div>
              }
              whenToRun={
                <ul className="list-disc space-y-1 pl-5">
                  <li>
                    After a clustering rebuild that produced fallback titles
                    instead of topic/error labels.
                  </li>
                  <li>
                    After improving the deterministic label composer and
                    you want existing weak labels relabelled.
                  </li>
                  <li>
                    To clean up legacy{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">
                      fallback:title
                    </code>{" "}
                    rows visible on the dashboard.
                  </li>
                </ul>
              }
              impact={
                <ul className="list-disc space-y-1 pl-5">
                  <li>
                    Updates{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">clusters.label</code>,{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">label_model</code>, and{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">label_confidence</code>{" "}
                    for matching rows.
                  </li>
                  <li>
                    <strong>Confident LLM labels are never touched</strong> —
                    only sub-0.6-confidence rows are eligible.
                  </li>
                  <li>
                    Idempotent — re-running only revisits rows still under
                    the threshold.
                  </li>
                  <li>
                    A label can be too generic or misleading. Use Family
                    Classification and cluster topic metadata to judge
                    whether the family is coherent — the label alone is just
                    a display aid.
                  </li>
                </ul>
              }
              howToRun={
                <ol className="list-decimal space-y-1 pl-5">
                  <li>
                    Click <strong>Dry run</strong> to see how many clusters
                    would change and which{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">
                      label_model
                    </code>{" "}
                    rows are eligible.
                  </li>
                  <li>
                    Click <strong>Apply</strong> to write the new labels.
                  </li>
                  <li>
                    <strong>Refresh</strong> the stats panel afterwards to
                    confirm the by-model distribution moved.
                  </li>
                </ol>
              }
            />
            <ClusterLabelBackfillPanel secret={secret} />
          </TabsContent>
          <TabsContent value="family-classification" className="space-y-4">
            <WhatToKnowCard
              title="Family Classification"
              summary="Stage 4 sub-product: cluster-level family naming and interpretation with deterministic fallback. Heuristics decide family_kind and review safety; the LLM enriches title/summary but cannot override the heuristic."
              purpose={
                <p>
                  Family Classification answers: what does this semantic
                  family represent, how coherent is it, and does it need
                  human review? Generates a per-cluster classification
                  record that is heuristic-first (always deterministic)
                  with optional LLM refinement for title/summary plus a
                  disagreement signal. The "with fallback" property of
                  Stage 4 is enforced here: when the LLM is weak,
                  unavailable, or disagrees with the heuristic, the
                  heuristic verdict survives. See{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">
                    docs/CLUSTERING_DESIGN.md
                  </code>{" "}
                  §5.1.
                </p>
              }
              pipelineFit={
                <div className="space-y-2">
                  <p>
                    <strong>Stage 4 — Family naming + interpretation with
                    fallback.</strong> Cluster-level sub-product of
                    Stage 4 (sibling to per-observation classification in
                    Layer C Backfill, and to deterministic label fallback
                    in Layer A Labels). Reads Stage 3 cluster membership
                    and Stage 1 Topic distribution to interpret each
                    cluster; does not touch Stage 2 embeddings or Stage 3
                    membership. Append-only into{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">
                      family_classifications
                    </code>
                    .
                  </p>
                  <ul className="list-disc space-y-1 pl-5">
                    <li>
                      <strong>Consumes:</strong> Stage 3 cluster
                      membership,{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">
                        mv_cluster_topic_metadata
                      </code>
                      , Stage 1 Topic distribution, common matched
                      phrases, representative observations
                      (canonical-first; each carries{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">observation_id</code>,{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">title</code>,{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">body_snippet</code>,
                      and{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">topic_slug</code>),
                      and optional LLM enrichment.
                    </li>
                    <li>
                      <strong>Produces:</strong>{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">family_title</code>,{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">family_summary</code>,{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">family_kind</code>,{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">confidence</code>,{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">needs_human_review</code>,{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">review_reasons</code>,
                      and an evidence snapshot with an{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">llm</code>{" "}
                      block carrying status + provenance + disagreement
                      signal. Stage 5 reviewer feedback on these outputs
                      is what tunes the heuristic and the LLM prompt over
                      time.
                    </li>
                    <li>
                      <strong>Trigger model:</strong> Family Classification
                      is currently admin-driven only — no cron or
                      post-cluster hook runs{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">classifyClusterFamily</code>{" "}
                      automatically. New clusters stay unclassified until
                      an operator runs this panel.
                    </li>
                  </ul>
                </div>
              }
              whenToRun={
                <div className="space-y-2">
                  <ul className="list-disc space-y-1 pl-5">
                    <li>
                      After the first ingest to interpret existing clusters.
                    </li>
                    <li>
                      After a clustering rebuild with{" "}
                      <strong>Re-detach first</strong> ticked. The rebuild
                      moves observations to new cluster_ids; existing
                      family_classifications still point to the old shape
                      and surface as <em>Pointing to dead clusters</em> in
                      the stats. Re-classify on the new cluster_ids to
                      reconcile.
                    </li>
                    <li>
                      Periodically to flag clusters that may have changed
                      composition and need review.
                    </li>
                    <li>
                      <strong>Triage existing classifications first.</strong>{" "}
                      The panel surfaces a <em>Quality dashboard</em> that
                      buckets every current family classification into{" "}
                      <code className="rounded bg-muted px-1 py-0.5">safe_to_trust</code>{" "}
                      /{" "}
                      <code className="rounded bg-muted px-1 py-0.5">needs_review</code>{" "}
                      /{" "}
                      <code className="rounded bg-muted px-1 py-0.5">input_problem</code>{" "}
                      via{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">
                        /api/admin/family-classification/quality
                      </code>{" "}
                      (logic in{" "}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">
                        lib/admin/family-classification-quality.ts
                      </code>
                      ). Clear the <code className="rounded bg-muted px-1 py-0.5">input_problem</code>{" "}
                      bucket by fixing the upstream evidence (Stage 1
                      signals / Stages 2–3 cluster shape) before
                      re-classifying — re-running the classifier
                      over malformed evidence just produces another
                      malformed classification.
                    </li>
                  </ul>
                  <p className="text-xs text-muted-foreground">
                    <strong>Trust contract:</strong> the heuristic is
                    authoritative for{" "}
                    <code className="rounded bg-muted px-1 py-0.5">family_kind</code>{" "}
                    and{" "}
                    <code className="rounded bg-muted px-1 py-0.5">needs_human_review</code>.
                    The LLM enriches{" "}
                    <code className="rounded bg-muted px-1 py-0.5">family_title</code>,{" "}
                    <code className="rounded bg-muted px-1 py-0.5">family_summary</code>,{" "}
                    <code className="rounded bg-muted px-1 py-0.5">primary_failure_mode</code>,{" "}
                    <code className="rounded bg-muted px-1 py-0.5">affected_surface</code>, and{" "}
                    <code className="rounded bg-muted px-1 py-0.5">likely_owner_area</code>.
                    LLM{" "}
                    <code className="rounded bg-muted px-1 py-0.5">suggested_family_kind</code>{" "}
                    is only a disagreement signal — when it differs from the
                    heuristic, the heuristic verdict is preserved and{" "}
                    <code className="rounded bg-muted px-1 py-0.5">llm_disagrees_with_heuristic</code>{" "}
                    is appended to{" "}
                    <code className="rounded bg-muted px-1 py-0.5">review_reasons</code>.
                    The LLM never changes cluster membership or overrides the
                    heuristic.
                  </p>
                </div>
              }
              impact={
                <ul className="list-disc space-y-1 pl-5">
                  <li>
                    Inserts one{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">
                      family_classifications
                    </code>{" "}
                    row per cluster (not a mutation — older classifications are kept for audit).
                  </li>
                  <li>
                    Heuristic rules are always applied (deterministic).
                    LLM title generation is optional and fails gracefully.
                  </li>
                  <li>
                    Idempotent — re-running adds new rows alongside old
                    ones; the{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">
                      family_classification_current
                    </code>{" "}
                    view picks the latest per cluster.
                  </li>
                  <li>
                    <strong>Non-goals:</strong> does not split or merge
                    clusters, does not change Stage 1 Topics, does not update{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">clusters.label</code>,
                    and does not make family classifications ground truth by
                    default — reviewer review remains the authority.
                  </li>
                </ul>
              }
              howToRun={
                <ol className="list-decimal space-y-1 pl-5">
                  <li>
                    Click <strong>Dry run</strong> to see how many clusters
                    would be classified (read-only preview).
                  </li>
                  <li>
                    Paste a single cluster UUID to classify just that one
                    and see the result.
                  </li>
                  <li>
                    Click <strong>Classify batch</strong> to process all
                    unclassified clusters. Provide the admin secret in the
                    header field.
                  </li>
                </ol>
              }
            />
            <FamilyClassificationPanel secret={secret} />
          </TabsContent>
        </Tabs>
      </main>
    </div>
  )
}

function ObservationTracePanel({ secret }: { secret: string }) {
  const searchParams = useSearchParams()
  const [observationId, setObservationId] = useState("")
  const [trace, setTrace] = useState<ObservationTraceResponse | null>(null)
  const [events, setEvents] = useState<ProcessingEventItem[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const fromUrl = searchParams?.get("observation") ?? ""
    if (fromUrl) setObservationId(fromUrl)
  }, [searchParams])

  async function loadTrace() {
    const id = observationId.trim()
    if (!id) {
      setError("Provide an observation ID.")
      return
    }
    setLoading(true)
    setError(null)
    setTrace(null)
    setEvents([])
    try {
      const [traceRes, classifyRes] = await Promise.all([
        fetch(`/api/observations/${id}/trace`, { headers: authHeaders(secret) }),
        fetch(`/api/observations/${id}/classify`, { headers: authHeaders(secret) }),
      ])
      if (!traceRes.ok) {
        setError(await explainAdminFailure(traceRes))
        return
      }
      setTrace((await traceRes.json()) as ObservationTraceResponse)
      if (classifyRes.ok) {
        const body = (await classifyRes.json()) as { trace?: { events?: ProcessingEventItem[] } }
        setEvents(body.trace?.events ?? [])
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load trace")
      logClientError(e, "admin-trace-fetch-failed")
    } finally {
      setLoading(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Unified observation trace</CardTitle>
        <CardDescription>
          Capture → fingerprint → embedding → cluster membership → classification chain → review lineage, with an append-only processing event stream.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-col gap-2 md:flex-row">
          <Input
            value={observationId}
            onChange={(e) => setObservationId(e.target.value)}
            placeholder="Observation UUID"
            className="font-mono"
          />
          <Button onClick={loadTrace} disabled={loading}>
            {loading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Load trace
          </Button>
        </div>
        {error ? (
          <Alert variant="destructive">
            <AlertTitle>Trace load failed</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        {trace ? (
          <div className="space-y-3">
            <div className="rounded-md border p-3 text-sm">
              <p className="font-medium">{trace.observation.title}</p>
              <p className="text-xs text-muted-foreground">{trace.observation.observation_id}</p>
              {trace.observation.url ? (
                <a className="text-xs text-primary hover:underline" href={trace.observation.url} target="_blank" rel="noreferrer">
                  Open source URL
                </a>
              ) : null}
            </div>
            <TraceStage
              title="Capture"
              available={trace.availability.capture}
              meta={[
                ["captured_at", trace.stages.capture.captured_at],
                ["published_at", trace.stages.capture.published_at],
                ["source_id", trace.stages.capture.source_id],
              ]}
            />
            <TraceStage
              title="Fingerprint"
              available={trace.availability.fingerprint}
              meta={[
                ["algorithm_version", trace.stages.fingerprint.algorithm_version],
                ["latest_computed_at", trace.stages.fingerprint.latest_computed_at],
                ["versions", String(trace.stages.fingerprint.total_versions)],
              ]}
            />
            <TraceStage
              title="Embedding"
              available={trace.availability.embedding}
              meta={[
                ["algorithm_version", trace.stages.embedding.algorithm_version],
                ["model", trace.stages.embedding.model],
                ["dimensions", trace.stages.embedding.dimensions === null ? null : String(trace.stages.embedding.dimensions)],
                ["latest_computed_at", trace.stages.embedding.latest_computed_at],
              ]}
            />
            <TraceStage
              title="Topic (regex_topic)"
              available={trace.availability.category}
              meta={[
                ["algorithm_version", trace.stages.category.algorithm_version],
                ["winner_slug", trace.stages.category.winner_slug],
                ["confidence", trace.stages.category.confidence === null ? null : trace.stages.category.confidence.toFixed(2)],
                ["latest_computed_at", trace.stages.category.latest_computed_at],
                ["versions", String(trace.stages.category.total_versions)],
              ]}
            >
              {trace.stages.category.evidence ? (
                <pre className="overflow-x-auto rounded bg-muted p-2 text-[10px]">
                  {JSON.stringify(trace.stages.category.evidence, null, 2)}
                </pre>
              ) : null}
            </TraceStage>
            <TraceStage
              title="Cluster membership"
              available={trace.availability.clustering}
              meta={[
                ["active_cluster_id", trace.stages.clustering.active_cluster_id],
                ["active_cluster_key", trace.stages.clustering.active_cluster_key],
                ["active_cluster_size", trace.stages.clustering.active_cluster_size === null ? null : String(trace.stages.clustering.active_cluster_size)],
                ["memberships", String(trace.stages.clustering.memberships.length)],
              ]}
            />
            <TraceStage
              title="Classification chain"
              available={trace.availability.classification}
              meta={[
                ["latest_model", trace.stages.classification.latest_model_used],
                ["latest_algorithm", trace.stages.classification.latest_algorithm_version],
                ["latest_created_at", trace.stages.classification.latest_created_at],
                ["versions", String(trace.stages.classification.total_versions)],
              ]}
            >
              {trace.stages.classification.lineage.length > 0 ? (
                <div className="space-y-2">
                  {trace.stages.classification.lineage.map((node, idx) => (
                    <div key={String(node.id)} className="rounded border bg-muted/40 p-2 text-xs">
                      <p className="font-mono">{String(node.id)}</p>
                      <p>{String(node.category ?? "unknown")} · {String(node.severity ?? "unknown")} · {String(node.status ?? "unknown")}</p>
                      <p className="text-muted-foreground">prior: {String(node.prior_classification_id ?? "none")} {idx === 0 ? "(head)" : ""}</p>
                    </div>
                  ))}
                </div>
              ) : null}
            </TraceStage>
            <TraceStage
              title="Review lineage"
              available={trace.availability.review}
              meta={[
                ["total_reviews", String(trace.stages.review.total_reviews)],
                ["latest_reviewed_at", trace.stages.review.latest_reviewed_at],
                ["generated_at", trace.generated_at],
              ]}
            />
            <div className="rounded-md border p-3">
              <div className="mb-2 flex items-center justify-between">
                <p className="text-sm font-medium">Processing event stream</p>
                <Badge variant="outline">append-only</Badge>
              </div>
              {events.length === 0 ? (
                <p className="text-xs text-muted-foreground">No processing events recorded.</p>
              ) : (
                <div className="space-y-2">
                  {events.map((event) => (
                    <div key={event.id} className="rounded border p-2 text-xs">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="outline">{event.stage}</Badge>
                        <Badge>{event.status}</Badge>
                        {event.algorithm_version_model ? (
                          <span className="font-mono text-muted-foreground">{event.algorithm_version_model}</span>
                        ) : null}
                        <span className="text-muted-foreground">{new Date(event.created_at).toISOString()}</span>
                      </div>
                      {event.detail_json && Object.keys(event.detail_json).length > 0 ? (
                        <pre className="mt-1 overflow-x-auto rounded bg-muted p-1 text-[10px]">
                          {JSON.stringify(event.detail_json, null, 2)}
                        </pre>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}

// Small presentational helper used by ClassifyBackfillPanel. Either a
// numeric `value` (formatted with toLocaleString and showing "—" for
// undefined) or a pre-formatted `valueText` string (for the "configured
// / missing" OpenAI tile). `hint` renders small muted text below.
function StatTile({
  label,
  value,
  valueText,
  hint,
}: {
  label: string
  value?: number | null | undefined
  valueText?: string
  hint?: string
}) {
  const display =
    valueText !== undefined
      ? valueText
      : typeof value === "number"
        ? value.toLocaleString()
        : "—"
  return (
    <div className="rounded-md border p-3">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-xl font-semibold tabular-nums">{display}</div>
      {hint ? (
        <div className="mt-1 text-[11px] leading-snug text-muted-foreground">
          {hint}
        </div>
      ) : null}
    </div>
  )
}

function TraceStage({
  title,
  available,
  meta,
  children,
}: {
  title: string
  available: boolean
  meta: Array<[string, string | null]>
  children?: ReactNode
}) {
  return (
    <div className="rounded-md border p-3">
      <div className="mb-2 flex items-center justify-between">
        <p className="text-sm font-medium">{title}</p>
        <Badge variant={available ? "secondary" : "outline"}>{available ? "available" : "missing"}</Badge>
      </div>
      <div className="grid gap-1 text-xs text-muted-foreground md:grid-cols-2">
        {meta.map(([k, v]) => (
          <p key={k}>
            <span className="font-mono text-foreground">{k}</span>: {v ?? "—"}
          </p>
        ))}
      </div>
      {children ? <div className="mt-2">{children}</div> : null}
    </div>
  )
}

// authHeaders / explainAdminFailure / makeAdminHttpError /
// shouldLogAdminClientError moved to components/admin/admin-fetch.ts so
// extracted panels share one copy.

// ============================================================================
// Backfill panel
// ============================================================================

function BackfillPanel({ secret }: { secret: string }) {
  const [stats, setStats] = useState<BackfillStats | null>(null)
  const [statsError, setStatsError] = useState<string | null>(null)
  const [statsLoading, setStatsLoading] = useState(false)

  const [running, setRunning] = useState<null | "dryRun" | "apply">(null)
  const [processed, setProcessed] = useState(0)
  const [writes, setWrites] = useState<WriteCounts>({
    sentiment: 0,
    category: 0,
    impact: 0,
    competitor_mention: 0,
  })
  const [samples, setSamples] = useState<SampleDiff[]>([])
  const [runError, setRunError] = useState<string | null>(null)
  const [refreshedMvs, setRefreshedMvs] = useState(false)
  const abortRef = useRef<AbortController | null>(null)

  const loadStats = async () => {
    setStatsLoading(true)
    setStatsError(null)
    try {
      const res = await fetch("/api/admin/backfill-derivations", {
        headers: authHeaders(secret),
      })
      if (!res.ok) throw makeAdminHttpError(res.status, await explainAdminFailure(res))
      const data = (await res.json()) as BackfillStats
      setStats(data)
    } catch (e) {
      setStatsError(e instanceof Error ? e.message : String(e))
      if (shouldLogAdminClientError(e)) {
        logClientError(e, "admin-backfill-stats-failed")
      }
    } finally {
      setStatsLoading(false)
    }
  }

  useEffect(() => {
    loadStats()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [secret])

  const run = async (dryRun: boolean) => {
    if (running) return
    setRunning(dryRun ? "dryRun" : "apply")
    setProcessed(0)
    setWrites({ sentiment: 0, category: 0, impact: 0, competitor_mention: 0 })
    setSamples([])
    setRunError(null)
    setRefreshedMvs(false)

    const abort = new AbortController()
    abortRef.current = abort
    let cursor: string | null = null
    let seenSamples = false

    try {
      while (!abort.signal.aborted) {
        const res = await fetch("/api/admin/backfill-derivations", {
          method: "POST",
          signal: abort.signal,
          headers: authHeaders(secret),
          body: JSON.stringify({ cursor, limit: CHUNK_SIZE, dryRun }),
        })
        if (!res.ok) {
          throw makeAdminHttpError(res.status, await explainAdminFailure(res))
        }
        const data = await res.json()
        setProcessed((p) => p + (data.processed as number))
        setWrites((w) => ({
          sentiment: w.sentiment + (data.writes?.sentiment ?? 0),
          category: w.category + (data.writes?.category ?? 0),
          impact: w.impact + (data.writes?.impact ?? 0),
          competitor_mention:
            w.competitor_mention + (data.writes?.competitor_mention ?? 0),
        }))
        if (!seenSamples && Array.isArray(data.sampleDiffs) && data.sampleDiffs.length) {
          setSamples(data.sampleDiffs)
          seenSamples = true
        }
        if (data.refreshedMvs) setRefreshedMvs(true)
        cursor = data.nextCursor ?? null
        if (data.done) break
      }
    } catch (e) {
      if ((e as { name?: string }).name !== "AbortError") {
        setRunError(e instanceof Error ? e.message : String(e))
        if (shouldLogAdminClientError(e)) {
          logClientError(e, "admin-backfill-run-failed", { dryRun })
        }
      }
    } finally {
      abortRef.current = null
      setRunning(null)
      await loadStats()
    }
  }

  const abort = () => abortRef.current?.abort()

  const pct =
    stats && stats.totalObservations > 0
      ? Math.min(100, (processed / stats.totalObservations) * 100)
      : 0

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-4">
          <div>
            <CardTitle>Backfill derivations (Option C)</CardTitle>
            <CardDescription>
              Walks every observation and writes sentiment / category /
              impact / competitor-mention rows under the current registry
              versions (shown below) alongside existing rows. Append-only
              and idempotent — safe to re-run.
            </CardDescription>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={loadStats}
            disabled={statsLoading || running !== null}
          >
            <RefreshCw
              className={`mr-2 h-4 w-4 ${statsLoading ? "animate-spin" : ""}`}
            />
            Refresh
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {statsError && (
          <Alert variant="destructive">
            <AlertTitle>Failed to load stats</AlertTitle>
            <AlertDescription>{statsError}</AlertDescription>
          </Alert>
        )}

        <div className="flex flex-wrap items-center gap-4">
          <div>
            <div className="text-xs text-muted-foreground">
              Total observations
            </div>
            <div className="text-2xl font-semibold tabular-nums">
              {stats ? stats.totalObservations.toLocaleString() : "—"}
            </div>
          </div>
          {stats && (
            <div className="flex flex-wrap gap-2">
              {(
                [
                  "sentiment",
                  "category",
                  "impact",
                  "competitor_mention",
                  "classification",
                ] as const
              ).map((k) => (
                <Badge key={k} variant="secondary" className="font-mono">
                  {k}: {stats.versions[k]}
                </Badge>
              ))}
            </div>
          )}
        </div>

        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            onClick={() => run(true)}
            disabled={running !== null}
          >
            {running === "dryRun" ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <TestTube2 className="mr-2 h-4 w-4" />
            )}
            Dry run
          </Button>
          <Button
            onClick={() => run(false)}
            disabled={running !== null}
          >
            {running === "apply" ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <Play className="mr-2 h-4 w-4" />
            )}
            Apply
          </Button>
          {running && (
            <Button variant="destructive" onClick={abort}>
              <Square className="mr-2 h-4 w-4" />
              Abort
            </Button>
          )}
        </div>

        {(running || processed > 0) && (
          <div className="space-y-3">
            <div>
              <div className="mb-1 flex items-center justify-between text-xs text-muted-foreground">
                <span>
                  {processed.toLocaleString()} /{" "}
                  {stats?.totalObservations.toLocaleString() ?? "?"} observations
                </span>
                <span className="tabular-nums">{pct.toFixed(1)}%</span>
              </div>
              <Progress value={pct} />
            </div>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {(
                [
                  ["sentiment", writes.sentiment],
                  ["category", writes.category],
                  ["impact", writes.impact],
                  ["competitor_mention", writes.competitor_mention],
                ] as Array<[Kind, number]>
              ).map(([k, v]) => (
                <div key={k} className="rounded-md border p-3">
                  <div className="text-xs text-muted-foreground">{k}</div>
                  <div className="font-mono text-lg tabular-nums">
                    {v.toLocaleString()}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {runError && (
          <Alert variant="destructive">
            <AlertTitle>Run failed</AlertTitle>
            <AlertDescription>{runError}</AlertDescription>
          </Alert>
        )}

        {refreshedMvs && running === null && (
          <Alert>
            <AlertTitle>Dashboard refreshed</AlertTitle>
            <AlertDescription>
              mv_observation_current and mv_trend_daily have been rebuilt.
              The dashboard now reads the current-version derivations.
            </AlertDescription>
          </Alert>
        )}

        {samples.length > 0 && (
          <Collapsible>
            <CollapsibleTrigger asChild>
              <Button variant="ghost" size="sm">
                Sample diffs ({samples.length})
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="mt-2">
              <div className="overflow-x-auto rounded-md border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Title</TableHead>
                      <TableHead>Sentiment</TableHead>
                      <TableHead>Category</TableHead>
                      <TableHead className="text-right">Impact</TableHead>
                      <TableHead>Competitors</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {samples.map((s) => (
                      <TableRow key={s.observation_id}>
                        <TableCell className="max-w-[320px] truncate" title={s.title}>
                          {s.title}
                        </TableCell>
                        <TableCell>
                          <Badge
                            variant={
                              s.computed.sentiment.label === "negative"
                                ? "destructive"
                                : s.computed.sentiment.label === "positive"
                                  ? "default"
                                  : "secondary"
                            }
                          >
                            {s.computed.sentiment.label}{" "}
                            {s.computed.sentiment.score.toFixed(2)}
                          </Badge>
                        </TableCell>
                        <TableCell className="font-mono text-xs">
                          {s.computed.category_slug ?? "—"}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {s.computed.impact}
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {s.computed.competitors.length === 0
                            ? "—"
                            : s.computed.competitors.join(", ")}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </CollapsibleContent>
          </Collapsible>
        )}
      </CardContent>
    </Card>
  )
}

// ============================================================================
// Clustering panel
// ============================================================================

// Cluster rebuild modes. "semantic" is what the system architecturally
// wants (embedding-based grouping via lib/storage/semantic-clusters.ts)
// and is the default everywhere except the legacy default-when-omitted
// behaviour of the route (kept for backwards compatibility). "title-hash"
// is the deterministic fallback path — only useful when the embedding
// pipeline is degraded or for tightly-controlled re-key scenarios.
type ClusterRebuildMode = "semantic" | "title-hash"

function ClusteringPanel({ secret }: { secret: string }) {
  const [stats, setStats] = useState<ClusterStats | null>(null)
  const [statsError, setStatsError] = useState<string | null>(null)
  const [statsLoading, setStatsLoading] = useState(false)

  const [mode, setMode] = useState<ClusterRebuildMode>("semantic")
  const [redetach, setRedetach] = useState(false)
  // Tunable knobs for semantic mode. Defaults match the server's
  // current production values (lib/storage/semantic-clusters.ts).
  // Exposed in the UI so operators can experiment with looser/tighter
  // thresholds without redeploying — the underlying JS cosine pass is
  // O(n²) but cheap at 487 obs (<1s).
  const [similarityThreshold, setSimilarityThreshold] = useState(0.86)
  const [minClusterSize, setMinClusterSize] = useState(2)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [running, setRunning] = useState(false)
  const [processed, setProcessed] = useState(0)
  const [attached, setAttached] = useState(0)
  const [detached, setDetached] = useState(0)
  const [sampleKeys, setSampleKeys] = useState<SampleKey[]>([])
  const [batchRows, setBatchRows] = useState<ClusterBatchRow[]>([])
  const [selectedBatchId, setSelectedBatchId] = useState<number | null>(null)
  const [runError, setRunError] = useState<string | null>(null)
  const [refreshedMvs, setRefreshedMvs] = useState(false)
  const abortRef = useRef<AbortController | null>(null)

  const loadStats = async () => {
    setStatsLoading(true)
    setStatsError(null)
    try {
      const res = await fetch("/api/admin/cluster", {
        headers: authHeaders(secret),
      })
      if (!res.ok) throw makeAdminHttpError(res.status, await explainAdminFailure(res))
      const data = (await res.json()) as ClusterStats
      setStats(data)
    } catch (e) {
      setStatsError(e instanceof Error ? e.message : String(e))
      if (shouldLogAdminClientError(e)) {
        logClientError(e, "admin-cluster-stats-failed")
      }
    } finally {
      setStatsLoading(false)
    }
  }

  useEffect(() => {
    loadStats()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [secret])

  const handleRebuildClick = () => {
    if (running) return
    if (redetach) {
      setConfirmOpen(true)
      return
    }
    void runRebuild()
  }

  const runRebuild = async () => {
    setConfirmOpen(false)
    setRunning(true)
    setProcessed(0)
    setAttached(0)
    setDetached(0)
    setSampleKeys([])
    setBatchRows([])
    setSelectedBatchId(null)
    setRunError(null)
    setRefreshedMvs(false)

    const abort = new AbortController()
    abortRef.current = abort
    let cursor: string | null = null
    let seenSamples = false
    let batchIdCounter = 1
    const rebuildStartedAt = Date.now()
    let totalProcessed = 0
    let totalSemanticAttached = 0
    let totalFallbackAttached = 0
    logClientEvent("admin-cluster-rebuild-started", {
      mode,
      redetach,
      similarityThreshold: mode === "semantic" ? similarityThreshold : undefined,
      minClusterSize: mode === "semantic" ? minClusterSize : undefined,
    })

    try {
      while (!abort.signal.aborted) {
        const batchId = batchIdCounter++
        setBatchRows((rows) => [
          ...rows,
          {
            id: batchId,
            cursor,
            status: "running",
            processed: 0,
            attached: 0,
            detached: 0,
            error: null,
            sampleKeys: [],
          },
        ])
        if (selectedBatchId == null) setSelectedBatchId(batchId)

        const res = await fetch("/api/admin/cluster", {
          method: "POST",
          signal: abort.signal,
          headers: authHeaders(secret),
          body: JSON.stringify({
            action: "rebuild",
            cursor,
            limit: CHUNK_SIZE,
            redetach,
            mode,
            // Only meaningful in semantic mode; the server ignores them
            // when mode === "title-hash". Always sent so the audit log
            // shows the operator's intent regardless of mode.
            similarityThreshold: mode === "semantic" ? similarityThreshold : undefined,
            minClusterSize: mode === "semantic" ? minClusterSize : undefined,
          }),
        })
        if (!res.ok) {
          const message = await explainAdminFailure(res)
          setBatchRows((rows) =>
            rows.map((row) =>
              row.id === batchId ? { ...row, status: "failed", error: message } : row,
            ),
          )
          const error = makeAdminHttpError(res.status, message)
          if (shouldLogAdminClientError(error)) {
            logClientError(error, "admin-cluster-batch-failed", {
              batchId,
              cursor,
              redetach,
              mode,
              status: res.status,
            })
          }
          throw error
        }
        const data = (await res.json()) as ClusterBatchResult
        const batchProcessed = Number(data.processed ?? 0)
        const batchAttached = Number(data.attached ?? 0)
        const batchDetached = typeof data.detached === "number" ? data.detached : 0

        setBatchRows((rows) =>
          rows.map((row) =>
            row.id === batchId
              ? {
                  ...row,
                  status: "completed",
                  processed: batchProcessed,
                  attached: batchAttached,
                  detached: batchDetached,
                  sampleKeys: Array.isArray(data.sampleKeys) ? data.sampleKeys : [],
                  embeddingStats: data.embeddingStats ?? null,
                  embeddingSignalCoverage: data.embeddingSignalCoverage ?? null,
                  semanticGroupsFormed: data.semanticGroupsFormed ?? 0,
                  largestGroupSize: data.largestGroupSize ?? 0,
                  similarityHistogram: data.similarityHistogram ?? null,
                }
              : row,
          ),
        )
        logClientEvent("admin-cluster-batch-completed", {
          batchId,
          cursor,
          processed: batchProcessed,
          attached: batchAttached,
          detached: batchDetached,
          embeddingsCached: data.embeddingStats?.cached ?? null,
          embeddingsFetched: data.embeddingStats?.fetched ?? null,
          embeddingsFailed: data.embeddingStats?.failed ?? null,
          fetchLatencyP95Ms: data.embeddingStats?.fetchLatencyP95Ms ?? null,
          semanticGroupsFormed: data.semanticGroupsFormed ?? null,
          largestGroupSize: data.largestGroupSize ?? null,
          // v2 signal coverage: track strong-signal share over time so
          // an operator can spot regressions where v2 silently degrades
          // to v1-equivalent prose-only inputs.
          signalCoverageStrong: data.embeddingSignalCoverage?.withStrongSignal ?? null,
          signalCoverageAny: data.embeddingSignalCoverage?.withAnySignal ?? null,
          signalCoverageTotal: data.embeddingSignalCoverage?.total ?? null,
        })
        totalProcessed += batchProcessed
        totalSemanticAttached += Number(data.semanticAttached ?? 0)
        totalFallbackAttached += Number(data.fallbackAttached ?? 0)

        setProcessed((p) => p + (data.processed as number))
        setAttached((a) => a + (data.attached ?? 0))
        if (typeof data.detached === "number") {
          setDetached((d) => d + data.detached)
        }
        if (!seenSamples && Array.isArray(data.sampleKeys) && data.sampleKeys.length) {
          setSampleKeys(data.sampleKeys)
          seenSamples = true
        }
        if (data.refreshedMvs) setRefreshedMvs(true)
        cursor = data.nextCursor ?? null
        if (data.done) break
      }
    } catch (e) {
      if ((e as { name?: string }).name !== "AbortError") {
        setRunError(e instanceof Error ? e.message : String(e))
        if (shouldLogAdminClientError(e)) {
          logClientError(e, "admin-cluster-rebuild-failed", { redetach, mode })
        }
      } else {
        setBatchRows((rows) => {
          const next = [...rows]
          const idx = next.findIndex((row) => row.status === "running")
          if (idx >= 0) next[idx] = { ...next[idx], status: "aborted", error: "Aborted by user" }
          return next
        })
      }
    } finally {
      abortRef.current = null
      setRunning(false)
      // Final breadcrumb so an operator scanning Vercel logs can confirm
      // the run completed cleanly and see the totals at a glance,
      // independent of whether they were watching the UI in real time.
      logClientEvent("admin-cluster-rebuild-completed", {
        mode,
        redetach,
        durationMs: Date.now() - rebuildStartedAt,
        totalProcessed,
        totalSemanticAttached,
        totalFallbackAttached,
        aborted: abort.signal.aborted,
      })
      await loadStats()
    }
  }

  const abort = () => abortRef.current?.abort()

  const pct =
    stats && stats.observations > 0
      ? Math.min(100, (processed / stats.observations) * 100)
      : 0
  const selectedBatch =
    selectedBatchId != null ? batchRows.find((row) => row.id === selectedBatchId) ?? null : null

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-4">
          <div>
            <CardTitle>Clustering</CardTitle>
            <CardDescription>
              Live stats and on-demand rebuild. Attach-only mode is a no-op
              for already-clustered observations (safe to re-run). Re-detach
              mode is only for when buildClusterKey itself has changed.
            </CardDescription>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={loadStats}
            disabled={statsLoading || running}
          >
            <RefreshCw
              className={`mr-2 h-4 w-4 ${statsLoading ? "animate-spin" : ""}`}
            />
            Refresh
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {statsError && (
          <Alert variant="destructive">
            <AlertTitle>Failed to load stats</AlertTitle>
            <AlertDescription>{statsError}</AlertDescription>
          </Alert>
        )}

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {(
            [
              ["Observations", stats?.observations],
              ["Clusters", stats?.clusters],
              ["Active memberships", stats?.active_memberships],
              ["Orphans", stats?.orphans],
            ] as Array<[string, number | undefined]>
          ).map(([label, value]) => (
            <div key={label} className="rounded-md border p-3">
              <div className="text-xs text-muted-foreground">{label}</div>
              <div className="text-xl font-semibold tabular-nums">
                {value != null ? value.toLocaleString() : "—"}
              </div>
            </div>
          ))}
        </div>

        {/* Render the card whenever stats has loaded; the body handles the
            three states (have data | null = upstream query failed |
            undefined = older API version without the field) explicitly so
            an operator sees a placeholder rather than wondering whether the
            section silently disappeared. */}
        {stats && "cluster_path_distribution" in stats && (
          <div className="rounded-md border bg-muted/10 p-3">
            <div className="mb-2 flex items-baseline justify-between">
              <div className="text-xs font-semibold uppercase text-muted-foreground">
                Active cluster_key distribution
              </div>
              {stats.active_clusters != null ? (
                <div className="text-[11px] text-muted-foreground tabular-nums">
                  {stats.active_clusters.toLocaleString()} active{" "}
                  {stats.active_clusters === 1 ? "cluster" : "clusters"}
                </div>
              ) : (
                <div className="text-[11px] text-muted-foreground">—</div>
              )}
            </div>
            {stats.cluster_path_distribution === null && (
              <div className="text-xs text-muted-foreground">
                Distribution query failed — see{" "}
                <code className="rounded bg-muted px-1 py-0.5 text-[10px]">prefix_distribution_query_failed</code>{" "}
                in server logs.
              </div>
            )}
            {stats.cluster_path_distribution && (() => {
              const dist = stats.cluster_path_distribution
              const total = dist.semantic + dist.title + dist.other
              const pct = (n: number) =>
                total > 0 ? `${((n / total) * 100).toFixed(1)}%` : "—"
              return (
                <>
                  <div className="grid grid-cols-3 gap-3 text-sm">
                    <div>
                      <div className="text-xs text-muted-foreground">semantic:</div>
                      <div className="font-mono tabular-nums">
                        {dist.semantic.toLocaleString()}{" "}
                        <span className="text-muted-foreground">({pct(dist.semantic)})</span>
                      </div>
                    </div>
                    <div>
                      <div className="text-xs text-muted-foreground">title:</div>
                      <div className="font-mono tabular-nums">
                        {dist.title.toLocaleString()}{" "}
                        <span className="text-muted-foreground">({pct(dist.title)})</span>
                      </div>
                    </div>
                    <div>
                      <div className="text-xs text-muted-foreground">other</div>
                      <div className="font-mono tabular-nums">
                        {dist.other.toLocaleString()}{" "}
                        <span className="text-muted-foreground">({pct(dist.other)})</span>
                      </div>
                    </div>
                  </div>
                  <p className="mt-2 text-[11px] leading-tight text-muted-foreground">
                    Embedding-based clusters use{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-[10px]">semantic:</code>{" "}
                    keys; title-hash fallback uses{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-[10px]">title:</code>.
                    A high <code className="rounded bg-muted px-1 py-0.5 text-[10px]">title:</code>{" "}
                    share means the embedding pipeline didn't merge much — try lowering
                    the similarity threshold and re-detaching.
                  </p>
                </>
              )
            })()}
          </div>
        )}

        {/* Cluster quality lens — separate from prefix distribution
            because they answer different questions. Prefix asks
            "did embedding-based clustering happen at all?"; quality
            asks "when it did happen, were the resulting clusters
            actually about the same kind of bug?". A high semantic:%
            with a low avg_dominant_error_share is a red flag —
            clusters formed, but they're grouping unrelated issues. */}
        {stats && "cluster_quality" in stats && (
          <div className="rounded-md border bg-muted/10 p-3">
            <div className="mb-2 text-xs font-semibold uppercase text-muted-foreground">
              Cluster quality (multi-member clusters)
            </div>
            {stats.cluster_quality === null && (
              <div className="text-xs text-muted-foreground">
                Quality query failed — see{" "}
                <code className="rounded bg-muted px-1 py-0.5 text-[10px]">cluster_quality_query_failed</code>{" "}
                in server logs.
              </div>
            )}
            {stats.cluster_quality && stats.cluster_quality.multi_member_clusters === 0 && (
              <div className="text-xs text-muted-foreground">
                No multi-member clusters yet — every cluster has size 1, so
                there's nothing to score for coherence. Lower the similarity
                threshold or fix upstream embedding strategy and re-run.
              </div>
            )}
            {stats.cluster_quality && stats.cluster_quality.multi_member_clusters > 0 && (
              <>
                <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
                  <div>
                    <div className="text-xs text-muted-foreground">Multi-member clusters</div>
                    <div className="font-mono tabular-nums">
                      {stats.cluster_quality.multi_member_clusters.toLocaleString()}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-muted-foreground">Avg dominant error share</div>
                    <div className="font-mono tabular-nums">
                      {(stats.cluster_quality.avg_dominant_error_share * 100).toFixed(1)}%
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-muted-foreground">Perfect coherence (≥99%)</div>
                    <div className="font-mono tabular-nums">
                      {stats.cluster_quality.clusters_with_perfect_error_share.toLocaleString()}{" "}
                      <span className="text-muted-foreground">
                        of {stats.cluster_quality.multi_member_clusters.toLocaleString()}
                      </span>
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-muted-foreground">Low coherence (&lt;50%)</div>
                    <div className="font-mono tabular-nums">
                      {stats.cluster_quality.clusters_with_low_error_share.toLocaleString()}{" "}
                      <span className="text-muted-foreground">
                        of {stats.cluster_quality.multi_member_clusters.toLocaleString()}
                      </span>
                    </div>
                  </div>
                </div>
                <p className="mt-2 text-[11px] leading-tight text-muted-foreground">
                  Dominant share = (most common error_code count) / (cluster size).
                  Caveat: clusters where many members lack an{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-[10px]">error_code</code>{" "}
                  fingerprint score low even when the fingerprinted members agree
                  — share is over cluster_size, not over members-with-codes.
                  A high <code className="rounded bg-muted px-1 py-0.5 text-[10px]">semantic:</code>{" "}
                  share above with low error coherence here means the embedding
                  is grouping by surface prose rather than by issue type.
                </p>
              </>
            )}
          </div>
        )}

        {stats && stats.top_clusters.length > 0 && (
          <Collapsible>
            <CollapsibleTrigger asChild>
              <Button variant="ghost" size="sm">
                Top {stats.top_clusters.length} clusters by frequency
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="mt-2">
              <div className="overflow-x-auto rounded-md border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Cluster key</TableHead>
                      <TableHead>Canonical title</TableHead>
                      <TableHead className="text-right">Frequency</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {stats.top_clusters.map((c) => (
                      <TableRow key={c.cluster_id}>
                        <TableCell className="font-mono text-xs">
                          {c.cluster_key}
                        </TableCell>
                        <TableCell
                          className="max-w-[420px] truncate"
                          title={c.canonical_title}
                        >
                          {c.canonical_title}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {c.frequency_count}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </CollapsibleContent>
          </Collapsible>
        )}

        <div className="rounded-md border bg-muted/20 p-3">
          <div className="text-xs font-semibold uppercase text-muted-foreground">
            Rebuild mode
          </div>
          <RadioGroup
            value={mode}
            onValueChange={(value: string) => setMode(value as ClusterRebuildMode)}
            className="mt-2 gap-2"
            disabled={running}
          >
            <label
              htmlFor="mode-semantic"
              className="flex cursor-pointer items-start gap-3 rounded-md border bg-background/50 p-2 hover:bg-background"
            >
              <RadioGroupItem
                value="semantic"
                id="mode-semantic"
                disabled={running}
                className="mt-0.5"
              />
              <div className="space-y-0.5">
                <div className="text-sm font-medium">
                  Semantic (embedding-based){" "}
                  <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-primary">
                    recommended
                  </span>
                </div>
                <p className="text-xs text-muted-foreground">
                  Groups observations whose OpenAI embeddings are within
                  cosine 0.86, min cluster size 2. Produces{" "}
                  <code className="rounded bg-muted px-1 py-0.5 text-[11px]">
                    semantic:&lt;hash&gt;
                  </code>{" "}
                  cluster keys. This is the architectural default for
                  Stage 3 clustering.
                </p>
              </div>
            </label>
            <label
              htmlFor="mode-title-hash"
              className="flex cursor-pointer items-start gap-3 rounded-md border bg-background/50 p-2 hover:bg-background"
            >
              <RadioGroupItem
                value="title-hash"
                id="mode-title-hash"
                disabled={running}
                className="mt-0.5"
              />
              <div className="space-y-0.5">
                <div className="text-sm font-medium">Title-hash (fallback only)</div>
                <p className="text-xs text-muted-foreground">
                  Deterministic key from the normalized title. No
                  embedding API calls. Use only when the embedding
                  pipeline is degraded or for tightly-controlled re-key
                  scenarios — most clusters end up as singletons.
                </p>
              </div>
            </label>
          </RadioGroup>

          {mode === "semantic" && (
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label
                  htmlFor="similarity-threshold"
                  className="block text-xs font-medium text-muted-foreground"
                >
                  Similarity threshold (cosine)
                </label>
                <input
                  id="similarity-threshold"
                  type="number"
                  inputMode="decimal"
                  min={0.5}
                  max={0.99}
                  step={0.01}
                  value={similarityThreshold}
                  onChange={(e) => {
                    const next = Number(e.target.value)
                    if (Number.isFinite(next)) {
                      // Clamp on commit to keep the input usable while typing.
                      setSimilarityThreshold(Math.min(0.99, Math.max(0.5, next)))
                    }
                  }}
                  disabled={running}
                  className="block w-full rounded-md border bg-background px-2 py-1.5 text-sm tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                />
                <p className="text-[11px] leading-tight text-muted-foreground">
                  Default 0.86. Lower (e.g. 0.80) merges more aggressively;
                  higher (0.90+) merges only near-duplicates. Tune against
                  the per-batch similarity histogram below.
                </p>
                <p className="text-[11px] leading-tight text-amber-700/90 dark:text-amber-400/90">
                  Threshold tuning only changes the cutoff in the
                  current embedding space. Cluster quality also depends
                  on the embedding input (see "v2 signal coverage" per
                  batch) and on upstream signals (error_code, family_kind).
                  If most observations have low signal coverage, lower
                  threshold = more false-positive merges, not better quality.
                </p>
              </div>
              <div className="space-y-1">
                <label
                  htmlFor="min-cluster-size"
                  className="block text-xs font-medium text-muted-foreground"
                >
                  Min cluster size
                </label>
                <input
                  id="min-cluster-size"
                  type="number"
                  inputMode="numeric"
                  min={2}
                  max={10}
                  step={1}
                  value={minClusterSize}
                  onChange={(e) => {
                    const next = Number(e.target.value)
                    if (Number.isFinite(next)) {
                      setMinClusterSize(Math.min(10, Math.max(2, Math.floor(next))))
                    }
                  }}
                  disabled={running}
                  className="block w-full rounded-md border bg-background px-2 py-1.5 text-sm tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                />
                <p className="text-[11px] leading-tight text-muted-foreground">
                  Default 2. Groups smaller than this fall back to title-hash
                  singletons rather than getting a semantic key.
                </p>
              </div>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <Checkbox
              id="redetach"
              checked={redetach}
              onCheckedChange={(c) => setRedetach(c === true)}
              disabled={running}
            />
            <label
              htmlFor="redetach"
              className="cursor-pointer text-sm text-muted-foreground"
            >
              Re-detach first (required when switching cluster mode or
              when buildClusterKey changed)
            </label>
          </div>
          <Button onClick={handleRebuildClick} disabled={running}>
            {running ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <Play className="mr-2 h-4 w-4" />
            )}
            Rebuild clusters
          </Button>
          {running && (
            <Button variant="destructive" onClick={abort}>
              <Square className="mr-2 h-4 w-4" />
              Abort
            </Button>
          )}
        </div>

        <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Re-detach every active membership?</AlertDialogTitle>
              <AlertDialogDescription>
                This clears current cluster membership for every observation
                during the run. Dashboards that read cluster_id or
                frequency_count will show inconsistent state until the rebuild
                completes. Only use when the buildClusterKey function itself
                has changed — attach-only rebuild is safe in all other cases.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                onClick={() => void runRebuild()}
              >
                Re-detach and rebuild
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {(running || processed > 0) && (
          <div className="space-y-3">
            <div>
              <div className="mb-1 flex items-center justify-between text-xs text-muted-foreground">
                <span>
                  {processed.toLocaleString()} /{" "}
                  {stats?.observations.toLocaleString() ?? "?"} observations
                </span>
                <span className="tabular-nums">{pct.toFixed(1)}%</span>
              </div>
              <Progress value={pct} />
            </div>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              <div className="rounded-md border p-3">
                <div className="text-xs text-muted-foreground">Processed</div>
                <div className="font-mono text-lg tabular-nums">
                  {processed.toLocaleString()}
                </div>
              </div>
              <div className="rounded-md border p-3">
                <div className="text-xs text-muted-foreground">Attached</div>
                <div className="font-mono text-lg tabular-nums">
                  {attached.toLocaleString()}
                </div>
              </div>
              {redetach && (
                <div className="rounded-md border p-3">
                  <div className="text-xs text-muted-foreground">Detached</div>
                  <div className="font-mono text-lg tabular-nums">
                    {detached.toLocaleString()}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {runError && (
          <Alert variant="destructive">
            <AlertTitle>Rebuild failed</AlertTitle>
            <AlertDescription>{runError}</AlertDescription>
          </Alert>
        )}

        {refreshedMvs && !running && (
          <Alert>
            <AlertTitle>Dashboard refreshed</AlertTitle>
            <AlertDescription>
              mv_observation_current and mv_trend_daily have been rebuilt.
              Cluster assignments on the dashboard now reflect this rebuild.
            </AlertDescription>
          </Alert>
        )}

        {/* Post-rebuild verification checklist. Surfaces ONLY after a
            rebuild has completed (refreshedMvs flips true on the final
            batch's response). Doesn't auto-evaluate pass/fail — that
            requires before/after snapshots we don't currently store —
            but tells the operator where on this same page to look for
            each signal so the success criteria from PR #186 review are
            answered without leaving the panel. */}
        {refreshedMvs && !running && (
          <div className="rounded-md border bg-muted/10 p-3">
            <div className="mb-2 text-xs font-semibold uppercase text-muted-foreground">
              Post-rebuild verification
            </div>
            <ul className="space-y-1 text-xs leading-relaxed">
<li>
                <span className="text-muted-foreground">1.</span>{" "}
                <span className="font-medium">Embeddings accounted for:</span>{" "}
                In each batch above, <code className="rounded bg-muted px-1 py-0.5 text-[10px]">cached + fetched + failed</code>{" "}
                should equal that batch's <code className="rounded bg-muted px-1 py-0.5 text-[10px]">processed</code>.{" "}
                Persistent non-zero <code className="rounded bg-muted px-1 py-0.5 text-[10px]">failed</code>{" "}
                means OpenAI calls errored — check{" "}
                <code className="rounded bg-muted px-1 py-0.5 text-[10px]">openai_response_non_ok</code>{" "}
                in server logs. After a v1→v2 algo bump the FIRST rebuild
                expects high <code className="rounded bg-muted px-1 py-0.5 text-[10px]">fetched</code>{" "}
                (~{processed.toLocaleString()} new v2 vectors) and near-zero{" "}
                <code className="rounded bg-muted px-1 py-0.5 text-[10px]">cached</code>;
                subsequent rebuilds invert that ratio.
              </li>
              <li>
                <span className="text-muted-foreground">2.</span>{" "}
                <span className="font-medium">Multi-member clusters increased:</span>{" "}
                Compare "Cluster quality" → "Multi-member clusters" against
                your pre-rebuild baseline (note before clicking Rebuild).
                After v2, expect this to rise meaningfully if structured-signal
                coverage is healthy.
              </li>
              <li>
                <span className="text-muted-foreground">3.</span>{" "}
                <span className="font-medium">Singleton rate dropped:</span>{" "}
                "Active cluster_key distribution" semantic vs title share —
                v2 should shift the mix toward semantic. A persistently high{" "}
                <code className="rounded bg-muted px-1 py-0.5 text-[10px]">title:</code>{" "}
                share with low{" "}
                <code className="rounded bg-muted px-1 py-0.5 text-[10px]">semantic:</code>{" "}
                share means clustering is still falling back to title-hash —
                check the latest batch's similarity histogram and signal coverage.
              </li>
              <li>
                <span className="text-muted-foreground">4.</span>{" "}
                <span className="font-medium">Quality didn't collapse:</span>{" "}
                "Avg dominant error share" should not be substantially lower
                than before. If it dropped, threshold may be too loose for
                the current embedding space — clusters formed but mixed
                unrelated reports.
              </li>
              <li>
                <span className="text-muted-foreground">5.</span>{" "}
                <span className="font-medium">Spot-check the largest cluster:</span>{" "}
                Open the Story tab, switch to "Cluster" mode, click the largest
                chip, and read the member titles in the drawer. Confirm they
                describe the same kind of issue — false merges from a too-loose
                threshold are hardest to catch automatically.
              </li>
              <li>
                <span className="text-muted-foreground">6.</span>{" "}
                <span className="font-medium">Re-run family classification:</span>{" "}
                Re-detach creates new cluster_ids. Existing{" "}
                <code className="rounded bg-muted px-1 py-0.5 text-[10px]">family_classification_current</code>{" "}
                rows reference the OLD ids. Run the family-classification drain
                from the Family Classification tab so the dashboard's Family
                mode regains rich titles for the new clusters.
              </li>
            </ul>
          </div>
        )}

        {sampleKeys.length > 0 && (
          <Collapsible>
            <CollapsibleTrigger asChild>
              <Button variant="ghost" size="sm">
                Sample cluster keys ({sampleKeys.length})
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="mt-2">
              <div className="overflow-x-auto rounded-md border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Title</TableHead>
                      <TableHead>Cluster key</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {sampleKeys.map((k) => (
                      <TableRow key={k.id}>
                        <TableCell
                          className="max-w-[520px] truncate"
                          title={k.title}
                        >
                          {k.title}
                        </TableCell>
                        <TableCell className="font-mono text-xs">
                          {k.cluster_key}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </CollapsibleContent>
          </Collapsible>
        )}

        {batchRows.length > 0 && (
          <Collapsible defaultOpen>
            <CollapsibleTrigger asChild>
              <Button variant="ghost" size="sm">
                Cluster batches ({batchRows.length})
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="mt-2 space-y-3">
              <div className="overflow-x-auto rounded-md border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Batch</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Processed</TableHead>
                      <TableHead>Attached</TableHead>
                      {redetach && <TableHead>Detached</TableHead>}
                      <TableHead>Cursor</TableHead>
                      <TableHead className="text-right">Action</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {batchRows.map((row) => (
                      <TableRow key={row.id}>
                        <TableCell className="font-mono text-xs">#{row.id}</TableCell>
                        <TableCell>
                          <Badge variant={row.status === "completed" ? "default" : row.status === "failed" ? "destructive" : "secondary"}>
                            {row.status}
                          </Badge>
                        </TableCell>
                        <TableCell className="tabular-nums">{row.processed.toLocaleString()}</TableCell>
                        <TableCell className="tabular-nums">{row.attached.toLocaleString()}</TableCell>
                        {redetach && <TableCell className="tabular-nums">{row.detached.toLocaleString()}</TableCell>}
                        <TableCell className="max-w-[220px] truncate font-mono text-[11px]" title={row.cursor ?? "start"}>
                          {row.cursor ?? "start"}
                        </TableCell>
                        <TableCell className="text-right">
                          <Button
                            variant={selectedBatchId === row.id ? "default" : "outline"}
                            size="sm"
                            onClick={() => setSelectedBatchId(row.id)}
                          >
                            View
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

              {selectedBatch && (
                <div className="rounded-md border p-3 space-y-3">
                  <div className="flex items-center gap-2 text-sm">
                    <span className="font-medium">Batch #{selectedBatch.id}</span>
                    <Badge variant={selectedBatch.status === "completed" ? "default" : selectedBatch.status === "failed" ? "destructive" : "secondary"}>
                      {selectedBatch.status}
                    </Badge>
                  </div>
                  {selectedBatch.error && (
                    <div className="text-xs text-destructive">{selectedBatch.error}</div>
                  )}

                  {/* Embedding stats — only present for semantic-mode batches.
                      Surfaces cache-hit rate and OpenAI fetch latency so an
                      operator can tell at a glance whether a slow batch was
                      bottlenecked on embeddings or on labeling. */}
                  {selectedBatch.embeddingStats && (
                    <div className="rounded-md bg-muted/30 p-2">
                      <div className="mb-1 text-[11px] font-semibold uppercase text-muted-foreground">
                        Embeddings
                      </div>
                      <div className="grid grid-cols-3 gap-2 text-xs sm:grid-cols-6">
                        <div>
                          <div className="text-muted-foreground">Cached</div>
                          <div className="font-mono tabular-nums">
                            {selectedBatch.embeddingStats.cached.toLocaleString()}
                          </div>
                        </div>
                        <div>
                          <div className="text-muted-foreground">Fetched</div>
                          <div className="font-mono tabular-nums">
                            {selectedBatch.embeddingStats.fetched.toLocaleString()}
                          </div>
                        </div>
                        <div>
                          <div className="text-muted-foreground">Failed</div>
                          <div className="font-mono tabular-nums">
                            {selectedBatch.embeddingStats.failed.toLocaleString()}
                          </div>
                        </div>
                        <div>
                          <div className="text-muted-foreground">p50 ms</div>
                          <div className="font-mono tabular-nums">
                            {selectedBatch.embeddingStats.fetchLatencyP50Ms ?? "—"}
                          </div>
                        </div>
                        <div>
                          <div className="text-muted-foreground">p95 ms</div>
                          <div className="font-mono tabular-nums">
                            {selectedBatch.embeddingStats.fetchLatencyP95Ms ?? "—"}
                          </div>
                        </div>
                        <div>
                          <div className="text-muted-foreground">max ms</div>
                          <div className="font-mono tabular-nums">
                            {selectedBatch.embeddingStats.fetchLatencyMaxMs ?? "—"}
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* v2 signal coverage — present only on semantic-mode
                      batches. Critical post-Option-A diagnostic: low
                      coverage means v2 embeddings degraded to v1-equivalent
                      prose-only inputs and tuning the threshold won't help. */}
                  {selectedBatch.embeddingSignalCoverage && (() => {
                    const cov = selectedBatch.embeddingSignalCoverage
                    const pct = (n: number) =>
                      cov.total > 0 ? `${((n / cov.total) * 100).toFixed(0)}%` : "—"
                    const strongPct = cov.total > 0 ? cov.withStrongSignal / cov.total : 0
                    const strongTone =
                      strongPct >= 0.7
                        ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
                        : strongPct >= 0.4
                          ? "bg-amber-500/15 text-amber-700 dark:text-amber-400"
                          : "bg-destructive/15 text-destructive"
                    return (
                      <div className="rounded-md bg-muted/30 p-2">
                        <div className="mb-1 flex items-baseline justify-between">
                          <div className="text-[11px] font-semibold uppercase text-muted-foreground">
                            v2 signal coverage
                          </div>
                          <div
                            className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${strongTone}`}
                            title="withStrongSignal / total — share of obs with at least one of: type, errorCode, topStackFrame"
                          >
                            strong: {pct(cov.withStrongSignal)}
                          </div>
                        </div>
                        <div className="grid grid-cols-3 gap-2 text-xs sm:grid-cols-6">
                          <div>
                            <div className="text-muted-foreground">Type</div>
                            <div className="font-mono tabular-nums">
                              {cov.withType.toLocaleString()}{" "}
                              <span className="text-muted-foreground">({pct(cov.withType)})</span>
                            </div>
                          </div>
                          <div>
                            <div className="text-muted-foreground">Error</div>
                            <div className="font-mono tabular-nums">
                              {cov.withErrorCode.toLocaleString()}{" "}
                              <span className="text-muted-foreground">({pct(cov.withErrorCode)})</span>
                            </div>
                          </div>
                          <div>
                            <div className="text-muted-foreground">Component</div>
                            <div className="font-mono tabular-nums">
                              {cov.withComponent.toLocaleString()}{" "}
                              <span className="text-muted-foreground">({pct(cov.withComponent)})</span>
                            </div>
                          </div>
                          <div>
                            <div className="text-muted-foreground">Stack</div>
                            <div className="font-mono tabular-nums">
                              {cov.withTopStackFrame.toLocaleString()}{" "}
                              <span className="text-muted-foreground">({pct(cov.withTopStackFrame)})</span>
                            </div>
                          </div>
                          <div>
                            <div className="text-muted-foreground">Platform</div>
                            <div className="font-mono tabular-nums">
                              {cov.withPlatform.toLocaleString()}{" "}
                              <span className="text-muted-foreground">({pct(cov.withPlatform)})</span>
                            </div>
                          </div>
                          <div>
                            <div className="text-muted-foreground">Any</div>
                            <div className="font-mono tabular-nums">
                              {cov.withAnySignal.toLocaleString()}{" "}
                              <span className="text-muted-foreground">({pct(cov.withAnySignal)})</span>
                            </div>
                          </div>
                        </div>
                        {strongPct < 0.4 && cov.total > 0 && (
                          <p className="mt-1 text-[10px] leading-tight text-muted-foreground">
                            Strong-signal share is &lt; 40% — most observations
                            embedded with v1-equivalent prose-only input. Re-run
                            after upstream stages (family classification,
                            fingerprints) populate signals to actually exercise
                            v2's type-anchored embedding behavior.
                          </p>
                        )}
                      </div>
                    )
                  })()}

                  {/* Group-formation summary: did this batch produce any
                      real clustering, and how big was the largest? */}
                  {(selectedBatch.semanticGroupsFormed != null ||
                    selectedBatch.largestGroupSize != null) && (
                    <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
                      <div className="rounded-md border p-2">
                        <div className="text-muted-foreground">Semantic groups</div>
                        <div className="font-mono tabular-nums">
                          {selectedBatch.semanticGroupsFormed?.toLocaleString() ?? "—"}
                        </div>
                      </div>
                      <div className="rounded-md border p-2">
                        <div className="text-muted-foreground">Largest group</div>
                        <div className="font-mono tabular-nums">
                          {selectedBatch.largestGroupSize?.toLocaleString() ?? "—"}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Pairwise similarity histogram — the threshold-tuning
                      lens. Counts pairs by similarity bucket, with the
                      active threshold rendered as a visual marker. */}
                  {selectedBatch.similarityHistogram &&
                    selectedBatch.similarityHistogram.totalPairs > 0 && (
                      <div className="rounded-md bg-muted/30 p-2">
                        <div className="mb-1 flex items-baseline justify-between">
                          <div className="text-[11px] font-semibold uppercase text-muted-foreground">
                            Pairwise similarity histogram
                          </div>
                          <div className="text-[11px] text-muted-foreground tabular-nums">
                            {selectedBatch.similarityHistogram.totalPairs.toLocaleString()} pairs
                            {selectedBatch.similarityHistogram.invalid > 0 &&
                              ` · ${selectedBatch.similarityHistogram.invalid} invalid`}
                          </div>
                        </div>
                        {(() => {
                          const buckets = selectedBatch.similarityHistogram!.buckets
                          const entries = Object.entries(buckets).sort(
                            (a, b) => Number(a[0]) - Number(b[0]),
                          )
                          const maxCount = Math.max(1, ...entries.map(([, n]) => n))
                          return (
                            <div className="space-y-0.5">
                              {entries.map(([lo, count]) => {
                                const loNum = Number(lo)
                                const isAtOrAboveThreshold = loNum >= similarityThreshold
                                const widthPct = (count / maxCount) * 100
                                return (
                                  <div
                                    key={lo}
                                    className="flex items-center gap-2 text-[11px]"
                                  >
                                    <span className="w-12 font-mono tabular-nums text-muted-foreground">
                                      ≥ {loNum.toFixed(2)}
                                    </span>
                                    <div className="flex-1 h-3 rounded bg-muted">
                                      <div
                                        className={
                                          isAtOrAboveThreshold
                                            ? "h-full rounded bg-primary"
                                            : "h-full rounded bg-muted-foreground/40"
                                        }
                                        style={{ width: `${widthPct}%` }}
                                      />
                                    </div>
                                    <span className="w-14 text-right font-mono tabular-nums">
                                      {count.toLocaleString()}
                                    </span>
                                  </div>
                                )
                              })}
                            </div>
                          )
                        })()}
                        <p className="mt-1 text-[10px] leading-tight text-muted-foreground">
                          Bars at or above the active threshold (
                          {similarityThreshold.toFixed(2)}) are highlighted —
                          those are the pairs the clusterer joined. If almost
                          all pairs sit below the threshold, lower it.
                        </p>
                      </div>
                    )}

                  {selectedBatch.sampleKeys.length > 0 ? (
                    <div className="overflow-x-auto rounded-md border">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Title</TableHead>
                            <TableHead>Cluster key</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {selectedBatch.sampleKeys.map((k) => (
                            <TableRow key={`${selectedBatch.id}-${k.id}`}>
                              <TableCell className="max-w-[520px] truncate" title={k.title}>
                                {k.title}
                              </TableCell>
                              <TableCell className="font-mono text-xs">{k.cluster_key}</TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  ) : (
                    <div className="text-xs text-muted-foreground">
                      No sample keys captured for this batch yet (placeholder row).
                    </div>
                  )}
                </div>
              )}
            </CollapsibleContent>
          </Collapsible>
        )}
      </CardContent>
    </Card>
  )
}

// ============================================================================
// Classify-backfill panel (LLM — BUGS.md N-10)
// ============================================================================

// Daily cron caps at 10 obs/run — right for steady-state, wrong for an
// initial backlog (10k rows ≈ 3 years at that rate). This panel's
// "Run until done" loop is the catch-up path: it pages through
// /api/admin/classify-backfill until pending reaches 0. Budget is
// ~$0.04 per observation at gpt-5-mini rates, so a 1k backlog is ~$40.
function ClassifyBackfillPanel({ secret }: { secret: string }) {
  const [stats, setStats] = useState<ClassifyBackfillStats | null>(null)
  const [statsError, setStatsError] = useState<string | null>(null)
  const [statsLoading, setStatsLoading] = useState(false)

  const [limit, setLimit] = useState(10)
  // Editable threshold. Starts at the server-reported default (which is
  // the hardcoded MIN_IMPACT_SCORE); operator can lower it to preview
  // what a more permissive policy would pick up. Kept as a string so
  // we don't clobber the input mid-typing with a partial-number clamp.
  const [thresholdInput, setThresholdInput] = useState("")
  // Window for the stats query. `null` means "all time". Defaults to
  // 30d so the counts match the dashboard banner out of the box.
  const [windowDays, setWindowDays] = useState<number | null>(30)
  const [running, setRunning] = useState<null | "dryRun" | "batch" | "loop">(null)
  const [dryRunPreview, setDryRunPreview] =
    useState<{ pendingCandidates: number; wouldProcess: number; minImpactScore: number } | null>(null)
  const [lastBatch, setLastBatch] = useState<ClassifyBackfillBatchResult | null>(
    null,
  )
  const [loopTotals, setLoopTotals] = useState({
    classified: 0,
    skipped: 0,
    failed: 0,
    batches: 0,
  })
  const [failures, setFailures] = useState<ClassifyBackfillFailure[]>([])
  const [runError, setRunError] = useState<string | null>(null)
  const [refreshedMvs, setRefreshedMvs] = useState(false)
  const abortRef = useRef<AbortController | null>(null)

  // Parse the editable threshold. An empty string falls back to the
  // server-reported default so the form can't ship an invalid value
  // to the API (the server also clamps, but doing it here keeps the
  // local counts accurate while typing).
  const parsedThreshold = useMemo(() => {
    if (thresholdInput === "") return stats?.defaultMinImpactScore ?? stats?.minImpactScore ?? 6
    const n = Number.parseFloat(thresholdInput)
    if (!Number.isFinite(n)) return stats?.defaultMinImpactScore ?? stats?.minImpactScore ?? 6
    return Math.max(0, Math.min(10, Math.round(n * 10) / 10))
  }, [thresholdInput, stats?.defaultMinImpactScore, stats?.minImpactScore])

  const defaultThreshold = stats?.defaultMinImpactScore ?? stats?.minImpactScore ?? 6
  const thresholdDiverges = parsedThreshold !== defaultThreshold

  const loadStats = async (opts?: { threshold?: number; days?: number | null }) => {
    setStatsLoading(true)
    setStatsError(null)
    try {
      const thresholdForQuery = opts?.threshold ?? parsedThreshold
      const daysForQuery = opts?.days !== undefined ? opts.days : windowDays
      const qs = new URLSearchParams()
      qs.set("minImpactScore", String(thresholdForQuery))
      qs.set("days", daysForQuery === null ? "all" : String(daysForQuery))
      const res = await fetch(`/api/admin/classify-backfill?${qs.toString()}`, {
        headers: authHeaders(secret),
      })
      if (!res.ok) throw makeAdminHttpError(res.status, await explainAdminFailure(res))
      const data = (await res.json()) as ClassifyBackfillStats
      setStats(data)
      setLimit((current) =>
        current === 10 || !Number.isFinite(current) ? data.defaultLimit : current,
      )
    } catch (e) {
      setStatsError(e instanceof Error ? e.message : String(e))
      if (shouldLogAdminClientError(e)) {
        logClientError(e, "admin-classify-backfill-stats-failed")
      }
    } finally {
      setStatsLoading(false)
    }
  }

  useEffect(() => {
    loadStats()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [secret])

  // When the operator changes threshold or window, refetch the stats so
  // every count on the panel reflects the new scope. Debounced 300ms so
  // typing "56" in the threshold input only fires one request, not two,
  // and so rapid arrow-key jogging on the Window select doesn't pile
  // five concurrent refetches on top of any in-flight POST.
  useEffect(() => {
    if (stats === null) return // initial load handled above
    const timer = setTimeout(() => {
      loadStats({ threshold: parsedThreshold, days: windowDays })
    }, 300)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parsedThreshold, windowDays])

  const resetThreshold = () => {
    setThresholdInput("")
  }

  const resetBeforeRun = () => {
    setDryRunPreview(null)
    setLastBatch(null)
    setFailures([])
    setLoopTotals({ classified: 0, skipped: 0, failed: 0, batches: 0 })
    setRunError(null)
    setRefreshedMvs(false)
  }

  // Build the structured context object that accompanies every
  // classify-backfill lifecycle event (start/success/failure). Captures
  // enough state that a future reader of the logs can reconstruct
  // exactly what the operator did — threshold, window, batch size,
  // authoritative config values — without having to stitch multiple
  // logs together.
  const buildBackfillContext = (extra: Record<string, unknown> = {}) => ({
    threshold: parsedThreshold,
    thresholdDiverges,
    defaultThreshold,
    windowDays,
    limit,
    ...extra,
  })

  const runDryRun = async () => {
    if (running) return
    setRunning("dryRun")
    resetBeforeRun()
    const startedAt = Date.now()
    logClientEvent("admin-classify-backfill-dryrun-started", buildBackfillContext())
    try {
      const res = await fetch("/api/admin/classify-backfill", {
        method: "POST",
        headers: authHeaders(secret),
        body: JSON.stringify({ dryRun: true, limit, minImpactScore: parsedThreshold }),
      })
      if (!res.ok) throw makeAdminHttpError(res.status, await explainAdminFailure(res))
      const data = (await res.json()) as {
        pendingCandidates: number
        wouldProcess: number
        minImpactScore: number
      }
      setDryRunPreview({
        pendingCandidates: data.pendingCandidates,
        wouldProcess: data.wouldProcess,
        minImpactScore: data.minImpactScore,
      })
      logClientEvent(
        "admin-classify-backfill-dryrun-succeeded",
        buildBackfillContext({
          durationMs: Date.now() - startedAt,
          pendingCandidates: data.pendingCandidates,
          wouldProcess: data.wouldProcess,
          effectiveThreshold: data.minImpactScore,
        }),
      )
    } catch (e) {
      setRunError(e instanceof Error ? e.message : String(e))
      if (shouldLogAdminClientError(e)) {
        logClientError(
          e,
          "admin-classify-backfill-dryrun-failed",
          buildBackfillContext({
            durationMs: Date.now() - startedAt,
            httpStatus: (e as { status?: number }).status,
          }),
        )
      }
    } finally {
      setRunning(null)
    }
  }

  const runOneBatch = async () => {
    if (running) return
    setRunning("batch")
    resetBeforeRun()
    const startedAt = Date.now()
    logClientEvent("admin-classify-backfill-batch-started", buildBackfillContext())
    try {
      const res = await fetch("/api/admin/classify-backfill", {
        method: "POST",
        headers: authHeaders(secret),
        body: JSON.stringify({ limit, minImpactScore: parsedThreshold }),
      })
      if (!res.ok) throw makeAdminHttpError(res.status, await explainAdminFailure(res))
      const data = (await res.json()) as ClassifyBackfillBatchResult
      setLastBatch(data)
      setFailures(dedupeClassifyFailures(data.failures ?? []))
      setRefreshedMvs(data.refreshedMvs)
      logClientEvent(
        "admin-classify-backfill-batch-succeeded",
        buildBackfillContext({
          durationMs: Date.now() - startedAt,
          candidates: data.candidates,
          classified: data.classified,
          skipped: data.skipped,
          failed: data.failed,
          refreshedMvs: data.refreshedMvs,
        }),
      )
    } catch (e) {
      setRunError(e instanceof Error ? e.message : String(e))
      if (shouldLogAdminClientError(e)) {
        logClientError(
          e,
          "admin-classify-backfill-batch-failed",
          buildBackfillContext({
            durationMs: Date.now() - startedAt,
            httpStatus: (e as { status?: number }).status,
          }),
        )
      }
    } finally {
      setRunning(null)
      await loadStats()
    }
  }

  const runUntilDone = async () => {
    if (running) return
    setRunning("loop")
    resetBeforeRun()

    const abort = new AbortController()
    abortRef.current = abort
    let consecutiveErrors = 0
    const collectedFailures: ClassifyBackfillFailure[] = []
    let finalRefreshedMvs = false
    const loopStartedAt = Date.now()
    const loopAcc = { classified: 0, skipped: 0, failed: 0, batches: 0 }
    logClientEvent(
      "admin-classify-backfill-loop-started",
      buildBackfillContext({
        initialPendingAtThreshold:
          stats && stats.pendingCandidates !== null ? stats.pendingCandidates : null,
      }),
    )

    try {
      // Use the stats count as an upper bound on iterations so a
      // pathological server always-returns-nonzero bug can't run
      // forever. /ceil(limit, pending) + slack is generous. Null pending
      // (partial count failure) falls back to the conservative 200-iter
      // cap so the loop still terminates.
      let safetyIterations =
        stats && stats.pendingCandidates !== null
          ? Math.ceil(stats.pendingCandidates / Math.max(1, limit)) + 5
          : 200

      while (!abort.signal.aborted && safetyIterations-- > 0) {
        // Last known pending count: once we've processed a batch we
        // use the previous batch's candidates to infer when to set
        // refreshMvs=true. Simpler heuristic: request count before
        // firing each batch; refresh when it's the final non-empty
        // batch.
        const pendingRes = await fetch("/api/admin/classify-backfill", {
          method: "POST",
          signal: abort.signal,
          headers: authHeaders(secret),
          body: JSON.stringify({ dryRun: true, limit, minImpactScore: parsedThreshold }),
        })
        if (!pendingRes.ok) {
          throw makeAdminHttpError(
            pendingRes.status,
            await explainAdminFailure(pendingRes),
          )
        }
        const pendingData = (await pendingRes.json()) as {
          pendingCandidates: number
        }
        if (pendingData.pendingCandidates === 0) break

        const isFinalBatch = pendingData.pendingCandidates <= limit

        const res = await fetch("/api/admin/classify-backfill", {
          method: "POST",
          signal: abort.signal,
          headers: authHeaders(secret),
          body: JSON.stringify({
            limit,
            refreshMvs: isFinalBatch,
            minImpactScore: parsedThreshold,
          }),
        })
        if (!res.ok) {
          consecutiveErrors += 1
          const msg = await explainAdminFailure(res)
          if (consecutiveErrors >= 3) {
            throw makeAdminHttpError(
              res.status,
              `Aborted after 3 consecutive errors: ${msg}`,
            )
          }
          await new Promise((r) => setTimeout(r, 1000 * consecutiveErrors))
          continue
        }
        consecutiveErrors = 0
        const data = (await res.json()) as ClassifyBackfillBatchResult
        setLastBatch(data)
        loopAcc.classified += data.classified
        loopAcc.skipped += data.skipped
        loopAcc.failed += data.failed
        loopAcc.batches += 1
        setLoopTotals({ ...loopAcc })
        logClientEvent(
          "admin-classify-backfill-loop-batch",
          buildBackfillContext({
            batchIndex: loopAcc.batches,
            candidates: data.candidates,
            classified: data.classified,
            skipped: data.skipped,
            failed: data.failed,
            refreshedMvs: data.refreshedMvs,
            isFinalBatch,
          }),
        )
        if (data.failures?.length) {
          collectedFailures.push(...data.failures)
          setFailures(dedupeClassifyFailures(collectedFailures))
        }
        if (data.refreshedMvs) finalRefreshedMvs = true

        // No-op batch means everything this round was already
        // classified; nothing to page further.
        if (data.candidates === 0) break

        // Spacing keeps rate-limit clusters at bay between batches.
        await new Promise((r) => setTimeout(r, 500))
      }
      setRefreshedMvs(finalRefreshedMvs)
      logClientEvent(
        "admin-classify-backfill-loop-succeeded",
        buildBackfillContext({
          durationMs: Date.now() - loopStartedAt,
          totalBatches: loopAcc.batches,
          totalClassified: loopAcc.classified,
          totalSkipped: loopAcc.skipped,
          totalFailed: loopAcc.failed,
          failureCount: collectedFailures.length,
          refreshedMvs: finalRefreshedMvs,
          aborted: abort.signal.aborted,
        }),
      )
    } catch (e) {
      if ((e as { name?: string }).name !== "AbortError") {
        setRunError(e instanceof Error ? e.message : String(e))
        if (shouldLogAdminClientError(e)) {
          logClientError(
            e,
            "admin-classify-backfill-loop-failed",
            buildBackfillContext({
              durationMs: Date.now() - loopStartedAt,
              totalBatches: loopAcc.batches,
              totalClassified: loopAcc.classified,
              totalFailed: loopAcc.failed,
              consecutiveErrors,
              httpStatus: (e as { status?: number }).status,
            }),
          )
        }
      } else {
        logClientEvent(
          "admin-classify-backfill-loop-aborted",
          buildBackfillContext({
            durationMs: Date.now() - loopStartedAt,
            totalBatches: loopAcc.batches,
            totalClassified: loopAcc.classified,
          }),
        )
      }
    } finally {
      abortRef.current = null
      setRunning(null)
      await loadStats()
    }
  }

  const abort = () => abortRef.current?.abort()

  const openaiOk = stats?.openaiConfigured ?? false

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-4">
          <div>
            <CardTitle>Classify backfill (LLM)</CardTitle>
            <CardDescription>
              Routes unclassified canonical observations through the LLM
              pipeline. Impact score gates spend — the default policy
              (configured in <span className="font-mono">lib/classification/run-backfill-constants.ts</span>)
              only processes rows at or above the impact threshold. Use the
              controls below to lower the threshold temporarily and preview
              what a more permissive policy would pick up; the daily cron
              and the dashboard banner always use the default. Costs
              ~${COST_PER_OBSERVATION_USD.toFixed(2)} per observation at
              gpt-5-mini rates. On Hobby keep per-batch limit ≤ 15 so
              ~3-5s/call stays under the 60s timeout. Avoid running while
              the 03:00 UTC cron tick may be active — overlapping runs can
              race on the dedupe check (BUGS.md N-9).
            </CardDescription>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={loadStats}
            disabled={statsLoading || running !== null}
          >
            <RefreshCw
              className={`mr-2 h-4 w-4 ${statsLoading ? "animate-spin" : ""}`}
            />
            Refresh
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {statsError && (
          <Alert variant="destructive">
            <AlertTitle>Failed to load stats</AlertTitle>
            <AlertDescription>{statsError}</AlertDescription>
          </Alert>
        )}

        {stats?.warnings?.failedCounts && stats.warnings.failedCounts.length > 0 && (
          <Alert variant="destructive">
            <AlertTitle>
              Partial stats failure — {stats.warnings.failedCounts.length} of 5 counts didn&apos;t load
            </AlertTitle>
            <AlertDescription>
              <p className="text-xs">
                Tiles below show &ldquo;—&rdquo; for the counts that failed. Try refreshing; if
                the same counts fail again, check Vercel logs for{" "}
                <span className="font-mono">classify-backfill count_partial_failure</span>.
              </p>
              <ul className="mt-1 list-disc pl-5 text-[11px] leading-tight">
                {stats.warnings.failedCounts.map((f) => (
                  <li key={f.label}>
                    <span className="font-mono">{f.label}</span>: {f.reason}
                  </li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}

        {/* Scope selector: window + threshold. Changing either refetches
            all counts so every tile below updates in lockstep with the
            dashboard banner. */}
        <div className="grid grid-cols-1 gap-3 rounded-md border bg-muted/20 p-3 sm:grid-cols-[auto_auto_1fr_auto]">
          <div>
            <label
              htmlFor="classify-days"
              className="mb-1 block text-xs text-muted-foreground"
            >
              Window
            </label>
            <select
              id="classify-days"
              value={windowDays === null ? "all" : String(windowDays)}
              onChange={(e) => {
                const v = e.target.value
                setWindowDays(v === "all" ? null : Number.parseInt(v, 10))
              }}
              disabled={running !== null}
              className="h-9 rounded-md border border-input bg-background px-2 text-sm"
            >
              <option value="7">Last 7 days</option>
              <option value="14">Last 14 days</option>
              <option value="30">Last 30 days</option>
              <option value="90">Last 90 days</option>
              <option value="all">All time</option>
            </select>
          </div>
          <div>
            <label
              htmlFor="classify-threshold"
              className="mb-1 block text-xs text-muted-foreground"
            >
              Min impact score
            </label>
            <Input
              id="classify-threshold"
              type="number"
              min={0}
              max={10}
              step={0.1}
              value={thresholdInput === "" ? defaultThreshold : thresholdInput}
              onChange={(e) => setThresholdInput(e.target.value)}
              disabled={running !== null}
              className="h-9 w-24 tabular-nums"
            />
          </div>
          <div className="flex items-end">
            <p className="text-[11px] leading-snug text-muted-foreground">
              {thresholdDiverges ? (
                <>
                  Experimenting at{" "}
                  <span className="font-mono text-foreground">{parsedThreshold}</span>.
                  Daily cron &amp; dashboard banner continue at the{" "}
                  <span className="font-mono text-foreground">{defaultThreshold}</span>
                  {" "}default — this override only affects this session.
                </>
              ) : (
                <>
                  At policy default{" "}
                  <span className="font-mono text-foreground">{defaultThreshold}</span>.
                  Lower the threshold to preview what a more permissive policy would
                  process (≈ ${COST_PER_OBSERVATION_USD.toFixed(2)} per extra observation).
                </>
              )}
            </p>
          </div>
          <div className="flex items-end">
            <Button
              variant="outline"
              size="sm"
              onClick={resetThreshold}
              disabled={!thresholdDiverges || running !== null}
              title="Reset threshold to policy default"
            >
              Reset to {defaultThreshold}
            </Button>
          </div>
        </div>

        {/* Stats matrix. Two rows of three tiles:
             Row 1 — scoped to the selected window, matches dashboard banner.
             Row 2 — all-time scope, matches what "Run until done" processes. */}
        <div>
          <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
            In the selected window
            {stats?.window?.days !== undefined && stats.window.days !== null
              ? ` (last ${stats.window.days} days)`
              : " (all time)"}
          </p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <StatTile
              label={`At threshold ${parsedThreshold}`}
              value={stats?.counts?.atThresholdWindowed}
              hint={thresholdDiverges
                ? `vs ${stats?.counts?.atDefaultWindowed ?? "—"} at default ${defaultThreshold}`
                : "would be processed if run at this scope"}
            />
            <StatTile
              label={`At default ${defaultThreshold}`}
              value={stats?.counts?.atDefaultWindowed}
              hint="matches dashboard banner's high-impact count"
            />
            <StatTile
              label="Unclassified (all impact levels)"
              value={stats?.counts?.allImpactWindowed}
              hint="matches dashboard banner's total pending"
            />
          </div>
        </div>

        <div>
          <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
            All-time operational scope — what &ldquo;Run until done&rdquo; processes
          </p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <StatTile
              label="Pending candidates"
              value={stats?.pendingCandidates}
              hint={thresholdDiverges
                ? `at threshold ${parsedThreshold} — would process ≈ $${((stats?.pendingCandidates ?? 0) * COST_PER_OBSERVATION_USD).toFixed(2)}`
                : `at default ${defaultThreshold} — would process ≈ $${((stats?.pendingCandidates ?? 0) * COST_PER_OBSERVATION_USD).toFixed(2)}`}
            />
            <StatTile
              label="Below-threshold backlog"
              value={
                stats &&
                stats.pendingCandidatesAllImpact != null &&
                stats.pendingCandidates != null
                  ? Math.max(0, stats.pendingCandidatesAllImpact - stats.pendingCandidates)
                  : undefined
              }
              hint={`deferred by policy (impact < ${parsedThreshold})`}
            />
            <StatTile
              label="OpenAI key"
              valueText={stats ? (openaiOk ? "configured" : "missing") : "—"}
              hint={openaiOk ? "classifier ready" : "set OPENAI_API_KEY to enable"}
            />
          </div>
        </div>

        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label
              htmlFor="classify-limit"
              className="mb-1 block text-xs text-muted-foreground"
            >
              Batch limit
            </label>
            <Input
              id="classify-limit"
              type="number"
              min={1}
              max={stats?.maxLimit ?? 100}
              value={limit}
              onChange={(e) => {
                const next = Number(e.target.value)
                if (Number.isFinite(next)) {
                  setLimit(
                    Math.max(1, Math.min(next, stats?.maxLimit ?? 100)),
                  )
                }
              }}
              className="h-9 w-24"
              disabled={running !== null}
            />
          </div>
          <Button
            variant="outline"
            onClick={runDryRun}
            disabled={running !== null}
          >
            {running === "dryRun" ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <TestTube2 className="mr-2 h-4 w-4" />
            )}
            Dry run
          </Button>
          <Button
            onClick={runOneBatch}
            disabled={running !== null || !openaiOk}
          >
            {running === "batch" ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <Play className="mr-2 h-4 w-4" />
            )}
            Run one batch
          </Button>
          <Button
            variant="default"
            onClick={runUntilDone}
            disabled={running !== null || !openaiOk}
          >
            {running === "loop" ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <Play className="mr-2 h-4 w-4" />
            )}
            Run until done
          </Button>
          {running === "loop" && (
            <Button variant="destructive" onClick={abort}>
              <Square className="mr-2 h-4 w-4" />
              Stop
            </Button>
          )}
        </div>

        {dryRunPreview && (
          <Alert>
            <AlertTitle>Dry run preview</AlertTitle>
            <AlertDescription>
              At threshold{" "}
              <span className="font-mono">{dryRunPreview.minImpactScore}</span>{" "}
              there {dryRunPreview.pendingCandidates === 1 ? "is" : "are"}{" "}
              {dryRunPreview.pendingCandidates.toLocaleString()} pending
              candidate
              {dryRunPreview.pendingCandidates === 1 ? "" : "s"} (all-time).
              The next batch would process{" "}
              {dryRunPreview.wouldProcess.toLocaleString()} at the current
              limit — estimated cost{" "}
              ≈ ${(dryRunPreview.wouldProcess * COST_PER_OBSERVATION_USD).toFixed(2)}.
              No tokens spent on this preview.
            </AlertDescription>
          </Alert>
        )}

        {lastBatch && running !== "loop" && (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-md border p-3">
              <div className="text-xs text-muted-foreground">Candidates</div>
              <div className="font-mono text-lg tabular-nums">
                {lastBatch.candidates.toLocaleString()}
              </div>
            </div>
            <div className="rounded-md border p-3">
              <div className="text-xs text-muted-foreground">Classified</div>
              <div className="font-mono text-lg tabular-nums">
                {lastBatch.classified.toLocaleString()}
              </div>
            </div>
            <div className="rounded-md border p-3">
              <div className="text-xs text-muted-foreground">Skipped</div>
              <div className="font-mono text-lg tabular-nums">
                {lastBatch.skipped.toLocaleString()}
              </div>
            </div>
            <div className="rounded-md border p-3">
              <div className="text-xs text-muted-foreground">Failed</div>
              <div className="font-mono text-lg tabular-nums">
                {lastBatch.failed.toLocaleString()}
              </div>
            </div>
          </div>
        )}

        {(running === "loop" || loopTotals.batches > 0) && (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-md border p-3">
              <div className="text-xs text-muted-foreground">Batches</div>
              <div className="font-mono text-lg tabular-nums">
                {loopTotals.batches.toLocaleString()}
              </div>
            </div>
            <div className="rounded-md border p-3">
              <div className="text-xs text-muted-foreground">
                Total classified
              </div>
              <div className="font-mono text-lg tabular-nums">
                {loopTotals.classified.toLocaleString()}
              </div>
            </div>
            <div className="rounded-md border p-3">
              <div className="text-xs text-muted-foreground">Total skipped</div>
              <div className="font-mono text-lg tabular-nums">
                {loopTotals.skipped.toLocaleString()}
              </div>
            </div>
            <div className="rounded-md border p-3">
              <div className="text-xs text-muted-foreground">Total failed</div>
              <div className="font-mono text-lg tabular-nums">
                {loopTotals.failed.toLocaleString()}
              </div>
            </div>
          </div>
        )}

        {runError && (
          <Alert variant="destructive">
            <AlertTitle>Run failed</AlertTitle>
            <AlertDescription>{runError}</AlertDescription>
          </Alert>
        )}

        {refreshedMvs && running === null && (
          <Alert>
            <AlertTitle>Dashboard refreshed</AlertTitle>
            <AlertDescription>
              mv_observation_current has been rebuilt. The AI Classifications
              tab now reflects the new rows.
            </AlertDescription>
          </Alert>
        )}

        {stats && stats.pendingCandidates === 0 && running === null && (
          <Alert>
            <AlertTitle>All caught up at threshold {parsedThreshold}</AlertTitle>
            <AlertDescription>
              0 pending at this threshold, all-time. {stats.pendingCandidatesAllImpact != null && stats.pendingCandidatesAllImpact > 0 ? (
                <>
                  {stats.pendingCandidatesAllImpact.toLocaleString()} unclassified
                  observations remain below the threshold — lower the threshold above to
                  preview what processing them would cost, or leave the current policy in
                  place to defer them.
                </>
              ) : (
                <>No canonical observations currently need classification.</>
              )}
            </AlertDescription>
          </Alert>
        )}

        {failures.length > 0 && (
          <Collapsible>
            <CollapsibleTrigger asChild>
              <Button variant="ghost" size="sm">
                Failures ({failures.length})
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="mt-2">
              <div className="overflow-x-auto rounded-md border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Observation</TableHead>
                      <TableHead>Title</TableHead>
                      <TableHead>Reason</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {failures.map((f) => (
                      <TableRow key={f.observationId}>
                        <TableCell className="font-mono text-xs">
                          {f.observationId}
                        </TableCell>
                        <TableCell
                          className="max-w-[320px] truncate"
                          title={f.title}
                        >
                          {f.title}
                        </TableCell>
                        <TableCell
                          className="max-w-[360px] truncate text-xs text-muted-foreground"
                          title={f.reason}
                        >
                          {f.reason}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </CollapsibleContent>
          </Collapsible>
        )}
      </CardContent>
    </Card>
  )
}

// ============================================================================
// Schema verification panel
// ============================================================================

type CheckWithHint = CheckResult & { hint?: string }

function SchemaVerificationPanel({ secret }: { secret: string }) {
  const [report, setReport] = useState<VerifyReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [showPassing, setShowPassing] = useState(false)

  const load = async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch("/api/admin/verify-schema", {
        headers: authHeaders(secret),
      })
      if (!res.ok) throw makeAdminHttpError(res.status, await explainAdminFailure(res))
      const data = (await res.json()) as VerifyReport
      setReport(data)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      if (shouldLogAdminClientError(e)) {
        logClientError(e, "admin-verify-schema-failed")
      }
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [secret])

  const grouped = report ? groupChecks(report.checks) : []
  const failingCount = report?.summary.fail ?? 0

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-4">
          <div>
            <CardTitle>Schema / Contracts</CardTitle>
            <CardDescription>
              Compares the live <code>public</code> schema against the
              expected post-014 manifest. Reports per-object pass/fail
              for tables, views, materialized views, indexes, functions,
              required columns, dropped objects, and the
              algorithm-version registry.
            </CardDescription>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={load}
            disabled={loading}
          >
            <RefreshCw
              className={`mr-2 h-4 w-4 ${loading ? "animate-spin" : ""}`}
            />
            Re-check
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {error && (
          <Alert variant="destructive">
            <AlertTitle>Failed to verify schema</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {report && (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <div className="rounded-md border p-3">
                <div className="text-xs text-muted-foreground">Total checks</div>
                <div className="text-2xl font-semibold tabular-nums">
                  {report.summary.total}
                </div>
              </div>
              <div className="rounded-md border p-3">
                <div className="text-xs text-muted-foreground">Passing</div>
                <div className="text-2xl font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                  {report.summary.pass}
                </div>
              </div>
              <div className="rounded-md border p-3">
                <div className="text-xs text-muted-foreground">Failing</div>
                <div
                  className={`text-2xl font-semibold tabular-nums ${
                    failingCount > 0
                      ? "text-destructive"
                      : "text-muted-foreground"
                  }`}
                >
                  {failingCount}
                </div>
              </div>
              <div className="ml-auto text-xs text-muted-foreground">
                Snapshot:{" "}
                <span className="font-mono">
                  {new Date(report.snapshotAt).toLocaleString()}
                </span>
              </div>
            </div>

            {failingCount === 0 ? (
              <Alert>
                <AlertTitle>All schema objects accounted for</AlertTitle>
                <AlertDescription>
                  Every expected table, view, MV, index, function, column,
                  and algorithm-version row matched the manifest. Nothing
                  forbidden is present.
                </AlertDescription>
              </Alert>
            ) : (
              <Alert variant="destructive">
                <AlertTitle>{failingCount} check(s) failing</AlertTitle>
                <AlertDescription>
                  Drift between live schema and the post-014 manifest.
                  Apply the missing migration(s) — see{" "}
                  <code>scripts/</code> — and re-check.
                </AlertDescription>
              </Alert>
            )}

            <div className="flex items-center gap-2">
              <Checkbox
                id="show-passing"
                checked={showPassing}
                onCheckedChange={(c) => setShowPassing(c === true)}
              />
              <label
                htmlFor="show-passing"
                className="cursor-pointer text-sm text-muted-foreground"
              >
                Show passing checks
              </label>
            </div>

            <div className="space-y-4">
              {grouped.map(([group, checks]) => {
                const groupFails = checks.filter((c) => c.status === "fail")
                const visible = showPassing ? checks : groupFails
                if (visible.length === 0) return null
                return (
                  <div key={group} className="space-y-2">
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-semibold capitalize">
                        {group}
                      </h3>
                      <Badge variant="secondary" className="font-mono">
                        {checks.length - groupFails.length}/{checks.length}{" "}
                        passing
                      </Badge>
                    </div>
                    <div className="overflow-x-auto rounded-md border">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead className="w-[140px]">Status</TableHead>
                            <TableHead className="w-[100px]">Kind</TableHead>
                            <TableHead>Name</TableHead>
                            <TableHead>Expected</TableHead>
                            <TableHead>Actual</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {visible.map((c, i) => (
                            <TableRow key={`${c.kind}-${c.name}-${i}`}>
                              <TableCell>
                                <Badge
                                  variant={
                                    c.status === "pass"
                                      ? "default"
                                      : "destructive"
                                  }
                                >
                                  {c.status}
                                </Badge>
                              </TableCell>
                              <TableCell className="font-mono text-xs text-muted-foreground">
                                {c.kind}
                              </TableCell>
                              <TableCell className="font-mono text-xs">
                                {c.name}
                              </TableCell>
                              <TableCell className="text-xs text-muted-foreground">
                                {c.expected}
                              </TableCell>
                              <TableCell className="text-xs">
                                {c.actual}
                                {(c as CheckWithHint).hint && (
                                  <div className="mt-1 text-muted-foreground">
                                    {(c as CheckWithHint).hint}
                                  </div>
                                )}
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  </div>
                )
              })}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  )
}

// Stable group ordering keeps the report scannable: failures cluster by
// architectural layer instead of jumping kind-to-kind.
const GROUP_ORDER = [
  "verifier",
  "reference",
  "evidence",
  "derivation",
  "classification",
  "clustering",
  "fingerprints",
  "aggregation",
  "algorithm",
  "dropped",
  "other",
]

function groupChecks(checks: CheckResult[]): Array<[string, CheckResult[]]> {
  const map = new Map<string, CheckResult[]>()
  for (const c of checks) {
    const g = c.group ?? "other"
    const arr = map.get(g) ?? []
    arr.push(c)
    map.set(g, arr)
  }
  const ordered: Array<[string, CheckResult[]]> = []
  for (const g of GROUP_ORDER) {
    const arr = map.get(g)
    if (arr) ordered.push([g, arr])
  }
  for (const [g, arr] of map) {
    if (!GROUP_ORDER.includes(g)) ordered.push([g, arr])
  }
  return ordered
}
