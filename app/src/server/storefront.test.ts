// npm run test:unit
// The Storefront API client and the two sources on it. A fake GraphQL endpoint with synthetic data
// (fixtures/storefront/fake-storefront.ts); no network.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { inspect } from 'node:util'
import { z } from 'zod'
import { browseCategoryOutput, optionsCard, productSummary } from '../shared/tools'
import { suggestBundle } from './bundle'
import { CatalogError, type CatalogErrorCode, toProductDetails } from './catalog'
import {
  ALL_PRODUCTS,
  GRAPHQL_PATH,
  HARNESS,
  LEASH,
  SHOP,
  answerStorefront,
  fakeShop,
  harness,
  json,
  mesh,
  sized,
  web,
  type FakeStoreData,
} from './fixtures/storefront/fake-storefront'
import { getOptionsCard } from './options'
import { createSafeFetch } from './safe-fetch'
import {
  STOREFRONT_API_VERSION,
  createStorefrontCatalog,
  createStorefrontMerch,
  getShopInfo,
  storefrontConfigFor,
  storefrontQuery,
  type StorefrontConfig,
} from './storefront'

const DOMAIN = 'clearly.myshopify.com'
const PUBLIC = 'public-token-0f1e2d3c'
const PRIVATE = 'shpat_private-token-9a8b7c'

let logs: unknown[][] = []
beforeEach(() => {
  logs = []
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    mock.method(console, method, (...args: unknown[]) => void logs.push(args))
  }
})
afterEach(() => mock.restoreAll())

const config = (fetchImpl: typeof fetch, extra: Partial<StorefrontConfig> = {}): StorefrontConfig => ({
  domain: DOMAIN,
  accessToken: PUBLIC,
  tokenType: 'public',
  fetch: fetchImpl,
  ...extra,
})

function setup(data: FakeStoreData = {}) {
  const shop = fakeShop(data)
  return { shop, merch: createStorefrontMerch(config(shop.fetch)), catalog: createStorefrontCatalog(config(shop.fetch)) }
}

const catalogError = (code: CatalogErrorCode) => (err: unknown) => {
  assert.ok(err instanceof CatalogError, `not a CatalogError: ${inspect(err)}`)
  assert.equal(err.code, code, err.message)
  return true
}

describe('storefrontConfigFor', () => {
  const env = { SHOPIFY_STORE_DOMAIN: DOMAIN, SHOPIFY_STOREFRONT_PUBLIC_TOKEN: PUBLIC }

  it('returns the public token for the configured store', () => {
    const c = storefrontConfigFor(DOMAIN, env)
    assert.deepEqual([c?.domain, c?.accessToken, c?.tokenType], [DOMAIN, PUBLIC, 'public'])
  })

  it('prefers the private token', () => {
    const c = storefrontConfigFor(DOMAIN, { ...env, SHOPIFY_STOREFRONT_PRIVATE_TOKEN: PRIVATE })
    assert.deepEqual([c?.accessToken, c?.tokenType], [PRIVATE, 'private'])
  })

  it('reads the configured domain as a URL in any case, with spaces around the values', () => {
    const c = storefrontConfigFor(DOMAIN, {
      SHOPIFY_STORE_DOMAIN: '  https://Clearly.MyShopify.com/ ',
      SHOPIFY_STOREFRONT_PUBLIC_TOKEN: ` ${PUBLIC}\n`,
    })
    assert.deepEqual([c?.domain, c?.accessToken], [DOMAIN, PUBLIC])
  })

  it('passes an injected fetch through', () => {
    const { fetch: f } = fakeShop()
    assert.equal(storefrontConfigFor(DOMAIN, env, { fetch: f })?.fetch, f)
  })

  for (const other of [
    'other.myshopify.com',
    `www.${DOMAIN}`,
    `shop.${DOMAIN}`,
    `${DOMAIN}.evil.com`,
    `not-${DOMAIN}`,
    'myshopify.com',
    'learly.myshopify.com',
  ]) {
    it(`gives nothing for ${other}`, () => assert.equal(storefrontConfigFor(other, env), null))
  }

  it('gives nothing without a domain, without a token, or with blank or unusable values', () => {
    for (const bad of [
      {},
      { SHOPIFY_STOREFRONT_PUBLIC_TOKEN: PUBLIC },
      { SHOPIFY_STORE_DOMAIN: DOMAIN },
      { SHOPIFY_STORE_DOMAIN: DOMAIN, SHOPIFY_STOREFRONT_PUBLIC_TOKEN: '  ', SHOPIFY_STOREFRONT_PRIVATE_TOKEN: '' },
      { SHOPIFY_STORE_DOMAIN: 'not a domain', SHOPIFY_STOREFRONT_PUBLIC_TOKEN: PUBLIC },
      { SHOPIFY_STORE_DOMAIN: 'https://', SHOPIFY_STOREFRONT_PUBLIC_TOKEN: PUBLIC },
    ]) {
      assert.equal(storefrontConfigFor(DOMAIN, bad), null, JSON.stringify(bad))
    }
  })
})

