import { NextResponse } from "next/server"
import { runAllScrapers } from "@/lib/scrapers"

// 300s to match /api/cron/scrape — the run includes classification,
// clustering, and the MV refresh, which together exceed 60s.
export const maxDuration = 300

export async function POST() {
  try {
    const result = await runAllScrapers()

    return NextResponse.json({
      success: true,
      message: `Scraped ${result.total} issues, added/updated ${result.added}`,
      ...result,
    })
  } catch (error) {
    console.error("Scrape error:", error)
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
      },
      { status: 500 }
    )
  }
}
