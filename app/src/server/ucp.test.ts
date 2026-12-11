// npm run test:unit
// Checks the UCP `ask_business` client: the exact JSON-RPC request it sends, both ways a
// success can come back, every failure (each with a short message), link filtering, size and
// length caps, timeout and abort, the configurable agent profile, the policy tool contract,
// and our own agent profile file. All offline: every call goes to an injected fake fetch,
// except one that checks the default fetch refuses an internal host before any network use.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { storePoliciesDef } from '../shared/tools'
import { AskBusinessCache, DEFAULT_AGENT_PROFILE_URL, agentProfileUrl, askBusiness } from './ucp'

const SAMPLE_PROFILE = 'https://shopify.dev/ucp/agent-profiles/examples/2026-08-25/valid-with-capabilities.json'
const PROFILE = 'https://agent.example.com/ucp/agent-profile.json'
const DOMAIN = 'pawpine.example.com'
const ANSWER = 'Items may be returned within 30 days of delivery if unused.\n\nOrders of $400 or more are final sale.'

/** Longest error message we accept: one line a person can read in a log or a chat step. */
const MAX_MESSAGE = 300

// ---- fake fetch ----

type Call = { url: string; method: string; headers: Headers; body: unknown; signal: AbortSignal | null | undefined }

/** A fetch that records each call and answers with `respond`. */
function fakeFetch(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = []
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : undefined
    const raw = init?.body ?? (req ? await req.clone().text() : undefined)
    const call: Call = {
      url: req ? req.url : String(input),
      method: (init?.method ?? req?.method ?? 'GET').toUpperCase(),
      headers: new Headers(init?.headers ?? req?.headers),
      body: typeof raw === 'string' ? JSON.parse(raw) : raw,
      signal: init?.signal ?? req?.signal,
    }
    calls.push(call)
    return respond(call)
  }) as typeof fetch
  return { fetch: fn, calls }
}

