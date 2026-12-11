// Server-only: calls to a store's UCP endpoint, https://{shop}/api/ucp/mcp, and the
// `ask_business` tool on it. The catalog tools are used by ucp-catalog.ts.
//
// One JSON-RPC `tools/call` over plain HTTP, no session or handshake. What comes back is the
// store's, so it is treated as untrusted: the body read is capped, and an `ask_business` answer is
// cut to a maximum length with only a few http(s) links of bounded size kept.
//
// Stores rate limit this endpoint, so after a 429 the store is left alone until its Retry-After
// passes (`UcpCooldown`). `ask_business` answers are also cached, and identical questions asked at
// the same time share one request (`shareRequest`, which the catalog uses too).
import { CatalogError, type CatalogErrorCode, type CatalogErrorOptions } from './catalog'
import { BodyTooLargeError, TtlCache, readTextCapped } from './limits'
import { safeFetch } from './safe-fetch'
import { PASSWORD_PROTECTED_MESSAGE, isPasswordPage } from './shopify'

/** Shopify's public sample agent profile, used until our own profile is hosted. */
export const DEFAULT_AGENT_PROFILE_URL = 'https://shopify.dev/ucp/agent-profiles/examples/2026-08-25/valid-with-capabilities.json'

/** How long one call may take, including reading the body. */
const TIMEOUT_MS = 8_000
/** Largest `ask_business` response body read, in bytes. A real answer is a few KB. */
const MAX_ASK_RESPONSE_BYTES = 512 * 1024
/** Largest response body read from any other tool. A catalog result is tens of KB. */
const MAX_TOOL_RESPONSE_BYTES = 2 * 1024 * 1024
/** Longest answer passed on, in characters. */
const MAX_ANSWER_CHARS = 4_000
/** Longest error message thrown, in characters. */
const MAX_ERROR_CHARS = 300
/** Most links passed on with one answer. */
const MAX_LINKS = 10
/** Longest link title passed on, in characters. */
const MAX_LINK_TITLE_CHARS = 200
/** Links with a longer URL are dropped: a cut URL would point somewhere else. */
const MAX_LINK_URL_CHARS = 2_000
/** How long an answer is reused. */
const CACHE_TTL_MS = 15 * 60_000
/** Most answers (and most cooling-down stores) held at once. */
const MAX_CACHE_ENTRIES = 500
/** How long a store is left alone after a 429 that doesn't say. */
export const DEFAULT_RETRY_AFTER_SECONDS = 60
/** JSON-RPC's "method not found". */
const METHOD_NOT_FOUND = -32601
/** How a store says it doesn't have the tool. */
const UNKNOWN_TOOL = /\b(unknown tool|tool not found)\b/i

/** One link returned with an answer. Only http(s) URLs are kept. */
export type AskBusinessLink = { title: string; url: string }

/** What `askBusiness` returns. */
export type AskBusinessResult = { answer: string; links: AskBusinessLink[] }

/** A request that callers are still waiting on. */
export type PendingCall<T> = { promise: Promise<T>; controller: AbortController; waiting: number }

/**
 * Which stores are rate limiting us, and until when. `ask_business` and the UCP catalog share
 * Shopify's limit, so a 429 on either pauses both for that store. In memory, per process.
 */
export class UcpCooldown {
  /** When each rate-limiting store may be called again, in epoch milliseconds. */
  private readonly blockedUntil = new Map<string, number>()

  /** Holds off calls to `domain` until the time `until`, in epoch milliseconds. */
  block(domain: string, until: number): void {
    this.blockedUntil.delete(domain)
    if (this.blockedUntil.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.blockedUntil.keys().next()
      if (!oldest.done) this.blockedUntil.delete(oldest.value)
    }
    this.blockedUntil.set(domain, until)
  }

  /** Whole seconds from `now` until `domain` may be called again; 0 if it may be called now. */
  secondsBlocked(domain: string, now: number = Date.now()): number {
    const wait = (this.blockedUntil.get(domain) ?? 0) - now
    if (wait > 0) return Math.ceil(wait / 1000)
    this.blockedUntil.delete(domain)
    return 0
  }
}

/** The cool-down real requests share: the catalog's default, and that of `askBusiness`. */
export const sharedUcpCooldown = new UcpCooldown()

/** What `askBusiness` remembers between calls. In memory, per process. */
export class AskBusinessCache {
  /** @param cooldown Pass the one a catalog source uses so a 429 on either pauses both. */
  constructor(readonly cooldown: UcpCooldown = new UcpCooldown()) {}

