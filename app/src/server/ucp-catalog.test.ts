// npm run test:unit
// The UCP catalog source and the `callUcpTool` request it is built on: mapping the recorded
// responses (fixtures/ucp/, plus copies edited here), the exact requests, the cache, every
// failure code, and the rate-limit cool-down shared with `ask_business`. All offline: every call
// goes to an injected fake fetch, except one that relies on safeFetch refusing `localhost`.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { afterEach, describe, it, mock } from 'node:test'
import { productSummary } from '../shared/tools'
import { CatalogError, pickVariant, toProductDetails, toVariantCard, type CatalogErrorCode } from './catalog'
import { TtlCache } from './limits'
import { AskBusinessCache, UcpCooldown, askBusiness, callUcpTool } from './ucp'
import { createUcpCatalog, isRateLimited, mapUcpProduct, type UcpCatalogOptions } from './ucp-catalog'

const PROFILE = 'https://agent.example.com/ucp/agent-profile.json'
const PAWPINE = 'pawpine.example.com'
const CLEARLY = 'test-store-sample.myshopify.com'
const HARNESS = { productId: 9000000000001, handle: 'cushioned-dog-harness' }
const STEP_IN = { productId: 9000000000022, handle: 'step-in-dog-harness' }
const CAT = { productId: 9000000000033, handle: 'cat-harness-leash-kit' }
const BOARD = { productId: 8206745534599, handle: 'the-hidden-snowboard' }
const OXFORD = [{ name: 'Color', value: 'Oxford' }]
const OXFORD_S = [...OXFORD, { name: 'Harness Size', value: 'S' }]
const gid = (id: number) => `gid://shopify/Product/${id}`

// ---- fixtures ----

/** A recorded JSON-RPC response body. A fresh copy each time, so tests may edit it. */
const fixture = (name: string): any => JSON.parse(readFileSync(new URL(`./fixtures/ucp/${name}.json`, import.meta.url), 'utf8'))
/** The UCP payload of a recorded response. */
const payload = (name: string): any => fixture(name).result.structuredContent

const SEARCH = 'pawpine-search_catalog-harness'
const BY_ID = 'pawpine-get_product-by-id'
const SELECTED = 'pawpine-get_product-selected-unavailable'
const LOOKUP = 'pawpine-lookup_catalog-by-ids'
const INVALID = 'pawpine-get_product-error-invalid-id'

/** The three recorded pawpine products, by handle. */
const searched = (handle: string): any => payload(SEARCH).products.find((p: any) => p.handle === handle)

// ---- fake fetch ----

type Call = { url: string; method: string; tool: string; args: any; catalog: any; signal: AbortSignal | null | undefined }

/** A fetch that records each JSON-RPC call and answers with `respond`. */
function fakeFetch(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = []
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      tool: body.params.name,
      args: body.params.arguments,
      catalog: body.params.arguments.catalog,
      signal: init?.signal,
    }
    calls.push(call)
    return respond(call)
  }) as typeof fetch
  return { fetch: fn, calls }
}

const json = (value: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' }, ...init })

/** A successful tool result carrying `body`, as Shopify sends it. */
const toolResult = (body: unknown) =>
  json({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(body) }], isError: false, structuredContent: body } })

/** A successful result listing `products`. */
const listing = (products: unknown[]) => toolResult({ ...payload(LOOKUP), products })

const tooMany = (retryAfter?: string) => () =>
  new Response('slow down', { status: 429, headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter } })

/** Answers each catalog tool with its recorded pawpine response. */
const recorded = (call: Call) => {
  if (call.tool === 'search_catalog') return json(fixture(SEARCH))
  if (call.tool === 'get_product') return json(fixture(call.catalog.selected ? SELECTED : BY_ID))
  if (call.tool === 'lookup_catalog') return listing(call.catalog.ids.map((id: string) => payload(SEARCH).products.find((p: any) => p.id === id)))
  throw new Error(`unexpected tool ${call.tool}`)
}

/** A catalog over a fake store, with its own cache and cool-down. */
function store(respond: (call: Call) => Response | Promise<Response> = recorded, options: UcpCatalogOptions = {}, domain = PAWPINE) {
  const fake = fakeFetch(respond)
  const catalog = createUcpCatalog(domain, {
    fetch: fake.fetch,
    profileUrl: PROFILE,
    cache: new TtlCache<unknown>(500, 5 * 60_000),
    cooldown: new UcpCooldown(),
    ...options,
  })
  return { catalog, calls: fake.calls }
}

