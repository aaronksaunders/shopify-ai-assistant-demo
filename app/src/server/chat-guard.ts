// Server-only: the single gate in front of POST /api/chat. Nothing reaches `next` unless every
// check passes, and `next` calls `startChat` before it calls the model.
//
// Order, cheapest and least abusable first:
//   1. Preflight: OPTIONS is answered by the CORS helper and never counted against any limit.
//   2. Origin: a present Origin header must be in the allowlist. That includes the web demo page's
//      own origin: browsers send Origin on same-origin POSTs, and request.url can't vouch for it
//      because it is built from the caller's Host header. No Origin header (native HTTP, curl)
//      passes on to auth.
//   3. Per-IP rate limit (RateLimiter, requestsPerMinute per 60 s), before any HMAC work.
//   4. authorize(request) -> subject, or 401.
//   5. Per-subject rate limit (RateLimiter, requestsPerMinute per 60 s), so rotating IPs doesn't help.
//   6. Daily limits, looked at but not counted: per IP, per subject and the global cap. A caller
//      who is already over one goes no further.
//   7. next(subject, startChat); the CORS response headers for the origin are added to its response.
//
// A chat is counted against the daily limits only when `next` calls `startChat`, once it knows the
// request is one it will send to the model. Otherwise one client could use up everyone's day with
// requests that cost nothing. The per-caller quotas are a small part of the global cap, so that
// one caller can't use it all. The per-subject one is weak alone (a caller can get a new session),
// so the per-IP one does most of the work; for IPv6 it is counted per /48.
//
// A determined caller with enough addresses (about 20 at the defaults) can still use up the global
// cap and turn the chat off for everyone until the window ends.
//
// The daily cap is NOT a spending limit. It is held in memory, per process: it resets on every
// restart or deploy, and each instance has its own. It also counts requests, not tokens, and one
// request can run up to 8 model iterations. Set a spend limit with the model provider; that is the
// real backstop on cost.
//
// An `authorize` that throws counts as a rejection (401): the gate fails closed.
//
// Rejections are passed to `renderRejection` (default: a text/plain Response with the status,
// the message as body, CORS headers, `Retry-After` when retryAfterSeconds is set, and
// `WWW-Authenticate: Bearer` for 401).

import { dailyQuotaKey } from './client-ip'
import { createCors } from './cors'
import { RateLimiter } from './limits'

export type RejectionReason = 'origin' | 'unauthorized' | 'rate_limited' | 'daily_quota' | 'daily_cap'

export interface Rejection {
  reason: RejectionReason
  /** 403 origin, 401 unauthorized, 429 rate_limited and daily_quota, 503 daily_cap. */
  status: 403 | 401 | 429 | 503
  /** Short message safe to show the visitor. */
  message: string
  /** Seconds until retry, for rate_limited, daily_quota and daily_cap. */
  retryAfterSeconds?: number
  /** CORS headers for the request's origin (Vary always; Allow-Origin if allowed). */
  headers: Headers
}

export interface ChatGuardOptions {
  /** Returns a stable subject for quota keys, or null to reject (e.g. SessionTokens.authorize). */
  authorize: (request: Request) => Promise<{ subject: string } | null>
  /** Exact-match CORS allowlist (see cors.ts), including the web page's own origin. */
  allowedOrigins: readonly string[]
  /** Requests per minute, applied separately per IP and per subject. */
  requestsPerMinute: number
  /** Chats per 24 h window across all callers, per process (see the note at the top). */
  dailyRequestCap: number
  /** Chats per 24 h window for one IPv4 address or IPv6 /48. No limit if unset. */
  dailyRequestsPerIp?: number
  /** Chats per 24 h window for one subject. No limit if unset. */
  dailyRequestsPerSubject?: number
  /** Clock in milliseconds, for tests. Defaults to Date.now. */
  now?: () => number
  /** Turns a rejection into a Response. chat.ts can render these as SSE RUN_ERROR events. */
  renderRejection?: (rejection: Rejection) => Response
}

export type ChatGuard = (
  request: Request,
  context: { clientIp: string },
  next: (subject: string, startChat: StartChat) => Promise<Response>,
) => Promise<Response>

/**
 * Counts one chat against the daily limits. Call it just before the model.
 * @returns null if the chat may start; otherwise the rejection to send, with nothing counted.
 */
export type StartChat = () => Response | null

/**
 * Builds the guard. Limits are held in memory per guard instance.
 * Each 60 s or 24 h window starts at the first request counted in it, not at a calendar boundary.
 * `dailyRequestCap: 0` is the kill switch: every request is rejected with `daily_cap`.
 * @throws synchronously if requestsPerMinute or a per-caller daily limit is not a positive
 *   integer, dailyRequestCap is not a non-negative integer (so a NaN from a mistyped env var
 *   can't disable a limit), or allowedOrigins is invalid (see createCors).
 */
