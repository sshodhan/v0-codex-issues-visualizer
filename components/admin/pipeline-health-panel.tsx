"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import Link from "next/link"
import { AlertTriangle, ChevronDown, Loader2, Play, RefreshCw } from "lucide-react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import { Progress } from "@/components/ui/progress"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { logClientError } from "@/lib/error-tracking/client-logger"
import type {
  CoverageCount,
  PipelineHealthReport,
} from "@/lib/admin/pipeline-health"
import {
  authHeaders,
  explainAdminFailure,
  makeAdminHttpError,
  shouldLogAdminClientError,
} from "./admin-fetch"

// ============================================================================
// Formatting helpers
// ============================================================================

function fmtCount(v: number | null | undefined): string {
  if (v == null) return "—"
  return v.toLocaleString()
}

function fmtPct(v: number | null | undefined): string {
  if (v == null) return "—"
  return `${v}%`
}

function fmtRelative(iso: string | null): string {
  if (!iso) return "never"
  const ms = Date.now() - new Date(iso).getTime()
  if (!Number.isFinite(ms)) return "unknown"
  const minutes = Math.round(ms / 60_000)
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}

function coverageDelta(before: CoverageCount | null, after: CoverageCount | null): string | null {
  if (before?.covered == null || after?.covered == null) return null
  const delta = after.covered - before.covered
  if (delta === 0) return "no change"
  return `${before.covered.toLocaleString()} → ${after.covered.toLocaleString()} (+${delta.toLocaleString()})`
}

// ============================================================================
// Coverage grid
// ============================================================================

interface CoverageRowSpec {
  key: string
  label: string
  version: string
  coverage: CoverageCount
  /** processing_events stage feeding the failure chip; null = no event
   * stream for this row (Stage 1 derivations — coverage gap IS the
   * failure signal). */
  eventStage: "fingerprinting" | "embedding" | "clustering" | "classification" | "review" | null
  tabHref: string
}

function coverageRows(report: PipelineHealthReport): CoverageRowSpec[] {
  const v = report.versions
  const c = report.coverage
  return [
    { key: "sentiment", label: "Stage 1 · Sentiment", version: v.sentiment, coverage: c.stage1.sentiment, eventStage: null, tabHref: "/admin?tab=backfill" },
    { key: "category", label: "Stage 1 · Topic", version: v.category, coverage: c.stage1.category, eventStage: null, tabHref: "/admin?tab=backfill" },
    { key: "impact", label: "Stage 1 · Impact", version: v.impact, coverage: c.stage1.impact, eventStage: null, tabHref: "/admin?tab=backfill" },
    { key: "embeddings", label: "Stage 2 · Embeddings", version: v.observation_embedding, coverage: c.stage2Embeddings, eventStage: "embedding", tabHref: "/admin?tab=cluster-quality" },
    { key: "clustering", label: "Stage 3 · Clustering", version: v.semantic_cluster_label, coverage: c.stage3Clustering, eventStage: "clustering", tabHref: "/admin?tab=clustering" },
    { key: "classification", label: "Stage 4a · Classification", version: v.classification, coverage: c.stage4aClassification, eventStage: "classification", tabHref: "/admin?tab=classify-backfill" },
    { key: "family", label: "Stage 4b · Families", version: v.family_classification, coverage: c.stage4bFamily, eventStage: null, tabHref: "/admin?tab=family-classification" },
  ]
}

