// npm run test:unit
// A password-protected store: its public pages redirect to /password. The scraped path must say so
// instead of failing to parse the password page as JSON, and loading the store must still work.
// Redirects go through the real `createSafeFetch`, over a fake single hop. No network.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { getBranding } from './branding'
import { CatalogError } from './catalog'
import { createScrapedCatalog, createScrapedMerch } from './catalog-scraped'
import { publicMessage } from './chat-handler'
import { GRAPHQL_PATH, HARNESS, SHOP, answerStorefront, json } from './fixtures/storefront/fake-storefront'
import { createSafeFetch } from './safe-fetch'
import { StorePasswordError, browseCategory, getCatalog, getStoreInfo, listCategories, searchProducts } from './shopify'
import { selectSources } from './sources'
import { getStoreConfig, type StoreConfig } from './store'
import { callUcpTool } from './ucp'

const PROTECTED = /password-protected/i
const PASSWORD_PAGE = `<!doctype html><html><head><meta name="theme-color" content="#283455"></head>
<body><form action="/password" method="post"><input type="password"></form></body></html>`

let stores = 0
const newDomain = () => `locked-${++stores}.myshopify.com`

/**
 * A locked store: every path redirects to /password, except those `open` answers. As real fetch
 * does, each response carries the URL it came from.
 */
function lockedStore(open: (url: URL, init: RequestInit) => Response | undefined = () => undefined, location = '') {
  const domain = newDomain()
  const paths: string[] = []
  const fetchImpl = createSafeFetch(async (url, init) => {
    paths.push(url.pathname)
    const res =
      url.pathname === '/password'
        ? new Response(PASSWORD_PAGE, { headers: { 'content-type': 'text/html' } })
        : (open(url, init) ?? new Response(null, { status: 302, headers: { location: location || `https://${domain}/password` } }))
    Object.defineProperty(res, 'url', { value: url.href })
    return res
  })
  return { domain, paths, fetch: fetchImpl }
}

const meta = (url: URL) => (url.pathname === '/meta.json' ? json({ name: 'Locked Store', currency: 'USD' }) : undefined)

const isPasswordError = (err: unknown) => {
  assert.ok(err instanceof StorePasswordError, `got: ${(err as Error).message}`)
  assert.match(err.message, PROTECTED)
  return true
}
const isPasswordCatalogError = (err: unknown) => {
  assert.ok(err instanceof CatalogError, `got: ${(err as Error).message}`)
  assert.equal(err.code, 'unavailable')
  assert.match(err.message, PROTECTED)
  return true
}

beforeEach(() => {
  mock.method(console, 'warn', () => {})
})
afterEach(() => mock.restoreAll())

describe('password-protected store: scraped endpoints', () => {
  const calls: Array<[string, (domain: string, f: typeof fetch) => Promise<unknown>]> = [
    ['store info', (d, f) => getStoreInfo(d, f)],
    ['search', (d, f) => searchProducts(d, 'x', 6, undefined, f)],
    ['catalog', (d, f) => getCatalog(d, undefined, f)],
    ['categories', (d, f) => listCategories(d, undefined, f)],
    ['one category', (d, f) => browseCategory(d, 'all', 8, undefined, f)],
    ['sibling search', (d, f) => createScrapedMerch(d, { fetch: f }).searchForSiblings('x', 10)],
    ['welcome shelf', (d, f) => createScrapedMerch(d, { fetch: f }).starterInputs()],
    ['bundle', (d, f) => createScrapedMerch(d, { fetch: f }).bundleCandidates('x')],
  ]
  for (const [name, call] of calls) {
    it(`says the store is password-protected: ${name}`, async () => {
      const s = lockedStore()
      await assert.rejects(call(s.domain, s.fetch), isPasswordError)
    })
  }

  it('says so for a relative redirect too', async () => {
    const s = lockedStore(undefined, '/password')
    await assert.rejects(listCategories(s.domain, undefined, s.fetch), isPasswordError)
  })

  it('says so as a CatalogError for the product and the picker', async () => {
    const s = lockedStore()
    await assert.rejects(createScrapedCatalog(s.domain, { fetch: s.fetch }).getProduct(HARNESS, []), isPasswordCatalogError)
    await assert.rejects(createScrapedMerch(s.domain, { fetch: s.fetch }).productByHandle('x'), isPasswordCatalogError)
  })

  it('reaches the visitor with that message', async () => {
    const s = lockedStore()
    const err = await listCategories(s.domain, undefined, s.fetch).catch((e: unknown) => e)
    assert.match(publicMessage(err), PROTECTED)
  })

  it('still follows an ordinary redirect', async () => {
    const f = createSafeFetch(async (url) => {
      const res =
        url.hostname === 'moved.example.com'
          ? new Response(null, { status: 301, headers: { location: `https://www.moved.example.com${url.pathname}` } })
          : json({ collections: [{ handle: 'a', title: 'A', products_count: 1 }] })
      Object.defineProperty(res, 'url', { value: url.href })
      return res
    })
    assert.equal((await listCategories('moved.example.com', undefined, f)).length, 1)
  })
})

