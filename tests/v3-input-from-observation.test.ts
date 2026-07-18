import test from "node:test"
import assert from "node:assert/strict"

import { buildV3InputFromObservation } from "../lib/embeddings/v3-input-from-observation.ts"

// ============================================================================
// Mock Supabase client.
//
// The fetcher does five `from(...)` chains in parallel, each returning
// either { data, error: null } or { data: null, error: ... }. We mock
// just enough surface area to drive the assembler's branches without a
// real DB. Each mock returns a chainable object that captures the
// query and resolves to a configured payload.
// ============================================================================

type MockResponse<T> = { data: T | null; error: { message: string; code?: string } | null }

interface MockTableConfig<T = any> {
  response: MockResponse<T>
}

// Real column lists per table, mirroring the SQL migrations. The mock
// rejects any select()/order() column not present here with a
// PostgREST-style 42703 error — exactly what production returned when
// the assembler queried category_assignments.assigned_at and
// classifications.primary_tag (neither exists; llm_primary_tag is
// derived as tags[1] in the MV only). A permissive mock let that ship,
// so schema fidelity is now part of the harness.
//   category_assignments  — scripts/007 §category_assignments
//   bug_fingerprints      — scripts/013
//   classifications       — scripts/007 §classifications
//   classification_reviews — scripts/007 + 020 (adds subcategory)
const TABLE_COLUMNS: Record<string, Set<string>> = {
  category_assignments: new Set([
    "id", "observation_id", "algorithm_version", "category_id", "confidence", "computed_at",
  ]),
  bug_fingerprints: new Set([
    "id", "observation_id", "algorithm_version", "error_code", "top_stack_frame",
    "top_stack_frame_hash", "cli_version", "os", "shell", "editor", "model_id",
    "repro_markers", "keyword_presence", "cluster_key_compound", "computed_at",
  ]),
  classifications: new Set([
    "id", "observation_id", "prior_classification_id", "report_text", "category",
    "subcategory", "severity", "status", "reproducibility", "impact", "confidence",
    "summary", "root_cause_hypothesis", "suggested_fix", "evidence_quotes",
    "alternate_categories", "tags", "needs_human_review", "review_reasons",
    "model_used", "created_at",
  ]),
  classification_reviews: new Set([
    "id", "classification_id", "status", "category", "subcategory", "severity",
    "needs_human_review", "reviewer_notes", "reviewed_by", "reviewed_at",
  ]),
}

function unknownColumnError(table: string, column: string): MockResponse<never> {
  return {
    data: null,
    error: { message: `column ${table}.${column} does not exist`, code: "42703" },
  }
}

function makeMockClient(tables: Record<string, MockTableConfig>): any {
  return {
    from(tableName: string) {
      const config = tables[tableName] ?? { response: { data: null, error: null } }
      const knownColumns = TABLE_COLUMNS[tableName]
      // First schema violation wins; embedded-relation tokens
      // (`categories!inner(slug)`) and dotted filter paths
      // (`classifications.observation_id`) are out of scope.
      let schemaError: MockResponse<never> | null = null
      const checkColumn = (column: string) => {
        if (schemaError || !knownColumns) return
        if (column.includes("(") || column.includes(".")) return
        if (!knownColumns.has(column)) schemaError = unknownColumnError(tableName, column)
      }

      const resolve = () => Promise.resolve(schemaError ?? config.response)
      const builder: any = {
        select: (columns?: string) => {
          for (const token of (columns ?? "").split(",")) {
            const trimmed = token.trim()
            if (trimmed && trimmed !== "*") checkColumn(trimmed)
          }
          return builder
        },
        eq: (column: string) => {
          checkColumn(column)
          return builder
        },
        in: () => builder,
        order: (column: string) => {
          checkColumn(column)
          return builder
        },
        limit: () => builder,
        is: () => builder,
        gte: () => builder,
        maybeSingle: resolve,
        then: (onFulfilled: (r: MockResponse<any>) => any) => resolve().then(onFulfilled),
      }
      return builder
    },
    rpc: () => Promise.resolve({ data: null, error: null }),
  }
}

// ============================================================================
// Schema-guard regression — the mock must reject the exact column names
// whose absence broke every v3 side-table lookup in production
// (order by category_assignments.assigned_at, select of
// classifications.primary_tag). If someone reintroduces them, the
// happy-path test below fails with lookup "failed" instead of "found".
// ============================================================================