/** Asserts `promise` rejects with a CatalogError of `code` whose message is safe to show. */
async function rejectsCode(promise: Promise<unknown>, code: CatalogErrorCode): Promise<CatalogError> {
  let caught: unknown
  try {
    await promise
  } catch (e) {
    caught = e
  }
  assert.ok(caught instanceof CatalogError, `expected CatalogError '${code}', got ${String(caught)}`)
  assert.equal(caught.code, code, caught.message)
  assert.ok(caught.message.length > 0 && caught.message.length <= 300, `message length ${caught.message.length}`)
  assert.doesNotMatch(caught.message, /\n|agent\.example\.com|\/Users\//)
  return caught
}

/** A fetch answer that only ends when the request is aborted. */
const hang = (call: Call) =>
  new Promise<Response>((_, reject) => {
    if (call.signal?.aborted) return reject(call.signal.reason)
    call.signal?.addEventListener('abort', () => reject(call.signal?.reason), { once: true })
  })

// ---- callUcpTool ----

describe('callUcpTool', () => {
  const call = (respond: (c: Call) => Response | Promise<Response>, extra: Parameters<typeof callUcpTool>[3] = {}) => {
    const fake = fakeFetch(respond)
    const result = callUcpTool(PAWPINE, 'search_catalog', { catalog: { query: 'harness' } }, { fetch: fake.fetch, profileUrl: PROFILE, ...extra })
    return { result, calls: fake.calls }
  }

  it('posts one tools/call with the agent profile added to the arguments', async () => {
    const { result, calls } = call(() => json(fixture(SEARCH)))
    await result
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, `https://${PAWPINE}/api/ucp/mcp`)
    assert.equal(calls[0].method, 'POST')
    assert.equal(calls[0].tool, 'search_catalog')
    assert.deepEqual(calls[0].args, { meta: { 'ucp-agent': { profile: PROFILE } }, catalog: { query: 'harness' } })
  })
  it('returns structuredContent', async () => {
    assert.deepEqual(await call(() => json(fixture(SEARCH))).result, payload(SEARCH))
  })
  it('falls back to the JSON text in content[0]', async () => {
    const body = fixture(SEARCH)
    delete body.result.structuredContent
    assert.deepEqual(await call(() => json(body)).result, JSON.parse(body.result.content[0].text))
  })
  it('maps product_not_found to not_found', async () => {
    await rejectsCode(call(() => json(fixture(INVALID))).result, 'not_found')
  })
  it('maps 429 to rate_limited with the Retry-After seconds', async () => {
    const err = await rejectsCode(call(tooMany('30')).result, 'rate_limited')
    assert.equal(err.retryAfterSeconds, 30)
  })
  it('leaves retryAfterSeconds unset when Retry-After is missing or unreadable', async () => {
    for (const header of [undefined, 'soon']) {
      const err = await rejectsCode(call(tooMany(header)).result, 'rate_limited')
      assert.equal(err.retryAfterSeconds, undefined)
    }
  })
  for (const status of [404, 500, 502]) {
    it(`maps HTTP ${status} to unavailable`, async () => {
      await rejectsCode(call(() => new Response('<html>no</html>', { status })).result, 'unavailable')
    })
  }
  for (const [code, message] of [
    [-32601, 'Method not found'],
    [-32602, 'Unknown tool: search_catalog'],
    [-32001, 'UCP discovery failed'],
  ] as const) {
    it(`maps the JSON-RPC error ${code} to unavailable`, async () => {
      await rejectsCode(call(() => json({ jsonrpc: '2.0', id: 1, error: { code, message } })).result, 'unavailable')
    })
  }
  it('maps an unknown-tool result to unavailable', async () => {
    const body = { jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: 'Unknown tool: search_catalog' }] } }
    await rejectsCode(call(() => json(body)).result, 'unavailable')
  })
  it('maps a network failure to unavailable', async () => {
    await rejectsCode(call(() => Promise.reject(new TypeError('fetch failed'))).result, 'unavailable')
  })
  it('maps a body that is not JSON to bad_response', async () => {
    await rejectsCode(call(() => new Response('<html>oops</html>')).result, 'bad_response')
  })
  it('maps a body over maxBytes to bad_response', async () => {
    await rejectsCode(call(() => json(fixture(SEARCH)), { maxBytes: 1024 }).result, 'bad_response')
  })
  it('maps its own time limit to timeout', { timeout: 5000 }, async () => {
    const keepAlive = setInterval(() => {}, 1000)
    try {
      await rejectsCode(call(hang, { timeoutMs: 30 }).result, 'timeout')
    } finally {
      clearInterval(keepAlive)
    }
  })
  it("maps the caller's abort to cancelled", { timeout: 5000 }, async () => {
    const ctrl = new AbortController()
    setTimeout(() => ctrl.abort(), 20)
    await rejectsCode(call(hang, { signal: ctrl.signal }).result, 'cancelled')
  })
})

// ---- mapping ----

