// npm run test:unit
// Which source serves which tool, and the fallback from the UCP catalog to the scraped one.
// A fake fetch records every request; no network. Each test uses its own store domain, because
// the UCP cache, the 429 cool-down and the fallback memory are shared per process and per store.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { inspect } from 'node:util'
import { CatalogError, type CatalogErrorCode, type CatalogSource } from './catalog'
import { buildServerTools } from './server-tools'
import { selectSources, withFallback } from './sources'
import { getStarter } from './starter'
import type { StoreConfig } from './store'

const HARNESS = { productId: 9000000000001, handle: 'cushioned-dog-harness' }
const STEP_IN = { productId: 9000000000022, handle: 'step-in-dog-harness' }
const OXFORD_S = [{ name: 'Color', value: 'Oxford' }, { name: 'Harness Size', value: 'S' }]
const UCP = '/api/ucp/mcp'

const payload = (name: string): any =>
  JSON.parse(readFileSync(new URL(`./fixtures/ucp/${name}.json`, import.meta.url), 'utf8')).result.structuredContent

const json = (value: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' }, ...init })

// ---- the fake store ----

/** What `/products/{handle}.js` returns. */
const productJs = (ref: typeof HARNESS, title: string) => ({
  id: ref.productId,
  title,
  handle: ref.handle,
  type: 'Harness',
  options: [
    { name: 'Color', values: ['Oxford'] },
    { name: 'Harness Size', values: ['S'] },
  ],
  variants: [{ id: ref.productId + 1, title: 'Oxford / S', options: ['Oxford', 'S'], price: 3600, available: true }],
})

/** A `/products.json` entry. */
const listed = (id: number, handle: string) => ({
  id,
  title: handle,
  handle,
  product_type: 'Harness',
  images: [{ src: 'https://cdn.shopify.com/x.jpg' }],
  variants: [{ id: id * 10, title: 'Default Title', price: '12.00', available: true }],
})

const SCRAPED: Record<string, unknown> = {
  '/search/suggest.json': {
    resources: { results: { products: [{ id: HARNESS.productId, title: 'Scraped Harness', handle: HARNESS.handle, price: '36.00', available: true }] } },
  },
  [`/products/${HARNESS.handle}.js`]: productJs(HARNESS, 'Scraped Harness'),
  [`/products/${STEP_IN.handle}.js`]: productJs(STEP_IN, 'Scraped Step-in'),
  '/collections.json': { collections: [{ handle: 'best-sellers', title: 'Best Sellers', products_count: 2 }] },
  '/collections/best-sellers.json': { collection: { handle: 'best-sellers', title: 'Best Sellers' } },
  '/collections/best-sellers/products.json': { products: [listed(5, 'rope-harness')] },
  '/products.json': { products: [listed(5, 'rope-harness'), listed(6, 'mesh-harness')] },
  '/recommendations/products.json': { products: [] },
}

/** A healthy UCP endpoint, answering from the made-up pawpine responses. */
const healthy = (tool: string, catalog: any): Response => {
  const search = payload('pawpine-search_catalog-harness')
  const body =
    tool === 'search_catalog'
      ? search
      : tool === 'get_product'
        ? payload(catalog.selected ? 'pawpine-get_product-selected-unavailable' : 'pawpine-get_product-by-id')
        : { ...payload('pawpine-lookup_catalog-by-ids'), products: search.products.filter((p: any) => catalog.ids.includes(p.id)) }
  return json({ jsonrpc: '2.0', id: 1, result: { structuredContent: body, isError: false } })
}

const noUcp = () => new Response('Not Found', { status: 404 })
const tooMany = () => new Response('slow down', { status: 429, headers: { 'retry-after': '30' } })

let stores = 0

/** One store: its own domain, a fetch that records each path, and a clock the test moves. */
function fakeStore(ucp: (tool: string, catalog: any) => Response = healthy) {
  const domain = `shop-${++stores}.example.com`
  const paths: string[] = []
  const state = { ucp, time: 1_000_000 }
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    assert.equal(url.hostname, domain)
    paths.push(url.pathname)
    if (url.pathname === UCP) {
      const { params } = JSON.parse(String(init?.body))
      return state.ucp(params.name, params.arguments.catalog)
    }
    return url.pathname in SCRAPED ? json(SCRAPED[url.pathname]) : new Response('Not found', { status: 404 })
  }) as typeof fetch
  const config = { domain, currency: 'USD' } as StoreConfig
  /** A fresh set of sources, as each chat request makes one. */
  const sources = (env: Record<string, string | undefined> = {}) =>
    selectSources(config, env, { fetch: fetchImpl, now: () => state.time })
  return { domain, paths, state, sources, ucpCalls: () => paths.filter((p) => p === UCP).length }
}

