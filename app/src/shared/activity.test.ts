// npm run test:unit
// Checks the activity steps shown while the assistant works: running text names what it is doing
// with the tool's real input, finished text keeps the labels shoppers (and the e2e tests) know,
// and card tools get a placeholder of the right shape while their result loads.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { skeletonKind, stepText } from './activity'

describe('stepText', () => {
  it('names the search query while searching and after', () => {
    assert.equal(stepText('search_products', { query: 'knit strider' }, false), 'Searching the catalog for “knit strider”…')
    assert.equal(stepText('search_products', { query: 'knit strider' }, true), 'Searched the catalog for “knit strider”')
  })
  it('names the product for lookups, using the handle as words', () => {
    assert.equal(stepText('get_product_details', { handle: 'cushioned-dog-harness' }, false), 'Checking product details: cushioned dog harness…')
    // Done text starts with the existing label, which demo-flows test 2 looks for.
    assert.match(stepText('get_product_details', { handle: 'cushioned-dog-harness' }, true), /^Checked product details/)
  })
  it('names the policy question and keeps the existing done label', () => {
    assert.equal(stepText('ask_business', { query: 'return policy' }, false), 'Looking up store policies: “return policy”…')
    // Done text starts with the existing label, which demo-flows test 3 looks for.
    assert.match(stepText('ask_business', { query: 'return policy' }, true), /^Checked store policies/)
    assert.equal(stepText('ask_business', undefined, true), 'Checked store policies')
  })
  it('no longer has a label for the retired MCP policy tool', () => {
    assert.equal(stepText('search_shop_policies_and_faqs', { query: 'return policy' }, true), 'Done')
  })
  it('counts the products being compared and names the cart item', () => {
    const products = ['a', 'b', 'c'].map((handle, i) => ({ productId: i + 1, handle }))
    assert.equal(stepText('compare_products', { products }, false), 'Comparing 3 products…')
    assert.equal(stepText('compare_products', { products }, true), 'Compared 3 products')
    assert.equal(stepText('add_to_cart', { title: 'Harness - M' }, true), 'Added to cart: Harness - M')
  })
  it('falls back to the plain label while the input is still streaming or malformed', () => {
    assert.equal(stepText('search_products', undefined, false), 'Searching the catalog…')
    assert.equal(stepText('search_products', { query: '' }, false), 'Searching the catalog…')
    assert.equal(stepText('search_products', { query: 42 }, true), 'Searched the catalog')
    assert.equal(stepText('list_categories', {}, true), 'Checked categories')
  })
  it('shortens very long inputs so a step stays on one line', () => {
    const text = stepText('search_products', { query: 'x'.repeat(200) }, false)
    assert.ok(text.length < 80, text)
    assert.match(text, /…”…$/)
  })
  it('has a readable label for unknown tools', () => {
    assert.equal(stepText('mystery_tool', {}, false), 'Working…')
    assert.equal(stepText('mystery_tool', {}, true), 'Done')
  })
})

describe('skeletonKind', () => {
  it('gives grid placeholders to tools that return product cards', () => {
    for (const t of ['search_products', 'browse_category', 'show_variant']) assert.equal(skeletonKind(t), 'grid', t)
  })
  it('gives card placeholders to the picker, comparison and bundle', () => {
    for (const t of ['show_options', 'compare_products', 'suggest_bundle']) assert.equal(skeletonKind(t), 'card', t)
  })
  it('gives none to tools that answer in text or act on the cart', () => {
    for (const t of ['get_product_details', 'ask_business', 'list_categories', 'add_to_cart', 'mystery']) assert.equal(skeletonKind(t), null, t)
  })
})