describe('mapUcpProduct', () => {
  const map = (raw: unknown, domain = PAWPINE) => mapUcpProduct(domain, raw, { selected: [], complete: false })

  it('maps the recorded harness', () => {
    const raw = payload(SELECTED).product
    const p = map(raw)
    assert.equal(p.productId, HARNESS.productId)
    assert.equal(p.handle, HARNESS.handle)
    assert.equal(p.title, 'Cushioned Dog Harness')
    assert.equal(p.url, 'https://pawpine.example.com/products/cushioned-dog-harness')
    assert.equal(p.productType, '')
    assert.equal(p.image, raw.media[0].url)
    assert.equal(p.priceMin, '38.40')
    assert.equal(p.priceMax, '38.40')
    assert.equal(p.compareAtPrice, '48.00')
    assert.deepEqual(p.options.map((o) => [o.name, o.values.length]), [['Color', 9], ['Harness Size', 4]])
    assert.deepEqual(p.variants[0], {
      id: 90000000000002,
      title: 'Oxford / XS',
      options: ['Oxford', 'XS'],
      price: '38.40',
      compareAtPrice: '48.00',
      available: false,
      image: raw.variants[0].media[0].url,
      quantityAvailable: null,
    })
  })
  it('keeps per-value availability when given, else null', () => {
    assert.deepEqual(map(payload(SELECTED).product).options[1].values.slice(0, 2), [
      { value: 'XS', available: false },
      { value: 'S', available: true },
    ])
    assert.deepEqual(map(searched(HARNESS.handle)).options[1].values[0], { value: 'XS', available: null })
  })
  it('takes variantsComplete from `complete`', () => {
    const raw = payload(SELECTED).product
    assert.equal(mapUcpProduct(PAWPINE, raw, { selected: [], complete: true }).variantsComplete, true)
    assert.equal(mapUcpProduct(PAWPINE, raw, { selected: [], complete: false }).variantsComplete, false)
  })
  it('turns the HTML description into plain text of at most 2500 characters', () => {
    const raw = payload(BY_ID).product
    raw.description = { html: `<p>Soft <strong>and</strong> light.</p>${'<p>More words here.</p>'.repeat(300)}` }
    const { description } = map(raw)
    assert.match(description, /^Soft and light\./)
    assert.doesNotMatch(description, /<|>/)
    assert.ok(description.length <= 2500)
  })
  it('keeps at most 8 tags', () => {
    const raw = searched(HARNESS.handle)
    assert.ok(raw.tags.length > 8)
    assert.deepEqual(map(raw).tags, raw.tags.slice(0, 8))
  })
  it('drops the Default Title option and variant title', () => {
    const p = map(payload('test-store-sample-get_product-by-id').product, CLEARLY)
    assert.deepEqual(p.options, [])
    assert.equal(p.variants.length, 1)
    assert.equal(p.variants[0].title, '')
    assert.deepEqual(p.variants[0].options, [])
  })
  it('has no compare-at price when the list price is not higher', () => {
    const p = map(payload('test-store-sample-get_product-by-id').product, CLEARLY)
    assert.equal(p.priceMin, '749.95')
    assert.equal(p.compareAtPrice, null)
    assert.equal(p.variants[0].compareAtPrice, null)
  })
  it("formats prices with the currency's own digits", () => {
    const raw = payload(BY_ID).product
    const yen = { amount: 3840, currency: 'JPY' }
    raw.price_range = { min: yen, max: yen }
    raw.variants[0].price = yen
    const p = map(raw)
    assert.equal(p.priceMin, '3840')
    assert.equal(p.variants[0].price, '3840')
  })
  it('uses only https URLs from the store', () => {
    const raw = payload(BY_ID).product
    raw.url = 'javascript:alert(1)'
    raw.media = [{ type: 'image', url: 'http://cdn.example.com/a.jpg' }]
    raw.variants[0].media = [{ type: 'image', url: 'data:image/png;base64,AAAA' }]
    const p = map(raw)
    assert.equal(p.url, `https://${PAWPINE}/products/${HARNESS.handle}`)
    assert.equal(p.image, null)
    assert.equal(p.variants[0].image, null)
  })
  it('rejects something that is not a product as bad_response', () => {
    for (const raw of [null, {}, { id: 'gid://shopify/Collection/1', handle: 'x', title: 'X' }]) {
      assert.throws(() => map(raw), (e: unknown) => e instanceof CatalogError && e.code === 'bad_response')
    }
  })
})

// ---- search ----

describe('UCP catalog search', () => {
  it('is a ucp source', () => {
    assert.equal(store().catalog.kind, 'ucp')
  })
  it('sends query and limit to search_catalog', async () => {
    const { catalog, calls } = store()
    await catalog.search('harness', 3)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].tool, 'search_catalog')
    assert.deepEqual(calls[0].args.meta, { 'ucp-agent': { profile: PROFILE } })
    assert.deepEqual(calls[0].catalog, { query: 'harness', pagination: { limit: 3 } })
  })
  it('clamps the limit to 10', async () => {
    const { catalog, calls } = store()
    await catalog.search('harness', 50)
    assert.equal(calls[0].catalog.pagination.limit, 10)
  })
  it('maps the three pawpine products to cards', async () => {
    const found = await store().catalog.search('harness', 3)
    assert.deepEqual(found.map((p) => [p.productId, p.handle, p.price, p.compareAtPrice]), [
      [HARNESS.productId, HARNESS.handle, '38.40', '48.00'],
      [STEP_IN.productId, STEP_IN.handle, '28.00', '35.00'],
      [CAT.productId, CAT.handle, '28.00', '35.00'],
    ])
    for (const p of found) {
      productSummary.parse(p)
      assert.equal(p.available, true)
      assert.equal(p.productType, '')
      assert.equal(p.url, `https://${PAWPINE}/products/${p.handle}`)
      assert.ok(p.image?.startsWith('https://cdn.shopify.com/'))
    }
  })
  it('maps the three test-store products, including one with no url and no media', async () => {
    const { catalog } = store(() => json(fixture('test-store-sample-search_catalog-snowboard')), {}, CLEARLY)
    const found = await catalog.search('snowboard', 3)
    assert.deepEqual(found.map((p) => p.handle), ['the-hidden-snowboard', 'red-snowboard', 'the-multi-managed-snowboard'])
    const red = found[1]
    productSummary.parse(red)
    assert.equal(red.url, `https://${CLEARLY}/products/red-snowboard`)
    assert.equal(red.image, null)
    assert.equal(red.price, '100.00')
    assert.equal(red.compareAtPrice, null)
  })
  it('sends no availability filter, which would hide the products in stock', async () => {
    const { catalog, calls } = store()
    await catalog.search('harness', 3)
    assert.equal(calls[0].catalog.filters, undefined)
  })
  it('returns [] for no results', async () => {
    assert.deepEqual(await store(() => listing([])).catalog.search('zzz', 3), [])
  })
})