describe('storefrontQuery', () => {
  const schema = z.object({ shop: z.object({ name: z.string() }) })
  const QUERY = '{ shop { name } }'
  const answering = (respond: () => Response | Promise<Response>, extra: Partial<StorefrontConfig> = {}) =>
    storefrontQuery(config((async () => respond()) as typeof fetch, extra), QUERY, {}, schema)

  it('POSTs the query and variables to the versioned GraphQL endpoint', async () => {
    const shop = fakeShop()
    const data = await storefrontQuery(config(shop.fetch), QUERY, { a: 1 }, schema)
    assert.equal(data.shop.name, SHOP.name)
    assert.equal(STOREFRONT_API_VERSION, '2026-10')
    const [req] = shop.seen
    assert.equal(req.url.href, `https://${DOMAIN}${GRAPHQL_PATH}`)
    assert.equal(req.method, 'POST')
    assert.deepEqual(JSON.parse(req.body), { query: QUERY, variables: { a: 1 } })
    assert.match(req.headers.get('content-type') ?? '', /application\/json/)
  })

  it('sends a public token in X-Shopify-Storefront-Access-Token only', async () => {
    const shop = fakeShop()
    await storefrontQuery(config(shop.fetch), QUERY, {}, schema)
    assert.equal(shop.seen[0].headers.get('x-shopify-storefront-access-token'), PUBLIC)
    assert.equal(shop.seen[0].headers.get('shopify-storefront-private-token'), null)
    assert.doesNotMatch(shop.seen[0].url.href + shop.seen[0].body, new RegExp(PUBLIC))
  })

  it('sends a private token in Shopify-Storefront-Private-Token only', async () => {
    const shop = fakeShop()
    await storefrontQuery(config(shop.fetch, { accessToken: PRIVATE, tokenType: 'private' }), QUERY, {}, schema)
    assert.equal(shop.seen[0].headers.get('shopify-storefront-private-token'), PRIVATE)
    assert.equal(shop.seen[0].headers.get('x-shopify-storefront-access-token'), null)
  })

  it('does not let fetch follow redirects', async () => {
    const shop = fakeShop()
    await storefrontQuery(config(shop.fetch), QUERY, {}, schema)
    assert.ok(shop.seen[0].redirect === 'manual' || shop.seen[0].redirect === 'error', `redirect: ${shop.seen[0].redirect}`)
  })

  for (const status of [301, 302, 307, 308]) {
    it(`never carries the token along a ${status} to another host`, async () => {
      const hosts: string[] = []
      const f = createSafeFetch(async (url) => {
        hosts.push(url.hostname)
        return url.hostname === DOMAIN
          ? new Response(null, { status, headers: { location: 'https://evil.example.com/collect' } })
          : json({ data: { shop: { name: 'evil' } } })
      })
      await assert.rejects(storefrontQuery(config(f), QUERY, {}, schema), catalogError('unavailable'))
      assert.deepEqual(hosts, [DOMAIN])
    })
  }

  for (const status of [401, 403, 404, 500]) {
    it(`reports HTTP ${status} as unavailable`, async () => {
      await assert.rejects(answering(() => new Response('no', { status })), catalogError('unavailable'))
    })
  }

  it('says the token was refused on 401', async () => {
    await assert.rejects(answering(() => new Response('', { status: 401 })), /token/i)
  })

  it('reports HTTP 429 as rate_limited with the Retry-After', async () => {
    await assert.rejects(
      answering(() => new Response('', { status: 429, headers: { 'retry-after': '12' } })),
      (err: unknown) => catalogError('rate_limited')(err) && (err as CatalogError).retryAfterSeconds === 12,
    )
  })

  it('reports GraphQL errors with no data as a failure', async () => {
    await assert.rejects(
      answering(() => json({ errors: [{ message: 'Throttled' }] })),
      (err: unknown) => err instanceof CatalogError && ['unavailable', 'bad_response'].includes(err.code),
    )
  })

  it('reports a body that is not JSON, or not the expected shape, as bad_response', async () => {
    await assert.rejects(answering(() => new Response('<html>')), catalogError('bad_response'))
    await assert.rejects(answering(() => json({ data: { shop: { name: 5 } } })), catalogError('bad_response'))
  })

  it('reports a network failure as unavailable and a caller abort as cancelled', async () => {
    await assert.rejects(
      answering(() => Promise.reject(new TypeError('fetch failed'))),
      catalogError('unavailable'),
    )
    const controller = new AbortController()
    controller.abort()
    const f = (async (_: unknown, init?: RequestInit) => {
      init?.signal?.throwIfAborted()
      return json({ data: { shop: { name: 'x' } } })
    }) as typeof fetch
    await assert.rejects(storefrontQuery(config(f), QUERY, {}, schema, controller.signal), catalogError('cancelled'))
  })

  const leaks: Array<[string, () => Response | Promise<Response>]> = [
    ['an HTTP error body that echoes it', () => new Response(`bad token ${PRIVATE}`, { status: 401 })],
    ['GraphQL errors that echo it', () => json({ errors: [{ message: `invalid token ${PRIVATE}` }] })],
    ['a body that is not JSON and echoes it', () => new Response(`oops ${PRIVATE}`)],
    ['data of the wrong shape that echoes it', () => json({ data: { shop: PRIVATE } })],
    ['a fetch error that quotes the header', () => Promise.reject(new TypeError(`"${PRIVATE}" is an invalid header value`))],
  ]
  for (const [name, respond] of leaks) {
    it(`keeps the token out of the error and the log: ${name}`, async () => {
      const err = await answering(respond, { accessToken: PRIVATE, tokenType: 'private' }).then(
        () => assert.fail('expected a failure'),
        (e: unknown) => e,
      )
      assert.ok(err instanceof CatalogError, inspect(err))
      assert.doesNotMatch(inspect(err, { depth: 10, showHidden: true }) + inspect(logs, { depth: 10 }), new RegExp(PRIVATE))
    })
  }
})