/** A JSON response. */
const json = (value: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' }, ...init })

/** The UCP payload of a successful ask. */
const success = (extra: Record<string, unknown> = {}) => ({
  ucp: { version: '2026-08-25', status: 'success', capabilities: { 'dev.ucp.common.ask': [{ version: '2026-08-25' }] } },
  answer: { plain: ANSWER },
  ...extra,
})

/** A JSON-RPC tool result carrying `payload` the way Shopify sends it: structured and as text. */
const toolResult = (payload: unknown, { structured = true, text = true } = {}) =>
  json({
    jsonrpc: '2.0',
    id: 1,
    result: {
      content: text ? [{ type: 'text', text: JSON.stringify(payload) }] : [],
      isError: false,
      ...(structured ? { structuredContent: payload } : {}),
    },
  })

/** Asks with a fake that always answers `res`. */
async function askWith(res: () => Response | Promise<Response>, query = 'What is your return policy?') {
  const fake = fakeFetch(res)
  return { result: await askBusiness(DOMAIN, query, { fetch: fake.fetch, profileUrl: PROFILE }), calls: fake.calls }
}

/** Asserts the ask rejects with a short Error whose message matches every pattern. */
async function rejectsWith(res: () => Response | Promise<Response>, ...patterns: RegExp[]) {
  const fake = fakeFetch(res)
  let caught: unknown
  try {
    await askBusiness(DOMAIN, 'What is your return policy?', { fetch: fake.fetch, profileUrl: PROFILE })
  } catch (e) {
    caught = e
  }
  assert.ok(caught instanceof Error, `expected an Error, got ${String(caught)}`)
  assert.notEqual(caught.message, 'not implemented')
  assert.ok(caught.message.length > 0 && caught.message.length <= MAX_MESSAGE, `message too long or empty: ${caught.message.length}`)
  for (const p of patterns) assert.match(caught.message, p)
  return caught
}

// ---- agent profile URL ----

describe('agentProfileUrl', () => {
  it('defaults to the Shopify sample profile', () => {
    assert.equal(DEFAULT_AGENT_PROFILE_URL, SAMPLE_PROFILE)
    assert.equal(agentProfileUrl({}), SAMPLE_PROFILE)
  })
  it('treats a blank setting as unset', () => {
    assert.equal(agentProfileUrl({ UCP_AGENT_PROFILE_URL: '' }), SAMPLE_PROFILE)
    assert.equal(agentProfileUrl({ UCP_AGENT_PROFILE_URL: '   ' }), SAMPLE_PROFILE)
  })
  it('uses UCP_AGENT_PROFILE_URL, trimmed', () => {
    assert.equal(agentProfileUrl({ UCP_AGENT_PROFILE_URL: `  ${PROFILE}\n` }), PROFILE)
  })
  it('refuses anything that is not an https URL', () => {
    for (const bad of ['http://agent.example.com/profile.json', 'agent.example.com/profile.json', 'not a url', 'ftp://agent.example.com/p.json', 'javascript:alert(1)']) {
      assert.throws(() => agentProfileUrl({ UCP_AGENT_PROFILE_URL: bad }), (e: unknown) => e instanceof Error && e.message !== 'not implemented', bad)
    }
  })
  it('reads process.env by default', () => {
    const saved = process.env.UCP_AGENT_PROFILE_URL
    try {
      process.env.UCP_AGENT_PROFILE_URL = PROFILE
      assert.equal(agentProfileUrl(), PROFILE)
      delete process.env.UCP_AGENT_PROFILE_URL
      assert.equal(agentProfileUrl(), SAMPLE_PROFILE)
    } finally {
      if (saved === undefined) delete process.env.UCP_AGENT_PROFILE_URL
      else process.env.UCP_AGENT_PROFILE_URL = saved
    }
  })
})

// ---- request ----

describe('askBusiness request', () => {
  it('posts one JSON-RPC tools/call for ask_business to the store UCP endpoint', async () => {
    const { calls } = await askWith(() => toolResult(success()), 'Do you ship to Canada?')
    assert.equal(calls.length, 1)
    const [call] = calls
    assert.equal(call.url, `https://${DOMAIN}/api/ucp/mcp`)
    assert.equal(call.method, 'POST')
    assert.match(call.headers.get('content-type') ?? '', /^application\/json/)
    const body = call.body as { id: unknown }
    assert.ok(typeof body.id === 'number' || typeof body.id === 'string', 'JSON-RPC id must be a number or string')
    assert.deepEqual(
      { ...body, id: 1 },
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'ask_business',
          arguments: { meta: { 'ucp-agent': { profile: PROFILE } }, ask: { query: 'Do you ship to Canada?' } },
        },
      },
    )
  })
  it('passes an abort signal to fetch, not yet aborted', async () => {
    const { calls } = await askWith(() => toolResult(success()))
    assert.ok(calls[0].signal instanceof AbortSignal)
    assert.equal(calls[0].signal.aborted, false)
  })

  describe('profile when none is passed', () => {
    let saved: string | undefined
    beforeEach(() => {
      saved = process.env.UCP_AGENT_PROFILE_URL
    })
    afterEach(() => {
      if (saved === undefined) delete process.env.UCP_AGENT_PROFILE_URL
      else process.env.UCP_AGENT_PROFILE_URL = saved
    })
    it('sends UCP_AGENT_PROFILE_URL when set', async () => {
      process.env.UCP_AGENT_PROFILE_URL = PROFILE
      const fake = fakeFetch(() => toolResult(success()))
      await askBusiness(DOMAIN, 'hours?', { fetch: fake.fetch })
      const body = fake.calls[0].body as { params: { arguments: { meta: { 'ucp-agent': { profile: string } } } } }
      assert.equal(body.params.arguments.meta['ucp-agent'].profile, PROFILE)
    })
    it('sends the sample profile when unset', async () => {
      delete process.env.UCP_AGENT_PROFILE_URL
      const fake = fakeFetch(() => toolResult(success()))
      await askBusiness(DOMAIN, 'hours?', { fetch: fake.fetch })
      const body = fake.calls[0].body as { params: { arguments: { meta: { 'ucp-agent': { profile: string } } } } }
      assert.equal(body.params.arguments.meta['ucp-agent'].profile, SAMPLE_PROFILE)
    })
  })

  it('uses safeFetch by default, so an internal host is refused before any request', async () => {
    let caught: unknown
    try {
      await askBusiness('localhost', 'What is your return policy?', { profileUrl: PROFILE })
    } catch (e) {
      caught = e
    }
    assert.ok(caught instanceof Error)
    assert.match(caught.message, /refus/i)
  })
})