// ---- getProduct ----

describe('UCP catalog getProduct', () => {
  it('asks get_product by gid, including sold-out variants, with no `selected` when empty', async () => {
    const { catalog, calls } = store()
    await catalog.getProduct(HARNESS, [])
    assert.equal(calls[0].tool, 'get_product')
    assert.deepEqual(calls[0].catalog, { id: gid(HARNESS.productId), filters: { available: false } })
  })
  it('sends the selection as {name, label}', async () => {
    const { catalog, calls } = store()
    await catalog.getProduct(HARNESS, OXFORD)
    assert.deepEqual(calls[0].catalog, {
      id: gid(HARNESS.productId),
      selected: [{ name: 'Color', label: 'Oxford' }],
      filters: { available: false },
    })
  })
  it('gives every option value but marks the variant list partial', async () => {
    const p = await store().catalog.getProduct(HARNESS, [])
    assert.deepEqual(p.options.map((o) => o.values.length), [9, 4])
    assert.equal(p.variants.length, 1)
    assert.equal(p.variantsComplete, false)
    assert.ok(toProductDetails(p).note)
  })
  it('lists the four Oxford variants, the sold-out XS included', async () => {
    const p = await store().catalog.getProduct(HARNESS, OXFORD)
    assert.equal(p.variants.length, 4)
    assert.ok(p.variants.every((v) => v.options[0] === 'Oxford'))
    assert.equal(p.variants.find((v) => v.options[1] === 'XS')?.available, false)
    assert.equal(p.variantsComplete, false)
    assert.equal(toVariantCard(p, pickVariant(p, OXFORD_S)).variantId, 90000000000003)
  })
  it('re-filters the variants itself, ignoring case', async () => {
    const body = payload(SELECTED)
    const extra = searched(HARNESS.handle).variants.filter((v: any) => v.options[0].label !== 'Oxford')
    assert.ok(extra.length > 0)
    body.product.variants.push(...extra)
    const p = await store(() => toolResult(body)).catalog.getProduct(HARNESS, [{ name: 'color', value: 'oxford' }])
    assert.equal(p.variants.length, 4)
    assert.ok(p.variants.every((v) => v.options[0] === 'Oxford'))
  })
  it('marks a product with nothing to choose as complete', async () => {
    const { catalog } = store(() => json(fixture('test-store-sample-get_product-by-id')), {}, CLEARLY)
    const p = await catalog.getProduct(BOARD, [])
    assert.equal(p.variants.length, 1)
    assert.equal(p.variantsComplete, true)
  })
  it('reports an unknown id as not_found', async () => {
    await rejectsCode(store(() => json(fixture(INVALID))).catalog.getProduct(HARNESS, []), 'not_found')
  })
  it('reports a handle that belongs to another product as not_found', async () => {
    await rejectsCode(store().catalog.getProduct({ ...HARNESS, handle: STEP_IN.handle }, []), 'not_found')
  })
})

// ---- getProducts ----

describe('UCP catalog getProducts', () => {
  const refs = [HARNESS, STEP_IN, CAT]

  it('makes one lookup_catalog and returns products in ref order', async () => {
    const { catalog, calls } = store(() => listing([searched(CAT.handle), searched(HARNESS.handle), searched(STEP_IN.handle)]))
    const { products, missing } = await catalog.getProducts(refs)
    assert.deepEqual(products.map((p) => p.handle), refs.map((r) => r.handle))
    assert.deepEqual(missing, [])
    assert.equal(calls.length, 1)
    assert.equal(calls[0].tool, 'lookup_catalog')
    assert.deepEqual(calls[0].catalog, { ids: refs.map((r) => gid(r.productId)) })
  })
  it('maps the recorded lookup', async () => {
    const { products } = await store(() => json(fixture(LOOKUP))).catalog.getProducts([HARNESS])
    assert.equal(products[0].handle, HARNESS.handle)
    assert.equal(products[0].variantsComplete, false)
  })
  it('looks up only the missing ids once more, including sold-out products', async () => {
    const { catalog, calls } = store((call) =>
      call.catalog.filters ? listing([searched(STEP_IN.handle)]) : listing([searched(HARNESS.handle), searched(CAT.handle)]),
    )
    const { products, missing } = await catalog.getProducts(refs)
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[1].catalog, { ids: [gid(STEP_IN.productId)], filters: { available: false } })
    assert.deepEqual(products.map((p) => p.handle), refs.map((r) => r.handle))
    assert.deepEqual(missing, [])
  })
  it('lists a product still not found in `missing`, after exactly one retry', async () => {
    const { catalog, calls } = store((call) => (call.catalog.filters ? listing([]) : listing([searched(HARNESS.handle), searched(CAT.handle)])))
    const { products, missing } = await catalog.getProducts(refs)
    assert.equal(calls.length, 2)
    assert.deepEqual(products.map((p) => p.handle), [HARNESS.handle, CAT.handle])
    assert.deepEqual(missing, [STEP_IN])
  })
  it('puts every ref in `missing` when the store returns nothing', async () => {
    assert.deepEqual(await store(() => listing([])).catalog.getProducts(refs), { products: [], missing: refs })
  })
})

