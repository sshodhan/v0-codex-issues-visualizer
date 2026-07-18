import test from "node:test"
import assert from "node:assert/strict"

import {
  MIN_IMPACT_SCORE,
  applyImpactThreshold,
  clampMinImpact,
} from "../lib/classification/run-backfill-constants.ts"

// The admin panel lets operators lower the impact-score threshold to
// preview what a more permissive classify-backfill policy would pick
// up. The helper that accepts the override must clamp the input
// defensively so no request ever reaches the DB query with a value
// outside the documented 0..10 range.

test("clampMinImpact returns the default when input is undefined", () => {
  // The daily cron and the dashboard-banner path both hit this branch —
  // they never pass an override, and must get the policy default.
  assert.equal(clampMinImpact(undefined), MIN_IMPACT_SCORE)
})

test("clampMinImpact returns the default when input is null", () => {
  assert.equal(clampMinImpact(null), MIN_IMPACT_SCORE)
})

test("clampMinImpact returns the default when input is NaN", () => {
  assert.equal(clampMinImpact(Number.NaN), MIN_IMPACT_SCORE)
})

test("clampMinImpact returns the default when input is Infinity", () => {
  assert.equal(clampMinImpact(Number.POSITIVE_INFINITY), MIN_IMPACT_SCORE)
  assert.equal(clampMinImpact(Number.NEGATIVE_INFINITY), MIN_IMPACT_SCORE)
})

test("clampMinImpact clamps negative inputs to 0", () => {
  // Operator typos "-5" — we don't want that to pass through as an
  // always-true filter. 0 is the most permissive legal value.
  assert.equal(clampMinImpact(-5), 0)
  assert.equal(clampMinImpact(-0.1), 0)
})

test("clampMinImpact clamps inputs above 10 to 10", () => {
  // Impact score is on a 0..10 scale. A threshold above the max is
  // nonsense — clamp so the query still executes with a valid filter.
  assert.equal(clampMinImpact(11), 10)
  assert.equal(clampMinImpact(100), 10)
})

test("clampMinImpact rounds to one decimal place", () => {
  // Impact scores have one-decimal precision (see docs/SCORING.md).
  // Thresholds must match so a "4.84" input doesn't silently exclude
  // rows that scored exactly 4.8.
  assert.equal(clampMinImpact(4.84), 4.8)
  assert.equal(clampMinImpact(4.85), 4.9)
  assert.equal(clampMinImpact(6.12), 6.1)
})

test("clampMinImpact preserves exact integer and one-decimal values", () => {
  assert.equal(clampMinImpact(0), 0)
  assert.equal(clampMinImpact(6), 6)
  assert.equal(clampMinImpact(10), 10)
  assert.equal(clampMinImpact(4.8), 4.8)
  assert.equal(clampMinImpact(MIN_IMPACT_SCORE), MIN_IMPACT_SCORE)
})

// ---------------------------------------------------------------------------
// applyImpactThreshold — the NULL-semantics pin flagged as a follow-up in
// PR #203. Postgres evaluates `NULL >= 0` to NULL (falsy in WHERE), so a
// `.gte("impact_score", 0)` filter silently excludes every row whose
// impact score hasn't been computed. The contract: threshold = 0 means
// "no filter at all" (NULL-impact rows INCLUDED); threshold > 0 means a
// strict `.gte` (NULL-impact rows excluded, matching the cron's intent).
// Both the backfill candidate query and /api/classifications/stats'
// highImpactPending count go through this helper — this test is what
// keeps them from drifting apart again.
// ---------------------------------------------------------------------------

interface RecordedGte {
  column: string
  value: number
}

function makeRecordingQuery() {
  const calls: RecordedGte[] = []
  const query = {
    gte(column: string, value: number) {
      calls.push({ column, value })
      return query
    },
  }
  return { query, calls }
}

test("applyImpactThreshold with threshold = 0 applies NO filter (NULL-impact rows included)", () => {
  const { query, calls } = makeRecordingQuery()
  const result = applyImpactThreshold(query, 0)
  assert.equal(result, query)
  assert.deepEqual(calls, [])
})

test("applyImpactThreshold with threshold > 0 applies a strict gte on impact_score", () => {
  const { query, calls } = makeRecordingQuery()
  applyImpactThreshold(query, MIN_IMPACT_SCORE)
  assert.deepEqual(calls, [{ column: "impact_score", value: MIN_IMPACT_SCORE }])
})

test("applyImpactThreshold treats negative thresholds like 0 (no filter)", () => {
  // clampMinImpact prevents negatives from reaching here in practice,
  // but the helper itself must not emit `.gte("impact_score", -1)` —
  // that would still exclude NULL-impact rows while claiming permissiveness.
  const { query, calls } = makeRecordingQuery()
  applyImpactThreshold(query, -1)
  assert.deepEqual(calls, [])
})