  /** Successful answers by (domain, profile, normalised query). */
  readonly answers = new TtlCache<AskBusinessResult>(MAX_CACHE_ENTRIES, CACHE_TTL_MS)
  /** Requests in progress, by the same key. */
  readonly pending = new Map<string, PendingCall<AskBusinessResult>>()
}

/** Used for real requests. A caller that injects its own fetch gets no caching unless it passes a cache. */
const sharedCache = new AskBusinessCache(sharedUcpCooldown)

/** Options for `askBusiness`. */
export type AskBusinessOptions = {
  signal?: AbortSignal
  fetch?: typeof fetch
  profileUrl?: string
  cache?: AskBusinessCache
}

/** Options for `callUcpTool`. */
export interface UcpCallOptions {
  signal?: AbortSignal
  /** Used instead of `safeFetch`; for tests. */
  fetch?: typeof fetch
  profileUrl?: string
  /** Buyer IP; unused on the anonymous tier, required later by the token tier (Shopify-Buyer-IP). */
  buyerIp?: string
  /** Default 8000. */
  timeoutMs?: number
  /** Largest response body read. Default 512 KB for `ask_business`, 2 MB for catalog tools. */
  maxBytes?: number
}

/**
 * The agent profile URL sent with every UCP call: UCP_AGENT_PROFILE_URL, or the sample profile.
 * @throws Error if the configured value is not an https URL.
 */
export function agentProfileUrl(env: Record<string, string | undefined> = process.env): string {
  const configured = env.UCP_AGENT_PROFILE_URL?.trim()
  if (!configured) return DEFAULT_AGENT_PROFILE_URL
  if (URL.canParse(configured) && new URL(configured).protocol === 'https:') return configured
  throw new Error('UCP_AGENT_PROFILE_URL must be an https URL')
}

/** A CatalogError whose message fits on one line, however long the store's own text is. */
function fail(code: CatalogErrorCode, message: string, options: CatalogErrorOptions = {}): CatalogError {
  const line = message.replace(/\s+/g, ' ').trim()
  return new CatalogError(code, line.length > MAX_ERROR_CHARS ? `${line.slice(0, MAX_ERROR_CHARS - 1)}…` : line, options)
}

/** `value` as an object to read fields from; anything else reads as empty. */
function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

/** The UCP payload of a tool result: `structuredContent`, else the JSON text in `content[0]`. */
function payloadOf(result: Record<string, unknown>): Record<string, unknown> {
  if (result.structuredContent) return record(result.structuredContent)
  const text = Array.isArray(result.content) ? record(result.content[0]).text : undefined
  if (typeof text !== 'string') return {}
  try {
    return record(JSON.parse(text))
  } catch {
    return {}
  }
}

/** The error codes (and first explanation) from a UCP payload's top-level `messages`. */
function describeMessages(messages: unknown): string {
  const list = Array.isArray(messages) ? messages.map(record) : []
  const codes = list.map((m) => m.code).filter((c) => typeof c === 'string')
  const content = list.map((m) => m.content).find((c) => typeof c === 'string')
  return [codes.join(', '), content].filter(Boolean).join(': ') || 'no reason given'
}

/** The first few http(s) links in a UCP payload's `links`, as {title, url}. */
function linksOf(links: unknown): AskBusinessLink[] {
  if (!Array.isArray(links)) return []
  const usable = links.flatMap((item) => {
    const { url, title } = record(item)
    if (typeof url !== 'string' || url.length > MAX_LINK_URL_CHARS || !URL.canParse(url)) return []
    const { protocol } = new URL(url)
    if (protocol !== 'https:' && protocol !== 'http:') return []
    const label = typeof title === 'string' && title.trim() ? title.trim() : url
    return [{ title: label.slice(0, MAX_LINK_TITLE_CHARS), url }]
  })
  return usable.slice(0, MAX_LINKS)
}

/**
 * The UCP payload in a JSON-RPC response body.
 * @throws CatalogError saying why there is none.
 */
