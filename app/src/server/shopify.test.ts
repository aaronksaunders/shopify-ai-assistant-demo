// npm run test:unit
// Checks that Shopify responses are parsed with the right shapes and that a response
// that doesn't match throws an error naming the endpoint. Inline fixtures, no network.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { catalogSchema, metaSchema, parseShopifyResponse, productJsSchema, suggestSchema, missingOptions } from './shopify'

// Shapes modeled on UCP and storefront responses (made-up store) (extra fields are kept on purpose).
const meta = { id: 1, name: 'Paw Pine', currency: 'USD', myshopify_domain: 'pawpine-sample.myshopify.com', ships_to_countries: ['US'] }

const suggest = {
  resources: {
    results: {
      products: [
        {
          available: true,
          body: '<p>Harness</p>',
          compare_at_price_max: '48.00',
          handle: 'cushioned-dog-harness',
          id: 1,
          image: 'https://cdn.shopify.com/a.jpg',
          price: '36.00',
          tags: ['dog'],
          title: 'Cushioned Dog Harness',
          type: 'Harness',
          variants: [],
          featured_image: { alt: 'Oxford', url: 'https://cdn.shopify.com/a.jpg' },
        },
      ],
    },
  },
}

const catalog = {
  products: [
    {
      id: 1,
      title: 'Cat Kit',
      handle: 'cat-kit',
      body_html: '<p>Kit</p>',
      product_type: 'Cat Harness',
      tags: [],
      variants: [{ id: 2, price: '37.50', compare_at_price: null, available: true }],
      images: [{ id: 3, src: 'https://cdn.shopify.com/k.jpg' }],
    },
  ],
}

const productJs = {
  id: 1,
  title: 'Cushioned Dog Harness',
  handle: 'cushioned-dog-harness',
  description: '<p>Soft</p>',
  type: 'Harness',
  tags: ['dog'],
  featured_image: '//cdn.shopify.com/a.jpg',
  options: [{ name: 'Color', position: 1, values: ['Oxford'] }],
  variants: [
    { id: 10, title: 'Oxford / XS', price: 3600, compare_at_price: 4800, available: false, featured_image: { id: 5, src: '//cdn.shopify.com/v.jpg' } },
    { id: 11, title: 'Oxford / S', price: 3600, compare_at_price: null, available: true, featured_image: null },
  ],
}

describe('Shopify response parsing', () => {
  it('accepts real-shaped responses and keeps extra fields', () => {
    assert.equal(parseShopifyResponse('/meta.json', metaSchema, meta).name, 'Paw Pine')
    assert.equal(parseShopifyResponse('/meta.json', metaSchema, meta).ships_to_countries !== undefined, true)
    const s = parseShopifyResponse('/search/suggest.json', suggestSchema, suggest)
    assert.equal(s.resources?.results?.products?.[0].handle, 'cushioned-dog-harness')
    assert.equal(parseShopifyResponse('/products.json', catalogSchema, catalog).products?.length, 1)
  })

  it('accepts both featured_image forms and null compare_at_price on /products/{handle}.js', () => {
    const p = parseShopifyResponse('/products/x.js', productJsSchema, productJs)
    assert.equal(p.variants?.[1].compare_at_price, null)
    const withObject = { ...productJs, featured_image: { src: '//cdn.shopify.com/a.jpg' } }
    assert.doesNotThrow(() => parseShopifyResponse('/products/x.js', productJsSchema, withObject))
  })

  it('tolerates an empty suggest result and a missing optional block', () => {
    assert.doesNotThrow(() => parseShopifyResponse('/search/suggest.json', suggestSchema, { resources: { results: {} } }))
    assert.doesNotThrow(() => parseShopifyResponse('/meta.json', metaSchema, {}))
  })

  it('throws an error naming the endpoint and field when the shape is wrong', () => {
    const broken = { ...productJs, variants: [{ id: 'not-a-number', title: 'x', price: 3600 }] }
    assert.throws(
      () => parseShopifyResponse('/products/cushioned-dog-harness.js', productJsSchema, broken),
      /Unexpected response from \/products\/cushioned-dog-harness\.js: variants\.0\.id/,
    )
    assert.throws(() => parseShopifyResponse('/meta.json', metaSchema, 'not json object'), /\/meta\.json/)
    assert.throws(() => parseShopifyResponse('/products.json', catalogSchema, { products: [{ handle: 'x' }] }), /\/products\.json.*products\.0\.title/)
  })
})

describe('numeric product ids', () => {
  const { id: _suggestId, ...noIdHit } = suggest.resources.results.products[0]
  const { id: _catalogId, ...noIdProduct } = catalog.products[0]
  const { id: _jsId, ...noIdJs } = productJs

  it('are required wherever a product card is built from, since every card carries one', () => {
    assert.throws(() => parseShopifyResponse('/search/suggest.json', suggestSchema, { resources: { results: { products: [noIdHit] } } }), /\.id/)
    assert.throws(() => parseShopifyResponse('/products.json', catalogSchema, { products: [noIdProduct] }), /\.id/)
    assert.throws(() => parseShopifyResponse('/products/x.js', productJsSchema, noIdJs), /\bid\b/)
  })
})

describe('missingOptions (show_variant guard)', () => {
  it('passes when the variant has every requested option', () => {
    assert.deepEqual(missingOptions('Bubblegum / XS', ['Bubblegum']), [])
    assert.deepEqual(missingOptions('Bubblegum / XS', ['bubblegum', 'xs']), [])
  })
  it('reports the options a wrong variant lacks', () => {
    assert.deepEqual(missingOptions('Oxford / M', ['Bubblegum']), ['Bubblegum'])
    assert.deepEqual(missingOptions('Bubblegum / M', ['Bubblegum', 'XS']), ['XS'])
  })
  it('matches whole values only', () => {
    assert.deepEqual(missingOptions('Oxford / Medium', ['M']), ['M'])
  })
})
