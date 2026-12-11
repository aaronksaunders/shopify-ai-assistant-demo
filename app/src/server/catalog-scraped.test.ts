// npm run test:unit
// The scraped sources: which public storefront endpoints they call and how the responses map to
// the normalized shapes. A fake fetch answers by path; no network.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { browseCategoryOutput, productSummary } from '../shared/tools'
import { CatalogError, toProductDetails } from './catalog'
import { createScrapedCatalog, createScrapedMerch } from './catalog-scraped'

const DOMAIN = 'shop.example.com'

/** A fetch that answers JSON by pathname (404 for anything else) and records each path requested. */
function fakeStore(routes: Record<string, unknown>) {
  const calls: string[] = []
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    assert.equal(url.hostname, DOMAIN)
    calls.push(url.pathname)
    if (!(url.pathname in routes)) return new Response('Not found', { status: 404 })
    return new Response(JSON.stringify(routes[url.pathname]), { headers: { 'content-type': 'application/json' } })
  }
  return { calls, options: { fetch: fetchImpl } }
}

const HARNESS_ID = 9000000000001
const harnessRef = { productId: HARNESS_ID, handle: 'cushioned-dog-harness' }

// Shape of /products/{handle}.js: prices in cents, protocol-relative images.
const harnessJs = {
  id: HARNESS_ID,
  title: 'Cushioned Dog Harness',
  handle: 'cushioned-dog-harness',
  description: '<p>Soft &amp; <b>stretchy</b></p>',
  type: 'Harness',
  tags: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
  featured_image: '//cdn.shopify.com/h.jpg',
  options: [
    { name: 'Color', position: 1, values: ['Oxford', 'Black / White'] },
    { name: 'Size', position: 2, values: ['XS', 'S'] },
  ],
  variants: [
    { id: 10, title: 'Oxford / XS', options: ['Oxford', 'XS'], price: 3600, compare_at_price: 4800, available: false, featured_image: { src: '//cdn.shopify.com/ox.jpg' } },
    { id: 11, title: 'Oxford / S', options: ['Oxford', 'S'], price: 3600, compare_at_price: 4800, available: true, inventory_quantity: 3, featured_image: null },
    { id: 12, title: 'Black / White / S', options: ['Black / White', 'S'], price: 4200, compare_at_price: null, available: true, featured_image: null },
  ],
}

/** A product with `count` variants of one option, "N1".."N{count}". */
const manyVariants = (count: number) => ({
  id: 77,
  title: 'Many',
  handle: 'many',
  options: [{ name: 'Number', values: Array.from({ length: count }, (_, i) => `N${i + 1}`) }],
  variants: Array.from({ length: count }, (_, i) => ({ id: 1000 + i, title: `N${i + 1}`, options: [`N${i + 1}`], price: 100, available: true })),
})

const toyJs = {
  id: 3,
  title: 'Toy',
  handle: 'toy',
  featured_image: null,
  options: [{ name: 'Title', values: ['Default Title'] }],
  variants: [{ id: 30, title: 'Default Title', options: ['Default Title'], price: 1000, available: false }],
}

const suggestHit = { id: HARNESS_ID, title: 'Cushioned Dog Harness', handle: 'cushioned-dog-harness', price: '36.00', available: true, type: 'Harness', image: 'https://cdn.shopify.com/h.jpg', tags: [] }

const listed = (id: number, handle: string, productType: string) => ({
  id,
  title: handle,
  handle,
  product_type: productType,
  options: [{ name: 'Title', values: ['Default Title'] }],
  variants: [{ id: id * 10, title: 'Default Title', option1: 'Default Title', price: '12.00', available: true }],
  images: [{ src: `https://cdn.shopify.com/${handle}.jpg` }],
})

