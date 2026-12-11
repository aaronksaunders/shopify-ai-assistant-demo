// npm run test:unit
// The pure helpers over the normalized product: picking a variant from a selection, and turning
// the product into the payloads the tools return. No network.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { getProductDetailsOutput, productSummary, variantCard } from '../shared/tools'
import {
  CatalogError,
  assertSameProduct,
  formatMinor,
  matchesSelection,
  pickVariant,
  toProductDetails,
  toProductSummary,
  toVariantCard,
  type CatalogProduct,
  type CatalogVariant,
} from './catalog'

const photo = (name: string) => `https://cdn.shopify.com/${name}.jpg`

const variant = (id: number, color: string, size: string, o: Partial<CatalogVariant> = {}): CatalogVariant => ({
  id,
  title: `${color} / ${size}`,
  options: [color, size],
  price: '38.40',
  compareAtPrice: '48.00',
  available: true,
  image: photo(`v${id}`),
  quantityAvailable: null,
  ...o,
})

const harness: CatalogProduct = {
  productId: 9000000000001,
  handle: 'cushioned-dog-harness',
  title: 'Cushioned Dog Harness',
  url: 'https://pawpine.example.com/products/cushioned-dog-harness',
  productType: 'Harness',
  tags: ['dog'],
  description: 'Soft neoprene harness. '.repeat(30).trim(),
  image: photo('harness'),
  priceMin: '38.40',
  priceMax: '42.00',
  compareAtPrice: '48.00',
  options: [
    { name: 'Color', values: ['Oxford', 'Cocoa', 'Black / White'].map((value) => ({ value, available: null })) },
    { name: 'Harness Size', values: ['XS', 'S', 'Medium'].map((value) => ({ value, available: null })) },
  ],
  variants: [
    variant(10, 'Oxford', 'XS', { available: false }),
    variant(11, 'Oxford', 'S'),
    variant(12, 'Oxford', 'Medium'),
    variant(13, 'Cocoa', 'XS', { price: '42.00', compareAtPrice: null, image: null }),
    variant(14, 'Black / White', 'S'),
  ],
  variantsComplete: true,
}

const color = (value: string) => ({ name: 'Color', value })
const size = (value: string) => ({ name: 'Harness Size', value })

/** Asserts a thrown CatalogError with code 'not_found', returning it for message checks. */
function notFound(fn: () => unknown): CatalogError {
  try {
    fn()
  } catch (err) {
    assert.ok(err instanceof CatalogError, `expected a CatalogError, got ${String(err)}`)
    assert.equal(err.code, 'not_found')
    return err
  }
  return assert.fail('expected a CatalogError')
}

describe('matchesSelection', () => {
  const oxfordS = harness.variants[1]
  it('is case-insensitive on names and values', () => {
    assert.equal(matchesSelection(harness, oxfordS, [{ name: 'COLOR', value: 'oxford' }, { name: 'harness size', value: 's' }]), true)
  })
  it('matches a partial selection, and everything when nothing is selected', () => {
    assert.equal(matchesSelection(harness, oxfordS, [color('Oxford')]), true)
    assert.equal(matchesSelection(harness, oxfordS, [size('S')]), true)
    assert.equal(matchesSelection(harness, oxfordS, []), true)
  })
  it('needs every selected value', () => {
    assert.equal(matchesSelection(harness, oxfordS, [color('Oxford'), size('XS')]), false)
  })
  it('matches whole values only', () => {
    assert.equal(matchesSelection(harness, harness.variants[2], [size('M')]), false)
    assert.equal(matchesSelection(harness, harness.variants[4], [color('Black')]), false)
  })
  it('matches a value that contains " / "', () => {
    assert.equal(matchesSelection(harness, harness.variants[4], [color('Black / White')]), true)
  })
  it('never matches an option the product does not have, or a value under the wrong option', () => {
    assert.equal(matchesSelection(harness, oxfordS, [{ name: 'Material', value: 'Oxford' }]), false)
    assert.equal(matchesSelection(harness, oxfordS, [color('S')]), false)
  })
})