// ---- success ----

describe('askBusiness success', () => {
  it('reads the answer from structuredContent', async () => {
    const { result } = await askWith(() => toolResult(success(), { text: false }))
    assert.deepEqual(result, { answer: ANSWER, links: [] })
  })
  it('falls back to the JSON text in content[0] when structuredContent is missing', async () => {
    const { result } = await askWith(() => toolResult(success(), { structured: false }))
    assert.deepEqual(result, { answer: ANSWER, links: [] })
  })
  it('prefers structuredContent when both are present', async () => {
    const res = json({
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: JSON.stringify(success({ answer: { plain: 'from text' } })) }],
        structuredContent: success({ answer: { plain: 'from structured' } }),
      },
    })
    const { result } = await askWith(() => res)
    assert.equal(result.answer, 'from structured')
  })
  it('returns links as {title, url}, keeping only http(s) URLs', async () => {
    const links = [
      { type: 'policy', url: 'https://pawpine.example.com/policies/refund-policy', title: 'Refund policy', id: 'p1' },
      { type: 'page', url: 'http://example.com/faq', title: 'FAQ' },
      { type: 'page', url: 'javascript:alert(1)', title: 'Script' },
      { type: 'page', url: 'data:text/html,<script>alert(1)</script>', title: 'Data' },
      { type: 'page', url: '/pages/contact', title: 'Relative' },
      { type: 'page', url: 'not a url', title: 'Garbage' },
      { type: 'page', url: 'mailto:help@pawpine.example.com', title: 'Mail' },
      { type: 'page', url: 42, title: 'Number' },
      { type: 'page', title: 'No URL' },
      null,
      'https://pawpine.example.com/bare-string',
    ]
    const { result } = await askWith(() => toolResult(success({ links })))
    assert.deepEqual(result.links, [
      { title: 'Refund policy', url: 'https://pawpine.example.com/policies/refund-policy' },
      { title: 'FAQ', url: 'http://example.com/faq' },
    ])
  })
  it('treats a non-array links field as no links', async () => {
    const { result } = await askWith(() => toolResult(success({ links: { url: 'https://pawpine.example.com' } })))
    assert.deepEqual(result.links, [])
  })
  it('caps a very long answer at 4000 characters', async () => {
    const long = 'Returns are accepted within 30 days. '.repeat(400) // ~14,800 chars
    const { result } = await askWith(() => toolResult(success({ answer: { plain: long } })))
    assert.ok(result.answer.length <= 4000, `answer is ${result.answer.length} chars`)
    assert.ok(result.answer.length >= 3900, `answer is cut too short: ${result.answer.length} chars`)
    assert.ok(long.startsWith(result.answer.slice(0, 3800)))
  })
  it('leaves an answer under the cap unchanged', async () => {
    const exact = 'x'.repeat(4000)
    const { result } = await askWith(() => toolResult(success({ answer: { plain: exact } })))
    assert.equal(result.answer, exact)
  })
})

// ---- failures ----

