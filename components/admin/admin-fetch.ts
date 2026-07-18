// Shared client-side helpers for calling /api/admin/* routes from admin
// panels. Extracted verbatim from app/admin/page.tsx so extracted panel
// components (components/admin/*) and the page use one copy — the error
// copy in explainAdminFailure is operator-facing and must not drift
// between surfaces.

export function authHeaders(secret: string): HeadersInit {
  const h: Record<string, string> = { "content-type": "application/json" }
  if (secret) h["x-admin-secret"] = secret
  return h
}

// Map failed admin responses to operator-friendly text. 401 and 503 are
// the secret-config failure modes that benefit the most from plain words
// pointing at the header input.
export async function explainAdminFailure(res: Response): Promise<string> {
  if (res.status === 401) {
    return "Admin secret required — paste it in the x-admin-secret field above."
  }
  if (res.status === 503) {
    return "ADMIN_SECRET is not configured on the server. Set the env var and redeploy."
  }
  if (res.status === 504) {
    // Vercel's generic 504 for exceeded maxDuration — classify batches
    // hit this when OpenAI latency + MV refresh blow past the function
    // cap (300s on Pro). Actionable message beats the raw
    // FUNCTION_INVOCATION_TIMEOUT.
    return (
      "Request timed out at the Vercel function limit. For classify-backfill this usually means the batch " +
      "was larger than gpt-5-mini can finish in time — reduce the batch limit (try 5), or avoid running while " +
      "the 03:00 UTC cron tick is active. Try again; nothing was committed."
    )
  }
  let body = ""
  try {
    body = (await res.text()).slice(0, 200)
  } catch {
    // ignore
  }
  return body ? `HTTP ${res.status}: ${body}` : `HTTP ${res.status}`
}

export function makeAdminHttpError(status: number, message: string) {
  const err = new Error(message) as Error & { status?: number }
  err.status = status
  return err
}

export function shouldLogAdminClientError(error: unknown) {
  const status = (error as { status?: number })?.status
  // 401/403 are expected until the operator provides x-admin-secret.
  return status !== 401 && status !== 403
}
