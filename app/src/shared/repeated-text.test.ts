// npm run test:unit
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { bulletName, stripRepeatedProducts } from './repeated-text'

const SHOWN = ['Dark Roast Single-Serve Pods', 'Power Surge Single-Serve Pods', 'Valhalla Java Odinforce Blend', 'Pumpkin Chai Coffee']

describe('bulletName', () => {
  it('takes the product name before the description', () => {
    assert.equal(bulletName('- **Dark Roast** - Bold, smooth'), 'Dark Roast')
    assert.equal(bulletName('1. [Pumpkin Chai Coffee](https://x.com/p): seasonal'), 'Pumpkin Chai Coffee')
    assert.equal(bulletName('• Valhalla Java Odinforce – volcanic'), 'Valhalla Java Odinforce')
  })
})

describe('stripRepeatedProducts', () => {
  it('drops a list that only repeats the cards and turns the lead-in into a sentence', () => {
    // The reply from the Night Owl Coffee screenshot.
    const text = [
      'Here are some of our top-selling coffees:',
      '- **Dark Roast** - Bold, smooth, and certified organic.',
      '- **Power Surge** - A high-octane blend.',
      '- **Valhalla Java Odinforce** - A bold, volcanic-inspired blend.',
    ].join('\n')
    assert.equal(stripRepeatedProducts(text, SHOWN), 'Here are some of our top-selling coffees.')
  })
  it('keeps bullets about products that are not shown, and the text around them', () => {
    const text = 'Top picks:\n- **Dark Roast** - bold\n- **White Chocolate Pistachio** - sweet\n\nWant a grinder too?'
    assert.equal(stripRepeatedProducts(text, SHOWN), 'Top picks:\n- **White Chocolate Pistachio** - sweet\n\nWant a grinder too?')
  })
  it('leaves non-product bullets and plain text alone', () => {
    const text = 'Our policy:\n- Returns within 30 days\n- Free shipping over $50'
    assert.equal(stripRepeatedProducts(text, SHOWN), text)
    assert.equal(stripRepeatedProducts('Dark Roast is our favourite.', SHOWN), 'Dark Roast is our favourite.')
  })
  it('does nothing when no cards are shown', () => {
    const text = '- **Dark Roast** - bold'
    assert.equal(stripRepeatedProducts(text, []), text)
  })
  it('drops per-product sections under a product-name heading (a text comparison under the table)', () => {
    const shown = ['Cushioned Dog Harness', 'Step-In Dog Harness']
    const text = [
      "Here's a quick comparison:",
      '**Cushioned Dog Harness**',
      '- **Price**: $36 (was $48)',
      '- **Best for**: All-day comfort',
      '**Step-In Dog Harness**',
      '- **Price**: $26.25 (was $35)',
      '',
      'Both are in stock. The Step-In is our budget pick!',
    ].join('\n')
    assert.equal(stripRepeatedProducts(text, shown), "Here's a quick comparison.\n\nBoth are in stock. The Step-In is our budget pick!")
  })
  it('matches names that skip a word of the title', () => {
    const shown = ['Hands-Free Rope Dog Leash', 'Waterproof Dog Leash']
    const text = 'Great pairings:\n- **Hands-Free Rope Leash** (36.00) - ideal for walks\n- **Waterproof Leash** - durable'
    assert.equal(stripRepeatedProducts(text, shown), 'Great pairings.')
  })
  it('keeps sentences that mention a product, and headings that are not products', () => {
    const shown = ['Cushioned Dog Harness']
    const text = 'Sizing tips:\n- Measure the chest\nThe Cushioned Dog Harness runs true to size.'
    assert.equal(stripRepeatedProducts(text, shown), text)
  })
  it('drops lines that lead with an image or link to a shown product, and the "...and more" after them', () => {
    const shown = ['Cushioned Dog Harness', 'Step-In Dog Harness']
    const text = [
      'Here are some of our top dog harnesses:',
      '![Cushioned Dog Harness](https://cdn.shopify.com/a.jpg) **Cushioned Dog Harness** - $36.00 (was $48.00)',
      '[Step-In Dog Harness](https://pawpine.example.com/products/step-in) **Step-In Dog Harness** - $26.25',
      '...and more!',
      '',
      'Want help picking a size?',
    ].join('\n')
    assert.equal(stripRepeatedProducts(text, shown), 'Here are some of our top dog harnesses.\n\nWant help picking a size?')
  })
  it('ignores very short names that would match too much', () => {
    const text = '- **Pod** - single serve'
    assert.equal(stripRepeatedProducts(text, SHOWN), text)
  })
})
