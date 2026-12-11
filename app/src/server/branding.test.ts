// npm run test:unit
// Checks that a store's own branding (logo and colour) is read from its homepage HTML, that
// unusable colours are skipped, and that text on the brand colour stays readable.
// Inline, made-up homepage fixtures, no network.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { contrastText, parseBranding, parseColor } from './branding'

// Made-up homepage: theme-color meta and a header logo whose alt is the store name.
const linenloft = `<html><head><meta name='theme-color' content='#283455'>
<link rel='icon' type='image/png' href='//www.linenloft.example.com/cdn/shop/files/favicon.png?crop=center&height=16&v=1&width=16' sizes='16x16'>
</head><body><header><img src="//www.linenloft.example.com/cdn/shop/files/Wordmark_Blue.svg?v=1770997710&amp;width=100" alt="Linen Loft" width="100"></header>
<main><img src="//www.linenloft.example.com/cdn/shop/files/logo--press.png?v=1&amp;width=250" alt="Press Images"></main></body></html>`

// Made-up homepage: empty theme-color, Dawn button colours (white is most common, red is the brand).
const nightowl = `<meta name='theme-color' content=''>
<style>:root{--color-button: 255,255,255;--color-button-text: 0,0,0;}
.color-scheme-1{--color-button: 255,255,255;} .color-scheme-2{--color-button: 255,255,255;}
.color-scheme-3{--color-button: 225,40,39;} .color-scheme-4{--color-button: 225,40,39;}
.color-scheme-5{--color-button: 18,18,18;}</style>
<img src="//www.nightowl.example.com/cdn/shop/files/nightowl-logo.png?v=1624458280&amp;width=600" alt="Night Owl Coffee">`

// Made-up homepage: no theme-color, a modern rgb() primary colour, logo marked by class.
const leafledge = `<style>:root{--color-primary: rgb(0 171 132 / 1.0);--color-primary-hover: rgb(0 123 95 / 1.0);}</style>
<img src="//www.leafledge.example.com/cdn/shop/files/leaf_logo_new.png?height=65&amp;v=1787864481" alt="" class="header-logo__image">`

// Made-up homepage: a promo image whose alt mentions "logo" comes before the real logo.
const boomdrum = `<img src="//www.boomdrum.example.com/cdn/shop/files/candybar_black.png?v=1&amp;width=800" alt="Boomdrum Soundlab logo with colorful design">
<img src="//www.boomdrum.example.com/cdn/shop/files/bdlogosvg.svg?v=1710432982" alt="Boomdrum">`

// Made-up homepage: an inline SVG logo (no <img>), a too-light theme colour, and a favicon.
const featherstep = `<meta name='theme-color' content='#ece9e2'>
<link rel='shortcut icon' href='//www.featherstep.example.com/cdn/shop/files/favicon.png?v=1719584207' type='image/png'>
<header><a class="logo"><svg viewBox="0 0 10 10"></svg></a></header>`

describe('parseColor', () => {
  it('reads hex, comma triplets, space triplets and rgb() forms', () => {
    assert.equal(parseColor('#283455'), '#283455')
    assert.equal(parseColor('#FFF'), '#ffffff')
    assert.equal(parseColor('225,40,39'), '#e12827')
    assert.equal(parseColor(' 0, 0, 0 '), '#000000')
    assert.equal(parseColor('0 171 132'), '#00ab84')
    assert.equal(parseColor('rgb(0 171 132 / 1.0)'), '#00ab84')
    assert.equal(parseColor('rgba(12, 34, 56, 0.5)'), '#0c2238')
  })
  it('returns null for empty, named or out-of-range values', () => {
    for (const v of ['', 'red', 'var(--x)', '300,0,0', '#12345']) assert.equal(parseColor(v), null, v)
  })
})

describe('contrastText', () => {
  it('picks white text on dark brands and dark text on light brands', () => {
    assert.equal(contrastText('#283455'), '#ffffff')
    assert.equal(contrastText('#e12827'), '#ffffff')
    assert.equal(contrastText('#f4d03f'), '#111111') // yellow: white would be unreadable
    assert.equal(contrastText('#00ab84'), '#111111')
  })
})

describe('parseBranding', () => {
  it('uses theme-color and the logo whose alt is the store name, skipping press logos', () => {
    const b = parseBranding(linenloft, 'www.linenloft.example.com', 'Linen Loft')
    assert.equal(b.brandColor, '#283455')
    assert.match(b.logoUrl ?? '', /^https:\/\/www\.linenloft\.example\.com\/cdn\/shop\/files\/Wordmark_Blue\.svg\?v=1770997710&width=/)
  })
  it('picks the chromatic button colour over more common white and black', () => {
    const b = parseBranding(nightowl, 'www.nightowl.example.com', 'Night Owl Coffee')
    assert.equal(b.brandColor, '#e12827')
    assert.match(b.logoUrl ?? '', /^https:\/\/www\.nightowl\.example\.com\/cdn\/shop\/files\/nightowl-logo\.png/)
  })
  it('reads rgb() primary colours and logos marked by class', () => {
    const b = parseBranding(leafledge, 'www.leafledge.example.com', 'Leaf Ledge')
    assert.equal(b.brandColor, '#00ab84')
    assert.match(b.logoUrl ?? '', /^https:\/\/www\.leafledge\.example\.com\/cdn\/shop\/files\/leaf_logo_new\.png/)
  })
  it('does not take an image just because its alt text mentions "logo"', () => {
    const b = parseBranding(boomdrum, 'www.boomdrum.example.com', 'Boomdrum')
    assert.match(b.logoUrl ?? '', /bdlogosvg\.svg/)
  })
  it('rejects a near-white theme colour and falls back to the favicon when there is no logo image', () => {
    const b = parseBranding(featherstep, 'www.featherstep.example.com', 'Featherstep')
    assert.equal(b.brandColor, undefined)
    assert.match(b.logoUrl ?? '', /^https:\/\/www\.featherstep\.example\.com\/cdn\/shop\/files\/favicon\.png/)
    assert.equal(b.logoIsIcon, true) // a square icon, so the header still shows the store name
    assert.equal(parseBranding(linenloft, 'www.linenloft.example.com', 'Linen Loft').logoIsIcon, undefined)
  })
  it('asks for a bigger favicon than the 16-32px one the theme links', () => {
    const b = parseBranding(`<link rel="icon" href="//shop.example.com/f.png?crop=center&height=32&v=1&width=32">`, 'shop.example.com', 'X')
    assert.equal(b.logoUrl, 'https://shop.example.com/f.png?crop=center&height=96&v=1&width=96')
  })
  it('resolves root-relative logo paths against the store and ignores non-https sources', () => {
    assert.equal(parseBranding(`<img src="/cdn/logo.png" class="logo">`, 'shop.example.com', 'X').logoUrl, 'https://shop.example.com/cdn/logo.png')
    assert.equal(parseBranding(`<img src="http://evil.example/logo.png" class="logo">`, 'shop.example.com', 'X').logoUrl, undefined)
    assert.equal(parseBranding(`<img src="data:image/png;base64,AAAA" class="logo">`, 'shop.example.com', 'X').logoUrl, undefined)
  })
  it('returns nothing for a page with no branding signals', () => {
    assert.deepEqual(parseBranding('<html><body>hi</body></html>', 'shop.example.com', 'X'), {})
  })
})
