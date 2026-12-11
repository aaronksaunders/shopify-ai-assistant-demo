// npm run test:unit
// Bundle selection: filtering, color matching and the same-type fallback.
// Fixtures are modeled on UCP and storefront responses (made-up store); no network.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  candidateFromCatalog,
  candidateFromProduct,
  catalogCandidatesSchema,
  pickMain,
  pickVariant,
  recommendationsSchema,
  selectRelated,
  suggestBundle,
} from './bundle'
import { suggestBundleOutput } from '../shared/tools'
import type { MerchSource } from './merch'

const v = (id: number, options: string[], price: number, available = true) => ({
  id,
  title: options.join(' / '),
  option1: options[0] ?? null,
  option2: options[1] ?? null,
  option3: null,
  options,
  price,
  compare_at_price: null,
  available,
  featured_image: { id: id, src: `https://cdn.shopify.com/v${id}.jpg` },
})

const harness = {
  id: 9000000000001,
  title: 'Cushioned Dog Harness',
  handle: 'cushioned-dog-harness',
  type: 'Harness',
  tags: ['dog'],
  featured_image: '//cdn.shopify.com/harness.jpg',
  options: [{ name: 'Color', position: 1, values: ['Oxford', 'Bubblegum'] }, { name: 'Harness Size', position: 2, values: ['XS', 'M'] }],
  variants: [v(1, ['Oxford', 'XS'], 3600, false), v(2, ['Bubblegum', 'M'], 3600), v(3, ['Oxford', 'M'], 3600)],
}

const recs = {
  intent: 'related',
  products: [
    {
      id: 9000000000001,
      title: 'Cushioned Dog Harness',
      handle: 'cushioned-dog-harness',
      type: 'Harness',
      featured_image: '//cdn.shopify.com/harness.jpg',
      options: [{ name: 'Color', values: [] }],
      variants: [v(2, ['Bubblegum', 'M'], 3600)],
    },
    {
      id: 10,
      title: 'Cushioned Harness + Lightweight Leash Walk Kit',
      handle: 'harness-leash-kit',
      type: 'Custom Bundle',
      featured_image: '//cdn.shopify.com/kit.jpg',
      options: [{ name: 'Title', values: ['Default Title'] }],
      variants: [v(11, ['Default Title'], 6525)],
    },
    {
      id: 20,
      title: 'Hands-Free Rope Dog Leash',
      handle: 'rope-leash',
      type: 'Leash',
      featured_image: '//cdn.shopify.com/leash.jpg',
      options: [{ name: 'Color', values: [] }],
      variants: [v(21, ['Oxford'], 3600), v(22, ['Bubblegum'], 3600, false), v(23, ['Bubblegum'], 3600)],
    },
    {
      id: 30,
      title: 'Sold Out Toy',
      handle: 'sold-out-toy',
      type: 'Toy',
      options: [{ name: 'Color', values: [] }],
      variants: [v(31, ['Oxford'], 1200, false)],
    },
    {
      id: 40,
      title: 'Shipping Protection',
      handle: 'shipping-protection',
      type: 'Fee',
      options: [{ name: 'Title', values: [] }],
      variants: [v(41, ['Default Title'], 99)],
    },
    {
      id: 50,
      title: 'Free Sticker',
      handle: 'free-sticker',
      type: 'Swag',
      options: [{ name: 'Title', values: [] }],
      variants: [v(51, ['Default Title'], 0)],
    },
    {
      id: 60,
      title: 'Poop Bag Carrier',
      handle: 'poop-bag-carrier',
      type: 'Poop Bag Carrier',
      featured_image: '//cdn.shopify.com/pbc.jpg',
      options: [{ name: 'Color', values: [] }],
      variants: [v(61, ['Oxford'], 675), v(62, ['Cocoa'], 675)],
    },
  ],
}

const main = candidateFromProduct(harness)
const parsedRecs = recommendationsSchema.parse(recs).products!.map(candidateFromProduct)

describe('selectRelated', () => {
  const bubblegum = pickMain('pawpine.example.com', main, 2)!
  const lines = selectRelated('pawpine.example.com', main, bubblegum.variant, parsedRecs)

  it('drops the main product, kits containing it, sold-out, fee and $0 items', () => {
    assert.deepEqual(lines.map((l) => l.handle), ['rope-leash', 'poop-bag-carrier'])
  })

  it('prefers the in-stock variant in the main item color', () => {
    const leash = lines.find((l) => l.handle === 'rope-leash')!
    assert.equal(leash.variantId, 23) // Bubblegum, not sold-out 22 or Oxford 21
    assert.equal(leash.variantTitle, 'Bubblegum')
  })

  it('falls back to the first in-stock variant when the color does not exist', () => {
    assert.equal(lines.find((l) => l.handle === 'poop-bag-carrier')!.variantId, 61)
  })

  it('gives each line a concrete variant, a price in decimals and an absolute image', () => {
    for (const l of lines) {
      assert.equal(typeof l.variantId, 'number')
      assert.match(l.price, /^\d+\.\d{2}$/)
      assert.match(l.image ?? '', /^https:\/\//)
    }
    assert.equal(lines[0].price, '36.00')
  })

  it('gives each line the id of its own product', () => {
    assert.deepEqual(lines.map((l) => l.productId), [20, 60])
    assert.equal(bubblegum.line.productId, 9000000000001)
  })

  it('returns at most four items', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ ...parsedRecs[2], handle: `p${i}`, title: `Item ${i}` }))
    assert.equal(selectRelated('pawpine.example.com', main, undefined, many).length, 4)
  })

  it('returns nothing for an empty recommendation list', () => {
    assert.deepEqual(selectRelated('pawpine.example.com', main, undefined, []), [])
  })
})

