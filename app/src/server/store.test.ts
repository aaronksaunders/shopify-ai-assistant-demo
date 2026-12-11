// npm run test:unit
// Checks how a store's config is assembled: defaults, then the store's own branding, then the
// store file, with readable text on the final brand colour. No network.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { DEFAULTS } from './store-overrides'
import { mergeConfig } from './store'
import type { StoreInfo } from './shopify'

const info: StoreInfo = { domain: 'www.linenloft.example.com', name: 'Linen Loft', description: '', currency: 'USD', isShopify: true }

describe('mergeConfig', () => {
  it('uses the store branding over the defaults', () => {
    const c = mergeConfig(info, { brandColor: '#283455', logoUrl: 'https://www.linenloft.example.com/logo.svg' }, {})
    assert.equal(c.brandColor, '#283455')
    assert.equal(c.logoUrl, 'https://www.linenloft.example.com/logo.svg')
    assert.equal(c.brandText, '#ffffff')
  })
  it('lets the store file override the store branding', () => {
    const c = mergeConfig(info, { brandColor: '#283455', logoUrl: 'https://a.example/logo.svg' }, { brandColor: '#f4d03f', logoUrl: 'https://b.example/l.png' })
    assert.equal(c.brandColor, '#f4d03f')
    assert.equal(c.logoUrl, 'https://b.example/l.png')
    assert.equal(c.brandText, '#111111') // dark text on yellow
  })
  it('treats a store-file logo as a full logo even when the store only had a favicon', () => {
    assert.equal(mergeConfig(info, { logoUrl: 'https://a.example/f.png', logoIsIcon: true }, {}).logoIsIcon, true)
    assert.equal(mergeConfig(info, { logoUrl: 'https://a.example/f.png', logoIsIcon: true }, { logoUrl: 'https://b.example/l.png' }).logoIsIcon, false)
  })
  it('falls back to the defaults when the store has no branding', () => {
    const c = mergeConfig(info, {}, {})
    assert.equal(c.brandColor, DEFAULTS.brandColor)
    assert.equal(c.logoUrl, undefined)
  })
  it('greets with the store name unless the store file has a greeting', () => {
    assert.match(mergeConfig(info, {}, {}).greeting, /Linen Loft/)
    assert.equal(mergeConfig(info, {}, { greeting: 'Hey!' }).greeting, 'Hey!')
  })
  it('marks suggestions as replaceable from the catalog only when the store file has none', () => {
    assert.equal(mergeConfig(info, {}, {}).autoSuggestions, true)
    const c = mergeConfig(info, {}, { suggestions: ['A'] })
    assert.equal(c.autoSuggestions, false)
    assert.deepEqual(c.suggestions, ['A'])
  })
  it('has default chips that fit any store, not one niche', () => {
    for (const s of DEFAULTS.suggestions) assert.doesNotMatch(s, /dog|cat|puppy|harness|chew|pet/i, s)
    assert.doesNotMatch(DEFAULTS.greeting, /dog|cat|pet/i)
  })
})