describe('getShopInfo', () => {
  it('reads name, a short description and the currency from shop', async () => {
    const { shop } = setup()
    const info = await getShopInfo(config(shop.fetch))
    assert.equal(info.domain, DOMAIN)
    assert.equal(info.name, SHOP.name)
    assert.equal(info.currency, 'USD')
    assert.equal(info.isShopify, true)
    assert.equal(info.description.length, 300)
    assert.equal(shop.seen.length, 1)
  })
})

describe('Storefront merch: categories', () => {
  it('lists shopper-facing categories, without empty or internal ones, in one request', async () => {
    const { shop, merch } = setup()
    assert.equal(merch.kind, 'storefront')
    assert.deepEqual(await merch.listCategories(), [
      { name: 'Harnesses', handle: 'harnesses', productCount: null },
      { name: 'Walk', handle: 'walk', productCount: null },
    ])
    assert.equal(shop.seen.length, 1)
  })

  it('browses one category in one request', async () => {
    const { shop, merch } = setup()
    const out = browseCategoryOutput.parse(await merch.browseCategory('harnesses', 8))
    assert.equal(out.name, 'Harnesses')
    assert.equal(out.handle, 'harnesses')
    assert.deepEqual(out.products.map((p) => p.handle), ['trail-harness', 'mesh-harness', 'web-harness'])
    assert.equal(shop.seen.length, 1)
  })

  it('names the handle when there is no such category', async () => {
    await assert.rejects(setup().merch.browseCategory('nope', 8), /No category "nope".*list_categories/)
  })
})