test("schema-guard mock rejects the pre-fix column names with 42703", async () => {
  const client = makeMockClient({})

  const orderRes = await client
    .from("category_assignments")
    .select("category_id")
    .order("assigned_at", { ascending: false })
    .maybeSingle()
  assert.equal(orderRes.error?.code, "42703")
  assert.match(orderRes.error?.message ?? "", /assigned_at does not exist/)

  const selectRes = await client
    .from("classifications")
    .select("category, primary_tag")
    .maybeSingle()
  assert.equal(selectRes.error?.code, "42703")
  assert.match(selectRes.error?.message ?? "", /primary_tag does not exist/)
})

// ============================================================================
// Happy path — every side table returns data. The v3 helper should
// produce a fully-populated tier-ordered output.
// ============================================================================

test("buildV3InputFromObservation: fully-populated row produces full v3 text", async () => {
  const supabase = makeMockClient({
    category_assignments: {
      response: { data: { category_id: "cat-1", categories: { slug: "performance" } }, error: null },
    },
    bug_fingerprints: {
      response: {
        data: {
          error_code: "TIMEOUT",
          top_stack_frame: "save_handler",
          cli_version: "0.10.4",
          os: "macos",
          shell: "zsh",
          editor: "vscode",
          model_id: "gpt-4o",
          repro_markers: 3,
        },
        error: null,
      },
    },
    classifications: {
      response: {
        data: {
          category: "bugs",
          subcategory: "ui-freeze",
          severity: "high",
          confidence: 0.9,
          reproducibility: "always",
          impact: "single-user",
          tags: ["alpha", "beta"],
          created_at: "2026-05-01T00:00:00Z",
        },
        error: null,
      },
    },
    classification_reviews: {
      response: {
        data: { category: null, subcategory: null, severity: null, status: null, needs_human_review: false, reviewed_at: null, classifications: { observation_id: "obs-1" } },
        error: null,
      },
    },
  })

  const result = await buildV3InputFromObservation(supabase, {
    id: "obs-1",
    title: "App freezes on save",
    content: "Body content",
  })

  // Tier 1 — primary signals
  assert.match(result.text, /^Title: App freezes on save$/m)
  assert.match(result.text, /^Summary: Body content$/m)
  assert.match(result.text, /^Topic: performance$/m)
  assert.match(result.text, /^Category: bugs$/m)
  assert.match(result.text, /^Subcategory: ui-freeze$/m)
  assert.match(result.text, /^Tags: alpha, beta$/m)

  // Tier 2 — secondary
  assert.match(result.text, /^Severity: high$/m)
  assert.match(result.text, /^Reproducibility: always$/m)
  assert.match(result.text, /^Impact: single-user$/m)
  assert.match(result.text, /^Confidence: high$/m)

  // Tier 3 — supportive (collapsed)
  assert.match(result.text, /^Environment: cli=0\.10\.4 os=macos shell=zsh editor=vscode model=gpt-4o$/m)
  assert.match(result.text, /^Error: TIMEOUT$/m)
  assert.match(result.text, /^Stack: save_handler$/m)
  assert.match(result.text, /^Repro markers: 3$/m)

  // Side-table summary reflects full success
  assert.equal(result.sideTableSummary.topic_lookup, "found")
  assert.equal(result.sideTableSummary.fingerprint_lookup, "found")
  assert.equal(result.sideTableSummary.classification_lookup, "found")
  assert.equal(result.sideTableSummary.review_lookup, "found")
})

// ============================================================================
// Best-effort degradation — failed side-table queries don't throw.
// ============================================================================

test("buildV3InputFromObservation: classification lookup failure degrades to Tier 1 minus LLM", async () => {
  const supabase = makeMockClient({
    category_assignments: {
      response: { data: { categories: { slug: "performance" } }, error: null },
    },
    bug_fingerprints: {
      response: { data: null, error: null }, // no fingerprint row
    },
    classifications: {
      response: { data: null, error: { message: "lookup failed" } }, // failed
    },
    classification_reviews: {
      response: { data: null, error: null },
    },
  })

  const result = await buildV3InputFromObservation(supabase, {
    id: "obs-2",
    title: "T",
    content: null,
  })

  // Title + Topic still present
  assert.match(result.text, /^Title: T$/m)
  assert.match(result.text, /^Topic: performance$/m)

  // No LLM-derived lines (classification failed → fields all null →
  // canUseTaxonomySignals returns false)
  assert.doesNotMatch(result.text, /^Category:/m)
  assert.doesNotMatch(result.text, /^Subcategory:/m)
  assert.doesNotMatch(result.text, /^Tags:/m)
  assert.doesNotMatch(result.text, /^Severity:/m)
  assert.doesNotMatch(result.text, /^Confidence:/m)

  // No fingerprint lines (no row)
  assert.doesNotMatch(result.text, /^Environment:/m)
  assert.doesNotMatch(result.text, /^Error:/m)
  assert.doesNotMatch(result.text, /^Stack:/m)

  // Side-table summary reflects the failure
  assert.equal(result.sideTableSummary.classification_lookup, "failed")
  assert.equal(result.sideTableSummary.fingerprint_lookup, "not_found")
})