function CoverageGrid({ report }: { report: PipelineHealthReport }) {
  return (
    <div className="space-y-3">
      {coverageRows(report).map((row) => {
        const events = row.eventStage ? report.events.byStage[row.eventStage] : null
        return (
          <div key={row.key} className="space-y-1 rounded-md border p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium">{row.label}</span>
                <Badge variant="outline" className="font-mono text-[10px]">
                  {row.version}
                </Badge>
                {row.coverage.mvBacked ? (
                  <span className="text-[10px] text-muted-foreground">
                    as of MV refresh {fmtRelative(report.mv.lastRefreshAt)}
                  </span>
                ) : null}
              </div>
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                {events && events.failed > 0 ? (
                  <Badge variant="destructive" className="text-[10px]">
                    {events.failed} failed in window
                  </Badge>
                ) : null}
                {events?.lastEventAt ? <span>last event {fmtRelative(events.lastEventAt)}</span> : null}
                <Link href={row.tabHref} className="underline underline-offset-2 hover:text-foreground">
                  Open tab
                </Link>
              </div>
            </div>
            <div className="flex items-center gap-3">
              <Progress value={row.coverage.pct ?? 0} className="h-2 flex-1" />
              <span className="w-40 shrink-0 text-right font-mono text-xs">
                {fmtCount(row.coverage.covered)} / {fmtCount(row.coverage.total)} ({fmtPct(row.coverage.pct)})
              </span>
            </div>
            {row.coverage.error ? (
              <p className="text-xs text-destructive">query failed: {row.coverage.error}</p>
            ) : null}
          </div>
        )
      })}
      <p className="text-xs text-muted-foreground">
        Stage 1 rows have no processing-event stream — a Stage 1 failure (e.g. an
        impact-score constraint violation) shows up here as a coverage gap, not in
        the failure feed below. Competitor mentions: {fmtCount(report.coverage.stage1.competitorMentionRows)}{" "}
        rows at current version (row count, not per-observation coverage).
      </p>
    </div>
  )
}

// ============================================================================
// Ops strip + failures feed
// ============================================================================

function OpsStrip({ report }: { report: PipelineHealthReport }) {
  const scrape = report.runs.lastScrape
  const backfill = report.runs.lastAdminOrCronBackfill
  const schema = report.schema
  const scrapeBad = scrape.status === "failed" || (report.runs.failedScrapesInWindow ?? 0) > 0
  return (
    <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
      <div className="rounded-md border p-3">
        <p className="text-xs text-muted-foreground">Last scrape</p>
        <p className={`text-sm font-medium ${scrapeBad ? "text-destructive" : ""}`}>
          {fmtRelative(scrape.at)} {scrape.status ? `· ${scrape.status}` : ""}
        </p>
        {report.runs.failedScrapesInWindow ? (
          <p className="text-xs text-destructive">
            {report.runs.failedScrapesInWindow} failed run(s) in window
          </p>
        ) : null}
        {scrape.errorMessage ? (
          <p className="truncate text-xs text-muted-foreground" title={scrape.errorMessage}>
            {scrape.errorMessage}
          </p>
        ) : null}
      </div>
      <div className="rounded-md border p-3">
        <p className="text-xs text-muted-foreground">Last classify backfill</p>
        <p className="text-sm font-medium">
          {fmtRelative(backfill.at)} {backfill.status ? `· ${backfill.status}` : ""}
        </p>
      </div>
      <div className="rounded-md border p-3">
        <p className="text-xs text-muted-foreground">Materialized views</p>
        <p className="text-sm font-medium">refreshed {fmtRelative(report.mv.lastRefreshAt)}</p>
        {report.mv.note ? <p className="text-xs text-destructive">{report.mv.note}</p> : null}
      </div>
      <div className="rounded-md border p-3">
        <p className="text-xs text-muted-foreground">Schema / contracts</p>
        {schema.summary ? (
          <p className={`text-sm font-medium ${schema.summary.fail > 0 ? "text-destructive" : ""}`}>
            {schema.summary.fail > 0 ? `${schema.summary.fail} failing` : "all passing"}{" "}
            <Link href="/admin?tab=schema" className="text-xs underline underline-offset-2">
              details
            </Link>
          </p>
        ) : (
          <p className="text-sm text-destructive">{schema.error ?? "unavailable"}</p>
        )}
      </div>
    </div>
  )
}