/** Runs a server tool as the model would. */
function run(store: ReturnType<typeof fakeStore>, name: string, input: unknown, env?: Record<string, string>): Promise<any> {
  const tool: any = buildServerTools(store.sources(env), store.domain).find((t) => t.name === name)
  assert.ok(tool?.execute, `no server tool ${name}`)
  return Promise.resolve(tool.execute(input))
}

/** Calls each of the four product tools once. */
async function useProductTools(store: ReturnType<typeof fakeStore>, env?: Record<string, string>) {
  return {
    search: await run(store, 'search_products', { query: 'harness' }, env),
    details: await run(store, 'get_product_details', { ...HARNESS, selected: OXFORD_S }, env),
    card: await run(store, 'show_variant', { ...HARNESS, selected: OXFORD_S }, env),
    comparison: await run(store, 'compare_products', { products: [HARNESS, STEP_IN] }, env),
  }
}

let warnings: unknown[][] = []
beforeEach(() => {
  warnings = []
  mock.method(console, 'warn', (...args: unknown[]) => void warnings.push(args))
})
afterEach(() => mock.restoreAll())

/** Everything passed to console.warn, as the terminal would show it, causes included. */
const logged = () => warnings.map((args) => args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 6 }))).join(' ')).join('\n')

describe('selectSources', () => {
  it('uses the UCP catalog and scraped merchandising by default', () => {
    const { catalog, merch } = fakeStore().sources()
    assert.equal(catalog.kind, 'ucp')
    assert.equal(merch.kind, 'scraped')
  })

  it('sends the product tools to the UCP endpoint only', async () => {
    const store = fakeStore()
    const out = await useProductTools(store)
    assert.ok(store.paths.length > 0)
    assert.deepEqual([...new Set(store.paths)], [UCP])
    assert.equal(out.search.products.length, 3)
    assert.equal(out.details.handle, HARNESS.handle)
    assert.equal(out.card.variantTitle, 'Oxford / S')
    assert.equal(out.comparison.products.length, 2)
    assert.equal(logged(), '')
  })

  it('sends the merchandising tools to the scraped endpoints only', async () => {
    const store = fakeStore()
    await run(store, 'list_categories', {})
    await run(store, 'browse_category', { handle: 'best-sellers' })
    await run(store, 'show_options', { handle: HARNESS.handle })
    await run(store, 'suggest_bundle', { handle: HARNESS.handle })
    await getStarter(store.sources().merch, store.domain, 'USD')
    assert.ok(store.paths.length > 0)
    assert.equal(store.ucpCalls(), 0)
  })

  it('makes no UCP catalog request with CATALOG_SOURCE=scraped', async () => {
    const store = fakeStore()
    const env = { CATALOG_SOURCE: 'scraped' }
    assert.equal(store.sources(env).catalog.kind, 'scraped')
    const out = await useProductTools(store, env)
    assert.equal(store.ucpCalls(), 0)
    assert.equal(out.search.products[0].title, 'Scraped Harness')
  })

  it('reads CATALOG_SOURCE from process.env when no env is passed', () => {
    const before = process.env.CATALOG_SOURCE
    try {
      process.env.CATALOG_SOURCE = 'scraped'
      assert.equal(selectSources({ domain: 'env.example.com' } as StoreConfig).catalog.kind, 'scraped')
      delete process.env.CATALOG_SOURCE
      assert.equal(selectSources({ domain: 'env.example.com' } as StoreConfig).catalog.kind, 'ucp')
    } finally {
      if (before === undefined) delete process.env.CATALOG_SOURCE
      else process.env.CATALOG_SOURCE = before
    }
  })
})

