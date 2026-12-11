// npm run test:unit
// Checks the welcome shelf and starter chips built from a store's catalog: which products the
// shelf shows and under what label, and that chips fit the store's niche. No network.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ProductSummary } from '../shared/tools'
import type { MerchSource, StarterInputs } from './merch'
import { buildSuggestions, getStarter, giftBudget, pickBestSellerCategory, pickShelf } from './starter'

let nextId = 0

/** A product card with sensible defaults; override what the test is about. */
const p = (title: string, o: Partial<ProductSummary> = {}): ProductSummary => ({
  productId: ++nextId,
  title,
  handle: title.toLowerCase().replace(/\W+/g, '-'),
  price: '40.00',
  compareAtPrice: null,
  available: true,
  image: `https://cdn.shopify.com/${title}.jpg`,
  url: `https://shop.example.com/products/${title}`,
  productType: 'Shoes',
  tags: [],
  snippet: '',
  ...o,
})

describe('pickBestSellerCategory', () => {
  it('prefers an exact best-sellers handle and skips empty ones', () => {
    const cats = [
      { name: 'Bath Best of Sale', handle: 'all-bath-best-of-sale', productCount: 0 },
      { name: 'Best Sellers Search', handle: 'bestsellers-search', productCount: 201 },
      { name: 'Best Sellers', handle: 'best-sellers', productCount: 46 },
      { name: 'Best plants for kitchen', handle: 'best-plants-for-kitchen', productCount: 83 },
    ]
    assert.equal(pickBestSellerCategory(cats)?.handle, 'best-sellers')
  })
  it('accepts a prefixed best-sellers handle when there is no exact one', () => {
    const cats = [{ name: 'Shop', handle: 'best-sellers-shop', productCount: 27 }, { name: 'Our most loved', handle: 'our-most-loved', productCount: 0 }]
    assert.equal(pickBestSellerCategory(cats)?.handle, 'best-sellers-shop')
  })
  it('returns undefined when no category is a best-seller list', () => {
    assert.equal(pickBestSellerCategory([{ name: 'Best plants for kitchen', handle: 'best-plants-for-kitchen', productCount: 83 }]), undefined)
  })
})

describe('pickShelf', () => {
  const catalog = [p('A'), p('B', { productType: 'Socks' }), p('C'), p('D', { productType: 'Socks' }), p('E', { productType: 'Slippers' })]
  it('uses the best-seller category under its own name, dropping sold-out and image-less items', () => {
    const best = { name: 'Best Sellers', products: [p('X'), p('Y', { available: false }), p('Z', { image: null }), p('W'), p('V'), p('U')] }
    const shelf = pickShelf(catalog, best)
    assert.equal(shelf.label, 'Best Sellers')
    assert.deepEqual(shelf.products.map((x) => x.title), ['X', 'W', 'V', 'U'])
  })
  it('falls back to sale items when there is no usable best-seller list', () => {
    const sale = ['S1', 'S2', 'S3', 'S4'].map((t) => p(t, { compareAtPrice: '60.00' }))
    const shelf = pickShelf([...catalog, ...sale], { name: 'Best Sellers', products: [p('only one')] })
    assert.equal(shelf.label, 'On sale now')
    assert.deepEqual(shelf.products.map((x) => x.title), ['S1', 'S2', 'S3', 'S4'])
  })
  it('otherwise shows a mix of product types rather than the first few alphabetically', () => {
    const shelf = pickShelf(catalog)
    assert.equal(shelf.label, 'From the shop')
    assert.deepEqual(shelf.products.slice(0, 3).map((x) => x.productType), ['Shoes', 'Socks', 'Slippers'])
    assert.equal(shelf.products.length, 5)
  })
  it('shows one colourway per product, so a store that lists each colour separately still shows its range', () => {
    const colours = ['Navy', 'Mist', 'Jet Black', 'Natural'].map((c) => p(`Women's Tree Breezer - ${c}`))
    const best = { name: 'Best Sellers', products: [...colours, p('Knit Strider - Grey'), p('Knit Strider - Black'), p('Lounger - Tan'), p('Dasher - Blue')] }
    assert.deepEqual(pickShelf([], best).products.map((x) => x.title), ["Women's Tree Breezer - Navy", 'Knit Strider - Grey', 'Lounger - Tan', 'Dasher - Blue'])
  })
  it('labels a best-seller list "Best sellers" when the store gave it an internal-looking name', () => {
    const many = ['A', 'B', 'C', 'D'].map((t) => p(t))
    assert.equal(pickShelf([], { name: 'Bestsellers - Search', products: many }).label, 'Best sellers')
    assert.equal(pickShelf([], { name: 'Best Sellers', products: many }).label, 'Best Sellers')
  })
  it('shows at most 8 products', () => {
    const many = Array.from({ length: 20 }, (_, i) => p(`P${i}`, { handle: `p${i}` }))
    assert.equal(pickShelf(many, { name: 'Best Sellers', products: many }).products.length, 8)
  })
})