function FailuresFeed({ report }: { report: PipelineHealthReport }) {
  const failures = report.events.recentFailures
  if (failures.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No non-success processing events in the last {report.windowHours}h.
      </p>
    )
  }
  return (
    <div className="space-y-2">
      {report.events.truncated ? (
        <Alert>
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Window truncated</AlertTitle>
          <AlertDescription>
            Event counts hit the row cap — treat per-stage numbers as lower bounds.
          </AlertDescription>
        </Alert>
      ) : null}
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>When</TableHead>
            <TableHead>Stage</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Observation</TableHead>
            <TableHead>Detail</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {failures.map((f) => (
            <TableRow key={f.id}>
              <TableCell className="whitespace-nowrap text-xs">{fmtRelative(f.created_at)}</TableCell>
              <TableCell className="text-xs">{f.stage}</TableCell>
              <TableCell className="text-xs font-medium text-destructive">{f.status}</TableCell>
              <TableCell className="text-xs">
                <Link
                  href={`/admin?tab=trace&observation=${f.observation_id}`}
                  className="font-mono underline underline-offset-2"
                >
                  {f.observation_id.slice(0, 8)}…
                </Link>
              </TableCell>
              <TableCell className="max-w-md">
                <Collapsible>
                  <CollapsibleTrigger className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
                    <ChevronDown className="h-3 w-3" /> detail_json
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <pre className="mt-1 max-h-40 overflow-auto rounded bg-muted p-2 text-[10px]">
                      {JSON.stringify(f.detail_json ?? {}, null, 2)}
                    </pre>
                  </CollapsibleContent>
                </Collapsible>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}

// ============================================================================
// True-up rail
// ============================================================================

interface TrueUpStep {
  key: string
  label: string
  description: string
  tabHref: string
  coverageSelector: (r: PipelineHealthReport) => CoverageCount | null
  /** Runs the step (possibly looping small batches). Returns a summary line. */
  run: (secret: string) => Promise<string>
  /** Optional gate: returns a warning string when upstream coverage says
   * running now would waste work. Advisory only — never blocks. */
  gate?: (r: PipelineHealthReport) => string | null
}

async function postAdmin(
  path: string,
  secret: string,
  body?: Record<string, unknown>,
): Promise<Record<string, any>> {
  const res = await fetch(path, {
    method: "POST",
    headers: authHeaders(secret),
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  if (!res.ok) throw makeAdminHttpError(res.status, await explainAdminFailure(res))
  return (await res.json()) as Record<string, any>
}

// Loop caps keep a stuck cursor from spinning forever; each step reports
// partial progress when the cap is hit so the operator just clicks again.
const DERIVATIONS_LOOP_CAP = 40
const EMBEDDINGS_LOOP_CAP = 20
const CLUSTER_LOOP_CAP = 40

const TRUE_UP_STEPS: TrueUpStep[] = [
  {
    key: "derivations",
    label: "1 · Stage 1 derivations",
    description: "Re-stamp sentiment / Topic / impact at current versions (fills impact gaps).",
    tabHref: "/admin?tab=backfill",
    coverageSelector: (r) => r.coverage.stage1.impact,
    run: async (secret) => {
      let cursor: string | null = null
      let processed = 0
      let writes = 0
      for (let i = 0; i < DERIVATIONS_LOOP_CAP; i++) {
        const out = await postAdmin("/api/admin/backfill-derivations", secret, {
          cursor,
          limit: 500,
          dryRun: false,
        })
        processed += out.processed ?? 0
        writes += typeof out.writes === "number" ? out.writes : 0
        cursor = out.nextCursor ?? null
        if (out.done || !cursor) return `processed ${processed}, wrote ${writes || "?"} rows`
      }
      return `processed ${processed} (loop cap hit — run again to continue)`
    },
  },
  {
    key: "classify",
    label: "2 · Stage 4a classification",
    description: "One LLM batch (10 obs). For the full ≥80% coverage push use the tab's Run-until-done loop.",
    tabHref: "/admin?tab=classify-backfill",
    coverageSelector: (r) => r.coverage.stage4aClassification,
    run: async (secret) => {
      const out = await postAdmin("/api/admin/classify-backfill", secret, { limit: 10 })
      return `classified ${out.classified ?? 0}, skipped ${out.skipped ?? 0}, failed ${out.failed ?? 0}`
    },
  },
  {
    key: "embeddings",
    label: "3 · Stage 2 v3 embeddings",
    description: "Backfill classification-aware v3 embeddings (includes stale re-embeds).",
    tabHref: "/admin?tab=cluster-quality",
    coverageSelector: (r) => r.coverage.stage2Embeddings,
    gate: (r) => {
      const pct = r.coverage.stage4aClassification.pct
      if (pct != null && pct < 80) {
        return `Stage 4a coverage is ${pct}% (<80% runbook gate) — v3 embeddings generated now will lack LLM signals. See docs/PHASE_4_4A_COVERAGE_RUNBOOK.md.`
      }
      return null
    },
    run: async (secret) => {
      let resumeFrom: string | null = null
      let succeeded = 0
      let cached = 0
      let failed = 0
      for (let i = 0; i < EMBEDDINGS_LOOP_CAP; i++) {
        const params = new URLSearchParams({
          dry_run: "false",
          limit: "25",
          include_stale: "true",
        })
        if (resumeFrom) params.set("resume_from", resumeFrom)
        const out = await postAdmin(`/api/admin/embeddings/backfill-v3?${params.toString()}`, secret)
        succeeded += out.succeeded ?? 0
        cached += out.cached ?? 0
        failed += out.failed ?? 0
        resumeFrom = out.next_resume_from ?? null
        if (!resumeFrom || (out.attempted ?? 0) === 0) {
          return `embedded ${succeeded}, cached ${cached}, failed ${failed}`
        }
      }
      return `embedded ${succeeded} (loop cap hit — run again to continue)`
    },
  },
  {
    key: "cluster",
    label: "4 · Stage 3 cluster rebuild",
    description: "Semantic rebuild across the corpus; refreshes MVs on the final chunk.",
    tabHref: "/admin?tab=clustering",
    coverageSelector: (r) => r.coverage.stage3Clustering,
    run: async (secret) => {
      let cursor: string | null = null
      let processed = 0
      let attached = 0
      for (let i = 0; i < CLUSTER_LOOP_CAP; i++) {
        const out = await postAdmin("/api/admin/cluster", secret, {
          action: "rebuild",
          mode: "semantic",
          cursor,
          limit: 500,
        })
        processed += out.processed ?? 0
        attached += out.attached ?? 0
        cursor = out.nextCursor ?? null
        if (out.done || !cursor) {
          return `processed ${processed}, attached ${attached}${out.refreshedMvs ? ", MVs refreshed" : ""}`
        }
      }
      return `processed ${processed} (loop cap hit — run again to continue)`
    },
  },
  {
    key: "family",
    label: "5 · Stage 4b families",
    description: "Classify one batch of pending clusters into families.",
    tabHref: "/admin?tab=family-classification",
    coverageSelector: (r) => r.coverage.stage4bFamily,
    run: async (secret) => {
      const out = await postAdmin("/api/admin/family-classification", secret, { limit: 5 })
      return `classified ${out.classified ?? 0} cluster(s)`
    },
  },
  {
    key: "refresh-mvs",
    label: "6 · Refresh materialized views",
    description: "Publish base-table state to the dashboard (always the last step).",
    tabHref: "/admin?tab=schema",
    coverageSelector: () => null,
    run: async (secret) => {
      const out = await postAdmin("/api/admin/refresh-views", secret)
      return `refreshed in ${out.durationMs ?? "?"}ms`
    },
  },
]

interface StepRun {
  state: "idle" | "running" | "done" | "error"
  summary?: string
  delta?: string | null
}

function TrueUpRail({
  secret,
  report,
  onAfterStep,
}: {
  secret: string
  report: PipelineHealthReport | null
  onAfterStep: () => Promise<PipelineHealthReport | null>
}) {
  const [runs, setRuns] = useState<Record<string, StepRun>>({})
  const anyRunning = Object.values(runs).some((r) => r.state === "running")

  const runStep = useCallback(
    async (step: TrueUpStep) => {
      if (!secret && process.env.NODE_ENV === "production") return
      const before = report ? step.coverageSelector(report) : null
      setRuns((prev) => ({ ...prev, [step.key]: { state: "running" } }))
      try {
        const summary = await step.run(secret)
        const fresh = await onAfterStep()
        const after = fresh ? step.coverageSelector(fresh) : null
        setRuns((prev) => ({
          ...prev,
          [step.key]: { state: "done", summary, delta: coverageDelta(before, after) },
        }))
      } catch (e) {
        if (shouldLogAdminClientError(e)) {
          logClientError(e, "admin-true-up-step-failed", { step: step.key })
        }
        setRuns((prev) => ({
          ...prev,
          [step.key]: { state: "error", summary: e instanceof Error ? e.message : String(e) },
        }))
      }
    },
    [secret, report, onAfterStep],
  )

  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">
        Dependency order — each step feeds the next. Buttons call the same routes
        as the per-stage tabs; use the tab for full controls.
      </p>
      {TRUE_UP_STEPS.map((step) => {
        const run = runs[step.key] ?? { state: "idle" as const }
        const gateWarning = report && step.gate ? step.gate(report) : null
        return (
          <div key={step.key} className="rounded-md border p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-sm font-medium">{step.label}</p>
                <p className="text-xs text-muted-foreground">{step.description}</p>
              </div>
              <div className="flex items-center gap-2">
                <Link
                  href={step.tabHref}
                  className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
                >
                  Full controls
                </Link>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={anyRunning}
                  onClick={() => void runStep(step)}
                >
                  {run.state === "running" ? (
                    <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                  ) : (
                    <Play className="mr-1 h-3 w-3" />
                  )}
                  Run
                </Button>
              </div>
            </div>
            {gateWarning ? (
              <p className="mt-1 text-xs text-amber-600 dark:text-amber-500">⚠ {gateWarning}</p>
            ) : null}
            {run.state === "done" ? (
              <p className="mt-1 text-xs text-muted-foreground">
                ✓ {run.summary}
                {run.delta ? ` · coverage ${run.delta}` : ""}
              </p>
            ) : null}
            {run.state === "error" ? (
              <p className="mt-1 text-xs text-destructive">✗ {run.summary}</p>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

// ============================================================================
// Panel
// ============================================================================

export function PipelineHealthPanel({ secret }: { secret: string }) {
  const [report, setReport] = useState<PipelineHealthReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const fetchReport = useCallback(async (): Promise<PipelineHealthReport | null> => {
    try {
      const res = await fetch("/api/admin/pipeline-health", { headers: authHeaders(secret) })
      if (!res.ok) throw makeAdminHttpError(res.status, await explainAdminFailure(res))
      const payload = (await res.json()) as PipelineHealthReport
      setReport(payload)
      setError(null)
      return payload
    } catch (e) {
      if (shouldLogAdminClientError(e)) {
        logClientError(e, "admin-pipeline-health-fetch-failed")
      }
      setError(e instanceof Error ? e.message : String(e))
      return null
    }
  }, [secret])

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      await fetchReport()
    } finally {
      setLoading(false)
    }
  }, [fetchReport])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const failureTotal = useMemo(() => {
    if (!report) return 0
    return Object.values(report.events.byStage).reduce((acc, s) => acc + s.failed, 0)
  }, [report])

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex flex-row items-start justify-between gap-2">
          <div>
            <CardTitle>Pipeline coverage</CardTitle>
            <CardDescription>
              Per-stage coverage at current algorithm versions
              {report ? ` · ${fmtCount(report.totals.observations)} observations, ${fmtCount(report.totals.activeClusters)} active clusters` : ""}
              {report ? ` · window ${report.windowHours}h` : ""}
            </CardDescription>
          </div>
          <Button size="sm" variant="outline" disabled={loading} onClick={() => void refresh()}>
            {loading ? (
              <Loader2 className="mr-1 h-3 w-3 animate-spin" />
            ) : (
              <RefreshCw className="mr-1 h-3 w-3" />
            )}
            Refresh
          </Button>
        </CardHeader>
        <CardContent className="space-y-4">
          {error ? (
            <Alert variant="destructive">
              <AlertTriangle className="h-4 w-4" />
              <AlertTitle>Health fetch failed</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
          {report ? <OpsStrip report={report} /> : null}
          {report ? <CoverageGrid report={report} /> : null}
          {!report && !error ? (
            <p className="text-sm text-muted-foreground">Loading pipeline health…</p>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>True-up</CardTitle>
          <CardDescription>
            Run the pipeline stages in dependency order until every coverage bar is
            green, then refresh the MVs. Each step shows a before → after coverage delta.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <TrueUpRail secret={secret} report={report} onAfterStep={fetchReport} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Recent failures</CardTitle>
          <CardDescription>
            Non-success processing events in the window ({failureTotal} failed
            event(s) across all stages) — the detail that used to live only in
            Vercel logs.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {report ? (
            <FailuresFeed report={report} />
          ) : (
            <p className="text-sm text-muted-foreground">—</p>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