// ---- output hygiene ----

describe('UCP catalog output', () => {
  it('carries no UCP envelope, checkout links or payment handlers', async () => {
    const { catalog } = store()
    const out = JSON.stringify([
      await catalog.search('harness', 3),
      await catalog.getProduct(HARNESS, OXFORD),
      await catalog.getProducts([HARNESS, STEP_IN]),
    ])
    assert.doesNotMatch(out, /capabilities|checkout_url|payment_handlers|\/cart\//)
  })
})

// ---- cache ----

describe('UCP catalog cache', () => {
  it('serves search, details twice, the same selection again and a compare of 3 in exactly 3 requests', async () => {
    const tools: string[] = []
    const { catalog, calls } = store(recorded, { onRequest: (tool) => tools.push(tool) })
    await catalog.search('harness', 3)
    await catalog.getProduct(HARNESS, OXFORD_S)
    await catalog.getProduct(HARNESS, OXFORD_S) // details again
    const p = await catalog.getProduct(HARNESS, OXFORD_S) // show_variant
    pickVariant(p, OXFORD_S)
    await catalog.getProducts([HARNESS, STEP_IN, CAT])
    assert.equal(calls.length, 3)
    assert.deepEqual(tools, ['search_catalog', 'get_product', 'lookup_catalog'])
  })
  it('keeps different arguments and different stores apart', async () => {
    const cache = new TtlCache<unknown>(500, 5 * 60_000)
    const a = store(recorded, { cache })
    const b = store(recorded, { cache }, 'other.example.com')
    await a.catalog.search('harness', 3)
    await a.catalog.search('harness', 4)
    await a.catalog.search('leash', 3)
    await b.catalog.search('harness', 3)
    assert.equal(a.calls.length, 3)
    assert.equal(b.calls.length, 1)
  })
  it('asks again after 5 minutes', async () => {
    let time = 1_000_000
    const { catalog, calls } = store(recorded, { now: () => time })
    await catalog.search('harness', 3)
    time += 5 * 60_000 - 1
    await catalog.search('harness', 3)
    assert.equal(calls.length, 1)
    time += 1
    await catalog.search('harness', 3)
    assert.equal(calls.length, 2)
  })
  it('does not cache failures', async () => {
    let n = 0
    const { catalog, calls } = store((call) => (n++ === 0 ? new Response('oops', { status: 502 }) : recorded(call)))
    await rejectsCode(catalog.search('harness', 3), 'unavailable')
    assert.equal((await catalog.search('harness', 3)).length, 3)
    assert.equal(calls.length, 2)
  })
  it('is not changed by a caller editing a result', async () => {
    const { catalog } = store()
    const first = await catalog.getProduct(HARNESS, OXFORD)
    const copy = structuredClone(first)
    first.variants.length = 0
    first.title = 'edited'
    assert.deepEqual(await catalog.getProduct(HARNESS, OXFORD), copy)
  })
})

// ---- failures through the source ----

describe('UCP catalog failures', () => {
  it('reports HTTP 404 (no UCP on this store) as unavailable', async () => {
    await rejectsCode(store(() => new Response('Not Found', { status: 404 })).catalog.search('x', 3), 'unavailable')
  })
  it('reports a JSON-RPC error as unavailable', async () => {
    const res = () => json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } })
    await rejectsCode(store(res).catalog.getProducts([HARNESS]), 'unavailable')
  })
  it('accepts a 1 MB response', async () => {
    const body = { ...payload(SEARCH), padding: 'x'.repeat(400 * 1024) } // sent twice: text and structured
    assert.equal((await store(() => toolResult(body)).catalog.search('harness', 3)).length, 3)
  })
  it('reports a response over 2 MB as bad_response', async () => {
    const body = { ...payload(SEARCH), padding: 'x'.repeat(2 * 1024 * 1024) }
    await rejectsCode(store(() => toolResult(body)).catalog.search('harness', 3), 'bad_response')
  })
  it('reports an abort as cancelled', { timeout: 5000 }, async () => {
    const ctrl = new AbortController()
    setTimeout(() => ctrl.abort(), 20)
    await rejectsCode(store(hang).catalog.search('harness', 3, ctrl.signal), 'cancelled')
  })
  it('sends nothing for a signal that has already aborted', async () => {
    const { catalog, calls } = store()
    const ctrl = new AbortController()
    ctrl.abort()
    await rejectsCode(catalog.getProduct(HARNESS, [], ctrl.signal), 'cancelled')
    assert.equal(calls.length, 0)
  })
})