describe('giftBudget', () => {
  it('rounds the typical price up to a round budget', () => {
    assert.equal(giftBudget(['12.00', '18.00', '22.00', '41.00', '95.00']), 25)
    assert.equal(giftBudget(['110.00', '120.00', '135.00']), 150)
    assert.equal(giftBudget([]), null)
  })
})

describe('buildSuggestions', () => {
  it('asks about the store\'s main product type, best sellers, gifts and returns', () => {
    const catalog = [p('Runner'), p('Lounger'), p('Sock', { productType: 'Socks', price: '20.00' }), p('Gift Card', { productType: 'Gift Card' })]
    const s = buildSuggestions(catalog, { bestSellers: [p('Runner')], currency: 'USD' })
    assert.deepEqual(s, ['Which shoes should I get?', 'What are your best sellers?', 'Gift ideas under $50', "What's your return policy?"])
  })
  it('asks about sales when there is no best-seller list but there are discounts', () => {
    const s = buildSuggestions([p('Mug', { productType: 'Mug', compareAtPrice: '50.00' })], { bestSellers: [], currency: 'USD' })
    assert.ok(s.includes("What's on sale right now?"), s.join(' | '))
  })
  it('never offers pet questions to a store that sells something else', () => {
    const coffee = [p('Blend', { productType: 'Coffee', price: '19.99' }), p('Mug', { productType: 'Drinkware', price: '25.00' })]
    for (const q of buildSuggestions(coffee, { bestSellers: [], currency: 'USD' })) assert.doesNotMatch(q, /dog|cat|harness|puppy/i)
  })
  it('takes the main product type from the best sellers, so lots of merch doesn\'t make a coffee store ask about apparel', () => {
    const catalog = [...['T', 'Hoodie', 'Hat'].map((t) => p(t, { productType: 'Apparel' })), p('Blend', { productType: 'Coffee' })]
    const best = [p('Dark Roast', { productType: 'Coffee' }), p('Power Surge', { productType: 'Coffee' }), p('Hat', { productType: 'Apparel' })]
    assert.equal(buildSuggestions(catalog, { bestSellers: best, currency: 'USD' })[0], 'Which coffee should I get?')
  })
  it('does not mistake coffee for a fee product', () => {
    assert.equal(buildSuggestions([p('Blend', { productType: 'Coffee' })], { bestSellers: [], currency: 'USD' })[0], 'Which coffee should I get?')
  })
  it('skips placeholder product types such as "Content" or "Default"', () => {
    const catalog = [...['A', 'B', 'C'].map((t) => p(t, { productType: 'Content' })), p('Sheet', { productType: 'Sheets' })]
    assert.equal(buildSuggestions(catalog, { bestSellers: [], currency: 'USD' })[0], 'Which sheets should I get?')
  })
  it('formats the gift budget in the store currency and still works with no product types', () => {
    const s = buildSuggestions([p('A', { productType: '', price: '30.00' })], { bestSellers: [], currency: 'GBP' })
    assert.deepEqual(s, ['Gift ideas under £50', "What's your return policy?"])
  })
})

/** A merch source that only answers `starterInputs`, counting the calls. */
function merchWith(starterInputs: () => Promise<StarterInputs>) {
  let calls = 0
  const unused = () => assert.fail('the welcome shelf should only call starterInputs')
  const merch: MerchSource = {
    kind: 'scraped',
    listCategories: unused,
    browseCategory: unused,
    productByHandle: unused,
    searchForSiblings: unused,
    bundleCandidates: unused,
    starterInputs: () => {
      calls++
      return starterInputs()
    },
  }
  return { merch, calls: () => calls }
}

describe('getStarter', () => {
  const best = ['W', 'X', 'Y', 'Z'].map((t) => p(t))
  const inputs: StarterInputs = {
    catalog: [p('A'), p('B'), ...best],
    catalogCapped: true,
    bestSellers: { name: 'Best Sellers', products: best },
    categories: [{ name: 'Best Sellers', handle: 'best-sellers', productCount: 4 }],
  }

  it('builds the shelf, counts and chips from one merch call, then caches them', async () => {
    const { merch, calls } = merchWith(async () => inputs)
    const starter = await getStarter(merch, 'cached.example.com', 'USD')
    assert.equal(starter.label, 'Best Sellers')
    assert.deepEqual(starter.products.map((x) => x.title), ['W', 'X', 'Y', 'Z'])
    assert.equal(starter.productCount, 6)
    assert.equal(starter.productCountCapped, true)
    assert.equal(starter.categoryCount, 1)
    assert.ok(starter.suggestions.includes('What are your best sellers?'))
    assert.deepEqual(await getStarter(merch, 'cached.example.com', 'USD'), starter)
    assert.equal(calls(), 1)
  })

  it('does not cache a failure', async () => {
    const { merch, calls } = merchWith(async () => {
      throw new Error('catalog unavailable')
    })
    await assert.rejects(getStarter(merch, 'failing.example.com', 'USD'), /catalog unavailable/)
    await assert.rejects(getStarter(merch, 'failing.example.com', 'USD'), /catalog unavailable/)
    assert.equal(calls(), 2)
  })
})