describe('password-protected store: loading the store', () => {
  it('reads branding from wherever the homepage ends up, without throwing', async () => {
    const s = lockedStore()
    assert.equal((await getBranding(s.domain, 'Locked Store', s.fetch)).brandColor, '#283455')
  })

  it('loads without a token when /meta.json is still public', async () => {
    const s = lockedStore(meta)
    const config = await getStoreConfig(s.domain, { env: {}, fetch: s.fetch })
    assert.equal(config.name, 'Locked Store')
  })

  it('says the store is password-protected when nothing is public and there is no token', async () => {
    const s = lockedStore()
    await assert.rejects(getStoreConfig(s.domain, { env: {}, fetch: s.fetch }), PROTECTED)
  })
})

/** A locked store whose Storefront API answers, which is how Shopify behaves. */
function lockedStoreWithApi() {
  const s = lockedStore((url, init) =>
    url.pathname === GRAPHQL_PATH ? json(answerStorefront(JSON.parse(String(init.body)))) : undefined,
  )
  const env = { SHOPIFY_STORE_DOMAIN: s.domain, SHOPIFY_STOREFRONT_PUBLIC_TOKEN: 'public-token' }
  return { ...s, env }
}

describe('password-protected store: with a Storefront token', () => {
  it('loads the store and its branding', async () => {
    const s = lockedStoreWithApi()
    const config = await getStoreConfig(s.domain, { env: s.env, fetch: s.fetch })
    assert.equal(config.name, SHOP.name)
    assert.equal(config.brandColor, '#283455')
  })

  it('serves categories, the picker, bundles and the welcome shelf', async () => {
    const s = lockedStoreWithApi()
    const { merch } = selectSources({ domain: s.domain, currency: 'USD' } as StoreConfig, s.env, { fetch: s.fetch })
    assert.equal((await merch.listCategories()).length, 2)
    assert.equal((await merch.productByHandle('trail-harness')).variants.length, 4)
    assert.equal((await merch.bundleCandidates('trail-harness')).related.length, 2)
    assert.ok((await merch.starterInputs()).catalog.length > 0)
    assert.deepEqual([...new Set(s.paths)], [GRAPHQL_PATH])
  })

  it('falls back to the Storefront catalog when UCP redirects to the password page too', async () => {
    const s = lockedStoreWithApi()
    const { catalog } = selectSources({ domain: s.domain, currency: 'USD' } as StoreConfig, s.env, { fetch: s.fetch })
    assert.equal((await catalog.search('harness', 3))[0].handle, 'trail-harness')
  })
})

describe('password-protected store: UCP', () => {
  it('reports the redirect as an unavailable endpoint, not as an unreadable response', async () => {
    const s = lockedStore()
    await assert.rejects(callUcpTool(s.domain, 'search_catalog', {}, { fetch: s.fetch }), (err: unknown) => {
      isPasswordCatalogError(err)
      assert.equal((err as CatalogError).endpointMissing, true)
      return true
    })
  })
})