describe('askBusiness failures', () => {
  it('rejects a non-2xx response, naming the status and not dumping the body', async () => {
    await rejectsWith(() => new Response('<html>' + 'x'.repeat(5000) + '</html>', { status: 502 }), /502/)
  })
  it('rejects a 404 (store without UCP)', async () => {
    await rejectsWith(() => new Response('Not Found', { status: 404 }), /404/)
  })
  it('rejects a 429, saying when to retry', async () => {
    await rejectsWith(() => new Response('slow down', { status: 429, headers: { 'retry-after': '17' } }), /17/, /rate|429|too many/i)
  })
  it('rejects a 429 without Retry-After', async () => {
    await rejectsWith(() => new Response('slow down', { status: 429 }), /rate|429|too many/i)
  })
  it('rejects a JSON-RPC error, with its message and code', async () => {
    await rejectsWith(
      () =>
        json({
          jsonrpc: '2.0',
          id: 1,
          error: {
            code: -32001,
            message: 'UCP discovery failed',
            data: { code: 'invalid_profile_url', content: 'Unable to fetch agent profile: Missing profile uri' },
          },
        }),
      /UCP discovery failed/,
      /invalid_profile_url/,
    )
  })
  for (const code of ['ask_unavailable', 'ask_rate_limited', 'invalid_input']) {
    it(`rejects a UCP error status, naming its code (${code})`, async () => {
      const payload = {
        ucp: { version: '2026-08-25', status: 'error' },
        messages: [{ type: 'error', code, content: 'The business cannot answer right now.', severity: 'recoverable' }],
      }
      await rejectsWith(() => toolResult(payload), new RegExp(code))
      await rejectsWith(() => toolResult(payload, { structured: false }), new RegExp(code))
    })
  }
  it('rejects a UCP error status with no messages', async () => {
    await rejectsWith(() => toolResult({ ucp: { version: '2026-08-25', status: 'error' } }))
  })
  it('rejects a tool result flagged isError', async () => {
    await rejectsWith(() => json({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: 'Tool failed' }] } }))
  })
  it('rejects a body that is not JSON', async () => {
    await rejectsWith(() => new Response('<html>oops</html>', { status: 200, headers: { 'content-type': 'text/html' } }))
  })
  it('rejects JSON with neither result nor error', async () => {
    await rejectsWith(() => json({ jsonrpc: '2.0', id: 1 }))
  })
  it('rejects a result with no structuredContent and non-JSON text', async () => {
    await rejectsWith(() => json({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'just words' }] } }))
  })
  it('rejects a result with no content at all', async () => {
    await rejectsWith(() => json({ jsonrpc: '2.0', id: 1, result: {} }))
  })
  it('rejects a missing, empty or blank answer', async () => {
    await rejectsWith(() => toolResult({ ucp: { version: '2026-08-25', status: 'success' } }))
    await rejectsWith(() => toolResult(success({ answer: {} })))
    await rejectsWith(() => toolResult(success({ answer: { plain: '' } })))
    await rejectsWith(() => toolResult(success({ answer: { plain: '   \n ' } })))
    await rejectsWith(() => toolResult(success({ answer: { plain: 42 } })))
  })
  it('rejects a network failure', async () => {
    await rejectsWith(() => Promise.reject(new TypeError('fetch failed')))
  })
  it('stops reading a huge body instead of buffering it', async () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x20)
    const total = 50 * 1024 * 1024
    let pulled = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= total) return controller.close()
        pulled += chunk.byteLength
        controller.enqueue(chunk)
      },
    })
    await rejectsWith(() => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }))
    assert.ok(pulled < 10 * 1024 * 1024, `read ${Math.round(pulled / 1024 / 1024)} MB before giving up`)
  })
})

// ---- timeout and abort ----

/** A fetch that never answers until its signal aborts, then rejects with the abort reason. */
const hangingFetch = () =>
  fakeFetch(
    (call) =>
      new Promise<Response>((_, reject) => {
        const signal = call.signal
        if (!signal) return
        if (signal.aborted) return reject(signal.reason)
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      }),
  )

