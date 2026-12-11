// npm run test:unit
// Checks the comparison-table row builder on normalized products with differing options, and that
// compare_products asks its source once. No network.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MAX_BEST_FOR_CHARS, comparisonOutput } from '../shared/tools'
import { CatalogError, type CatalogProduct, type CatalogSource, type CatalogVariant, type ProductRef } from './catalog'
import { buildComparison, compareProducts, toHandle } from './compare'

const variant = (id: number, options: string[], price: string, available = true): CatalogVariant => ({
  id,
  title: options.join(' / '),
  options,
  price,
  compareAtPrice: null,
  available,
  image: null,
  quantityAvailable: null,
})

const option = (name: string, ...values: string[]) => ({ name, values: values.map((value) => ({ value, available: null })) })

/** A normalized product with sensible defaults; override what the test is about. */
const product = (o: Pick<CatalogProduct, 'productId' | 'handle' | 'title'> & Partial<CatalogProduct>): CatalogProduct => ({
  url: `https://shop.test/products/${o.handle}`,
  productType: '',
  tags: [],
  description: '',
  image: null,
  priceMin: '10.00',
  priceMax: '10.00',
  compareAtPrice: null,
  options: [],
  variants: [variant(o.productId * 10, [], '10.00')],
  variantsComplete: true,
  ...o,
})

// A harness with Color + Size, on sale.
const harness = product({
  productId: 1, title: 'Cushioned Dog Harness', handle: 'cushioned-dog-harness', productType: 'Harness',
  image: 'https://cdn.shopify.com/h.jpg',
  priceMin: '36.00', priceMax: '42.00', compareAtPrice: '48.00',
  options: [option('Color', 'Oxford', 'Bubblegum'), option('Size', 'XS', 'S')],
  variants: [variant(10, ['Oxford', 'XS'], '36.00'), variant(11, ['Oxford', 'S'], '42.00', false)],
})
// A leash with only a Size option.
const leash = product({
  productId: 2, title: 'Leash', handle: 'leash',
  image: 'https://cdn.shopify.com/l.jpg',
  priceMin: '25.00', priceMax: '25.00',
  options: [option('size', '4ft', '6ft')],
  variants: [variant(20, ['4ft'], '25.00'), variant(21, ['6ft'], '25.00')],
})
// A toy with no real options and sold out.
const toy = product({
  productId: 3, title: 'Toy', handle: 'toy', productType: 'Toy',
  variants: [variant(30, [], '10.00', false)],
})

describe('buildComparison', () => {
  // Built inside each test, so a failing builder fails the tests rather than the file.
  const build = () => buildComparison([harness, leash, toy], {})
  const row = (key: string) => build().rows.find((r) => r.key === key)

  it('builds a header per product from real data', () => {
    const out = comparisonOutput.parse(build())
    assert.deepEqual(out.products.map((p) => p.handle), ['cushioned-dog-harness', 'leash', 'toy'])
    assert.deepEqual(out.products.map((p) => p.productId), [1, 2, 3])
    assert.equal(out.products[0].price, '36.00')
    assert.equal(out.products[0].priceVaries, true)
    assert.equal(out.products[0].compareAtPrice, '48.00')
    assert.equal(out.products[0].image, 'https://cdn.shopify.com/h.jpg')
    assert.equal(out.products[0].url, 'https://shop.test/products/cushioned-dog-harness')
    assert.equal(out.products[1].priceVaries, false)
    assert.equal(out.products[1].compareAtPrice, null)
    assert.equal(out.products[2].image, null)
    assert.equal(out.products[2].available, false)
  })

  it('makes a row per option name, matched case-insensitively, empty for products without it', () => {
    assert.deepEqual(row('option-size')?.cells.map((c) => c.values), [['XS', 'S'], ['4ft', '6ft'], []])
    assert.equal(row('option-size')?.label, 'Size')
    assert.deepEqual(row('option-color')?.cells.map((c) => c.values), [['Oxford', 'Bubblegum'], [], []])
  })

  it('lists every option value even when the source returned only one variant', () => {
    const partial = { ...harness, variants: harness.variants.slice(0, 1), variantsComplete: false }
    const out = buildComparison([partial, leash], {})
    assert.deepEqual(out.rows.find((r) => r.key === 'option-color')?.cells[0].values, ['Oxford', 'Bubblegum'])
  })

  it('drops rows nobody has data for', () => {
    assert.equal(row('option-title'), undefined)
    const two = buildComparison([leash, toy], {})
    assert.equal(two.rows.find((r) => r.key === 'option-color'), undefined)
    const same = buildComparison([leash, leash], {})
    assert.equal(same.rows.find((r) => r.key === 'type'), undefined)
  })

  it('reports each product as in stock or sold out, without counting variants', () => {
    assert.deepEqual(row('stock')?.cells, [
      { values: ['In stock'], tone: 'good' },
      { values: ['In stock'], tone: 'good' },
      { values: ['Sold out'], tone: 'bad' },
    ])
  })
})

