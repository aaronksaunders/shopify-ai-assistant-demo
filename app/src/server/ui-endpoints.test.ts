// npm run test:unit
// POST /api/store, /api/starter and /api/options-card: the mobile app's versions of the page's
// server functions. Real gate and session tokens, fake loaders. No network.
import assert from 'node:assert/strict'
import diagnostics from 'node:diagnostics_channel'
import dns from 'node:dns'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { optionsCard, type OptionsCard } from '../shared/tools'
import { createAuth, type Env } from './auth'
import { publicMessage } from './chat-handler'
import { DEFAULTS, type StoreOverrides } from './store-overrides'
import type { Starter } from './starter'
import { mergeConfig, type StoreConfig } from './store'
import { createUiHandler, publicStoreConfig, uiLoaders, type UiLoaders } from './ui-endpoints'

const APP = 'capacitor://localhost'
const ENV: Env = { SESSION_SECRET: 'test-secret-that-is-at-least-32-bytes-long' }
const ENDPOINTS = ['store', 'starter', 'optionsCard'] as const
type Endpoint = (typeof ENDPOINTS)[number]
const PATHS: Record<Endpoint, string> = { store: '/api/store', starter: '/api/starter', optionsCard: '/api/options-card' }
const GOOD_BODY: Record<Endpoint, object> = {
  store: { store: 'shop.example.com' },
  starter: { store: 'shop.example.com' },
  optionsCard: { store: 'shop.example.com', handle: 'a-board' },
}
const PUBLIC_KEYS = [
  'assistantName', 'autoSuggestions', 'brandColor', 'brandText', 'currency', 'domain', 'greeting',
  'logoIsIcon', 'logoUrl', 'name', 'suggestions',
]

const storeConfig = (overrides: StoreOverrides = {}, branding = {}): StoreConfig =>
  mergeConfig(
    { domain: 'shop.example.com', name: 'Example Shop', description: 'INTERNAL-DESCRIPTION', currency: 'USD', isShopify: true },
    branding,
    overrides,
  )

const STARTER: Starter = {
  label: 'Best sellers',
  products: [
    {
      productId: 1, title: 'A Board', handle: 'a-board', price: '10.00', compareAtPrice: null, available: true,
      image: 'https://cdn.example.com/a.jpg', url: 'https://shop.example.com/products/a-board',
      productType: 'Snowboard', tags: [], snippet: '',
    },
  ],
  productCount: 30,
  productCountCapped: true,
  categoryCount: 5,
  suggestions: ["What's your return policy?"],
}

const CARD: OptionsCard = {
  productId: 1,
  title: 'A Board',
  handle: 'a-board',
  url: 'https://shop.example.com/products/a-board',
  productType: 'Snowboard',
  image: null,
  options: [],
  variants: [],
  selected: [],
  siblings: null,
}

/** A handler over a real auth gate, with fake loaders that record their arguments. */
function setup({ env = ENV, loaders = {} }: { env?: Env; loaders?: Partial<UiLoaders> } = {}) {
  let time = 1_000_000
  const now = () => time
  const auth = createAuth(env, { now, log: { warn: () => {}, error: () => {} } })
  const calls: unknown[][] = []
  const handlers = createUiHandler({
    guard: auth.uiGuard,
    loadStore: async (store) => (calls.push(['store', store]), storeConfig()),
    loadStarter: async (store) => (calls.push(['starter', store]), STARTER),
    loadOptionsCard: async (store, handle) => (calls.push(['optionsCard', store, handle]), CARD),
    ...loaders,
  })
  return { auth, handlers, calls, advance: (ms: number) => void (time += ms) }
}

type Setup = ReturnType<typeof setup>

async function tokenFor({ auth }: Setup, clientIp = '203.0.113.9'): Promise<string> {
  const res = await auth.session(new Request('https://demo.example/api/session', { method: 'POST', headers: { origin: APP } }), { clientIp })
  assert.equal(res.status, 200)
  return ((await res.json()) as { token: string }).token
}

interface Send {
  token?: string
  origin?: string | null
  method?: string
  body?: BodyInit
  clientIp?: string
}

function send(s: Setup, endpoint: Endpoint, { token, origin = APP, method = 'POST', body, clientIp = '203.0.113.9' }: Send = {}) {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (origin !== null) headers.set('origin', origin)
  if (token) headers.set('authorization', `Bearer ${token}`)
  const init: RequestInit & { duplex?: 'half' } = { method, headers }
  if (method === 'POST') {
    init.body = body ?? JSON.stringify(GOOD_BODY[endpoint])
    init.duplex = 'half'
  }
  return s.handlers[endpoint](new Request(`https://demo.example${PATHS[endpoint]}`, init), { clientIp })
}

