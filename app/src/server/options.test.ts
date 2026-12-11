// npm run test:unit
// Sibling grouping and card building for the variant picker, on made-up products from
// featherstep.example.com, huebloom.example.com and pawpine.example.com. Inline fixtures, no network.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ProductSummary } from '../shared/tools'
import { findVariant, initialSelection, optionState, selectValue } from '../shared/options'
import { optionsCard } from '../shared/tools'
import type { CatalogProduct, CatalogVariant } from './catalog'
import type { MerchSource } from './merch'
import { buildOptionsCard, getOptionsCard, groupSiblings, splitTitle } from './options'

/** A stable made-up product id per handle. */
const idFor = (handle: string) => [...handle].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 1_000_000_007, 7)

/** A search hit with only the fields grouping reads. */
const hit = (title: string, handle: string, productType: string, available = true): ProductSummary => ({
  productId: idFor(handle),
  title,
  handle,
  productType,
  available,
  image: `https://cdn.example.com/${handle}.jpg`,
  price: '10.00',
  compareAtPrice: null,
  url: `https://x.com/products/${handle}`,
  tags: [],
  snippet: '',
})

// Made-up search results for "knit strider" (suffix titles, type "Shoes").
const featherstep = [
  hit("Men's Knit Strider - Natural Grey (Light Grey Sole)", 'mens-knit-striders', 'Shoes'),
  hit("Men's Knit Strider NZ - Dark Grey (Light Grey Sole)", 'mens-knit-strider-nz', 'Shoes'),
  hit("Women's Knit Strider NZ - Natural Black (Natural Black Sole)", 'womens-knit-strider-nz-natural-black', 'Shoes'),
  hit("Men's Knit Strider - Dark Navy (Blizzard Sole)", 'mens-knit-strider-dark-navy', 'Shoes'),
  hit("Men's Knit Strider - Natural Black (Natural Black Sole)", 'mens-knit-strider-natural-black', 'Shoes', false),
  hit("Men's Knit Strider - Kotare Blue", 'mens-knit-strider-kotare', ''),
]

// Made-up huebloom.example.com products: the title is the shade, the type is the family, no options.
const huebloom = [
  hit('Pink Aura', 'pink-aura-super-shock-highlighter', 'Soft Glow Highlighter'),
  hit('Monster', 'monster', 'Soft Glow Highlighter'),
  hit('Flexitarian', 'flexitarian', 'Soft Glow Highlighter', false),
  hit('Cuter than Cupid', 'cuter-than-cupid-super-shock-blush', 'Super Shock Blush'),
  hit('Change of Heart', 'change-of-heart-super-shock-highlighter-kit', 'Soft Glow Highlighter Kit'),
  hit('Whateva', 'whateva', 'Lippie Gloss'),
]

describe('splitTitle', () => {
  it('splits at the last " - "', () => {
    assert.deepEqual(splitTitle("Men's Knit Strider - Natural Grey (Light Grey Sole)"), {
      base: "Men's Knit Strider",
      label: 'Natural Grey (Light Grey Sole)',
    })
  })
  it('has no label when there is no suffix', () => {
    assert.deepEqual(splitTitle('Pink Aura'), { base: 'Pink Aura', label: null })
    assert.deepEqual(splitTitle('Trailing - '), { base: 'Trailing -', label: null })
  })
})

describe('groupSiblings: suffix titles (featherstep.example.com)', () => {
  const subject = { productId: featherstep[0].productId, title: featherstep[0].title, handle: featherstep[0].handle, productType: 'Shoes', hasOptions: true }
  it('gives each choice its own product id, including a subject the search missed', () => {
    assert.deepEqual(groupSiblings(subject, [featherstep[3]])!.items.map((i) => i.productId), [featherstep[0].productId, featherstep[3].productId])
  })
  it('groups the same base title and type, subject first', () => {
    const g = groupSiblings(subject, featherstep)
    assert.ok(g)
    assert.equal(g.label, 'Color/Style')
    assert.deepEqual(
      g.items.map((i) => i.handle),
      ['mens-knit-striders', 'mens-knit-strider-dark-navy', 'mens-knit-strider-natural-black'],
    )
    assert.deepEqual(
      g.items.map((i) => i.label),
      ['Natural Grey (Light Grey Sole)', 'Dark Navy (Blizzard Sole)', 'Natural Black (Natural Black Sole)'],
    )
    assert.equal(g.items[2].available, false)
  })
  it('keeps NZ and women\'s runners out (different base title) and other product types out', () => {
    const handles = groupSiblings(subject, featherstep)!.items.map((i) => i.handle)
    assert.ok(!handles.includes('mens-knit-strider-nz'))
    assert.ok(!handles.includes('womens-knit-strider-nz-natural-black'))
    assert.ok(!handles.includes('mens-knit-strider-kotare'))
  })
  it('is case- and spacing-insensitive on the base title', () => {
    const g = groupSiblings(subject, [hit("men's  knit strider - Rugged Beige", 'rugged', 'shoes')])
    assert.deepEqual(g!.items.map((i) => i.handle), ['mens-knit-striders', 'rugged'])
  })
  it('returns null when the product is alone', () => {
    assert.equal(groupSiblings(subject, [featherstep[0], featherstep[1]]), null)
  })
  it('puts the subject in the group even when the search did not return it', () => {
    const g = groupSiblings(subject, [featherstep[3]])
    assert.deepEqual(g!.items.map((i) => i.handle), ['mens-knit-striders', 'mens-knit-strider-dark-navy'])
  })
})