function parseResponse(tool: string, text: string): Record<string, unknown> {
  let body: Record<string, unknown>
  try {
    body = record(JSON.parse(text))
  } catch (err) {
    throw fail('bad_response', `${tool} returned a response that is not JSON`, { cause: err })
  }
  if (body.error) {
    const { message, code, data } = record(body.error)
    const detail = record(data)
    const codes = [detail.code, code].filter((c) => c !== undefined).join(', ')
    const content = typeof detail.content === 'string' ? `: ${detail.content}` : ''
    const reason = `${String(message ?? 'unknown error')} (${codes})${content}`
    throw fail('unavailable', `${tool} failed: ${reason}`, { endpointMissing: code === METHOD_NOT_FOUND || UNKNOWN_TOOL.test(reason) })
  }
  if (!body.result) throw fail('bad_response', `${tool} returned neither a result nor an error`)

  const result = record(body.result)
  const payload = payloadOf(result)
  if (record(payload.ucp).status === 'error') {
    const code = hasMessageCode(payload.messages, 'product_not_found') ? 'not_found' : 'unavailable'
    throw fail(code, `${tool} failed: ${describeMessages(payload.messages)}`)
  }
  if (result.isError) {
    const content = Array.isArray(result.content) ? record(result.content[0]).text : undefined
    const reason = typeof content === 'string' ? content : 'the tool reported an error'
    throw fail('unavailable', `${tool} failed: ${reason}`, { endpointMissing: UNKNOWN_TOOL.test(reason) })
  }
  return payload
}

/** True if a UCP payload's `messages` include one with this code. */
export function hasMessageCode(messages: unknown, code: string): boolean {
  return Array.isArray(messages) && messages.some((m) => record(m).code === code)
}

/** The error for a rate-limited store; `retryAfter` says when to try again, if known. */
function rateLimited(tool: string, retryAfter?: string, retryAfterSeconds?: number): CatalogError {
  const when = retryAfter ? `; retry after ${retryAfter}` : ''
  return fail('rate_limited', `${tool} is rate limited (HTTP 429)${when}`, { retryAfterSeconds })
}

/** Whole seconds a Retry-After header asks for (a delay, or an HTTP-date), or undefined. */
function retrySeconds(header: string): number | undefined {
  if (/^\d+$/.test(header)) return Number(header)
  const date = Date.parse(header)
  return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - Date.now()) / 1000))
}

/**
 * One JSON-RPC `tools/call` on the store's UCP endpoint. `meta` (the agent profile) is added to
 * `args`. Returns the parsed UCP payload. Does not consult or update any cool-down.
 * @param domain A store domain already validated with `normaliseDomain`.
 * @throws CatalogError 'not_found' (`product_not_found`), 'rate_limited' (HTTP 429, with
 * `retryAfterSeconds` when Retry-After is readable), 'unavailable' (other HTTP or JSON-RPC errors,
 * unknown tool, network failure), 'timeout', 'cancelled' or 'bad_response' (too large, not JSON).
 * `endpointMissing` is set for HTTP 404, JSON-RPC -32601, an unknown tool and a redirect to the
 * store's password page.
 */