describe('askBusiness timeout and abort', () => {
  it('rejects promptly when the caller aborts mid-request, and aborts the fetch', async () => {
    const fake = hangingFetch()
    const ctrl = new AbortController()
    const started = Date.now()
    setTimeout(() => ctrl.abort(), 30)
    await assert.rejects(askBusiness(DOMAIN, 'hours?', { fetch: fake.fetch, profileUrl: PROFILE, signal: ctrl.signal }), (e: unknown) => {
      return e instanceof Error && e.message !== 'not implemented'
    })
    assert.ok(Date.now() - started < 2000, 'should not wait for the timeout')
    assert.equal(fake.calls.length, 1)
    assert.equal(fake.calls[0].signal?.aborted, true)
  })
  it('rejects when the caller signal is already aborted', async () => {
    const fake = hangingFetch()
    const ctrl = new AbortController()
    ctrl.abort()
    const started = Date.now()
    await assert.rejects(askBusiness(DOMAIN, 'hours?', { fetch: fake.fetch, profileUrl: PROFILE, signal: ctrl.signal }), (e: unknown) => {
      return e instanceof Error && e.message !== 'not implemented'
    })
    assert.ok(Date.now() - started < 2000)
  })
  it('gives up after about 8 seconds with a timeout message', { timeout: 15_000 }, async () => {
    const fake = hangingFetch()
    // AbortSignal.timeout's timer does not hold the process open, and the fake holds nothing,
    // so keep the event loop alive while we wait (a real fetch would hold its socket).
    const keepAlive = setInterval(() => {}, 1000)
    const started = Date.now()
    let caught: unknown
    try {
      await askBusiness(DOMAIN, 'hours?', { fetch: fake.fetch, profileUrl: PROFILE })
    } catch (e) {
      caught = e
    } finally {
      clearInterval(keepAlive)
    }
    const elapsed = Date.now() - started
    assert.ok(caught instanceof Error, 'should reject')
    assert.notEqual(caught.message, 'not implemented')
    assert.ok(elapsed >= 7500 && elapsed < 11_000, `gave up after ${elapsed} ms`)
    assert.match(caught.message, /time(d)?\s?out/i)
    assert.ok(caught.message.length <= MAX_MESSAGE)
    assert.equal(fake.calls[0].signal?.aborted, true)
  })
})

// ---- link caps ----

describe('askBusiness link caps', () => {
  const link = (i: number) => ({ url: `https://pawpine.example.com/pages/${i}`, title: `Page ${i}` })

  it('keeps at most 10 links, the first ones', async () => {
    const { result } = await askWith(() => toolResult(success({ links: Array.from({ length: 50 }, (_, i) => link(i)) })))
    assert.deepEqual(result.links, Array.from({ length: 10 }, (_, i) => link(i)))
  })
  it('does not count dropped links toward the 10', async () => {
    const bad = Array.from({ length: 10 }, () => ({ url: 'javascript:alert(1)', title: 'Script' }))
    const { result } = await askWith(() => toolResult(success({ links: [...bad, link(1)] })))
    assert.deepEqual(result.links, [link(1)])
  })
  it('cuts titles to 200 characters, including a URL used as the title', async () => {
    const url = `https://pawpine.example.com/${'a'.repeat(500)}`
    const { result } = await askWith(() => toolResult(success({ links: [{ url: link(1).url, title: 't'.repeat(500) }, { url }] })))
    assert.equal(result.links[0].title, 't'.repeat(200))
    assert.deepEqual(result.links[1], { title: url.slice(0, 200), url })
  })
  it('drops URLs over 2000 characters and keeps one of exactly 2000', async () => {
    const base = 'https://pawpine.example.com/'
    const exact = base + 'a'.repeat(2000 - base.length)
    const { result } = await askWith(() => toolResult(success({ links: [{ url: `${exact}a`, title: 'Too long' }, { url: exact, title: 'Fits' }] })))
    assert.deepEqual(result.links, [{ title: 'Fits', url: exact }])
  })
})

// ---- Retry-After wording ----

describe('askBusiness Retry-After message', () => {
  const limited = (retryAfter: string) => () => new Response('slow down', { status: 429, headers: { 'retry-after': retryAfter } })

  it('says seconds for a numeric value', async () => {
    await rejectsWith(limited('17'), /retry after 17 seconds/)
  })
  it('gives an HTTP-date as it is, without "seconds"', async () => {
    const err = await rejectsWith(limited('Wed, 21 Oct 2037 07:28:00 GMT'), /retry after Wed, 21 Oct 2037 07:28:00 GMT/)
    assert.doesNotMatch(err.message, /seconds/)
  })
})

// ---- caching ----

