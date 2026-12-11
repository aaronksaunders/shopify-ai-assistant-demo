// Server-only: CORS for POST /api/chat with an exact-match origin allowlist.
//
// Rules:
// - An origin is allowed only if it equals an allowlist entry character for character
//   (no wildcards, no prefix/suffix/port/case folding, no trailing slash).
// - Allowed origins get `Access-Control-Allow-Origin: <that origin>` and
//   `Access-Control-Expose-Headers: Retry-After, WWW-Authenticate` (so the page can read why and
//   for how long it was rejected); every response gets `Vary: Origin`. `Access-Control-Allow-Credentials` is never sent (auth is a bearer header,
//   not cookies).
// - Preflight (OPTIONS): allowed origin -> 204 with Allow-Origin, Allow-Methods "POST, OPTIONS",
//   Allow-Headers "authorization, content-type, x-run-id, last-event-id" (the last two are sent by
//   @tanstack/ai-client) and Max-Age. Disallowed or missing origin -> 403 with no Allow-Origin.
//   Non-OPTIONS requests -> null (not a preflight).

/** Origins the Capacitor WebView uses: iOS (capacitor://localhost) and Android (https://localhost). */
export const CAPACITOR_ORIGINS: readonly string[] = ['capacitor://localhost', 'https://localhost']

export interface CorsOptions {
  /** Exact origins, e.g. CAPACITOR_ORIGINS plus the web app's own origin. */
  allowedOrigins: readonly string[]
  /** Preflight cache time in seconds. Defaults to 600. */
  maxAgeSeconds?: number
}

export interface Cors {
  /** True only for an exact allowlist match. null (no Origin header) is not allowed. */
  isAllowed(origin: string | null): boolean
  /** Headers to add to an actual (non-preflight) response for this origin. */
  responseHeaders(origin: string | null): Headers
  /** The preflight response for an OPTIONS request, or null for any other method. */
  preflight(request: Request): Response | null
}

/**
 * @throws if an allowlist entry is empty, contains '*', or isn't a bare `scheme://host[:port]`
 *   (for example has a path or trailing slash).
 */
export function createCors(opts: CorsOptions): Cors {
  const { maxAgeSeconds = 600 } = opts
  for (const origin of opts.allowedOrigins) {
    if (!BARE_ORIGIN.test(origin)) throw new Error(`Invalid CORS origin: ${JSON.stringify(origin)}`)
  }
  const allowed = new Set(opts.allowedOrigins)
  const isAllowed = (origin: string | null) => origin !== null && allowed.has(origin)

  const responseHeaders = (origin: string | null) => {
    const headers = new Headers({ vary: 'Origin' })
    if (origin !== null && isAllowed(origin)) {
      headers.set('access-control-allow-origin', origin)
      headers.set('access-control-expose-headers', 'Retry-After, WWW-Authenticate')
    }
    return headers
  }

  return {
    isAllowed,
    responseHeaders,
    preflight(request) {
      if (request.method !== 'OPTIONS') return null
      const origin = request.headers.get('origin')
      const headers = responseHeaders(origin)
      if (!isAllowed(origin)) return new Response(null, { status: 403, headers })
      headers.set('access-control-allow-methods', 'POST, OPTIONS')
      headers.set('access-control-allow-headers', 'authorization, content-type, x-run-id, last-event-id')
      headers.set('access-control-max-age', String(maxAgeSeconds))
      return new Response(null, { status: 204, headers })
    },
  }
}

/** `scheme://host[:port]` and nothing else; the host is a name, an IPv4 address or a bracketed IPv6 one. */
const BARE_ORIGIN = /^[a-z][a-z0-9+.-]*:\/\/(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(:\d+)?$/i