export async function callUcpTool(
  domain: string,
  tool: string,
  args: Record<string, unknown>,
  options: UcpCallOptions = {},
): Promise<Record<string, unknown>> {
  const profile = options.profileUrl ?? agentProfileUrl()
  const fetchImpl = options.fetch ?? safeFetch
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS
  const maxBytes = options.maxBytes ?? (tool === 'ask_business' ? MAX_ASK_RESPONSE_BYTES : MAX_TOOL_RESPONSE_BYTES)
  const callerSignal = options.signal
  if (callerSignal?.aborted) throw fail('cancelled', `${tool} was cancelled`, { cause: callerSignal.reason })
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout

  let text: string
  try {
    const res = await fetchImpl(`https://${domain}/api/ucp/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: tool, arguments: { meta: { 'ucp-agent': { profile } }, ...args } },
      }),
      signal,
    })
    if (isPasswordPage(res)) {
      await res.body?.cancel().catch(() => {})
      throw fail('unavailable', PASSWORD_PROTECTED_MESSAGE, { endpointMissing: true })
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      if (res.status === 429) {
        const header = res.headers.get('retry-after')?.trim()
        if (!header) throw rateLimited(tool)
        throw rateLimited(tool, /^\d+$/.test(header) ? `${header} seconds` : header, retrySeconds(header))
      }
      throw fail('unavailable', `${tool} failed: HTTP ${res.status} from ${domain}`, { endpointMissing: res.status === 404 })
    }
    text = await readTextCapped(res.body, maxBytes)
  } catch (err) {
    if (callerSignal?.aborted) throw fail('cancelled', `${tool} was cancelled`, { cause: err })
    if (timeout.aborted) throw fail('timeout', `${tool} timed out after ${timeoutMs / 1000} seconds`, { cause: err })
    if (err instanceof CatalogError) throw err
    const { message, cause } = err as Error
    if (err instanceof BodyTooLargeError) throw fail('bad_response', `${tool} response is too large: ${message}`, { cause: err })
    // undici reports only "fetch failed"; the reason (DNS, refused address) is in `cause`.
    const reason = cause instanceof Error ? ` (${cause.message})` : ''
    throw fail('unavailable', `${tool} request failed: ${message}${reason}`, { cause: err })
  }
  return parseResponse(tool, text)
}

/** One `ask_business` request to the store. `onRateLimit` hears how long to wait after a 429. */
async function request(
  domain: string,
  query: string,
  options: Pick<UcpCallOptions, 'fetch' | 'profileUrl' | 'signal'>,
  onRateLimit?: (seconds: number) => void,
): Promise<AskBusinessResult> {
  let payload: Record<string, unknown>
  try {
    payload = await callUcpTool(domain, 'ask_business', { ask: { query } }, options)
  } catch (err) {
    if (err instanceof CatalogError && err.code === 'rate_limited') onRateLimit?.(err.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS)
    throw err
  }
  const answer = record(payload.answer).plain
  if (typeof answer !== 'string' || !answer.trim()) throw fail('bad_response', 'ask_business returned no answer')
  return { answer: answer.slice(0, MAX_ANSWER_CHARS), links: linksOf(payload.links) }
}

/**
 * Waits for a shared request on behalf of one caller. A caller that aborts stops waiting without
 * affecting the others; the request itself is aborted only when nobody is left waiting for it.
 */
function join<T>(
  pending: Map<string, PendingCall<T>>,
  key: string,
  call: PendingCall<T>,
  cancelled: (reason: unknown) => Error,
  signal?: AbortSignal,
): Promise<T> {
  call.waiting++
  return new Promise((resolve, reject) => {
    const leave = () => {
      reject(cancelled(signal?.reason))
      if (--call.waiting > 0) return
      if (pending.get(key) === call) pending.delete(key)
      call.controller.abort()
    }
    signal?.addEventListener('abort', leave, { once: true })
    call.promise.then(resolve, reject).finally(() => signal?.removeEventListener('abort', leave))
  })
}

/**
 * The result of the request in `pending` under `key`, starting it with `start` if there is none, so
 * identical calls made at the same time share one request. Every caller gets the same value or
 * error. The caller's `signal` must not have aborted yet.
 * @param start Makes the request; its signal aborts once every caller has given up.
 * @param cancelled The error for a caller whose own `signal` aborts.
 */
export function shareRequest<T>(
  pending: Map<string, PendingCall<T>>,
  key: string,
  start: (signal: AbortSignal) => Promise<T>,
  cancelled: (reason: unknown) => Error,
  signal?: AbortSignal,
): Promise<T> {
  let call = pending.get(key)
  if (!call) {
    const controller = new AbortController()
    const promise = start(controller.signal).finally(() => {
      if (pending.get(key)?.controller === controller) pending.delete(key)
    })
    call = { promise, controller, waiting: 0 }
    pending.set(key, call)
  }
  return join(pending, key, call, cancelled, signal)
}

/**
 * Asks the store a question through UCP `ask_business`. A recent answer to the same question
 * (ignoring case and spacing) is reused.
 * @param domain A store domain already validated with `normaliseDomain`.
 * @throws Error with a short message on any failure, including while the store's rate limit lasts.
 */
export async function askBusiness(domain: string, query: string, options: AskBusinessOptions = {}): Promise<AskBusinessResult> {
  const profile = options.profileUrl ?? agentProfileUrl()
  const fetchImpl = options.fetch ?? safeFetch
  const cache = options.cache ?? (options.fetch ? undefined : sharedCache)
  if (!cache) return request(domain, query, { fetch: fetchImpl, profileUrl: profile, signal: options.signal })
  if (options.signal?.aborted) throw fail('cancelled', 'ask_business was cancelled', { cause: options.signal.reason })

  const key = JSON.stringify([domain, profile, query.trim().replace(/\s+/g, ' ').toLowerCase()])
  const cached = cache.answers.get(key)
  if (cached) return structuredClone(cached)

  if (!cache.pending.has(key)) {
    const wait = cache.cooldown.secondsBlocked(domain)
    if (wait) throw rateLimited('ask_business', `${wait} seconds`, wait)
  }
  const block = (seconds: number) => cache.cooldown.block(domain, Date.now() + seconds * 1000)
  const start = async (signal: AbortSignal) => {
    const result = await request(domain, query, { fetch: fetchImpl, profileUrl: profile, signal }, block)
    cache.answers.set(key, result)
    return result
  }
  const cancelled = (reason: unknown) => fail('cancelled', 'ask_business was cancelled', { cause: reason })
  return structuredClone(await shareRequest(cache.pending, key, start, cancelled, options.signal))
}