/** A fake store plus an `ask` bound to one cache, as the app uses it. */
function cachedStore(respond: (call: Call) => Response | Promise<Response> = () => toolResult(success())) {
  const fake = fakeFetch(respond)
  const cache = new AskBusinessCache()
  const ask = (query = 'What is your return policy?', { domain = DOMAIN, profileUrl = PROFILE, signal }: { domain?: string; profileUrl?: string; signal?: AbortSignal } = {}) =>
    askBusiness(domain, query, { fetch: fake.fetch, cache, profileUrl, signal })
  return { ask, calls: fake.calls }
}

describe('askBusiness caching', () => {
  afterEach(() => mock.timers.reset())

  it('answers a repeated question without a second request', async () => {
    const { ask, calls } = cachedStore()
    const first = await ask()
    assert.deepEqual(await ask(), first)
    assert.equal(calls.length, 1)
  })
  it('ignores case and extra whitespace in the question', async () => {
    const { ask, calls } = cachedStore()
    await ask('What is your return policy?')
    await ask('  what is   your RETURN policy?\n')
    assert.equal(calls.length, 1)
  })
  it('keeps questions, stores and profiles apart', async () => {
    const { ask, calls } = cachedStore()
    await ask()
    await ask('Do you ship to Canada?')
    await ask(undefined, { domain: 'other.example.com' })
    await ask(undefined, { profileUrl: 'https://agent.example.com/other.json' })
    assert.equal(calls.length, 4)
  })
  it('asks again after 15 minutes', async () => {
    mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
    const { ask, calls } = cachedStore()
    await ask()
    mock.timers.tick(15 * 60_000 - 1)
    await ask()
    assert.equal(calls.length, 1)
    mock.timers.tick(1)
    await ask()
    assert.equal(calls.length, 2)
  })
  it('does not cache failures', async () => {
    let n = 0
    const { ask, calls } = cachedStore(() => (n++ === 0 ? new Response('oops', { status: 502 }) : toolResult(success())))
    await assert.rejects(ask(), /502/)
    assert.equal((await ask()).answer, ANSWER)
    assert.equal(calls.length, 2)
  })
  it('is not changed by a caller editing its result', async () => {
    const { ask } = cachedStore()
    const first = await ask()
    first.answer = 'edited'
    first.links.push({ title: 'x', url: 'https://x.example.com' })
    assert.deepEqual(await ask(), { answer: ANSWER, links: [] })
  })
  it('does not cache for an injected fetch unless given a cache', async () => {
    const fake = fakeFetch(() => toolResult(success()))
    await askBusiness(DOMAIN, 'hours?', { fetch: fake.fetch, profileUrl: PROFILE })
    await askBusiness(DOMAIN, 'hours?', { fetch: fake.fetch, profileUrl: PROFILE })
    assert.equal(fake.calls.length, 2)
  })
})

// ---- shared in-flight calls ----

/** A cached store whose requests stay pending until `release` is called or they are aborted. */
function slowStore() {
  const waiting: (() => void)[] = []
  const store = cachedStore(
    (call) =>
      new Promise<Response>((resolve, reject) => {
        waiting.push(() => resolve(toolResult(success())))
        call.signal?.addEventListener('abort', () => reject(call.signal?.reason), { once: true })
      }),
  )
  return { ...store, release: () => waiting.splice(0).forEach((r) => r()) }
}

