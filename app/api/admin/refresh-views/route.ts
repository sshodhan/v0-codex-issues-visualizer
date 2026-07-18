import { NextRequest, NextResponse } from "next/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { requireAdminSecret } from "@/lib/admin/auth"
import { logServer, logServerError } from "@/lib/error-tracking/server-logger"

// Manual materialized-view refresh. Every other invocation of
// refresh_materialized_views() is a side effect of some larger run
// (scrape cron tail, cluster rebuild final chunk, backfill end) — until
// this route there was no way for an operator to publish base-table
// state to the dashboard directly, which is the last step of every
// true-up sequence (see the admin Pipeline Health tab).
export const maxDuration = 60

export async function POST(request: NextRequest) {
  const authErr = requireAdminSecret(request)
  if (authErr) return authErr

  const supabase = createAdminClient()
  const startedAt = Date.now()

  const { error } = await supabase.rpc("refresh_materialized_views")
  const durationMs = Date.now() - startedAt

  if (error) {
    logServerError("admin-refresh-views", "rpc_failed", error, { durationMs })
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  logServer({
    component: "admin-refresh-views",
    event: "views_refreshed",
    level: "info",
    data: { duration_ms: durationMs },
  })

  return NextResponse.json(
    { ok: true, refreshedAt: new Date().toISOString(), durationMs },
    { headers: { "cache-control": "no-store" } },
  )
}