describe('groupSiblings: shade titles (huebloom.example.com)', () => {
  const subject = { productId: huebloom[0].productId, title: 'Pink Aura', handle: huebloom[0].handle, productType: 'Soft Glow Highlighter', hasOptions: false }
  it('groups shades of the same product type', () => {
    const g = groupSiblings(subject, huebloom)
    assert.deepEqual(g!.items.map((i) => i.label), ['Pink Aura', 'Monster', 'Flexitarian'])
  })
  it('excludes other types, including kits of the same line', () => {
    const handles = groupSiblings(subject, huebloom)!.items.map((i) => i.handle)
    assert.ok(!handles.includes('cuter-than-cupid-super-shock-blush'))
    assert.ok(!handles.includes('change-of-heart-super-shock-highlighter-kit'))
    assert.ok(!handles.includes('whateva'))
  })
  it('does not group products that have real options, or have no type, or are kits', () => {
    assert.equal(groupSiblings({ ...subject, hasOptions: true }, huebloom), null)
    assert.equal(groupSiblings({ ...subject, productType: '' }, huebloom), null)
    assert.equal(
      groupSiblings({ ...subject, productType: 'Soft Glow Highlighter Kit' }, [hit('Other', 'o', 'Soft Glow Highlighter Kit')]),
      null,
    )
  })
  it('does not mix suffix-style titles into a shade family', () => {
    const g = groupSiblings(subject, [...huebloom, hit('Pink Aura - Mini', 'mini', 'Soft Glow Highlighter')])
    assert.ok(!g!.items.some((i) => i.handle === 'mini'))
  })
})

const photo = (c: string) => `https://cdn.shopify.com/${c}.jpg`

const variant = (id: number, options: string[], o: Partial<CatalogVariant> = {}): CatalogVariant => ({
  id,
  title: options.join(' / '),
  options,
  price: '36.00',
  compareAtPrice: null,
  available: true,
  image: null,
  quantityAvailable: null,
  ...o,
})

const option = (name: string, ...values: string[]) => ({ name, values: values.map((value) => ({ value, available: null })) })

/** A normalized product with sensible defaults; override what the test is about. */
const product = (o: Pick<CatalogProduct, 'handle' | 'title' | 'variants'> & Partial<CatalogProduct>): CatalogProduct => ({
  productId: idFor(o.handle),
  url: `https://x.com/products/${o.handle}`,
  productType: '',
  tags: [],
  description: '',
  image: null,
  priceMin: '1.00',
  priceMax: '1.00',
  compareAtPrice: null,
  options: [],
  variantsComplete: true,
  ...o,
})

// Shape of pawpine.example.com's cushioned harness (trimmed): Color x Size, per-color photos.
const wild = product({
  title: 'Cushioned Dog Harness',
  handle: 'cushioned-dog-harness',
  productType: 'Harness',
  image: photo('Oxford'),
  options: [option('Color', 'Oxford', 'Cocoa'), option('Harness Size', 'XS', 'S')],
  variants: [
    variant(1, ['Oxford', 'XS'], { compareAtPrice: '48.00', available: false, quantityAvailable: 2, image: photo('Oxford') }),
    variant(2, ['Oxford', 'S'], { compareAtPrice: '48.00', quantityAvailable: 972, image: photo('Oxford') }),
    variant(3, ['Cocoa', 'XS'], { price: '38.00', quantityAvailable: 3, image: photo('Cocoa') }),
    variant(4, ['Cocoa', 'S'], { price: '38.00', available: false, image: photo('Cocoa') }),
  ],
})

