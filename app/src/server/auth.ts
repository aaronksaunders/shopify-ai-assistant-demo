// Server-only: builds the auth gate and the session endpoint from the environment.
//
// Env:
//   SESSION_SECRET            HMAC key, at least 32 bytes. Only with NODE_ENV=development may it be
//                             missing (a random per-process secret is used, with one warning).
//                             Missing otherwise, or too short anywhere: logged as an error, and
//                             both endpoints answer 503 "server not configured".
//   PUBLIC_ORIGIN             The web page's own origin, e.g. https://demo.example.
//   ALLOWED_ORIGINS           Comma list of further origins. CAPACITOR_ORIGINS are always allowed;
//                             http://localhost:5173, :5199 and :3000 only in development.
//   CHAT_REQUESTS_PER_MINUTE  Per IP and per session. Default 20.
//   DAILY_REQUEST_CAP         Chats a day, all callers, per process. Default 1000; 0 turns the
//                             chat off.
//   CHAT_REQUESTS_PER_DAY_PER_IP       Chats a day from one IPv4 address or IPv6 /48. Default 50,
//                             which leaves room for shoppers sharing a carrier's address. It
//                             doesn't stop a caller with many addresses from using up the cap.
//   CHAT_REQUESTS_PER_DAY_PER_SESSION  Chats a day in one session. Default 50.
//   UI_REQUESTS_PER_MINUTE    UI endpoints, per IP and per session. Default 60.
// An empty value counts as unset.
import { randomBytes, randomUUID } from 'node:crypto'
import { createChatGuard, type ChatGuard } from './chat-guard'
import { renderChatRejection } from './chat-handler'
import { CAPACITOR_ORIGINS, createCors } from './cors'
import { RateLimiter } from './limits'
import { createSessionTokens, MIN_SECRET_LENGTH, type SessionTokens } from './session-tokens'

/** Session tokens one IP address may ask for per minute. */
export const SESSION_REQUESTS_PER_MINUTE = 10

/** How long a session token lasts. The page gets a new one by itself. */
const TOKEN_TTL_SECONDS = 15 * 60
const DEFAULT_CHAT_REQUESTS_PER_MINUTE = 20
const DEFAULT_DAILY_REQUEST_CAP = 1000
const DEFAULT_DAILY_REQUESTS_PER_IP = 50
const DEFAULT_DAILY_REQUESTS_PER_SESSION = 50
const DEFAULT_UI_REQUESTS_PER_MINUTE = 60
const DEV_ORIGINS = ['http://localhost:5173', 'http://localhost:5199', 'http://localhost:3000']
const NOT_CONFIGURED = 'Chat is unavailable: server not configured.'

export type Env = Readonly<Record<string, string | undefined>>

export interface Auth {
  /** The gate for `/api/chat`, rendering rejections with renderChatRejection. */
  guard: ChatGuard
  /**
   * The gate for the UI endpoints (see ui-endpoints.ts): the same tokens and origins, its own
   * UI_REQUESTS_PER_MINUTE limit and no daily cap, since they never call the model. Rejections
   * are plain text.
   */
  uiGuard: ChatGuard
  /**
   * `/api/session` (POST and OPTIONS). The Origin header must be present and allowed (else 403).
   * POST answers `{ token, expiresInSeconds }` for a new random subject, with
   * `Cache-Control: no-store`. Limited to SESSION_REQUESTS_PER_MINUTE per IP (429 with
   * `Retry-After`), separately from the chat limits. 503 when the daily cap is 0.
   */
  session: (request: Request, context: { clientIp: string }) => Promise<Response>
}

export interface AuthOptions {
  /** Clock in milliseconds, for tests. Defaults to Date.now. */
  now?: () => number
  /** Where configuration problems are reported. Defaults to console. */
  log?: Pick<Console, 'warn' | 'error'>
}

/**
 * A new gate and session endpoint sharing one secret, with their own in-memory limits.
 * @throws if an origin or a limit in `env` is invalid.
 */