// ---- rate limit ----

/** Answers the first request with `first`, then the recorded responses. */
function limitedOnce(first: () => Response) {
  let n = 0
  return (call: Call) => (n++ === 0 ? first() : recorded(call))
}

describe('UCP catalog after a 429', () => {
  afterEach(() => mock.timers.reset())

  it('makes no request until Retry-After passes', async () => {
    let time = 1_000_000
    const { catalog, calls } = store(limitedOnce(tooMany('30')), { now: () => time })
    assert.equal((await rejectsCode(catalog.search('harness', 3), 'rate_limited')).retryAfterSeconds, 30)
    time += 29_000
    assert.equal((await rejectsCode(catalog.getProduct(HARNESS, []), 'rate_limited')).retryAfterSeconds, 1)
    await rejectsCode(catalog.getProducts([HARNESS]), 'rate_limited')
    assert.equal(calls.length, 1)
    time += 1000
    assert.equal((await catalog.search('harness', 3)).length, 3)
    assert.equal(calls.length, 2)
  })
  it('waits 60 seconds when there is no Retry-After', async () => {
    let time = 1_000_000
    const { catalog, calls } = store(limitedOnce(tooMany()), { now: () => time })
    assert.equal((await rejectsCode(catalog.search('harness', 3), 'rate_limited')).retryAfterSeconds, 60)
    time += 59_000
    await rejectsCode(catalog.search('harness', 3), 'rate_limited')
    assert.equal(calls.length, 1)
    time += 1000
    await catalog.search('harness', 3)
    assert.equal(calls.length, 2)
  })
  it('reads an HTTP-date Retry-After', async () => {
    const start = Date.parse('2026-12-10T12:00:00Z')
    mock.timers.enable({ apis: ['Date'], now: start })
    const { catalog, calls } = store(limitedOnce(tooMany(new Date(start + 120_000).toUTCString())))
    assert.equal((await rejectsCode(catalog.search('harness', 3), 'rate_limited')).retryAfterSeconds, 120)
    mock.timers.tick(119_000)
    await rejectsCode(catalog.search('harness', 3), 'rate_limited')
    mock.timers.tick(1000)
    await catalog.search('harness', 3)
    assert.equal(calls.length, 2)
  })
  it('still serves cached results', async () => {
    let n = 0
    const { catalog, calls } = store((call) => (n++ === 0 ? recorded(call) : tooMany('30')()))
    const first = await catalog.search('harness', 3)
    await rejectsCode(catalog.search('leash', 3), 'rate_limited')
    assert.deepEqual(await catalog.search('harness', 3), first)
    assert.equal(calls.length, 2)
  })
  it('applies only to the store that sent it', async () => {
    const cooldown = new UcpCooldown()
    const a = store(tooMany('30'), { cooldown })
    const b = store(recorded, { cooldown }, 'other.example.com')
    await rejectsCode(a.catalog.search('harness', 3), 'rate_limited')
    assert.equal((await b.catalog.search('harness', 3)).length, 3)
  })
  it('is shared between catalog sources for the same store', async () => {
    const cooldown = new UcpCooldown()
    const a = store(tooMany('30'), { cooldown })
    const b = store(recorded, { cooldown })
    await rejectsCode(a.catalog.search('harness', 3), 'rate_limited')
    await rejectsCode(b.catalog.search('harness', 3), 'rate_limited')
    assert.equal(b.calls.length, 0)
  })
  it('is reported by isRateLimited until it ends', async () => {
    const domain = 'limited.example.com'
    const time = 1_000_000
    // No `cooldown` option: the shared one, which isRateLimited reads.
    const { fetch } = fakeFetch(tooMany('30'))
    const catalog = createUcpCatalog(domain, { fetch, profileUrl: PROFILE, now: () => time })
    await rejectsCode(catalog.search('isRateLimited', 3), 'rate_limited')
    assert.equal(isRateLimited(domain, time), true)
    assert.equal(isRateLimited(domain, time + 29_999), true)
    assert.equal(isRateLimited(domain, time + 30_000), false)
    assert.equal(isRateLimited('never-limited.example.com', time), false)
  })
})

// ---- one limit for ask_business and the catalog ----