/** The JSON of a response that got past the gate: always 200, never cached, readable by the app. */
async function jsonOf(res: Response): Promise<Record<string, unknown>> {
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type') ?? '', /^application\/json/)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.equal(res.headers.get('access-control-allow-origin'), APP)
  return (await res.json()) as Record<string, unknown>
}

/** A refusal from the gate: plain text, not an event stream. */
function assertRefused(res: Response, status: number) {
  assert.equal(res.status, status)
  assert.match(res.headers.get('content-type') ?? '', /^text\/plain/)
}

beforeEach(() => {
  mock.method(console, 'warn', () => {})
})
afterEach(() => mock.restoreAll())

for (const endpoint of ENDPOINTS) {
  describe(`${PATHS[endpoint]}: the gate`, () => {
    it('answers 401 without a token, with CORS headers, and does no work', async () => {
      const s = setup()
      const res = await send(s, endpoint)
      assertRefused(res, 401)
      assert.equal(res.headers.get('www-authenticate'), 'Bearer')
      assert.equal(res.headers.get('access-control-allow-origin'), APP)
      assert.deepEqual(s.calls, [])
    })

    it('answers 401 for a made-up token', async () => {
      const s = setup()
      assertRefused(await send(s, endpoint, { token: 'not-a-token' }), 401)
      assert.deepEqual(s.calls, [])
    })

    it('answers 403 to a foreign origin even with a valid token', async () => {
      const s = setup()
      const res = await send(s, endpoint, { token: await tokenFor(s), origin: 'https://evil.example' })
      assertRefused(res, 403)
      assert.equal(res.headers.get('access-control-allow-origin'), null)
      assert.deepEqual(s.calls, [])
    })

    it('answers the app preflight with 204', async () => {
      const res = await send(setup(), endpoint, { method: 'OPTIONS' })
      assert.equal(res.status, 204)
      assert.equal(res.headers.get('access-control-allow-origin'), APP)
      assert.equal(res.headers.get('access-control-allow-methods'), 'POST, OPTIONS')
      assert.match(res.headers.get('access-control-allow-headers') ?? '', /authorization/)
    })

    it('answers 503 when the server has no session secret', async () => {
      const s = setup({ env: {} })
      assertRefused(await send(s, endpoint, { token: 'anything' }), 503)
      assert.deepEqual(s.calls, [])
    })
  })

  describe(`${PATHS[endpoint]}: requests`, () => {
    for (const [name, body] of [
      ['not JSON', 'store=shop.example.com'],
      ['empty', ''],
      ['not an object', '"shop.example.com"'],
      ['without a store', '{"handle":"a-board"}'],
      ['with an empty store', '{"store":"","handle":"a-board"}'],
      ['with a store that is not a string', '{"store":7,"handle":"a-board"}'],
      ['with a store over 253 characters', JSON.stringify({ store: 'a'.repeat(254), handle: 'a-board' })],
    ]) {
      it(`answers { error } to a body that is ${name}`, async () => {
        const s = setup()
        const body_ = await jsonOf(await send(s, endpoint, { token: await tokenFor(s), body }))
        assert.deepEqual(Object.keys(body_), ['error'])
        assert.equal(typeof body_.error, 'string')
        assert.deepEqual(s.calls, [])
      })
    }

    it('refuses a body over 2 KB', async () => {
      const s = setup()
      const body = JSON.stringify({ ...GOOD_BODY[endpoint], padding: 'x'.repeat(2048) })
      const sent = await jsonOf(await send(s, endpoint, { token: await tokenFor(s), body }))
      assert.match(String(sent.error), /too large/i)
      assert.deepEqual(s.calls, [])
    })

    it('refuses a body over 2 KB that declares no length', async () => {
      const s = setup()
      const bytes = new TextEncoder().encode(JSON.stringify({ ...GOOD_BODY[endpoint], padding: 'x'.repeat(5000) }))
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes)
          controller.close()
        },
      })
      const sent = await jsonOf(await send(s, endpoint, { token: await tokenFor(s), body }))
      assert.match(String(sent.error), /too large/i)
      assert.deepEqual(s.calls, [])
    })

    it('sends a safe message, not a server path, when loading throws', async () => {
      const failure = new Error('Could not read /Users/someone/app/stores/shop.example.com.json: EACCES')
      const fail = async (): Promise<never> => {
        throw failure
      }
      const s = setup({ loaders: { loadStore: fail, loadStarter: fail, loadOptionsCard: fail } })
      const sent = await jsonOf(await send(s, endpoint, { token: await tokenFor(s) }))
      assert.deepEqual(sent, { error: publicMessage(failure) })
      assert.doesNotMatch(String(sent.error), /\/Users\/|stores|EACCES/)
    })
  })
}