describe('askBusiness shared in-flight call', { timeout: 5000 }, () => {
  it('sends one request for identical questions asked at once', async () => {
    const { ask, calls, release } = slowStore()
    const both = Promise.all([ask(), ask()])
    release()
    const [a, b] = await both
    assert.equal(a.answer, ANSWER)
    assert.deepEqual(b, a)
    assert.equal(calls.length, 1)
  })
  for (const [who, index] of [['first', 0], ['second', 1]] as const) {
    it(`lets the ${who} caller abort without failing the other`, async () => {
      const { ask, calls, release } = slowStore()
      const ctrls = [new AbortController(), new AbortController()]
      const asks = ctrls.map((c) => ask(undefined, { signal: c.signal }))
      ctrls[index].abort()
      await assert.rejects(asks[index], /cancelled/)
      assert.equal(calls[0].signal?.aborted, false)
      release()
      assert.equal((await asks[1 - index]).answer, ANSWER)
      assert.equal(calls.length, 1)
    })
  }
  it('aborts the request once every caller has gone, and starts a new one next time', async () => {
    const { ask, calls, release } = slowStore()
    const ctrls = [new AbortController(), new AbortController()]
    const asks = ctrls.map((c) => ask(undefined, { signal: c.signal }))
    ctrls.forEach((c) => c.abort())
    for (const a of asks) await assert.rejects(a, /cancelled/)
    assert.equal(calls[0].signal?.aborted, true)
    const next = ask()
    release()
    assert.equal((await next).answer, ANSWER)
    assert.equal(calls.length, 2)
  })
  it('sends nothing for a caller that has already aborted', async () => {
    const { ask, calls } = slowStore()
    const ctrl = new AbortController()
    ctrl.abort()
    await assert.rejects(ask(undefined, { signal: ctrl.signal }), /cancelled/)
    assert.equal(calls.length, 0)
  })
})

// ---- cool-down after 429 ----

describe('askBusiness cool-down after a 429', () => {
  const START = Date.parse('2026-12-10T12:00:00Z')
  beforeEach(() => mock.timers.enable({ apis: ['Date'], now: START }))
  afterEach(() => mock.timers.reset())

  /** A store that answers 429 with `retryAfter` once, then succeeds. */
  function limitedOnce(retryAfter: string) {
    let n = 0
    return cachedStore(() => (n++ === 0 ? new Response('slow down', { status: 429, headers: { 'retry-after': retryAfter } }) : toolResult(success())))
  }

  for (const [form, value] of [
    ['seconds', '120'],
    ['HTTP-date', new Date(START + 120_000).toUTCString()],
  ]) {
    it(`fails without a request until Retry-After passes (${form})`, async () => {
      const { ask, calls } = limitedOnce(value)
      await assert.rejects(ask(), /429/)
      mock.timers.tick(119_000)
      await assert.rejects(ask('Do you ship to Canada?'), /429.*retry after 1 seconds?/)
      assert.equal(calls.length, 1)
      mock.timers.tick(1000)
      assert.equal((await ask()).answer, ANSWER)
      assert.equal(calls.length, 2)
    })
  }
  it('applies only to the store that sent the 429', async () => {
    const { ask, calls } = limitedOnce('120')
    await assert.rejects(ask(), /429/)
    assert.equal((await ask(undefined, { domain: 'other.example.com' })).answer, ANSWER)
    assert.equal(calls.length, 2)
  })
  it('still serves cached answers during the cool-down', async () => {
    let n = 0
    const { ask, calls } = cachedStore(() => (n++ === 0 ? toolResult(success()) : new Response('slow down', { status: 429, headers: { 'retry-after': '120' } })))
    await ask()
    await assert.rejects(ask('Do you ship to Canada?'), /429/)
    assert.equal((await ask()).answer, ANSWER)
    assert.equal(calls.length, 2)
  })
  for (const [what, headers] of [
    ['missing', {}],
    ['unreadable', { 'retry-after': 'soon' }],
  ] as Array<[string, Record<string, string>]>) {
    it(`waits 60 seconds when Retry-After is ${what}`, async () => {
      let n = 0
      const { ask, calls } = cachedStore(() => (n++ === 0 ? new Response('slow down', { status: 429, headers }) : toolResult(success())))
      await assert.rejects(ask(), /429/)
      mock.timers.tick(59_000)
      await assert.rejects(ask(), /429.*retry after 1 seconds?/)
      assert.equal(calls.length, 1)
      mock.timers.tick(1000)
      assert.equal((await ask()).answer, ANSWER)
      assert.equal(calls.length, 2)
    })
  }
})

// ---- tool contract ----