describe('429 cool-down shared by ask_business and the catalog', () => {
  const START = Date.parse('2026-12-10T12:00:00Z')
  afterEach(() => mock.timers.reset())

  const answered = () => toolResult({ ucp: { status: 'success' }, answer: { plain: 'Within 30 days.' } })

  /** `ask` and a catalog on one store sharing a cool-down, each with its own fake. */
  function both(askRespond: () => Response, catalogRespond: (call: Call) => Response = recorded) {
    const cooldown = new UcpCooldown()
    const asking = fakeFetch(askRespond)
    const cache = new AskBusinessCache(cooldown)
    const ask = (query = 'Returns?', domain = PAWPINE) => askBusiness(domain, query, { fetch: asking.fetch, cache, profileUrl: PROFILE })
    const { catalog, calls } = store(catalogRespond, { cooldown })
    return { ask, catalog, askCalls: asking.calls, catalogCalls: calls }
  }

  it('a 429 on the catalog pauses ask_business', async () => {
    mock.timers.enable({ apis: ['Date'], now: START })
    const { ask, catalog, askCalls } = both(answered, tooMany('30'))
    await rejectsCode(catalog.search('harness', 3), 'rate_limited')
    await assert.rejects(ask(), /429.*retry after 30 seconds/)
    assert.equal(askCalls.length, 0)
    mock.timers.tick(30_000)
    assert.equal((await ask()).answer, 'Within 30 days.')
    assert.equal(askCalls.length, 1)
  })
  it('a 429 on ask_business pauses the catalog', async () => {
    mock.timers.enable({ apis: ['Date'], now: START })
    const { ask, catalog, catalogCalls } = both(tooMany('120'))
    await assert.rejects(ask(), /429/)
    assert.equal((await rejectsCode(catalog.search('harness', 3), 'rate_limited')).retryAfterSeconds, 120)
    assert.equal(catalogCalls.length, 0)
    mock.timers.tick(120_000)
    assert.equal((await catalog.search('harness', 3)).length, 3)
  })
  it('a catalog 429 without Retry-After pauses ask_business for the same 60 seconds', async () => {
    mock.timers.enable({ apis: ['Date'], now: START })
    const { ask, catalog, askCalls } = both(answered, tooMany())
    await rejectsCode(catalog.search('harness', 3), 'rate_limited')
    mock.timers.tick(59_000)
    await assert.rejects(ask(), /429/)
    assert.equal(askCalls.length, 0)
    mock.timers.tick(1000)
    await ask()
    assert.equal(askCalls.length, 1)
  })
  it('leaves other stores alone', async () => {
    const { ask, catalog, askCalls } = both(answered, tooMany('30'))
    await rejectsCode(catalog.search('harness', 3), 'rate_limited')
    await ask('Returns?', 'other.example.com')
    assert.equal(askCalls.length, 1)
  })
  it('is shared by default, without passing a cool-down to either', async () => {
    // safeFetch refuses `localhost`, so even a wrong implementation sends nothing.
    const { fetch } = fakeFetch(tooMany('30'))
    await rejectsCode(createUcpCatalog('localhost', { fetch, profileUrl: PROFILE }).search('default cool-down', 3), 'rate_limited')
    await assert.rejects(askBusiness('localhost', 'default cool-down?', { profileUrl: PROFILE }), /429/)
  })
})

// ---- currency ----

describe('UCP catalog currency', () => {
  /** The recorded harness with one price quoted in euros. */
  const inEuros: Array<[string, (p: any) => void]> = [
    ['price_range.min', (p) => (p.price_range.min = { ...p.price_range.min, currency: 'EUR' })],
    ['price_range.max', (p) => (p.price_range.max = { ...p.price_range.max, currency: 'EUR' })],
    ['a variant price', (p) => (p.variants[0].price = { ...p.variants[0].price, currency: 'EUR' })],
    ['a variant list price', (p) => (p.variants[0].list_price = { amount: 9900, currency: 'EUR' })],
  ]

  for (const [where, change] of inEuros) {
    it(`is unavailable when ${where} is not in the store's currency`, async () => {
      const raw = searched(HARNESS.handle)
      change(raw)
      const { catalog } = store(() => listing([searched(STEP_IN.handle), raw]), { currency: 'USD' })
      await rejectsCode(catalog.search('harness', 3), 'unavailable')
      await rejectsCode(catalog.getProducts([HARNESS, STEP_IN]), 'unavailable')
    })
  }
  it('checks get_product too', async () => {
    const { catalog } = store(recorded, { currency: 'CAD' })
    await rejectsCode(catalog.getProduct(HARNESS, []), 'unavailable')
  })
  it("accepts the store's currency in any case", async () => {
    assert.equal((await store(recorded, { currency: 'usd' }).catalog.search('harness', 3)).length, 3)
  })
})

// ---- compare-at price ----

describe('UCP card compare-at price', () => {
  const usd = (amount: number) => ({ amount, currency: 'USD' })
  /** The harness with these [price, list price] variants and product-wide ranges. */
  const priced = (variants: Array<[number, number | null]>, min: number, listMin: number) => {
    const raw = searched(HARNESS.handle)
    raw.variants = variants.map(([price, list], i) => ({
      ...raw.variants[i],
      price: usd(price),
      list_price: list === null ? null : usd(list),
    }))
    raw.price_range = { min: usd(min), max: usd(9000) }
    raw.list_price_range = { min: usd(listMin), max: usd(9000) }
    return mapUcpProduct(PAWPINE, raw, { selected: [], complete: false })
  }

  it('does not invent a sale from the list price of another variant', () => {
    assert.equal(priced([[2000, null], [3000, 3000]], 2000, 3000).compareAtPrice, null)
  })
  it('does not hide the sale on the cheapest variant', () => {
    assert.equal(priced([[3000, null], [2000, 4000]], 2000, 0).compareAtPrice, '40.00')
  })
  it('is null when no listed variant has the lowest price', () => {
    assert.equal(priced([[3000, 5000]], 2000, 4000).compareAtPrice, null)
  })
})