describe('/api/store: response', () => {
  const full = () =>
    storeConfig(
      { notes: 'SALES-NOTES', logoUrl: 'https://cdn.example.com/logo.png', brandColor: '#1f6f5c', assistantName: 'Scout' },
      {},
    )

  async function configFrom(config: StoreConfig): Promise<{ raw: string; config: Record<string, unknown> }> {
    const s = setup({ loaders: { loadStore: async () => config } })
    const body = await jsonOf(await send(s, 'store', { token: await tokenFor(s) }))
    assert.deepEqual(Object.keys(body), ['config'])
    return { raw: JSON.stringify(body), config: body.config as Record<string, unknown> }
  }

  it('holds exactly the public fields', async () => {
    const { config } = await configFrom(full())
    assert.deepEqual(Object.keys(config).sort(), PUBLIC_KEYS)
    assert.deepEqual(config, {
      domain: 'shop.example.com',
      name: 'Example Shop',
      assistantName: 'Scout',
      greeting: full().greeting,
      logoUrl: 'https://cdn.example.com/logo.png',
      logoIsIcon: false,
      brandColor: '#1f6f5c',
      brandText: full().brandText,
      currency: 'USD',
      suggestions: DEFAULTS.suggestions,
      autoSuggestions: true,
    })
  })

  it("never sends a store file's notes or the store description", async () => {
    const { raw, config } = await configFrom(full())
    assert.doesNotMatch(raw, /SALES-NOTES|INTERNAL-DESCRIPTION/)
    for (const key of ['notes', 'description', 'isShopify']) assert.ok(!(key in config), key)
  })

  it('leaves out any field it does not name', async () => {
    const extra = { ...full(), storefrontToken: 'shpat_leak', clientSecret: 'leak', somethingNew: 'leak' }
    const { raw, config } = await configFrom(extra)
    assert.deepEqual(Object.keys(config).sort(), PUBLIC_KEYS)
    assert.doesNotMatch(raw, /leak/)
    assert.ok(Object.keys(config).every((key) => !/token|secret/i.test(key)))
  })

  it('omits logoUrl when the store has none', async () => {
    const { config } = await configFrom(storeConfig())
    assert.deepEqual(Object.keys(config).sort(), PUBLIC_KEYS.filter((key) => key !== 'logoUrl'))
  })

  it('sends brandColor null for the default colour, so the app keeps its own', async () => {
    assert.equal(storeConfig().brandColor, DEFAULTS.brandColor)
    assert.equal(publicStoreConfig(storeConfig()).brandColor, null)
    assert.equal((await configFrom(storeConfig())).config.brandColor, null)
    assert.equal(publicStoreConfig(storeConfig({}, { brandColor: '#283455' })).brandColor, '#283455')
  })

  it('passes the requested store to the loader', async () => {
    const s = setup()
    await send(s, 'store', { token: await tokenFor(s) })
    assert.deepEqual(s.calls, [['store', 'shop.example.com']])
  })
})

describe('/api/starter: response', () => {
  it('is { starter }', async () => {
    const s = setup()
    assert.deepEqual(await jsonOf(await send(s, 'starter', { token: await tokenFor(s) })), { starter: STARTER })
    assert.deepEqual(s.calls, [['starter', 'shop.example.com']])
  })
})

describe('/api/options-card: response', () => {
  it('is { card }, parsing with the optionsCard schema', async () => {
    const s = setup()
    const body = await jsonOf(await send(s, 'optionsCard', { token: await tokenFor(s) }))
    assert.deepEqual(Object.keys(body), ['card'])
    assert.deepEqual(optionsCard.parse(body.card), CARD)
    assert.deepEqual(s.calls, [['optionsCard', 'shop.example.com', 'a-board']])
  })

  it('drops fields that are not part of a card', async () => {
    const s = setup({ loaders: { loadOptionsCard: async () => ({ ...CARD, internal: 'leak' }) as OptionsCard } })
    assert.deepEqual(await jsonOf(await send(s, 'optionsCard', { token: await tokenFor(s) })), { card: CARD })
  })

  it('answers { error } when the card does not match the schema', async () => {
    const s = setup({ loaders: { loadOptionsCard: async () => ({ ...CARD, productId: -1 }) } })
    const body = await jsonOf(await send(s, 'optionsCard', { token: await tokenFor(s) }))
    assert.deepEqual(Object.keys(body), ['error'])
  })

  for (const [name, handle] of [['missing', undefined], ['empty', ''], ['over 255 characters', 'a'.repeat(256)]]) {
    it(`answers { error } when the handle is ${name}`, async () => {
      const s = setup()
      const body = JSON.stringify({ store: 'shop.example.com', handle })
      assert.deepEqual(Object.keys(await jsonOf(await send(s, 'optionsCard', { token: await tokenFor(s), body }))), ['error'])
      assert.deepEqual(s.calls, [])
    })
  }
})