describe('selectSources: a store without UCP', () => {
  it('answers every product tool from the scraped endpoints after an HTTP 404', async () => {
    const store = fakeStore(noUcp)
    const out = await useProductTools(store)
    assert.equal(out.search.products[0].title, 'Scraped Harness')
    assert.equal(out.details.title, 'Scraped Harness')
    assert.equal(out.card.variantTitle, 'Oxford / S')
    assert.deepEqual(out.comparison.products.map((p: any) => p.title), ['Scraped Harness', 'Scraped Step-in'])
  })

  it('falls back when the endpoint does not know the method', async () => {
    const store = fakeStore(() => json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } }))
    const out = await run(store, 'search_products', { query: 'harness' })
    assert.equal(out.products[0].title, 'Scraped Harness')
    assert.equal(store.ucpCalls(), 1)
  })

  it('stops asking UCP for 5 minutes, then tries it again', async () => {
    const store = fakeStore(noUcp)
    await run(store, 'search_products', { query: 'harness' })
    assert.equal(store.ucpCalls(), 1)

    store.state.time += 4 * 60_000
    await run(store, 'search_products', { query: 'leash' })
    await run(store, 'get_product_details', { ...HARNESS })
    assert.equal(store.ucpCalls(), 1)

    store.state.time += 61_000
    store.state.ucp = healthy
    const out = await run(store, 'search_products', { query: 'collar' })
    assert.equal(store.ucpCalls(), 2)
    assert.equal(out.products.length, 3)
  })

  it('does not affect other stores', async () => {
    await run(fakeStore(noUcp), 'search_products', { query: 'harness' })
    const other = fakeStore()
    await run(other, 'search_products', { query: 'harness' })
    assert.deepEqual(other.paths, [UCP])
  })

  it('logs the fallback with the store and the underlying error', async () => {
    const store = fakeStore(noUcp)
    await run(store, 'search_products', { query: 'harness' })
    assert.match(logged(), /HTTP 404/)
    assert.ok(logged().includes(store.domain), logged())
  })
})

describe('selectSources: which failures are remembered', () => {
  const rpcError = (code: number, message: string) => () => json({ jsonrpc: '2.0', id: 1, error: { code, message } })
  const toolError = (text: string) => () => json({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text }] } })

  /** UCP requests made by two different searches. */
  async function asked(ucp: () => Response) {
    const store = fakeStore(ucp)
    for (const query of ['harness', 'leash']) {
      const out = await run(store, 'search_products', { query })
      assert.equal(out.products[0].title, 'Scraped Harness')
    }
    return store.ucpCalls()
  }

  for (const [what, ucp] of [
    ['HTTP 404', noUcp],
    ['JSON-RPC -32601', rpcError(-32601, 'Method not found')],
    ['an unknown tool (JSON-RPC error)', rpcError(-32602, 'Unknown tool: search_catalog')],
    ['an unknown tool (tool result)', toolError('Unknown tool: search_catalog')],
  ] as const) {
    it(`remembers ${what}`, async () => {
      assert.equal(await asked(ucp), 1)
    })
  }

  for (const [what, ucp] of [
    ['HTTP 500', () => new Response('oops', { status: 500 })],
    ['HTTP 503', () => new Response('busy', { status: 503 })],
    ['another JSON-RPC error', rpcError(-32001, 'UCP discovery failed')],
    ['another tool error', toolError('Something broke')],
    [
      'a network failure',
      () => {
        throw new TypeError('fetch failed')
      },
    ],
  ] as const) {
    it(`falls back for that call only after ${what}`, async () => {
      assert.equal(await asked(ucp), 2)
    })
  }

  it("falls back for that call only when prices are not in the store's currency", async () => {
    const euros = (tool: string, catalog: any) => {
      const body = payload('pawpine-search_catalog-harness')
      body.products[0].variants[0].price.currency = 'EUR'
      return tool === 'search_catalog' ? json({ jsonrpc: '2.0', id: 1, result: { structuredContent: body, isError: false } }) : healthy(tool, catalog)
    }
    const store = fakeStore(euros)
    const out = await run(store, 'search_products', { query: 'harness' })
    assert.equal(out.products[0].title, 'Scraped Harness')
    await run(store, 'get_product_details', { ...HARNESS })
    assert.equal(store.ucpCalls(), 2)
  })
})