// ---- malformed products ----

describe('UCP catalog with a malformed product', () => {
  const broken = { id: gid(STEP_IN.productId), title: 'No handle' }

  it('leaves it out of a search', async () => {
    mock.method(console, 'warn', () => {})
    const found = await store(() => listing([searched(HARNESS.handle), broken, searched(CAT.handle)])).catalog.search('harness', 3)
    assert.deepEqual(found.map((p) => p.handle), [HARNESS.handle, CAT.handle])
    mock.restoreAll()
  })
  it('lists it as missing from a lookup', async () => {
    mock.method(console, 'warn', () => {})
    const { catalog } = store((call) => listing(call.catalog.filters ? [broken] : [searched(HARNESS.handle), broken]))
    const { products, missing } = await catalog.getProducts([HARNESS, STEP_IN])
    assert.deepEqual(products.map((p) => p.handle), [HARNESS.handle])
    assert.deepEqual(missing, [STEP_IN])
    mock.restoreAll()
  })
  it('is still bad_response when a search has nothing readable', async () => {
    mock.method(console, 'warn', () => {})
    await rejectsCode(store(() => listing([broken, null])).catalog.search('harness', 3), 'bad_response')
    mock.restoreAll()
  })
})

// ---- identical requests at the same time ----

describe('UCP catalog requests in flight', () => {
  /** A store whose answers wait until `release` is called. Honours aborts. */
  function held(answer: (call: Call) => Response = recorded) {
    const waiting: Array<() => void> = []
    const s = store(
      (call) =>
        new Promise<Response>((resolve, reject) => {
          call.signal?.addEventListener('abort', () => reject(call.signal?.reason), { once: true })
          waiting.push(() => resolve(answer(call)))
        }),
    )
    return { ...s, release: () => waiting.splice(0).forEach((go) => go()) }
  }

  it('shares one request between identical calls, giving each its own copy', async () => {
    const { catalog, calls, release } = held()
    const a = catalog.getProduct(HARNESS, OXFORD)
    const b = catalog.getProduct(HARNESS, OXFORD)
    release()
    const [first, second] = await Promise.all([a, b])
    assert.equal(calls.length, 1)
    assert.deepEqual(first, second)
    assert.notEqual(first, second)
  })
  it('does not share between different calls', async () => {
    const { catalog, calls, release } = held()
    const both = Promise.all([catalog.search('harness', 3), catalog.search('leash', 3)])
    release()
    await both
    assert.equal(calls.length, 2)
  })
  it('keeps the request going when one of two callers cancels', { timeout: 5000 }, async () => {
    const { catalog, calls, release } = held()
    const ctrl = new AbortController()
    const a = catalog.search('harness', 3, ctrl.signal)
    const b = catalog.search('harness', 3)
    ctrl.abort()
    await rejectsCode(a, 'cancelled')
    assert.equal(calls[0].signal?.aborted, false)
    release()
    assert.equal((await b).length, 3)
    assert.equal(calls.length, 1)
  })
  it('aborts the request when every caller cancels, and asks again next time', { timeout: 5000 }, async () => {
    const { catalog, calls, release } = held()
    const ctrl = new AbortController()
    const a = catalog.search('harness', 3, ctrl.signal)
    const b = catalog.search('harness', 3, ctrl.signal)
    ctrl.abort()
    await rejectsCode(a, 'cancelled')
    await rejectsCode(b, 'cancelled')
    assert.equal(calls[0].signal?.aborted, true)
    const c = catalog.search('harness', 3)
    release()
    assert.equal((await c).length, 3)
    assert.equal(calls.length, 2)
  })
  it('gives every caller the failure, and does not keep it', async () => {
    let n = 0
    const { catalog, calls, release } = held((call) => (n++ === 0 ? new Response('oops', { status: 502 }) : recorded(call)))
    const a = rejectsCode(catalog.search('harness', 3), 'unavailable')
    const b = rejectsCode(catalog.search('harness', 3), 'unavailable')
    release()
    await Promise.all([a, b])
    const again = catalog.search('harness', 3)
    release()
    assert.equal((await again).length, 3)
    assert.equal(calls.length, 2)
  })
})

// ---- a product with nothing to choose ----

describe('UCP getProduct for a product with no options', () => {
  it('keeps its one variant whatever is selected', async () => {
    const { catalog } = store(() => json(fixture('test-store-sample-get_product-by-id')), {}, CLEARLY)
    const selected = [{ name: 'Color', value: 'Blue' }]
    const p = await catalog.getProduct(BOARD, selected)
    assert.equal(p.variants.length, 1)
    assert.equal(pickVariant(p, selected).id, p.variants[0].id)
  })
})