export function createAuth(env: Env, { now = Date.now, log = console }: AuthOptions = {}): Auth {
  const development = env.NODE_ENV === 'development'
  const allowedOrigins = [
    ...CAPACITOR_ORIGINS,
    ...listOf(env.PUBLIC_ORIGIN),
    ...listOf(env.ALLOWED_ORIGINS),
    ...(development ? DEV_ORIGINS : []),
  ]
  const dailyRequestCap = numberFrom(env.DAILY_REQUEST_CAP, DEFAULT_DAILY_REQUEST_CAP)
  const cors = createCors({ allowedOrigins })
  const tokens = createTokens(env.SESSION_SECRET, development, now, log)
  // Built even without tokens, so a bad limit is reported either way.
  const gate = createChatGuard({
    authorize: async (request) => (tokens ? tokens.authorize(request) : null),
    allowedOrigins,
    requestsPerMinute: numberFrom(env.CHAT_REQUESTS_PER_MINUTE, DEFAULT_CHAT_REQUESTS_PER_MINUTE),
    dailyRequestCap,
    dailyRequestsPerIp: numberFrom(env.CHAT_REQUESTS_PER_DAY_PER_IP, DEFAULT_DAILY_REQUESTS_PER_IP),
    dailyRequestsPerSubject: numberFrom(env.CHAT_REQUESTS_PER_DAY_PER_SESSION, DEFAULT_DAILY_REQUESTS_PER_SESSION),
    now,
    renderRejection: renderChatRejection,
  })
  const uiGate = createChatGuard({
    authorize: async (request) => (tokens ? tokens.authorize(request) : null),
    allowedOrigins,
    requestsPerMinute: numberFrom(env.UI_REQUESTS_PER_MINUTE, DEFAULT_UI_REQUESTS_PER_MINUTE),
    // The guard always has a daily cap; this one is never reached.
    dailyRequestCap: Number.MAX_SAFE_INTEGER,
    now,
  })
  const sessionLimit = new RateLimiter(SESSION_REQUESTS_PER_MINUTE, 60_000)

  /** A plain-text refusal with the CORS headers for the request's origin. */
  const refuse = (request: Request, status: number, message: string, extra: Record<string, string> = {}) => {
    const headers = cors.responseHeaders(request.headers.get('origin'))
    headers.set('content-type', 'text/plain; charset=utf-8')
    for (const [name, value] of Object.entries(extra)) headers.set(name, value)
    return new Response(message, { status, headers })
  }

  /** Stands in for both gates when there are no tokens to check. */
  const unconfigured: ChatGuard = async (request) => cors.preflight(request) ?? refuse(request, 503, NOT_CONFIGURED)

  return {
    guard: tokens ? gate : unconfigured,
    uiGuard: tokens ? uiGate : unconfigured,

    async session(request, { clientIp }) {
      const preflight = cors.preflight(request)
      if (preflight) return preflight
      const origin = request.headers.get('origin')
      if (!cors.isAllowed(origin)) return refuse(request, 403, 'This origin is not allowed to use the chat.')
      if (!tokens) return refuse(request, 503, NOT_CONFIGURED)
      if (dailyRequestCap === 0) return refuse(request, 503, 'The chat is turned off at the moment.')
      const wait = sessionLimit.take(clientIp, now())
      if (wait) {
        return refuse(request, 429, 'Too many requests. Please wait a moment and try again.', { 'retry-after': String(wait) })
      }
      // The subject is ours, never the caller's: it is the key for the per-session rate limit.
      const token = await tokens.issue(randomUUID())
      const headers = cors.responseHeaders(origin)
      headers.set('cache-control', 'no-store')
      return Response.json({ token, expiresInSeconds: TOKEN_TTL_SECONDS }, { headers })
    },
  }
}

/** The non-empty entries of a comma-separated env var. */
const listOf = (value: string | undefined) => (value ?? '').split(',').map((entry) => entry.trim()).filter(Boolean)

/** An env var as a number (NaN if it isn't one, which createChatGuard rejects), or `fallback` if unset. */
const numberFrom = (value: string | undefined, fallback: number) => (value?.trim() ? Number(value) : fallback)

/** The token issuer, or null (after logging why) when SESSION_SECRET can't be used. */
function createTokens(
  secret: string | undefined,
  development: boolean,
  now: () => number,
  log: NonNullable<AuthOptions['log']>,
): SessionTokens | null {
  if (!secret && development) {
    log.warn('[auth] SESSION_SECRET is not set. Using a random one; sessions end when the server restarts.')
    return createSessionTokens({ secret: randomBytes(32).toString('base64url'), ttlSeconds: TOKEN_TTL_SECONDS, now })
  }
  if (!secret || Buffer.byteLength(secret) < MIN_SECRET_LENGTH) {
    const problem = secret ? 'is too short' : 'is not set'
    log.error(`[auth] SESSION_SECRET ${problem}. Set it to at least ${MIN_SECRET_LENGTH} random bytes; the chat is off until then.`)
    return null
  }
  return createSessionTokens({ secret, ttlSeconds: TOKEN_TTL_SECONDS, now })
}

let shared: Auth | undefined

/**
 * The process-wide instance built from `process.env` on first use. Every API route must use this one:
 * the limits live in it, and so does the development secret.
 */
export function getAuth(): Auth {
  return (shared ??= createAuth(process.env))
}
