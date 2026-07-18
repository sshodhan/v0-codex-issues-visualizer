import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const src = readFileSync(new URL("../lib/scrapers/index.ts", import.meta.url), "utf8")

test("runScraper batches semantic candidates before clustering (no per-item clustering)", () => {
  const runScraperStart = src.indexOf("export async function runScraper")
  assert.ok(runScraperStart >= 0, "runScraper function should exist")
  const runScraperBody = src.slice(runScraperStart)

  assert.match(
    runScraperBody,
    /semanticCandidates\.push\(persisted\.semanticObservation\)/,
    "runScraper should accumulate semantic candidates from each new observation",
  )
  // The batched clustering call moved into the shared post-scrape
  // pipeline tail (runPostScrapePipeline), which runScraper invokes
  // with the accumulated semanticCandidates. The invariant is the
  // same: one batched call per run, never per-item.
  assert.match(
    runScraperBody,
    /runPostScrapePipeline\(\s*supabase,\s*classificationCandidates,\s*semanticCandidates,\s*`runScraper:\$\{slug\}`,?\s*\)/,
    "runScraper should route semanticCandidates through the shared post-scrape pipeline",
  )
  assert.doesNotMatch(
    runScraperBody,
    /runSemanticClusteringForBatch\(supabase,\s*\[\s*\{/,
    "runScraper must not regress to per-item semantic clustering calls",
  )

  const pipelineStart = src.indexOf("async function runPostScrapePipeline")
  assert.ok(pipelineStart >= 0, "runPostScrapePipeline helper should exist")
  const pipelineBody = src.slice(pipelineStart, src.indexOf("export async function runAllScrapers"))
  assert.match(
    pipelineBody,
    /runPostLoopSemanticClustering\(supabase,\s*semanticCandidates,\s*context\)/,
    "post-scrape pipeline should invoke post-loop batched clustering with semanticCandidates",
  )
  assert.match(
    pipelineBody,
    /finally \{[\s\S]*refreshMaterializedViews\(supabase\)/,
    "post-scrape pipeline must refresh MVs in finally so partial runs still publish",
  )
})

test("post-loop semantic helper keeps clustering failure contained", () => {
  assert.match(
    src,
    /export async function runPostLoopSemanticClustering[\s\S]*?try \{[\s\S]*?runBatch\([\s\S]*?\} catch \(error\) \{[\s\S]*?console\.error/s,
    "post-loop helper should catch clustering errors and log them",
  )
})