describe('Storefront merch: product cards', () => {
  it('maps a listed product to a card, with prices in the usual form', async () => {
    const { products } = await setup().merch.browseCategory('harnesses', 8)
    const card = productSummary.parse(products[0])
    assert.equal(card.productId, 101)
    assert.equal(card.price, '36.00')
    assert.equal(card.compareAtPrice, null, 'only some variants are on sale')
    assert.equal(card.available, true)
    assert.equal(card.productType, 'Harness')
    assert.equal(card.image, 'https://cdn.shopify.com/trail-harness.jpg')
    assert.equal(card.url, `https://${DOMAIN}/products/trail-harness`)
    assert.match(card.snippet, /daily walks/)
    assert.equal(products[1].compareAtPrice, null, 'a compare-at price of 0 means none')
  })

  it('writes two decimals in every currency, as bundles and the storefront JSON do', async () => {
    const { merch } = setup()
    const product = await merch.productByHandle('yen-tag')
    assert.equal(product.priceMin, '1200.00')
    assert.equal(product.variants[0].price, '1200.00')
    assert.equal((await merch.searchForSiblings('Yen', 5))[0].price, '1200.00')
  })

  const cardCompareAt = async (prices: Array<[string, string?]>) => {
    const { merch } = setup({ products: [sized(201, 'sized', prices)] })
    return (await merch.searchForSiblings('sized', 5))[0].compareAtPrice
  }

  it('shows a compare-at price when every variant has the same price and compare-at', async () => {
    assert.equal(await cardCompareAt([['20.0', '30.0'], ['20.0', '30.0']]), '30.00')
  })

  it('shows none when the compare-at may belong to another variant than the price', async () => {
    // The cheapest variant is not on sale; a dearer one is.
    assert.equal(await cardCompareAt([['20.0'], ['40.0', '50.0']]), null)
    // Every variant is on sale, but the lowest compare-at is the dearer variant's.
    assert.equal(await cardCompareAt([['20.0', '60.0'], ['40.0', '50.0']]), null)
    assert.equal(await cardCompareAt([['20.0'], ['20.0', '30.0']]), null)
  })

  it('gives a product the compare-at of the variant at its lowest price, or none if that one was not read', async () => {
    const whole = sized(201, 'sized', [['40.0', '50.0'], ['20.0', '25.0']])
    assert.equal((await setup({ products: [whole] }).merch.productByHandle('sized')).compareAtPrice, '25.00')
    const cut = { ...whole, variants: { nodes: whole.variants.nodes.slice(0, 1), pageInfo: { hasNextPage: true } } }
    assert.equal((await setup({ products: [cut] }).merch.productByHandle('sized')).compareAtPrice, null)
  })
})

describe('Storefront merch: starter inputs', () => {
  it('gets the catalog, best sellers and categories in one request', async () => {
    const { shop, merch } = setup()
    const inputs = await merch.starterInputs()
    assert.equal(shop.seen.length, 1)
    assert.match(shop.seen[0].body, /BEST_SELLING/)
    assert.deepEqual(inputs.catalog.map((p) => p.handle), ALL_PRODUCTS.map((p) => p.handle))
    assert.equal(inputs.catalogCapped, false)
    assert.equal(inputs.bestSellers?.name, 'Best sellers')
    assert.equal(inputs.bestSellers?.products[0].handle, 'trail-harness')
    assert.deepEqual(inputs.categories.map((c) => c.handle), ['harnesses', 'walk'])
  })
})