describe('scraped catalog: search', () => {
  it('maps predictive search hits, with the numeric product id', async () => {
    const store = fakeStore({ '/search/suggest.json': { resources: { results: { products: [suggestHit] } } } })
    const catalog = createScrapedCatalog(DOMAIN, store.options)
    assert.equal(catalog.kind, 'scraped')
    const [hit] = await catalog.search('harness', 6)
    assert.equal(productSummary.parse(hit).productId, HARNESS_ID)
    assert.equal(hit.url, `https://${DOMAIN}/products/cushioned-dog-harness`)
    assert.deepEqual(store.calls, ['/search/suggest.json'])
  })

  it('scans the catalog when predictive search returns nothing, still with product ids', async () => {
    const store = fakeStore({
      '/search/suggest.json': { resources: { results: {} } },
      '/products.json': { products: [listed(5, 'rope-leash', 'Leash')] },
    })
    const hits = await createScrapedCatalog(DOMAIN, store.options).search('leash', 6)
    assert.deepEqual(hits.map((h) => [h.productId, h.handle]), [[5, 'rope-leash']])
    assert.deepEqual(store.calls, ['/search/suggest.json', '/products.json'])
  })
})

describe('scraped catalog: getProduct', () => {
  const routes = { '/products/cushioned-dog-harness.js': harnessJs }

  it('maps /products/{handle}.js to the normalized product with one request', async () => {
    const store = fakeStore(routes)
    const p = await createScrapedCatalog(DOMAIN, store.options).getProduct(harnessRef, [])
    assert.deepEqual(store.calls, ['/products/cushioned-dog-harness.js'])
    assert.equal(p.productId, HARNESS_ID)
    assert.equal(p.handle, 'cushioned-dog-harness')
    assert.equal(p.url, `https://${DOMAIN}/products/cushioned-dog-harness`)
    assert.equal(p.productType, 'Harness')
    assert.equal(p.tags.length, 8)
    assert.equal(p.description, 'Soft & stretchy')
    assert.equal(p.image, 'https://cdn.shopify.com/h.jpg')
    assert.equal(p.priceMin, '36.00')
    assert.equal(p.priceMax, '42.00')
    assert.equal(p.compareAtPrice, '48.00')
    assert.deepEqual(
      p.options.map((o) => [o.name, o.values.map((v) => v.value)]),
      [['Color', ['Oxford', 'Black / White']], ['Size', ['XS', 'S']]],
    )
    assert.equal(p.variantsComplete, true)
    assert.deepEqual(p.variants[0], {
      id: 10,
      title: 'Oxford / XS',
      options: ['Oxford', 'XS'],
      price: '36.00',
      compareAtPrice: '48.00',
      available: false,
      image: 'https://cdn.shopify.com/ox.jpg',
      quantityAvailable: null,
    })
    assert.equal(p.variants[1].quantityAvailable, 3)
    assert.equal(p.variants[1].image, null)
    assert.equal(p.variants[2].compareAtPrice, null)
  })

  it('keeps only the variants matching the selection, but every option value', async () => {
    const p = await createScrapedCatalog(DOMAIN, fakeStore(routes).options).getProduct(harnessRef, [{ name: 'color', value: 'oxford' }])
    assert.deepEqual(p.variants.map((v) => v.id), [10, 11])
    assert.equal(p.variantsComplete, false)
    assert.deepEqual(p.options[0].values.map((v) => v.value), ['Oxford', 'Black / White'])
  })

  it('selects a value containing " / "', async () => {
    const p = await createScrapedCatalog(DOMAIN, fakeStore(routes).options).getProduct(harnessRef, [{ name: 'Color', value: 'Black / White' }])
    assert.deepEqual(p.variants.map((v) => v.id), [12])
  })

  it('says a 150-variant list is cut instead of silently truncating it', async () => {
    const store = fakeStore({ '/products/many.js': manyVariants(150) })
    const p = await createScrapedCatalog(DOMAIN, store.options).getProduct({ productId: 77, handle: 'many' }, [])
    assert.equal(p.variants.length, 100)
    assert.equal(p.variantsComplete, false)
    assert.equal(p.options[0].values.length, 150)
    const details = toProductDetails(p)
    assert.equal(details.variantsComplete, false)
    assert.match(details.note ?? '', /selected/)
  })

  it('keeps the only variant of a product with no options, whatever is selected', async () => {
    const plain = {
      id: 7,
      title: 'Plain',
      handle: 'plain',
      options: [{ name: 'Title', values: ['Default Title'] }],
      variants: [{ id: 70, title: 'Default Title', options: ['Default Title'], price: 100, available: true }],
    }
    const store = fakeStore({ '/products/plain.js': plain })
    const p = await createScrapedCatalog(DOMAIN, store.options).getProduct({ productId: 7, handle: 'plain' }, [{ name: 'Color', value: 'Blue' }])
    assert.deepEqual(p.variants.map((v) => v.id), [70])
  })

  it('finds a selected variant beyond the first 100', async () => {
    const store = fakeStore({ '/products/many.js': manyVariants(150) })
    const p = await createScrapedCatalog(DOMAIN, store.options).getProduct({ productId: 77, handle: 'many' }, [{ name: 'Number', value: 'N140' }])
    assert.deepEqual(p.variants.map((v) => v.id), [1139])
  })

  it('has no options and a blank variant title for a Default Title product', async () => {
    const store = fakeStore({ '/products/toy.js': toyJs })
    const p = await createScrapedCatalog(DOMAIN, store.options).getProduct({ productId: 3, handle: 'toy' }, [])
    assert.deepEqual(p.options, [])
    assert.equal(p.variants[0].title, '')
    assert.deepEqual(p.variants[0].options, [])
    assert.equal(p.image, null)
  })

  it('throws not_found for a product the store does not have', async () => {
    const catalog = createScrapedCatalog(DOMAIN, fakeStore({}).options)
    await assert.rejects(
      catalog.getProduct({ productId: 1, handle: 'gone' }, []),
      (err) => err instanceof CatalogError && err.code === 'not_found',
    )
  })
})

