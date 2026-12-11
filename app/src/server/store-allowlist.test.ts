// npm run test:unit
// STORE_ALLOWLIST: which stores this server will serve. Offline.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { allowedStore } from './store-allowlist'
import { uiLoaders } from './ui-endpoints'

describe('allowedStore', () => {
  it('serves any valid store when there is no allowlist, even with a Storefront token store configured', () => {
    for (const env of [{}, { STORE_ALLOWLIST: '' }, { SHOPIFY_STORE_DOMAIN: 'mine.myshopify.com' }]) {
      assert.equal(allowedStore('https://Other.example.com/products', env), 'other.example.com')
    }
  })

  it('serves only the listed stores, comparing domains the way they are normalised', () => {
    const env = { STORE_ALLOWLIST: ' Mine.myshopify.com , https://pawpine.example.com/ ' }
    assert.equal(allowedStore('mine.myshopify.com', env), 'mine.myshopify.com')
    assert.equal(allowedStore('PAWPINE.EXAMPLE.COM', env), 'pawpine.example.com')
    for (const other of ['other.example.com', 'www.pawpine.example.com', 'pawpine.example.com.evil.example']) {
      assert.throws(() => allowedStore(other, env), /not available/i, other)
    }
  })

  it('serves nothing, rather than everything, when the list has a mistake in it', () => {
    for (const STORE_ALLOWLIST of [',', 'not a domain', 'mine.myshopify.com,localhost']) {
      assert.throws(() => allowedStore('mine.myshopify.com', { STORE_ALLOWLIST }), /STORE_ALLOWLIST/, STORE_ALLOWLIST)
    }
  })

  it('still rejects an invalid domain', () => {
    assert.throws(() => allowedStore('localhost', {}), /Not a valid store domain/)
  })

  it("applies to all three of the app's UI endpoints", async () => {
    process.env.STORE_ALLOWLIST = 'mine.myshopify.com'
    try {
      await assert.rejects(uiLoaders.loadStore('other.example.com'), /not available/i)
      await assert.rejects(uiLoaders.loadStarter('other.example.com'), /not available/i)
      await assert.rejects(uiLoaders.loadOptionsCard('other.example.com', 'a-product'), /not available/i)
    } finally {
      delete process.env.STORE_ALLOWLIST
    }
  })
})
