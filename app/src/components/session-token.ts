// Browser: gets a session token from `/api/session` and puts it on chat requests.

export interface SessionClientOptions {
  /** The session endpoint. Defaults to '/api/session'. */
  sessionUrl?: string
  /** Defaults to the global fetch. */
  fetch?: typeof fetch
  /** Clock in milliseconds, for tests. Defaults to Date.now. */
  now?: () => number
}

export interface SessionClient {
  /**
   * The cached token, or a new one from POST `sessionUrl` once it is within 60 s of expiry.
   * Concurrent callers share one request. A failure is not cached.
   * @throws Error if the endpoint refuses or can't be reached.
   */
  getToken(): Promise<string>
  /**
   * `fetch` with `Authorization: Bearer <token>` added. On a 401 it drops the token, gets a new
   * one and sends the request once more; whatever comes back then is returned.
   */
  fetch: typeof fetch
}

/** A token is replaced this long before it expires, so it can't run out on the way to the server. */
const REFRESH_MARGIN_SECONDS = 60

export function createSessionClient({ sessionUrl = '/api/session', fetch: send, now = Date.now }: SessionClientOptions = {}): SessionClient {
  // Looked up per call: the global fetch must not be detached from `window`.
  const doFetch: typeof fetch = send ?? ((input, init) => globalThis.fetch(input, init))
  let cached: { token: string; refreshAt: number } | undefined
  let pending: Promise<string> | undefined

  async function requestToken() {
    const res = await doFetch(sessionUrl, { method: 'POST' })
    if (!res.ok) {
      // The endpoint's refusals are short plain text; anything else (a proxy's error page) is not shown.
      const reason = res.headers.get('content-type')?.startsWith('text/plain') ? await res.text() : ''
      throw new Error(reason.slice(0, 200) || `Couldn't start a chat session (HTTP ${res.status}).`)
    }
    const { token, expiresInSeconds } = (await res.json()) as { token: string; expiresInSeconds: number }
    cached = { token, refreshAt: now() + (expiresInSeconds - REFRESH_MARGIN_SECONDS) * 1000 }
    return token
  }

  async function getToken() {
    if (cached && now() < cached.refreshAt) return cached.token
    pending ??= requestToken().finally(() => (pending = undefined))
    return pending
  }

  const sendWith = (token: string, input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    headers.set('Authorization', `Bearer ${token}`)
    // A Request's body can be read only once, and a retry needs it again.
    return doFetch(input instanceof Request ? input.clone() : input, { ...init, headers })
  }

  return {
    getToken,
    async fetch(input, init) {
      const token = await getToken()
      const res = await sendWith(token, input, init)
      if (res.status !== 401) return res
      // Another request may already have replaced the rejected token.
      if (cached?.token === token) cached = undefined
      return sendWith(await getToken(), input, init)
    },
  }
}

const pageSession = createSessionClient()

/** `fetch` of one page-wide session client, for `fetchServerSentEvents('/api/chat', { fetchClient: sessionFetch })`. */
export const sessionFetch: typeof fetch = (input, init) => pageSession.fetch(input, init)
