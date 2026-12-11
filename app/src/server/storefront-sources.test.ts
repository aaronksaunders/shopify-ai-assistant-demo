// npm run test:unit
// When the Storefront API is used: only for the one store the server has a token for. Covers
// source selection, the fallback behind UCP, store loading, and where the token may go. No network.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { inspect } from 'node:util'
import { ALL_PRODUCTS, GRAPHQL_PATH, HARNESS, LEASH, SHOP, fakeShop, json, sized } from './fixtures/storefront/fake-storefront'
import { buildServerTools } from './server-tools'
import { selectMerch, selectSources } from './sources'
import { getStarter } from './starter'
import { getStoreConfig, type StoreConfig } from './store'

const UCP = '/api/ucp/mcp'
const TOKEN = 'shpat_private-token-5d4c3b'

let stores = 0
/** Each test gets its own domain: store info, starter and UCP state are cached per domain. */
const newDomain = () => `sf-${++stores}.myshopify.com`
const envFor = (domain: string) => ({ SHOPIFY_STORE_DOMAIN: domain, SHOPIFY_STOREFRONT_PRIVATE_TOKEN: TOKEN })

let logs: unknown[][] = []
beforeEach(() => {
  logs = []
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    mock.method(console, method, (...args: unknown[]) => void logs.push(args))
  }
})
afterEach(() => mock.restoreAll())

const noUcp = () => new Response('Not Found', { status: 404 })

/** A healthy UCP endpoint answering a search from a recorded response. */
const healthyUcp = () => {
  const recorded = JSON.parse(
    readFileSync(new URL('./fixtures/ucp/pawpine-search_catalog-harness.json', import.meta.url), 'utf8'),
  )
  return json(recorded)
}

/** The public storefront endpoints, as an open store without a token would be read. */
const SCRAPED: Record<string, unknown> = {
  '/meta.json': { name: 'Open Store', currency: 'USD', myshopify_domain: 'open.myshopify.com' },
  '/collections.json': { collections: [{ handle: 'scraped-things', title: 'Scraped things', products_count: 1 }] },
  '/search/suggest.json': {
    resources: { results: { products: [{ id: 1, title: 'Scraped', handle: 'scraped', price: '1.00', available: true }] } },
  },
}

/** One store with a working Storefront API, the public endpoints, and the given UCP behaviour. */
function store(ucp: () => Response = noUcp, domain = newDomain()) {
  const shop = fakeShop({}, (url) => {
    if (url.pathname === UCP) return ucp()
    return url.pathname in SCRAPED ? json(SCRAPED[url.pathname]) : undefined
  })
  const sources = (env: Record<string, string | undefined> = envFor(domain)) =>
    selectSources({ domain, currency: 'USD' } as StoreConfig, env, { fetch: shop.fetch })
  return { domain, shop, sources }
}

/** Runs a server tool as the model would. */
function run(s: ReturnType<typeof store>, name: string, input: unknown): Promise<any> {
  const tool: any = buildServerTools(s.sources(), s.domain).find((t) => t.name === name)
  assert.ok(tool?.execute, `no server tool ${name}`)
  return Promise.resolve(tool.execute(input))
}

/** Every tool that reads the store's products, plus the welcome shelf. Returns all outputs. */
async function useEverything(s: ReturnType<typeof store>) {
  return [
    await run(s, 'search_products', { query: 'harness' }),
    await run(s, 'get_product_details', HARNESS),
    await run(s, 'show_variant', { ...HARNESS, selected: [{ name: 'Color', value: 'Navy' }] }),
    await run(s, 'compare_products', { products: [HARNESS, LEASH] }),
    await run(s, 'list_categories', {}),
    await run(s, 'browse_category', { handle: 'harnesses' }),
    await run(s, 'show_options', { handle: HARNESS.handle }),
    await run(s, 'suggest_bundle', { handle: HARNESS.handle }),
    await getStarter(s.sources().merch, s.domain, 'USD'),
  ]
}

/** No request carries the token except POSTs to this store's GraphQL endpoint. */
function assertTokenStayedHome(s: ReturnType<typeof store>) {
  for (const req of s.shop.seen) {
    const everything = `${req.url.href} ${req.body} ${[...req.headers].join(' ')}`
    if (req.url.hostname === s.domain && req.url.pathname === GRAPHQL_PATH) continue
    assert.ok(!everything.includes(TOKEN), `token sent to ${req.url.href}`)
  }
}

