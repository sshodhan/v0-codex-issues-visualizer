import test from "node:test"
import assert from "node:assert/strict"

import {
  aggregateProcessingEvents,
  classifyEventStatus,
  clampWindowHours,
  coverageOf,
  PROCESSING_STAGES,
} from "../lib/admin/pipeline-health.ts"

// ============================================================================
// classifyEventStatus — conservative freeform-status bucketing.
// ============================================================================

test("classifyEventStatus buckets known and unknown statuses", () => {
  assert.equal(classifyEventStatus("completed"), "completed")
  assert.equal(classifyEventStatus("semantic_attached"), "completed")
  assert.equal(classifyEventStatus("fallback_attached"), "completed")
  assert.equal(classifyEventStatus("stale"), "stale")
  assert.equal(classifyEventStatus("failed"), "failed")
  assert.equal(classifyEventStatus("failed_constraint"), "failed")
  assert.equal(classifyEventStatus("embedding_api_error"), "failed")
  // Unknown statuses land in `other`, never guessed into a bucket.
  assert.equal(classifyEventStatus("queued"), "other")
  assert.equal(classifyEventStatus(""), "other")
})

// ============================================================================
// aggregateProcessingEvents — zero-fill, byStatus exactness, last-seen.
// ============================================================================

test("aggregateProcessingEvents zero-fills all five stages", () => {
  const byStage = aggregateProcessingEvents([])
  assert.deepEqual(Object.keys(byStage).sort(), [...PROCESSING_STAGES].sort())
  for (const stage of PROCESSING_STAGES) {
    assert.deepEqual(byStage[stage], {
      completed: 0,
      failed: 0,
      stale: 0,
      other: 0,
      byStatus: {},
      lastEventAt: null,
      lastEventStatus: null,
      lastFailureAt: null,
    })
  }
})

test("aggregateProcessingEvents counts buckets and exact statuses per stage", () => {
  const byStage = aggregateProcessingEvents(
    [
      { stage: "embedding", status: "completed" },
      { stage: "embedding", status: "failed" },
      { stage: "embedding", status: "failed" },
      { stage: "embedding", status: "stale" },
      { stage: "clustering", status: "semantic_attached" },
      { stage: "clustering", status: "fallback_attached" },
      { stage: "classification", status: "queued" },
      // Unknown stage rows are ignored rather than corrupting the grid.
      { stage: "not-a-stage", status: "completed" },
    ],
    { embedding: { created_at: "2026-07-17T00:00:00Z", status: "failed" } },
    { embedding: { created_at: "2026-07-16T00:00:00Z", status: "failed" } },
  )

  assert.equal(byStage.embedding.completed, 1)
  assert.equal(byStage.embedding.failed, 2)
  assert.equal(byStage.embedding.stale, 1)
  assert.deepEqual(byStage.embedding.byStatus, { completed: 1, failed: 2, stale: 1 })
  assert.equal(byStage.embedding.lastEventAt, "2026-07-17T00:00:00Z")
  assert.equal(byStage.embedding.lastFailureAt, "2026-07-16T00:00:00Z")

  assert.equal(byStage.clustering.completed, 2)
  assert.equal(byStage.classification.other, 1)
  assert.equal(byStage.review.completed, 0)
})

// ============================================================================
// coverageOf — null propagation. A failed query must render "—", never 0.
// ============================================================================

test("coverageOf computes pct and propagates nulls", () => {
  assert.deepEqual(coverageOf(78, 487), { covered: 78, total: 487, pct: 16 })
  assert.deepEqual(coverageOf(487, 487), { covered: 487, total: 487, pct: 100 })

  // Failed numerator or denominator → pct null, never a number.
  assert.equal(coverageOf(null, 487).pct, null)
  assert.equal(coverageOf(78, null).pct, null)

  // 0/0 must NOT claim 100% (or 0%) of nothing.
  assert.equal(coverageOf(0, 0).pct, null)

  const flagged = coverageOf(1, 2, { mvBacked: true, error: "boom" })
  assert.equal(flagged.mvBacked, true)
  assert.equal(flagged.error, "boom")
  assert.equal(flagged.pct, 50)
})

// ============================================================================
// clampWindowHours — bad input falls back, extremes clamp.
// ============================================================================

test("clampWindowHours defaults and clamps", () => {
  assert.equal(clampWindowHours(null), 72)
  assert.equal(clampWindowHours(undefined), 72)
  assert.equal(clampWindowHours("abc"), 72)
  assert.equal(clampWindowHours("-5"), 72)
  assert.equal(clampWindowHours("0"), 72)
  assert.equal(clampWindowHours("24"), 24)
  assert.equal(clampWindowHours("0.4"), 1)
  assert.equal(clampWindowHours("1.4"), 1)
  assert.equal(clampWindowHours("99999"), 720)
})