describe('UI rate limit', () => {
  it('allows 60 requests a minute across the three endpoints, then answers 429 with Retry-After', async () => {
    const s = setup()
    const token = await tokenFor(s)
    for (let i = 0; i < 60; i++) assert.equal((await send(s, ENDPOINTS[i % 3], { token })).status, 200, `request ${i + 1}`)
    const res = await send(s, 'store', { token })
    assertRefused(res, 429)
    assert.equal(res.headers.get('retry-after'), '60')
    assert.equal(res.headers.get('access-control-allow-origin'), APP)
    assert.equal(s.calls.length, 60)

    s.advance(60_000)
    assert.equal((await send(s, 'store', { token })).status, 200)
  })

  it('takes its limit from UI_REQUESTS_PER_MINUTE', async () => {
    const s = setup({ env: { ...ENV, UI_REQUESTS_PER_MINUTE: '2' } })
    const token = await tokenFor(s)
    assert.equal((await send(s, 'store', { token })).status, 200)
    assert.equal((await send(s, 'starter', { token })).status, 200)
    assert.equal((await send(s, 'optionsCard', { token })).status, 429)
  })

  it('counts per session as well, so changing address does not help', async () => {
    const s = setup({ env: { ...ENV, UI_REQUESTS_PER_MINUTE: '1' } })
    const token = await tokenFor(s)
    assert.equal((await send(s, 'store', { token, clientIp: '198.51.100.1' })).status, 200)
    assert.equal((await send(s, 'store', { token, clientIp: '198.51.100.2' })).status, 429)
  })

  it('rejects a limit that is not a positive integer', () => {
    for (const bad of ['0', '-1', '1.5', 'many']) {
      assert.throws(() => createAuth({ ...ENV, UI_REQUESTS_PER_MINUTE: bad }), /requestsPerMinute/, bad)
    }
  })

  const chat = (s: Setup, token: string) =>
    s.auth.guard(
      new Request('https://demo.example/api/chat', { method: 'POST', headers: { origin: APP, authorization: `Bearer ${token}` } }),
      { clientIp: '203.0.113.9' },
      async () => new Response('model called'),
    )

  it('does not use up the chat daily cap', async () => {
    const s = setup({ env: { ...ENV, DAILY_REQUEST_CAP: '3' } })
    const token = await tokenFor(s)
    for (let i = 0; i < 10; i++) assert.equal((await send(s, 'store', { token })).status, 200)
    assert.equal(await (await chat(s, token)).text(), 'model called')
  })

  it('is separate from the chat rate limit, in both directions', async () => {
    const s = setup({ env: { ...ENV, UI_REQUESTS_PER_MINUTE: '1', CHAT_REQUESTS_PER_MINUTE: '1' } })
    const token = await tokenFor(s)
    assert.equal((await send(s, 'store', { token })).status, 200)
    assert.equal((await send(s, 'store', { token })).status, 429)
    assert.equal(await (await chat(s, token)).text(), 'model called')

    const other = setup({ env: { ...ENV, CHAT_REQUESTS_PER_MINUTE: '1' } })
    const t = await tokenFor(other)
    await chat(other, t)
    assert.equal((await send(other, 'store', { token: t })).status, 200)
  })
})

describe('uiLoaders: the real loaders', () => {
  it('refuse a store that is not a public domain before any request', async () => {
    await assert.rejects(uiLoaders.loadStore('localhost'), /Not a valid store domain/)
    await assert.rejects(uiLoaders.loadStarter('localhost'), /Not a valid store domain/)
    await assert.rejects(uiLoaders.loadOptionsCard('localhost', 'a-board'), /Not a valid store domain/)
  })

  it('ask the store for the product only when loading a card', async () => {
    // DNS fails for every name, so nothing leaves the machine; undici still reports each request.
    mock.method(dns, 'lookup', (_host: string, _options: unknown, done: (err: Error) => void) => done(new Error('no network in tests')))
    const paths: string[] = []
    const record = (message: unknown) => void paths.push((message as { request: { path: string } }).request.path)
    diagnostics.subscribe('undici:request:create', record)
    try {
      await uiLoaders.loadOptionsCard('https://shop.invalid/some/page', 'a-product').catch(() => {})
    } finally {
      diagnostics.unsubscribe('undici:request:create', record)
    }
    assert.deepEqual(paths, ['/products/a-product.js'])
  })
})