describe('selectSources with a Storefront token for the store', () => {
  it('uses Storefront merchandising and keeps UCP as the product catalog', () => {
    const { catalog, merch } = store().sources()
    assert.equal(merch.kind, 'storefront')
    assert.equal(catalog.kind, 'ucp')
  })

  it('serves every tool from UCP and the Storefront API, with no scraped request', async () => {
    const s = store(noUcp)
    const outputs = await useEverything(s)
    assert.deepEqual([...new Set(s.shop.paths())].sort(), [GRAPHQL_PATH, UCP].sort())
    assert.equal((outputs[0] as any).products[0].handle, 'trail-harness')
    assert.equal((outputs[2] as any).variantTitle, 'Navy / S')
    assertTokenStayedHome(s)
  })

  it('never puts the token in a tool result or a log line', async () => {
    const s = store()
    const outputs = await useEverything(s)
    assert.ok(!JSON.stringify(outputs).includes(TOKEN))
    assert.ok(!inspect(logs, { depth: 10 }).includes(TOKEN))
  })

  it('still asks UCP first, without the token', async () => {
    const s = store(healthyUcp)
    const out = await run(s, 'search_products', { query: 'harness' })
    assert.equal(out.products.length, 3)
    assert.deepEqual(s.shop.paths(), [UCP])
    assertTokenStayedHome(s)
  })

  it('keeps CATALOG_SOURCE=scraped as the explicit override of the catalog only', () => {
    const s = store()
    const { catalog, merch } = s.sources({ ...envFor(s.domain), CATALOG_SOURCE: 'scraped' })
    assert.equal(catalog.kind, 'scraped')
    assert.equal(merch.kind, 'storefront')
  })

  it('selects Storefront merchandising when only the domain is known (the picker)', () => {
    const domain = newDomain()
    assert.equal(selectMerch(domain, { env: envFor(domain) }).kind, 'storefront')
  })

  it('reads process.env when no env is passed', () => {
    const domain = newDomain()
    const names = ['SHOPIFY_STORE_DOMAIN', 'SHOPIFY_STOREFRONT_PRIVATE_TOKEN', 'SHOPIFY_STOREFRONT_PUBLIC_TOKEN']
    const before = names.map((n) => process.env[n])
    try {
      Object.assign(process.env, envFor(domain))
      delete process.env.SHOPIFY_STOREFRONT_PUBLIC_TOKEN
      assert.equal(selectMerch(domain).kind, 'storefront')
      assert.equal(selectMerch(newDomain()).kind, 'scraped')
    } finally {
      names.forEach((n, i) => {
        if (before[i] === undefined) delete process.env[n]
        else process.env[n] = before[i]
      })
    }
  })
})

// UCP lists only some of a product's variants, so the model would miss choices that are in stock.
describe('product details with a Storefront token for the store', () => {
  const ids = (out: any) => out.variants.map((v: any) => v.id)
  /** The product in the recorded UCP `get_product` response. */
  const recorded = () =>
    JSON.parse(readFileSync(new URL('./fixtures/ucp/pawpine-get_product-by-id.json', import.meta.url), 'utf8'))
  const recordedRef = () => {
    const { product } = recorded().result?.structuredContent ?? recorded()
    return { productId: Number(product.id.split('/').pop()), handle: product.handle as string }
  }

  it('lists every variant and its stock from the Storefront API, without asking a healthy UCP', async () => {
    const s = store(healthyUcp)
    const out = await run(s, 'get_product_details', HARNESS)
    assert.deepEqual(ids(out), [1011, 1012, 1013, 1014])
    assert.deepEqual(out.variants.map((v: any) => v.available), [true, false, true, true])
    assert.equal(out.variantsComplete, true)
    assert.equal(out.note, null)
    assert.deepEqual(s.shop.paths(), [GRAPHQL_PATH])
    assertTokenStayedHome(s)
  })

  it('still lists every variant when asked about a sold-out choice, so the others can be offered', async () => {
    const s = store(healthyUcp)
    const selected = [{ name: 'Color', value: 'Oxford' }, { name: 'Size', value: 'M' }]
    const out = await run(s, 'get_product_details', { ...HARNESS, selected })
    assert.deepEqual(ids(out), [1011, 1012, 1013, 1014])
    assert.equal(out.variantsComplete, true)
  })

  it('shows a variant from the Storefront API', async () => {
    const s = store(healthyUcp)
    const out = await run(s, 'show_variant', { ...HARNESS, selected: [{ name: 'Color', value: 'Navy' }] })
    assert.equal(out.variantId, 1013)
    assert.deepEqual(s.shop.paths(), [GRAPHQL_PATH])
  })

  it('narrows to the selection when a product has too many variants to list', async () => {
    const domain = newDomain()
    const big = sized(500, 'big', Array.from({ length: 120 }, (): [string] => ['5.0']))
    const shop = fakeShop({ products: [big] })
    const { catalog } = selectSources({ domain, currency: 'USD' } as StoreConfig, envFor(domain), { fetch: shop.fetch })
    const ref = { productId: 500, handle: 'big' }
    const all = await catalog.getProduct(ref, [])
    assert.deepEqual([all.variants.length, all.variantsComplete], [100, false])
    const one = await catalog.getProduct(ref, [{ name: 'Size', value: '115' }])
    assert.deepEqual(one.variants.map((v) => v.id), [5115])
  })

  it('falls back to UCP when the Storefront API fails', async () => {
    const domain = newDomain()
    const paths: string[] = []
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input))
      paths.push(pathname)
      return pathname === UCP ? json(recorded()) : new Response('Forbidden', { status: 403 })
    }) as typeof fetch
    const { catalog } = selectSources({ domain, currency: 'USD' } as StoreConfig, envFor(domain), { fetch: fetchImpl })
    const product = await catalog.getProduct(recordedRef(), [])
    assert.ok(product.variants.length > 0)
    assert.deepEqual(paths, [GRAPHQL_PATH, UCP])
    assert.ok(!inspect(logs, { depth: 10 }).includes(TOKEN))
  })

  it('asks only UCP for product details without a token', async () => {
    const s = store(() => json(recorded()))
    await s.sources({}).catalog.getProduct(recordedRef(), [])
    assert.deepEqual(s.shop.paths(), [UCP])
  })
})