describe('pickVariant', () => {
  it('prefers an in-stock variant over an earlier sold-out one', () => {
    assert.equal(pickVariant(harness, [color('Oxford')]).id, 11)
  })
  it('returns a sold-out variant when it is the only match', () => {
    assert.equal(pickVariant(harness, [color('Oxford'), size('XS')]).id, 10)
  })
  it('takes a partial selection', () => {
    assert.equal(pickVariant(harness, [size('XS')]).id, 13)
  })
  it('finds a value that contains " / "', () => {
    assert.equal(pickVariant(harness, [color('black / white')]).id, 14)
  })
  it('does not take "M" for "Medium", and says what the real options are', () => {
    const { message } = notFound(() => pickVariant(harness, [size('M')]))
    for (const real of ['Color', 'Oxford', 'Cocoa', 'Black / White', 'Harness Size', 'XS', 'Medium']) {
      assert.ok(message.includes(real), `message should name "${real}": ${message}`)
    }
    assert.ok(!message.includes('\n'), 'one line')
  })
  it('returns the only variant of a product with no options, whatever is selected', () => {
    const plain = { ...harness, options: [], variants: [variant(20, '', '', { title: '', options: [] })] }
    assert.equal(pickVariant(plain, [color('Blue')]).id, 20)
    assert.equal(pickVariant(plain, [{ name: 'Title', value: 'Default Title' }]).id, 20)
    assert.equal(matchesSelection(plain, plain.variants[0], [color('Blue')]), true)
  })
  it('reports a combination that does not exist', () => {
    notFound(() => pickVariant(harness, [color('Cocoa'), size('Medium')]))
  })
})

describe('assertSameProduct', () => {
  it('passes when the handle matches', () => {
    assert.doesNotThrow(() => assertSameProduct({ productId: harness.productId, handle: harness.handle }, harness))
  })
  it('rejects an id paired with another product\'s handle', () => {
    notFound(() => assertSameProduct({ productId: harness.productId, handle: 'rope-leash' }, harness))
  })
})

describe('formatMinor', () => {
  it('uses two digits for dollars', () => {
    assert.equal(formatMinor(3840, 'USD'), '38.40')
    assert.equal(formatMinor(5, 'USD'), '0.05')
    assert.equal(formatMinor(0, 'USD'), '0.00')
  })
  it('uses no digits for yen', () => {
    assert.equal(formatMinor(3840, 'JPY'), '3840')
  })
})

describe('toProductDetails', () => {
  it('lists every option value and each variant\'s id, title, price and stock', () => {
    const d = getProductDetailsOutput.parse(toProductDetails(harness))
    assert.equal(d.productId, harness.productId)
    assert.equal(d.handle, harness.handle)
    assert.equal(d.url, harness.url)
    assert.equal(d.image, harness.image)
    assert.equal(d.description, harness.description)
    assert.deepEqual(d.options, [
      { name: 'Color', values: ['Oxford', 'Cocoa', 'Black / White'] },
      { name: 'Harness Size', values: ['XS', 'S', 'Medium'] },
    ])
    assert.deepEqual(d.variants[0], { id: 10, title: 'Oxford / XS', price: '38.40', available: false })
    assert.equal(d.variants.length, 5)
  })
  it('has no note when every variant is listed', () => {
    const d = toProductDetails(harness)
    assert.equal(d.variantsComplete, true)
    assert.equal(d.note, null)
  })
  it('says the list is partial and how to see the rest', () => {
    const d = toProductDetails({ ...harness, variants: harness.variants.slice(0, 1), variantsComplete: false })
    assert.equal(d.variantsComplete, false)
    assert.match(d.note ?? '', /selected/)
    assert.equal(d.options[0].values.length, 3)
  })
})

describe('toProductSummary', () => {
  it('makes a card at the lowest price', () => {
    const s = productSummary.parse(toProductSummary(harness))
    assert.equal(s.productId, harness.productId)
    assert.equal(s.handle, harness.handle)
    assert.equal(s.price, '38.40')
    assert.equal(s.compareAtPrice, '48.00')
    assert.equal(s.available, true)
    assert.equal(s.image, harness.image)
    assert.equal(s.url, harness.url)
    assert.equal(s.productType, 'Harness')
    assert.deepEqual(s.tags, ['dog'])
    assert.ok(s.snippet.length > 0 && s.snippet.length <= 240, `snippet length ${s.snippet.length}`)
  })
  it('is sold out when no variant is available', () => {
    const soldOut = { ...harness, variants: harness.variants.map((v) => ({ ...v, available: false })) }
    assert.equal(toProductSummary(soldOut).available, false)
  })
})

describe('toVariantCard', () => {
  it('shows the variant\'s own photo, price and a link to it', () => {
    const c = variantCard.parse(toVariantCard(harness, harness.variants[1]))
    assert.equal(c.productId, harness.productId)
    assert.equal(c.variantId, 11)
    assert.equal(c.variantTitle, 'Oxford / S')
    assert.equal(c.price, '38.40')
    assert.equal(c.compareAtPrice, '48.00')
    assert.equal(c.image, photo('v11'))
    assert.equal(c.url, `${harness.url}?variant=11`)
  })
  it('falls back to the product photo, with the variant\'s own price and stock', () => {
    const c = toVariantCard(harness, harness.variants[3])
    assert.equal(c.image, harness.image)
    assert.equal(c.price, '42.00')
    assert.equal(c.compareAtPrice, null)
    assert.equal(toVariantCard(harness, harness.variants[0]).available, false)
  })
})