// ============================================================================
// Review override propagates — reviewer_category > llm_category in v3 text.
// ============================================================================

test("buildV3InputFromObservation: reviewer override beats LLM category", async () => {
  const supabase = makeMockClient({
    category_assignments: {
      response: { data: { categories: { slug: "performance" } }, error: null },
    },
    bug_fingerprints: { response: { data: null, error: null } },
    classifications: {
      response: {
        data: {
          category: "bugs",
          subcategory: "other",
          severity: "medium",
          confidence: 0.9,
          reproducibility: null,
          impact: null,
          tags: [],
          created_at: "2026-05-01",
        },
        error: null,
      },
    },
    classification_reviews: {
      response: {
        data: {
          category: "usability",
          subcategory: "keyboard-shortcuts",
          severity: null,
          status: null,
          needs_human_review: false,
          reviewed_at: "2026-05-01",
          classifications: { observation_id: "obs-3" },
        },
        error: null,
      },
    },
  })

  const result = await buildV3InputFromObservation(supabase, {
    id: "obs-3",
    title: "T",
    content: null,
  })

  // Reviewer override won
  assert.match(result.text, /^Category: usability$/m)
  assert.match(result.text, /^Subcategory: keyboard-shortcuts$/m)
  // LLM-original NOT in output
  assert.doesNotMatch(result.text, /^Category: bugs$/m)
  assert.doesNotMatch(result.text, /^Subcategory: other$/m)
})

// ============================================================================
// Review-flagged status omits Tier 1 LLM AND Tier 2 scalars.
// ============================================================================

test("buildV3InputFromObservation: review-flagged status gates all LLM-sourced lines", async () => {
  const supabase = makeMockClient({
    category_assignments: { response: { data: { categories: { slug: "performance" } }, error: null } },
    bug_fingerprints: { response: { data: null, error: null } },
    classifications: {
      response: {
        data: {
          category: "bugs",
          subcategory: "ui",
          severity: "high",
          confidence: 0.9,
          reproducibility: "always",
          impact: "single-user",
          tags: ["alpha"],
          created_at: "2026-05-01",
        },
        error: null,
      },
    },
    classification_reviews: {
      response: {
        data: {
          category: null,
          subcategory: null,
          severity: null,
          status: "rejected",
          needs_human_review: true,
          reviewed_at: "2026-05-01",
          classifications: { observation_id: "obs-4" },
        },
        error: null,
      },
    },
  })

  const result = await buildV3InputFromObservation(supabase, {
    id: "obs-4",
    title: "T",
    content: null,
  })

  // Title + Topic still emitted (not LLM-derived)
  assert.match(result.text, /^Title: T$/m)
  assert.match(result.text, /^Topic: performance$/m)

  // ALL LLM signals (Tier 1 + Tier 2) gated out by review_flagged
  assert.doesNotMatch(result.text, /^Category:/m)
  assert.doesNotMatch(result.text, /^Subcategory:/m)
  assert.doesNotMatch(result.text, /^Tags:/m)
  assert.doesNotMatch(result.text, /^Severity:/m)
  assert.doesNotMatch(result.text, /^Reproducibility:/m)
  assert.doesNotMatch(result.text, /^Impact:/m)
  assert.doesNotMatch(result.text, /^Confidence:/m)
})

// ============================================================================
// Title-only fallback — every side-table empty.
// ============================================================================

test("buildV3InputFromObservation: title-only when nothing else available", async () => {
  const supabase = makeMockClient({}) // all tables return { data: null, error: null }

  const result = await buildV3InputFromObservation(supabase, {
    id: "obs-5",
    title: "Crash",
    content: null,
  })

  // Just Title — no Topic, no LLM, no fingerprint
  assert.equal(result.text, "Title: Crash")

  assert.equal(result.sideTableSummary.topic_lookup, "not_found")
  assert.equal(result.sideTableSummary.fingerprint_lookup, "not_found")
  assert.equal(result.sideTableSummary.classification_lookup, "not_found")
  assert.equal(result.sideTableSummary.review_lookup, "not_found")
})