describe('pickVariant / pickMain', () => {
  it('is case-insensitive about color and skips sold-out variants', () => {
    const c = candidateFromProduct({ ...recs.products[2], variants: [v(1, ['BUBBLEGUM'], 100, false), v(2, ['bubblegum'], 100), v(3, ['Oxford'], 100)] })
    assert.equal(pickVariant(c, 'bubblegum')?.id, 2)
  })

  it('returns undefined when nothing is buyable', () => {
    assert.equal(pickVariant(candidateFromProduct(recs.products[3]), undefined), undefined)
  })

  it('uses the requested main variant, else the first in-stock one', () => {
    assert.equal(pickMain('pawpine.example.com', main, 3)?.line.variantId, 3)
    assert.equal(pickMain('pawpine.example.com', main)?.line.variantId, 2)
    assert.equal(pickMain('pawpine.example.com', main, 999)?.line.variantId, 2)
  })

  it('hides the variant title of single-variant products', () => {
    assert.equal(pickMain('pawpine.example.com', candidateFromProduct(recs.products[1]))?.line.variantTitle, '')
  })
})

describe('category fallback (products.json shape)', () => {
  // /products.json: decimal-string prices, option1..3 instead of `options`, images list.
  const catalog = catalogCandidatesSchema.parse({
    products: [
      {
        id: 9000000000001,
        title: 'Cushioned Dog Harness',
        handle: 'cushioned-dog-harness',
        product_type: 'Harness',
        options: [{ name: 'Color', position: 1, values: ['Bubblegum'] }],
        variants: [{ id: 2, title: 'Bubblegum', option1: 'Bubblegum', price: '36.00', available: true }],
        images: [{ src: 'https://cdn.shopify.com/h.jpg' }],
      },
      {
        id: 2,
        title: 'Step-In Dog Harness',
        handle: 'step-in',
        product_type: 'Harness',
        options: [{ name: 'Color', position: 1, values: ['Bubblegum', 'Retro'] }],
        variants: [
          { id: 71, title: 'Retro', option1: 'Retro', price: '26.25', available: true },
          { id: 72, title: 'Bubblegum', option1: 'Bubblegum', price: '26.25', available: true },
        ],
        images: [{ src: 'https://cdn.shopify.com/s.jpg' }],
      },
      {
        id: 3,
        title: 'Rope Leash',
        handle: 'rope-leash',
        product_type: 'Leash',
        options: [],
        variants: [{ id: 81, title: 'Default Title', option1: 'Default Title', price: '36.00', available: true }],
        images: [],
      },
    ],
  })

  it('reads decimal prices and matches color through option1', () => {
    const sameType = catalog.products!.map(candidateFromCatalog).filter((c) => c.type === 'Harness')
    const lines = selectRelated('pawpine.example.com', main, pickMain('pawpine.example.com', main, 2)!.variant, sameType)
    assert.equal(lines.length, 1)
    assert.equal(lines[0].handle, 'step-in')
    assert.equal(lines[0].variantId, 72)
    assert.equal(lines[0].price, '26.25')
    assert.equal(lines[0].image, 'https://cdn.shopify.com/s.jpg')
  })
})

describe('recommendationsSchema', () => {
  it('accepts an empty response (Boomdrum-style) and a missing products field', () => {
    assert.deepEqual(recommendationsSchema.parse({ products: [], intent: 'related' }).products, [])
    assert.equal(recommendationsSchema.parse({ intent: 'related' }).products, undefined)
  })
})

/** A merch source that only answers `bundleCandidates`. */
function merchWith(bundleCandidates: MerchSource['bundleCandidates']): MerchSource {
  const unused = () => assert.fail('suggest_bundle should only call bundleCandidates')
  return {
    kind: 'scraped',
    listCategories: unused,
    browseCategory: unused,
    starterInputs: unused,
    productByHandle: unused,
    searchForSiblings: unused,
    bundleCandidates,
  }
}

describe('suggestBundle', () => {
  it('builds the bundle from the merch source\'s candidates, matching the chosen variant\'s color', async () => {
    const asked: string[] = []
    const merch = merchWith(async (handle) => {
      asked.push(handle)
      return { main, related: parsedRecs, source: 'recommendations' }
    })
    const out = suggestBundleOutput.parse(await suggestBundle(merch, 'pawpine.example.com', 'cushioned-dog-harness', 2))
    assert.deepEqual(asked, ['cushioned-dog-harness'])
    assert.equal(out.source, 'recommendations')
    assert.equal(out.main?.variantId, 2)
    assert.equal(out.main?.url, 'https://pawpine.example.com/products/cushioned-dog-harness?variant=2')
    assert.deepEqual(out.items.map((i) => i.variantId), [23, 61])
  })

  it('keeps the source the candidates came from', async () => {
    const merch = merchWith(async () => ({ main, related: parsedRecs, source: 'category' }))
    assert.equal((await suggestBundle(merch, 'pawpine.example.com', main.handle)).source, 'category')
  })

  it('suggests nothing when no candidate is usable', async () => {
    const merch = merchWith(async () => ({ main, related: [], source: 'none' }))
    assert.deepEqual(await suggestBundle(merch, 'pawpine.example.com', main.handle), { main: null, items: [], source: 'none' })
  })

  it('fails when the main product cannot be loaded', async () => {
    const merch = merchWith(async () => {
      throw new Error('404 from the store')
    })
    await assert.rejects(suggestBundle(merch, 'pawpine.example.com', 'gone'), /404/)
  })
})
