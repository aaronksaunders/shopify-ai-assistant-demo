// npm run test:unit
// Shopify GIDs: the only place numeric ids turn into `gid://shopify/...` strings and back.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { fromGid, toGid, type GidKind } from './gid'

describe('toGid / fromGid', () => {
  it('builds the GID Shopify uses', () => {
    assert.equal(toGid('Product', 9000000000001), 'gid://shopify/Product/9000000000001')
    assert.equal(toGid('ProductVariant', 90000000000002), 'gid://shopify/ProductVariant/90000000000002')
  })

  it('round trips every kind', () => {
    for (const kind of ['Product', 'ProductVariant', 'Collection'] satisfies GidKind[]) {
      assert.equal(fromGid(kind, toGid(kind, 8206745534599)), 8206745534599, kind)
    }
  })

  it('refuses a GID of another kind', () => {
    assert.throws(() => fromGid('Product', 'gid://shopify/ProductVariant/1'), /Product/)
    assert.throws(() => fromGid('ProductVariant', 'gid://shopify/Product/1'), /ProductVariant/)
  })

  it('refuses a tail that is not a plain number, and anything that is not a GID', () => {
    assert.equal(fromGid('Product', 'gid://shopify/Product/1'), 1) // control: a good one is accepted
    for (const bad of ['gid://shopify/Product/abc', 'gid://shopify/Product/', 'gid://shopify/Product/12x', 'gid://shopify/Product/1/2', 'gid://shopify/Product/-1', 'gid://shopify/Product/1.5', '9000000000001', 'not-a-real-id', '']) {
      assert.throws(() => fromGid('Product', bad), /gid|Product/i, JSON.stringify(bad))
    }
  })

  it('refuses ids that are not positive safe integers, in both directions', () => {
    // Control: the largest safe id is accepted.
    assert.equal(fromGid('Product', toGid('Product', Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER)
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => toGid('Product', bad), /id/i, String(bad))
    }
    // 2^53 + 1 would silently become another product's id.
    assert.throws(() => fromGid('Product', 'gid://shopify/Product/9007199254740993'), /gid|id/i)
  })
})