describe('selectSources: a rate limited store', () => {
  it('uses the scraped catalog until Retry-After passes, then UCP again', async () => {
    const store = fakeStore(tooMany)
    const first = await run(store, 'search_products', { query: 'harness' })
    assert.equal(first.products[0].title, 'Scraped Harness')
    assert.equal(store.ucpCalls(), 1)

    store.state.time += 20_000
    const during = await run(store, 'search_products', { query: 'leash' })
    assert.equal(during.products[0].title, 'Scraped Harness')
    assert.equal(store.ucpCalls(), 1)

    // 30 seconds, not the 5 minutes a store without UCP gets.
    store.state.time += 11_000
    store.state.ucp = healthy
    const after = await run(store, 'search_products', { query: 'collar' })
    assert.equal(store.ucpCalls(), 2)
    assert.equal(after.products.length, 3)
  })

  it('logs the underlying 429', async () => {
    await run(fakeStore(tooMany), 'search_products', { query: 'harness' })
    assert.match(logged(), /HTTP 429/)
  })
})

describe('withFallback', () => {
  const EMPTY = { products: [], missing: [] }
  const PRODUCT = { handle: 'from-fallback' } as any

  /** A source that records its calls and either answers or throws `error`. */
  function source(kind: CatalogSource['kind'], error?: Error) {
    const calls: unknown[][] = []
    const answer = <T>(method: string, args: unknown[], value: T): Promise<T> => {
      calls.push([method, ...args])
      return error ? Promise.reject(error) : Promise.resolve(value)
    }
    const catalog: CatalogSource = {
      kind,
      search: (...args) => answer('search', args, []),
      getProduct: (...args) => answer('getProduct', args, PRODUCT),
      getProducts: (...args) => answer('getProducts', args, EMPTY),
    }
    return { catalog, calls }
  }

  const signal = new AbortController().signal
  const methods: Array<[string, (c: CatalogSource) => Promise<unknown>, unknown[]]> = [
    ['search', (c) => c.search('harness', 4, signal), ['search', 'harness', 4, signal]],
    ['getProduct', (c) => c.getProduct(HARNESS, OXFORD_S, signal), ['getProduct', HARNESS, OXFORD_S, signal]],
    ['getProducts', (c) => c.getProducts([HARNESS, STEP_IN], signal), ['getProducts', [HARNESS, STEP_IN], signal]],
  ]

  it("reports the primary's kind", () => {
    assert.equal(withFallback(source('ucp').catalog, source('scraped').catalog).kind, 'ucp')
  })

  for (const [name, use, expected] of methods) {
    it(`${name}: does not touch the fallback when the primary works`, async () => {
      const fallback = source('scraped')
      await use(withFallback(source('ucp').catalog, fallback.catalog))
      assert.deepEqual(fallback.calls, [])
    })

    for (const code of ['unavailable', 'rate_limited'] as CatalogErrorCode[]) {
      it(`${name}: passes the same arguments to the fallback on ${code}`, async () => {
        const fallback = source('scraped')
        await use(withFallback(source('ucp', new CatalogError(code, 'no')).catalog, fallback.catalog))
        assert.deepEqual(fallback.calls, [expected])
      })
    }
  }

  for (const error of [
    ...(['not_found', 'timeout', 'cancelled', 'bad_response'] as CatalogErrorCode[]).map((code) => new CatalogError(code, code)),
    new TypeError('a bug'),
  ]) {
    it(`passes on ${error instanceof CatalogError ? error.code : 'an error that is not a CatalogError'}`, async () => {
      const fallback = source('scraped')
      const wrapped = withFallback(source('ucp', error).catalog, fallback.catalog)
      await assert.rejects(wrapped.search('x', 1), (err) => err === error)
      assert.deepEqual(fallback.calls, [])
    })
  }

  it("throws the fallback's error when both fail", async () => {
    const second = new CatalogError('not_found', 'not here either')
    const wrapped = withFallback(source('ucp', new CatalogError('unavailable', 'no')).catalog, source('scraped', second).catalog)
    await assert.rejects(wrapped.getProduct(HARNESS, []), (err) => err === second)
  })

  it("logs the original error from the CatalogError's cause", async () => {
    const error = new CatalogError('unavailable', "Couldn't reach the store's catalog.", { cause: new Error('socket hang up at the store') })
    await withFallback(source('ucp', error).catalog, source('scraped').catalog).search('x', 1)
    assert.match(logged(), /socket hang up at the store/)
  })
})