describe('scraped catalog: getProducts', () => {
  it('returns products in ref order and lists the ones the store does not have', async () => {
    const store = fakeStore({ '/products/cushioned-dog-harness.js': harnessJs, '/products/toy.js': toyJs })
    const gone = { productId: 9, handle: 'gone' }
    const out = await createScrapedCatalog(DOMAIN, store.options).getProducts([{ productId: 3, handle: 'toy' }, gone, harnessRef])
    assert.deepEqual(out.products.map((p) => p.handle), ['toy', 'cushioned-dog-harness'])
    assert.deepEqual(out.missing, [gone])
    assert.equal(store.calls.length, 3)
  })
})

describe('scraped merch', () => {
  const collections = {
    collections: [
      { handle: 'best-sellers', title: 'Best Sellers', products_count: 2 },
      { handle: 'empty', title: 'Empty', products_count: 0 },
      { handle: 'frontpage', title: 'Home page', products_count: 4 },
    ],
  }
  const bestSellers = {
    '/collections/best-sellers.json': { collection: { handle: 'best-sellers', title: 'Best Sellers' } },
    '/collections/best-sellers/products.json': { products: [listed(5, 'rope-leash', 'Leash')] },
  }

  it('lists shopper-facing categories', async () => {
    const merch = createScrapedMerch(DOMAIN, fakeStore({ '/collections.json': collections }).options)
    assert.equal(merch.kind, 'scraped')
    assert.deepEqual(await merch.listCategories(), [{ name: 'Best Sellers', handle: 'best-sellers', productCount: 2 }])
  })

  it('browses a category, with product ids on the cards', async () => {
    const out = browseCategoryOutput.parse(await createScrapedMerch(DOMAIN, fakeStore(bestSellers).options).browseCategory('best-sellers', 8))
    assert.equal(out.name, 'Best Sellers')
    assert.deepEqual(out.products.map((p) => p.productId), [5])
  })

  it('explains an unknown category', async () => {
    await assert.rejects(createScrapedMerch(DOMAIN, fakeStore({}).options).browseCategory('nope', 8), /No category "nope"/)
  })

  it('gathers the welcome shelf inputs', async () => {
    const store = fakeStore({
      '/products.json': { products: [listed(5, 'rope-leash', 'Leash'), listed(6, 'bed', 'Bed')] },
      '/collections.json': collections,
      ...bestSellers,
    })
    const inputs = await createScrapedMerch(DOMAIN, store.options).starterInputs()
    assert.deepEqual(inputs.catalog.map((p) => p.productId), [5, 6])
    assert.equal(inputs.catalogCapped, false)
    assert.equal(inputs.categories.length, 1)
    assert.equal(inputs.bestSellers?.name, 'Best Sellers')
    assert.deepEqual(inputs.bestSellers?.products.map((p) => p.handle), ['rope-leash'])
  })

  it('marks a full first catalog page as capped, and survives a missing category list', async () => {
    const products = Array.from({ length: 250 }, (_, i) => listed(i + 1, `p${i + 1}`, 'Thing'))
    const inputs = await createScrapedMerch(DOMAIN, fakeStore({ '/products.json': { products } }).options).starterInputs()
    assert.equal(inputs.catalogCapped, true)
    assert.deepEqual(inputs.categories, [])
    assert.equal(inputs.bestSellers, undefined)
  })

  it('gives the picker every variant, past the product tools\' cap of 100', async () => {
    const store = fakeStore({ '/products/many.js': manyVariants(150) })
    const p = await createScrapedMerch(DOMAIN, store.options).productByHandle('many')
    assert.equal(p.variants.length, 150)
    assert.equal(p.variantsComplete, true)
    assert.deepEqual(store.calls, ['/products/many.js'])
  })

  it('searches for siblings with the product type on each result', async () => {
    const store = fakeStore({ '/search/suggest.json': { resources: { results: { products: [suggestHit] } } } })
    const hits = await createScrapedMerch(DOMAIN, store.options).searchForSiblings('harness', 10)
    assert.deepEqual(hits.map((h) => [h.productId, h.productType]), [[HARNESS_ID, 'Harness']])
  })

  const recommended = (id: number, handle: string) => ({
    id,
    title: handle,
    handle,
    type: 'Leash',
    options: [{ name: 'Title' }],
    variants: [{ id: id * 10, title: 'Default Title', price: 1200, available: true }],
  })

  it('takes bundle candidates from recommendations when there are enough', async () => {
    const store = fakeStore({
      '/products/cushioned-dog-harness.js': harnessJs,
      '/recommendations/products.json': { products: [recommended(20, 'leash'), recommended(21, 'bag')] },
    })
    const out = await createScrapedMerch(DOMAIN, store.options).bundleCandidates('cushioned-dog-harness')
    assert.equal(out.source, 'recommendations')
    assert.equal(out.main.id, HARNESS_ID)
    assert.deepEqual(out.related.map((c) => c.handle), ['leash', 'bag'])
    assert.deepEqual(store.calls, ['/products/cushioned-dog-harness.js', '/recommendations/products.json'])
  })

  it('tops up bundle candidates with products of the same type when recommendations are empty', async () => {
    const store = fakeStore({
      '/products/cushioned-dog-harness.js': harnessJs,
      '/recommendations/products.json': { products: [] },
      '/products.json': { products: [listed(40, 'step-in-harness', 'Harness'), listed(41, 'bed', 'Bed')] },
    })
    const out = await createScrapedMerch(DOMAIN, store.options).bundleCandidates('cushioned-dog-harness')
    assert.equal(out.source, 'category')
    assert.deepEqual(out.related.map((c) => c.handle), ['step-in-harness'])
    assert.equal(store.calls.length, 3)
  })
})