describe('recommended and bestFor', () => {
  it('accepts a handle or product URL as the pick', () => {
    assert.equal(buildComparison([harness, leash], { recommended: 'https://s.test/products/leash?x=1' }).recommended, 'leash')
  })

  it('rejects a pick that is not being compared', () => {
    assert.throws(() => buildComparison([harness, leash], { recommended: 'toy' }), /not one of the compared/)
  })

  it('caps long lines, drops unknown handles and blank lines', () => {
    const out = buildComparison([harness, leash], {
      bestFor: { leash: 'x'.repeat(200), 'cushioned-dog-harness': '   ', ghost: 'nope' },
    })
    assert.deepEqual(Object.keys(out.bestFor), ['leash'])
    assert.equal(out.bestFor.leash.length, MAX_BEST_FOR_CHARS)
    assert.ok(out.bestFor.leash.endsWith('…'))
  })
})

describe('toHandle', () => {
  it('normalises paths, URLs and case', () => {
    assert.equal(toHandle('/products/Leash/'), 'leash')
    assert.equal(toHandle('leash'), 'leash')
  })
})

/** A source holding `products`, recording every getProducts call. */
function fakeCatalog(products: CatalogProduct[]) {
  const calls: ProductRef[][] = []
  const unused = () => assert.fail('compare_products only needs getProducts')
  const source: CatalogSource = {
    kind: 'ucp',
    search: unused,
    getProduct: unused,
    async getProducts(refs) {
      calls.push(refs)
      const found = refs.map((r) => products.find((p) => p.productId === r.productId))
      return { products: found.filter((p) => p !== undefined), missing: refs.filter((_, i) => !found[i]) }
    },
  }
  return { source, calls }
}

const ref = (p: CatalogProduct): ProductRef => ({ productId: p.productId, handle: p.handle })

describe('compareProducts', () => {
  it('fetches all the products in one call and builds the table', async () => {
    const { source, calls } = fakeCatalog([harness, leash, toy])
    const out = await compareProducts(source, { products: [ref(leash), ref(harness)], recommended: 'leash' })
    assert.deepEqual(calls, [[ref(leash), ref(harness)]])
    assert.deepEqual(out.products.map((p) => p.handle), ['leash', 'cushioned-dog-harness'])
    assert.equal(out.recommended, 'leash')
  })

  it('names a product the store did not return', async () => {
    const { source } = fakeCatalog([harness])
    await assert.rejects(compareProducts(source, { products: [ref(harness), ref(leash)] }), /leash/)
  })

  it('rejects an id paired with another product\'s handle', async () => {
    const { source } = fakeCatalog([harness, leash])
    await assert.rejects(
      compareProducts(source, { products: [ref(harness), { productId: leash.productId, handle: 'toy' }] }),
      (err) => err instanceof CatalogError && err.code === 'not_found',
    )
  })

  it('needs at least two different products', async () => {
    const { source, calls } = fakeCatalog([harness])
    await assert.rejects(compareProducts(source, { products: [ref(harness), ref(harness)] }), /2 to 4/)
    assert.equal(calls.length, 0)
  })
})