export function createChatGuard(opts: ChatGuardOptions): ChatGuard {
  const { authorize, requestsPerMinute, dailyRequestCap, now = Date.now, renderRejection = renderText } = opts
  if (!Number.isInteger(requestsPerMinute) || requestsPerMinute <= 0) {
    throw new Error('requestsPerMinute must be a positive integer')
  }
  if (!Number.isInteger(dailyRequestCap) || dailyRequestCap < 0) {
    throw new Error('dailyRequestCap must be a non-negative integer')
  }
  const { dailyRequestsPerIp, dailyRequestsPerSubject } = opts
  for (const [name, value] of Object.entries({ dailyRequestsPerIp, dailyRequestsPerSubject })) {
    if (value !== undefined && (!Number.isInteger(value) || value <= 0)) throw new Error(`${name} must be a positive integer`)
  }
  const cors = createCors({ allowedOrigins: opts.allowedOrigins })
  const perIp = new RateLimiter(requestsPerMinute, MINUTE_MS)
  const perSubject = new RateLimiter(requestsPerMinute, MINUTE_MS)
  const daily = new RateLimiter(dailyRequestCap, DAY_MS)
  const dailyPerIp = new RateLimiter(dailyRequestsPerIp ?? Number.POSITIVE_INFINITY, DAY_MS)
  const dailyPerSubject = new RateLimiter(dailyRequestsPerSubject ?? Number.POSITIVE_INFINITY, DAY_MS)

  return async (request, { clientIp }, next) => {
    const preflight = cors.preflight(request)
    // A refused preflight is returned as is: the browser never exposes its body to the page.
    if (preflight) return preflight

    const origin = request.headers.get('origin')
    const corsHeaders = cors.responseHeaders(origin)
    const reject = (reason: RejectionReason, retryAfterSeconds?: number) =>
      renderRejection({ reason, ...REJECTIONS[reason], retryAfterSeconds, headers: new Headers(corsHeaders) })

    if (origin !== null && !cors.isAllowed(origin)) return reject('origin')

    const ipWait = perIp.take(clientIp, now())
    if (ipWait) return reject('rate_limited', ipWait)

    let session: { subject: string } | null
    try {
      session = await authorize(request)
    } catch {
      session = null
    }
    if (!session) return reject('unauthorized')

    const subjectWait = perSubject.take(session.subject, now())
    if (subjectWait) return reject('rate_limited', subjectWait)

    const { subject } = session
    const quotaIp = dailyQuotaKey(clientIp)
    const overDailyLimit = () => {
      const at = now()
      const quotaWait = Math.max(dailyPerIp.wait(quotaIp, at), dailyPerSubject.wait(subject, at))
      if (quotaWait) return reject('daily_quota', quotaWait)
      // RateLimiter always allows the first request of a window, so a cap of 0 is checked here.
      const capWait = dailyRequestCap === 0 ? DAY_MS / 1000 : daily.wait(DAILY_KEY, at)
      return capWait ? reject('daily_cap', capWait) : null
    }
    const alreadyOver = overDailyLimit()
    if (alreadyOver) return alreadyOver

    const startChat: StartChat = () => {
      // Checked again: other requests may have started since the check above. Nothing is awaited
      // between the check and the counting.
      const refused = overDailyLimit()
      if (refused) return refused
      const at = now()
      dailyPerIp.take(quotaIp, at)
      dailyPerSubject.take(subject, at)
      daily.take(DAILY_KEY, at)
      return null
    }
    return withHeaders(await next(subject, startChat), corsHeaders)
  }
}

const MINUTE_MS = 60_000
const DAY_MS = 86_400_000
const DAILY_KEY = 'all'

const REJECTIONS: Record<RejectionReason, Pick<Rejection, 'status' | 'message'>> = {
  origin: { status: 403, message: 'This origin is not allowed to use the chat.' },
  unauthorized: { status: 401, message: 'Your session is missing or has expired.' },
  rate_limited: { status: 429, message: 'Too many requests. Please wait a moment and try again.' },
  daily_quota: { status: 429, message: "You've reached today's chat limit. Please try again tomorrow." },
  daily_cap: { status: 503, message: 'The chat has reached its daily limit. Please try again later.' },
}

/** The default rejection response: the message as plain text. */
function renderText({ status, message, retryAfterSeconds, headers }: Rejection): Response {
  const out = new Headers(headers)
  out.set('content-type', 'text/plain; charset=utf-8')
  if (retryAfterSeconds !== undefined) out.set('retry-after', String(retryAfterSeconds))
  if (status === 401) out.set('www-authenticate', 'Bearer')
  return new Response(message, { status, headers: out })
}

/** A copy of `response` (body still streaming) with the CORS headers added, keeping any existing Vary. */
function withHeaders(response: Response, extra: Headers): Response {
  const headers = new Headers(response.headers)
  extra.forEach((value, name) => {
    if (name === 'vary') headers.append(name, value)
    else headers.set(name, value)
  })
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}