describe('storePoliciesDef (ask_business tool)', () => {
  it('is named ask_business', () => {
    assert.equal(storePoliciesDef.name, 'ask_business')
  })
  it('takes a query of 1 to 10,000 characters', () => {
    const input = storePoliciesDef.inputSchema as unknown as { safeParse(v: unknown): { success: boolean } }
    assert.equal(input.safeParse({ query: 'What is your return policy?' }).success, true)
    assert.equal(input.safeParse({ query: 'x'.repeat(10_000) }).success, true)
    assert.equal(input.safeParse({ query: '' }).success, false)
    assert.equal(input.safeParse({ query: 'x'.repeat(10_001) }).success, false)
    assert.equal(input.safeParse({}).success, false)
  })
  it('outputs {answer, links: [{title, url}]}', () => {
    const output = storePoliciesDef.outputSchema as unknown as { safeParse(v: unknown): { success: boolean } } | undefined
    assert.ok(output, 'outputSchema is required')
    assert.equal(output.safeParse({ answer: 'Yes.', links: [{ title: 'Refund policy', url: 'https://pawpine.example.com/policies/refund-policy' }] }).success, true)
    assert.equal(output.safeParse({ answer: 'Yes.', links: [] }).success, true)
    assert.equal(output.safeParse({ answer: 'Yes.' }).success, false)
    assert.equal(output.safeParse({ links: [] }).success, false)
    assert.equal(output.safeParse({ answer: 'Yes.', links: [{ title: 'No URL' }] }).success, false)
  })
})

// ---- our own agent profile ----

describe('public/ucp/agent-profile.json', () => {
  const VERSION = '2026-08-25'
  type Entry = { version?: unknown; spec?: unknown; schema?: unknown; transport?: unknown; extends?: unknown }
  type Profile = { ucp?: { version?: unknown; services?: Record<string, Entry[]>; capabilities?: Record<string, Entry[]>; payment_handlers?: unknown } }

  const load = async (): Promise<Profile> => JSON.parse(await readFile(new URL('../../public/ucp/agent-profile.json', import.meta.url), 'utf8'))

  it('is valid JSON with ucp.version 2026-08-25', async () => {
    const profile = await load()
    assert.equal(profile.ucp?.version, VERSION)
  })
  it('declares the shopping and common services over MCP', async () => {
    const services = (await load()).ucp?.services
    assert.ok(services, 'services')
    assert.deepEqual(Object.keys(services).sort(), ['dev.ucp.common', 'dev.ucp.shopping'])
    for (const [name, entries] of Object.entries(services)) {
      assert.ok(Array.isArray(entries) && entries.length > 0, name)
      assert.ok(
        entries.some((e) => e.transport === 'mcp' && e.version === VERSION),
        `${name} needs an mcp entry at ${VERSION}`,
      )
    }
  })
  it('declares exactly the catalog and ask capabilities, nothing for checkout or cart', async () => {
    const capabilities = (await load()).ucp?.capabilities
    assert.ok(capabilities, 'capabilities')
    assert.deepEqual(Object.keys(capabilities).sort(), [
      'dev.shopify.catalog',
      'dev.ucp.common.ask',
      'dev.ucp.shopping.catalog.lookup',
      'dev.ucp.shopping.catalog.search',
    ])
    for (const [name, entries] of Object.entries(capabilities)) {
      assert.ok(Array.isArray(entries) && entries.length > 0, name)
      for (const e of entries) assert.equal(e.version, VERSION, name)
    }
    const ext = capabilities['dev.shopify.catalog'][0].extends
    assert.ok(Array.isArray(ext))
    assert.deepEqual([...ext].sort(), ['dev.ucp.shopping.catalog.lookup', 'dev.ucp.shopping.catalog.search'])
  })
  it('has empty payment_handlers', async () => {
    assert.deepEqual((await load()).ucp?.payment_handlers, {})
  })
  it('uses only https URLs for spec and schema links', async () => {
    const ucp = (await load()).ucp
    const entries = [...Object.values(ucp?.services ?? {}), ...Object.values(ucp?.capabilities ?? {})].flat()
    for (const e of entries) {
      for (const key of ['spec', 'schema'] as const) {
        if (e[key] === undefined) continue
        assert.equal(typeof e[key], 'string')
        assert.equal(new URL(e[key] as string).protocol, 'https:', String(e[key]))
      }
    }
  })
})