describe('buildOptionsCard', () => {
  it('carries the product\'s id, link and type', () => {
    const card = optionsCard.parse(buildOptionsCard(wild, null))
    assert.equal(card.productId, wild.productId)
    assert.equal(card.handle, wild.handle)
    assert.equal(card.url, wild.url)
    assert.equal(card.productType, 'Harness')
    assert.equal(card.image, photo('Oxford'))
  })

  it('makes colour a swatch option and size a plain one', () => {
    const card = buildOptionsCard(wild, null)
    assert.equal(card.options[0].values[1].swatch, photo('Cocoa'))
    assert.equal(card.options[1].values[0].swatch, null)
  })
  it('starts on the first in-stock variant, or on the option the shopper named', () => {
    assert.deepEqual(buildOptionsCard(wild, null).selected, ['Oxford', 'S'])
    assert.deepEqual(buildOptionsCard(wild, null, 'cocoa').selected, ['Cocoa', 'XS'])
    assert.deepEqual(buildOptionsCard(wild, null, 'Nonsense').selected, ['Oxford', 'S'])
  })
  it('carries prices, flags low stock and own photos', () => {
    const card = buildOptionsCard(wild, null)
    assert.equal(card.variants[0].price, '36.00')
    assert.equal(card.variants[0].compareAtPrice, '48.00')
    assert.equal(card.variants[0].image, null) // same as the product photo
    assert.equal(card.variants[2].image, photo('Cocoa'))
    assert.equal(card.variants[2].lowStock, 3)
    assert.equal(card.variants[3].lowStock, null) // no count from the source
    assert.equal(card.variants[1].lowStock, null) // plenty left
    assert.equal(card.variants[0].lowStock, null) // sold out
  })
  it('disables sold-out combinations and moves to a real one when a click has no exact match', () => {
    const card = buildOptionsCard(wild, null)
    const sel = card.selected // Oxford / S
    assert.equal(optionState(card, sel, 1, 'XS'), 'soldout')
    assert.equal(optionState(card, sel, 0, 'Cocoa'), 'ok') // Cocoa has XS in stock, so it stays clickable
    assert.deepEqual(selectValue(card, sel, 0, 'Cocoa'), ['Cocoa', 'XS']) // Cocoa / S is sold out -> size moves
    assert.deepEqual(selectValue(card, sel, 1, 'S'), ['Oxford', 'S'])
    assert.equal(findVariant(card, ['Cocoa', 'S'])!.available, false)
    assert.equal(optionState(card, ['Cocoa', 'XS'], 1, 'S'), 'soldout')
  })
  it('shows a single-variant product (huebloom shade) with no options', () => {
    const shade = product({
      title: 'Pink Aura',
      handle: 'pink-aura-super-shock-highlighter',
      productType: 'Soft Glow Highlighter',
      image: photo('pink'),
      variants: [variant(9, [], { title: '', price: '9.00', quantityAvailable: 972 })],
    })
    const card = buildOptionsCard(shade, null)
    assert.deepEqual(card.options, [])
    assert.deepEqual(card.variants[0].options, [])
    assert.deepEqual(card.selected, [])
    assert.equal(card.image, photo('pink'))
    assert.equal(card.variants[0].lowStock, null)
    assert.equal(findVariant(card, card.selected)!.id, 9)
  })
  it('puts at most 100 variants in the card, keeping every option value', () => {
    const sizes = Array.from({ length: 150 }, (_, i) => `N${i + 1}`)
    const huge = product({ title: 'Huge', handle: 'huge', options: [option('Size', ...sizes)], variants: sizes.map((s, i) => variant(i + 1, [s])) })
    const card = buildOptionsCard(huge, null)
    assert.equal(card.variants.length, 100)
    assert.equal(card.variants[99].id, 100)
    assert.equal(card.options[0].values.length, 150)
  })

  it('does not swatch sizes whose photos vary by colour', () => {
    const shoe = product({
      title: 'Runner',
      handle: 'runner',
      image: photo('a'),
      options: [option('Size', '8', '9')],
      variants: [variant(1, ['8']), variant(2, ['9'], { available: false })],
    })
    assert.equal(buildOptionsCard(shoe, null).options[0].values[0].swatch, null)
  })
})

/** A merch source where only the given methods may be called. */
function merchWith(methods: Partial<MerchSource>): MerchSource {
  const unused = () => assert.fail('the picker should not call this')
  return {
    kind: 'scraped',
    listCategories: unused,
    browseCategory: unused,
    starterInputs: unused,
    productByHandle: unused,
    searchForSiblings: unused,
    bundleCandidates: unused,
    ...methods,
  }
}

describe('getOptionsCard', () => {
  const subject = product({
    title: featherstep[0].title,
    handle: featherstep[0].handle,
    productId: featherstep[0].productId,
    productType: 'Shoes',
    image: photo('runner'),
    options: [option('Size', '9')],
    variants: [variant(5, ['9'])],
  })

  it('loads the product by handle and adds its siblings', async () => {
    const queries: string[] = []
    const merch = merchWith({
      productByHandle: async (handle) => {
        assert.equal(handle, subject.handle)
        return subject
      },
      searchForSiblings: async (query) => {
        queries.push(query)
        return featherstep
      },
    })
    const card = await getOptionsCard(merch, subject.handle, '9')
    assert.deepEqual(queries, ["Men's Knit Strider", "Men's Knit Strider -"])
    assert.equal(card.siblings?.items.length, 3)
    assert.deepEqual(card.selected, ['9'])
  })

  it('still shows the picker when the sibling search fails', async () => {
    const merch = merchWith({
      productByHandle: async () => subject,
      searchForSiblings: async () => {
        throw new Error('search is off')
      },
    })
    const card = await getOptionsCard(merch, subject.handle)
    assert.equal(card.siblings, null)
    assert.equal(card.variants.length, 1)
  })
})

describe('initialSelection', () => {
  it('falls back to the first variant when everything is sold out', () => {
    const v = [{ id: 1, options: ['A'], price: '1.00', compareAtPrice: null, available: false, image: null, lowStock: null }]
    assert.deepEqual(initialSelection(v), ['A'])
  })
})