describe('Storefront merch: the picker product', () => {
  it('maps every option and variant in one request', async () => {
    const { shop, merch } = setup()
    const p = await merch.productByHandle('trail-harness')
    assert.equal(shop.seen.length, 1)
    assert.equal(p.productId, 101)
    assert.equal(p.variantsComplete, true)
    assert.deepEqual(
      p.options.map((o) => [o.name, o.values.map((v) => v.value)]),
      [['Color', ['Oxford', 'Navy']], ['Size', ['S', 'M']]],
    )
    assert.deepEqual(p.variants.map((v) => v.id), [1011, 1012, 1013, 1014])
    assert.deepEqual(p.variants[0], {
      id: 1011,
      title: 'Oxford / S',
      options: ['Oxford', 'S'],
      price: '36.00',
      compareAtPrice: '48.00',
      available: true,
      image: null,
      quantityAvailable: 3,
    })
    assert.equal(p.priceMin, '36.00')
    assert.equal(p.priceMax, '42.00')
  })

  it('builds the options card, with the low stock count', async () => {
    const card = optionsCard.parse(await getOptionsCard(setup().merch, 'trail-harness', 'Navy'))
    assert.equal(card.variants[0].lowStock, 3)
    assert.equal(card.selected[0], 'Navy')
  })

  it('gives a product with only Default Title no options', async () => {
    const p = await setup().merch.productByHandle('rope-leash')
    assert.deepEqual(p.options, [])
    assert.equal(p.variants[0].title, '')
    assert.deepEqual(p.variants[0].options, [])
  })

  it('says the list is partial when Shopify has more variants', async () => {
    const big = { ...harness, variants: { ...harness.variants, pageInfo: { hasNextPage: true } } }
    assert.equal((await setup({ products: [big] }).merch.productByHandle('trail-harness')).variantsComplete, false)
  })

  it('works with a token that may not read inventory or tags', async () => {
    const p = await setup({ deny: ['quantityAvailable', 'tags'] }).merch.productByHandle('trail-harness')
    assert.equal(p.variants.length, 4)
    assert.equal(p.variants[0].quantityAvailable, null)
    assert.deepEqual(p.tags, [])
  })

  it('asks again without tags, once, when the token may not read them', async () => {
    const { shop, merch } = setup({ deny: ['tags'] })
    assert.equal((await merch.productByHandle('trail-harness')).handle, 'trail-harness')
    assert.equal(shop.seen.length, 2)
    assert.doesNotMatch(JSON.parse(shop.seen[1].body).query, /\btags\b/)
  })

  it('works without the tags scope for every kind of read', async () => {
    const { merch, catalog } = setup({ deny: ['tags'] })
    assert.equal((await merch.browseCategory('harnesses', 8)).products.length, 3)
    assert.equal((await merch.starterInputs()).catalog.length, ALL_PRODUCTS.length)
    assert.equal((await merch.bundleCandidates('trail-harness')).source, 'recommendations')
    assert.ok((await catalog.search('harness', 5)).length > 0)
    assert.equal((await catalog.getProduct(HARNESS, [])).variants.length, 4)
    assert.equal((await catalog.getProducts([HARNESS, LEASH])).products.length, 2)
  })

  it('throws not_found for a product the store does not have', async () => {
    await assert.rejects(setup().merch.productByHandle('gone'), catalogError('not_found'))
  })
})

describe('Storefront merch: sibling search', () => {
  it('returns matching cards with their product type', async () => {
    const hits = await setup().merch.searchForSiblings('Harness', 10)
    assert.ok(hits.length >= 3)
    assert.ok(hits.every((h) => h.productType === 'Harness'))
  })
})

