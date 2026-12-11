// Server-only: short-lived, HMAC-signed bearer tokens for POST /api/chat.
//
// Token format (pinned so tests can forge and tamper with tokens):
//   <payload>.<signature>
//   payload   = base64url (no padding) of the UTF-8 JSON {"sub": string, "exp": number}
//               where exp is a Unix time in SECONDS: floor(now / 1000) + ttlSeconds
//   signature = base64url (no padding) of HMAC-SHA256(secret, <payload> segment as ASCII)
//
// Verification uses Web Crypto (`crypto.subtle.verify`, which compares in constant time),
// never a string or byte comparison of signatures. A token is valid while now < exp * 1000.

/** Shortest secret accepted, in UTF-8 bytes. */
export const MIN_SECRET_LENGTH = 32

/** Longest subject accepted by `issue`, in characters. */
export const MAX_SUBJECT_LENGTH = 256

/** Longest Authorization header value `authorize` will look at; longer ones are rejected unparsed. */
export const MAX_AUTH_HEADER_LENGTH = 2048

export interface SessionTokenOptions {
  /** HMAC key. At least MIN_SECRET_LENGTH bytes. */
  secret: string
  /** Token lifetime in seconds. A positive integer. */
  ttlSeconds: number
  /** Clock in milliseconds, for tests. Defaults to Date.now. */
  now?: () => number
}

export interface SessionTokens {
  /**
   * Issues a token for `subject`.
   * @throws if `subject` is empty or longer than MAX_SUBJECT_LENGTH.
   */
  issue(subject: string): Promise<string>
  /**
   * Reads `Authorization: Bearer <token>` (scheme case-insensitive) and returns its subject,
   * or null if the header is missing, malformed, oversized, forged, tampered or expired.
   * Never throws.
   */
  authorize(request: Request): Promise<{ subject: string } | null>
}

/**
 * Creates an issuer/verifier pair sharing one secret.
 * @throws synchronously if the secret is shorter than MIN_SECRET_LENGTH bytes or
 *   ttlSeconds is not a positive integer.
 */
export function createSessionTokens(opts: SessionTokenOptions): SessionTokens {
  const { ttlSeconds, now = Date.now } = opts
  const secret = new TextEncoder().encode(opts.secret)
  if (secret.length < MIN_SECRET_LENGTH) throw new Error(`Session secret must be at least ${MIN_SECRET_LENGTH} bytes`)
  if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) throw new Error('ttlSeconds must be a positive integer')

  let key: Promise<CryptoKey> | undefined
  const getKey = () => (key ??= crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']))

  return {
    async issue(subject) {
      if (!subject || subject.length > MAX_SUBJECT_LENGTH) {
        throw new Error(`Subject must be 1 to ${MAX_SUBJECT_LENGTH} characters`)
      }
      const exp = Math.floor(now() / 1000) + ttlSeconds
      const payload = toBase64Url(new TextEncoder().encode(JSON.stringify({ sub: subject, exp })))
      const signature = await crypto.subtle.sign('HMAC', await getKey(), new TextEncoder().encode(payload))
      return `${payload}.${toBase64Url(new Uint8Array(signature))}`
    },

    async authorize(request) {
      const header = request.headers.get('authorization')
      if (!header || header.length > MAX_AUTH_HEADER_LENGTH) return null
      const match = BEARER.exec(header)
      if (!match) return null
      const [, payload, signature] = match
      try {
        const valid = await crypto.subtle.verify('HMAC', await getKey(), fromBase64Url(signature), new TextEncoder().encode(payload))
        if (!valid) return null
        const claims: unknown = JSON.parse(new TextDecoder().decode(fromBase64Url(payload)))
        if (typeof claims !== 'object' || claims === null) return null
        const { sub, exp } = claims as { sub?: unknown; exp?: unknown }
        if (typeof sub !== 'string' || !sub) return null
        if (typeof exp !== 'number' || !Number.isFinite(exp) || now() >= exp * 1000) return null
        return { subject: sub }
      } catch {
        // Undecodable base64 or JSON.
        return null
      }
    },
  }
}

/** `Bearer <payload>.<signature>`, both segments base64url. */
const BEARER = /^bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/i

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

/** @throws if `text` is not a decodable base64url string. */
function fromBase64Url(text: string) {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(binary, (c) => c.charCodeAt(0))
}