describe('selectSources for any other store, or without a token', () => {
  const configured = 'configured.myshopify.com'

  for (const [name, domain] of [
    ['another store', 'someone-else.myshopify.com'],
    ['a www variant', `www.${configured}`],
    ['a look-alike domain', `${configured}.attacker.com`],
  ]) {
    it(`sends the token nowhere for ${name}`, async () => {
      const s = store(noUcp, domain)
      const { merch } = s.sources(envFor(configured))
      assert.equal(merch.kind, 'scraped')
      await merch.listCategories()
      await s.sources(envFor(configured)).catalog.search('x', 3)
      assert.equal(s.shop.graphql().length, 0)
      assert.ok(s.shop.seen.every((r) => !`${r.body} ${[...r.headers].join(' ')}`.includes(TOKEN)))
    })
  }

  it('is unchanged without a token: UCP, then the scraped endpoints', async () => {
    for (const env of [{}, { SHOPIFY_STORE_DOMAIN: 'plain.myshopify.com' }]) {
      const s = store(noUcp, 'plain.myshopify.com')
      const { catalog, merch } = s.sources(env)
      assert.deepEqual([catalog.kind, merch.kind], ['ucp', 'scraped'])
      await merch.listCategories()
      assert.deepEqual(s.shop.paths(), ['/collections.json'])
    }
  })
})

describe('getStoreConfig', () => {
  it('reads shop from the Storefront API instead of /meta.json when it has a token', async () => {
    const s = store()
    const config = await getStoreConfig(s.domain, { env: envFor(s.domain), fetch: s.shop.fetch })
    assert.equal(config.name, SHOP.name)
    assert.equal(config.currency, 'USD')
    assert.equal(config.domain, s.domain)
    assert.ok(!s.shop.paths().includes('/meta.json'))
    assert.equal(s.shop.graphql().length, 1)
    assertTokenStayedHome(s)
  })

  it('returns nothing that holds the token: this object goes to the browser', async () => {
    const s = store()
    const config = await getStoreConfig(s.domain, { env: envFor(s.domain), fetch: s.shop.fetch })
    assert.ok(!JSON.stringify(config).includes(TOKEN))
    assert.ok(!inspect(logs, { depth: 10 }).includes(TOKEN))
  })

  it('reads /meta.json and sends no token for a store it has none for', async () => {
    const s = store()
    const config = await getStoreConfig(s.domain, { env: envFor('configured.myshopify.com'), fetch: s.shop.fetch })
    assert.equal(config.name, 'Open Store')
    assert.equal(s.shop.graphql().length, 0)
    assertTokenStayedHome(s)
  })

  it('reaches the welcome shelf through the Storefront API', async () => {
    const s = store()
    const env = envFor(s.domain)
    const config = await getStoreConfig(s.domain, { env, fetch: s.shop.fetch })
    const starter = await getStarter(selectSources(config, env, { fetch: s.shop.fetch }).merch, s.domain, config.currency)
    assert.ok(starter.products.length >= 4)
    assert.ok(starter.productCount === ALL_PRODUCTS.length)
    assert.equal(starter.categoryCount, 2)
  })
})