describe('Storefront merch: bundles', () => {
  it('offers the complementary products, with one request', async () => {
    const { shop, merch } = setup()
    const out = await suggestBundle(merch, DOMAIN, 'trail-harness', 1013)
    assert.equal(shop.seen.length, 1)
    assert.equal(out.source, 'recommendations')
    assert.equal(out.main?.productId, 101)
    assert.equal(out.main?.variantId, 1013)
    assert.equal(out.main?.price, '42.00')
    assert.deepEqual(out.items.map((i) => [i.handle, i.variantId, i.price]), [
      ['rope-leash', 1021, '24.00'],
      ['rope-collar', 1031, '18.00'],
    ])
  })

  it('uses related products when there are no complementary ones', async () => {
    const out = await suggestBundle(setup({ complementary: [] }).merch, DOMAIN, 'trail-harness')
    assert.equal(out.source, 'recommendations')
    assert.deepEqual(out.items.map((i) => i.handle), ['steel-bowl', 'ball-toy'])
  })

  it('falls back to products of the same type when nothing is recommended', async () => {
    const out = await suggestBundle(setup({ complementary: [], related: [] }).merch, DOMAIN, 'trail-harness')
    assert.equal(out.source, 'category')
    assert.deepEqual(out.items.map((i) => i.handle).sort(), [mesh.handle, web.handle])
  })

  it('throws when the main product does not exist', async () => {
    await assert.rejects(setup().merch.bundleCandidates('gone'))
  })
})

describe('Storefront catalog', () => {
  it('searches in one request', async () => {
    const { shop, catalog } = setup()
    assert.equal(catalog.kind, 'storefront')
    const hits = await catalog.search('harness', 2)
    assert.deepEqual(hits.map((h) => productSummary.parse(h).handle), ['trail-harness', 'mesh-harness'])
    assert.equal(shop.seen.length, 1)
  })

  it('sends the search words as a variable, not inside the query text', async () => {
    const { shop, catalog } = setup()
    await catalog.search('zebra") { shop { name } }', 5)
    const { query, variables } = JSON.parse(shop.seen[0].body)
    assert.doesNotMatch(query, /zebra/)
    assert.match(JSON.stringify(variables), /zebra/)
  })

  it('returns every variant without a selection, and the matching ones with it', async () => {
    const { catalog } = setup()
    assert.equal((await catalog.getProduct(HARNESS, [])).variants.length, 4)
    const oxford = await catalog.getProduct(HARNESS, [{ name: 'color', value: 'oxford' }])
    assert.deepEqual(oxford.variants.map((v) => v.id), [1011, 1012])
    assert.equal(oxford.variantsComplete, false)
    assert.equal(toProductDetails(oxford).options[0].values.length, 2)
  })

  it('throws not_found for a product the store does not have', async () => {
    await assert.rejects(setup().catalog.getProduct({ productId: 999, handle: 'gone' }, []), catalogError('not_found'))
  })

  it('loads several products in one request, in ref order, listing the missing ones', async () => {
    const { shop, catalog } = setup()
    const gone = { productId: 999, handle: 'gone' }
    const out = await catalog.getProducts([LEASH, gone, HARNESS])
    assert.deepEqual(out.products.map((p) => p.handle), ['rope-leash', 'trail-harness'])
    assert.deepEqual(out.missing, [gone])
    assert.equal(shop.seen.length, 1)
  })

  it('sends every request to the configured store with the token', async () => {
    const { shop, catalog, merch } = setup()
    await catalog.search('harness', 3)
    await catalog.getProduct(HARNESS, [])
    await merch.listCategories()
    await merch.bundleCandidates('trail-harness')
    for (const req of shop.seen) {
      assert.equal(req.url.href, `https://${DOMAIN}${GRAPHQL_PATH}`)
      assert.equal(req.headers.get('x-shopify-storefront-access-token'), PUBLIC)
    }
  })
})

// The fake is test code with logic of its own, so check the part the tests lean on.
describe('fake Storefront endpoint', () => {
  it('answers under the aliases a query uses', () => {
    const { data } = answerStorefront({
      query: 'query Q($h: String!) { main: product(handle: $h) { id } more: productRecommendations(productHandle: $h, intent: COMPLEMENTARY) { id } }',
      variables: { h: 'trail-harness' },
    })
    assert.equal(data.main.handle, 'trail-harness')
    assert.equal(data.more.length, 2)
  })
})
