// Server-only: small limits that keep visitor- and store-controlled input bounded.

/** Thrown when a body is larger than its cap. */
export class BodyTooLargeError extends Error {
  constructor(public readonly maxBytes: number) {
    super(`Body is larger than ${Math.round(maxBytes / 1024)} KB`)
    this.name = 'BodyTooLargeError'
  }
}

/**
 * Reads a body stream as UTF-8 text, stopping as soon as it passes `maxBytes`.
 * Unlike `res.text()`, a huge or endless body never sits in memory in full.
 * @throws BodyTooLargeError if the body is larger than `maxBytes`.
 */
export async function readTextCapped(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string> {
  if (!body) return ''
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new BodyTooLargeError(maxBytes)
      }
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
  return text + decoder.decode()
}

/**
 * Fixed-window rate limiter keyed by caller (for example by IP address). In memory, per process:
 * enough to stop one script from looping a demo server, not a substitute for an edge limiter.
 *
 * At most `maxKeys` callers are tracked. When full, the oldest window is forgotten even if it is
 * still running, so a caller who can use more than `maxKeys` distinct keys can reset limits.
 */
export class RateLimiter {
  // Insertion order is window start order (a renewed window is re-inserted), and every window has
  // the same length, so the oldest and first-to-expire entries are always at the front.
  private readonly hits = new Map<string, { count: number; resetAt: number }>()

  /**
   * @param limit Requests allowed per window.
   * @param windowMs Window length in milliseconds.
   * @param maxKeys Most callers tracked at once. A positive integer.
   * @throws if `maxKeys` is not a positive integer.
   */
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys = 10_000,
  ) {
    if (!Number.isInteger(maxKeys) || maxKeys < 1) throw new Error('maxKeys must be a positive integer')
  }

  /**
   * Counts one request for `key`.
   * @returns 0 if allowed, otherwise the seconds until the caller may retry.
   */
  take(key: string, now = Date.now()): number {
    const entry = this.hits.get(key)
    if (!entry || now >= entry.resetAt) {
      this.hits.delete(key)
      this.prune(now)
      this.hits.set(key, { count: 1, resetAt: now + this.windowMs })
      return 0
    }
    if (entry.count >= this.limit) return Math.ceil((entry.resetAt - now) / 1000)
    entry.count++
    return 0
  }

  /** Like `take`, without counting anything: the seconds until `key` may make another request. */
  wait(key: string, now = Date.now()): number {
    const entry = this.hits.get(key)
    if (!entry || now >= entry.resetAt || entry.count < this.limit) return 0
    return Math.ceil((entry.resetAt - now) / 1000)
  }

  /** Number of callers currently tracked (including any expired but not yet dropped). */
  get size() {
    return this.hits.size
  }

  /**
   * Before an insert: drops windows from the front while they are expired or there is no room.
   * Stops at the first one that can stay, so it never walks the whole map just to look.
   */
  private prune(now: number) {
    for (const [key, entry] of this.hits) {
      if (now < entry.resetAt && this.hits.size < this.maxKeys) break
      this.hits.delete(key)
    }
  }
}

/** A size-bounded cache whose entries expire after `ttlMs`. Oldest entries are evicted first. */
export class TtlCache<V> {
  private readonly entries = new Map<string, { value: V; expiresAt: number }>()

  /**
   * @param maxEntries Most entries kept; adding past it evicts the least recently set.
   * @param ttlMs How long an entry stays valid, in milliseconds.
   */
  constructor(
    private readonly maxEntries: number,
    private readonly ttlMs: number,
  ) {}

  /** The cached value, or undefined if it is missing or expired. */
  get(key: string, now = Date.now()): V | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (now >= entry.expiresAt) {
      this.entries.delete(key)
      return undefined
    }
    return entry.value
  }

  /** Stores `value`, evicting the oldest entry when full. */
  set(key: string, value: V, now = Date.now()) {
    this.entries.delete(key)
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next()
      if (!oldest.done) this.entries.delete(oldest.value)
    }
    this.entries.set(key, { value, expiresAt: now + this.ttlMs })
  }

  /** Number of entries currently held (including any not yet swept as expired). */
  get size() {
    return this.entries.size
  }
}
