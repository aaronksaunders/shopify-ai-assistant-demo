// The demo flows, run end to end against a live store and the model in .env.
// Each test checks the UI, then fact-checks the answer against the store's own data.
//   npm run test:e2e
import { expect, test } from '@playwright/test'
import { STORE, ask, numericClaims, openDemo, policyText, productData, snap, unsupported } from './helpers'

const HARNESS = 'cushioned-dog-harness'

test.beforeEach(async ({ page }) => {
  await openDemo(page)
})

test('1. product search shows real product cards', async ({ page }, testInfo) => {
  const answer = await ask(page, 'Best leash for a dog that pulls?')
  await snap(page, testInfo, 'products')

  const cards = page.locator('a.product')
  await expect(cards.first()).toBeVisible()
  const hrefs = await cards.evaluateAll((els) => els.map((e) => (e as HTMLAnchorElement).href))
  expect(hrefs.length).toBeGreaterThan(0)

  // Every card links to a product that really exists on the store.
  for (const href of hrefs.slice(0, 4)) {
    expect(href).toMatch(new RegExp(`^https://${STORE.replace('.', '\\.')}/products/`))
    const res = await fetch(`${href}.js`)
    expect(res.ok, `${href} should exist`).toBe(true)
  }
  expect(answer.length, 'assistant should explain its picks').toBeGreaterThan(20)
})

test('2. sizing uses real options and invents no measurements', async ({ page }, testInfo) => {
  const answer = await ask(page, 'What size Cushioned Dog Harness for my 45 lb lab?')
  await snap(page, testInfo, 'sizing')

  await expect(page.getByText('Checked product details')).toBeVisible()
  const product = await productData(HARNESS)

  // Any size it names must be a real option (XS/S/M/L/XL).
  const sizes = new Set(product.variants.map((v) => v.title.split(' / ').at(-1)))
  const WORDS: Record<string, string> = { 'extra small': 'XS', small: 'S', medium: 'M', large: 'L', 'extra large': 'XL' }
  const named = [
    ...[...answer.matchAll(/\b(XXS|XS|S|M|L|XL|XXL)\b/g)].map((m) => m[1]),
    ...[...answer.toLowerCase().matchAll(/\b(extra small|extra large|small|medium|large)\b/g)].map((m) => WORDS[m[1]]),
  ]
  for (const s of named) expect(sizes, `size "${s}" should exist`).toContain(s)

  // Weights it states must come from the product data. 45 is the shopper's own number.
  const made_up = unsupported(numericClaims(answer, 'weight'), product.text, ['45'])
  expect(made_up, `weights not found in product data. Answer was:\n${answer}`).toEqual([])
})

test('3. return policy facts match the store policy', async ({ page }, testInfo) => {
  const answer = await ask(page, "What's your return policy?")
  await snap(page, testInfo, 'policy')

  // The step label for ask_business; seeing it proves the answer went through the tool.
  await expect(page.getByText('Checked store policies')).toBeVisible()
  const source = await policyText(
    ["What's your return policy?", 'What is your return policy?', 'How many days do I have to return an item, and are any orders final sale?'],
    'refund-policy',
  )

  const claims = numericClaims(answer, 'policy')
  expect(claims.length, 'answer should state concrete terms (days, amounts)').toBeGreaterThan(0)
  const made_up = unsupported(claims, source)
  expect(made_up, `amounts/days not found in the policy. Answer was:\n${answer}`).toEqual([])
})

test('4. add to cart uses the exact real variant', async ({ page }, testInfo) => {
  const answer = await ask(page, 'Add the Cushioned Dog Harness in Oxford, size M, to my cart')
  await snap(page, testInfo, 'cart')
  // The tool reports the cart count to the model; it must not claim more than one item.
  expect(answer).not.toMatch(/\b([2-9]|two|three) items\b/i)

  await expect(page.locator('.badge')).toHaveText('1')
  const checkout = page.getByRole('link', { name: /Check out on/ })
  await expect(checkout).toBeVisible()

  const href = await checkout.getAttribute('href')
  const match = href?.match(new RegExp(`^https://${STORE.replace('.', '\\.')}/cart/(\\d+):1$`))
  expect(match, `checkout link ${href}`).toBeTruthy()

  const product = await productData(HARNESS)
  const variant = product.variants.find((v) => String(v.id) === match![1])
  expect(variant, 'variant id should belong to the harness').toBeTruthy()
  expect(variant!.title).toBe('Oxford / M')
})

test('5. color request shows that exact color', async ({ page }, testInfo) => {
  const answer = await ask(page, 'Show me the Cushioned Dog Harness in pink')
  await snap(page, testInfo, 'color')

  // "Pink" is the store's "Bubblegum". The card must be that real variant, with its own photo.
  const card = page.locator('a.product', { has: page.locator('.p-variant') })
  await expect(card, 'a variant card should be shown').toHaveCount(1)
  await expect(card.locator('.p-variant')).toContainText('Bubblegum')

  const href = (await card.getAttribute('href')) ?? ''
  const id = href.match(/[?&]variant=(\d+)/)?.[1]
  const product = await productData(HARNESS)
  const variant = product.variants.find((v) => String(v.id) === id)
  expect(variant?.title, `card link ${href}`).toMatch(/^Bubblegum \//)
  await expect(card.locator('img')).toHaveAttribute('src', /Bubblegum/i)

  // No default-color search cards contradicting it.
  await expect(page.locator('a.product:not(:has(.p-variant))')).toHaveCount(0)
  expect(answer).toMatch(/bubblegum/i)
})

test('6. category question shows that category\'s real products', async ({ page }, testInfo) => {
  await ask(page, 'Show me the cat stuff')
  await snap(page, testInfo, 'category')

  // Shoppers say "category"; Shopify calls it a collection. The reply should open one.
  const block = page.locator('.category-result').first()
  await expect(block, 'a category should be opened').toBeVisible()
  const handle = (await block.getAttribute('data-category')) ?? ''
  expect(handle).toMatch(/cat/)

  // Every card shown must really be in that collection on the store.
  const res = await fetch(`https://${STORE}/collections/${handle}/products.json?limit=250`)
  expect(res.ok, `collection ${handle} should exist`).toBe(true)
  const inCollection = new Set(((await res.json()) as { products: Array<{ handle: string }> }).products.map((p) => p.handle))
  const cardHandles = await block
    .locator('a.product')
    .evaluateAll((els) => els.map((e) => new URL((e as HTMLAnchorElement).href).pathname.split('/').pop() ?? ''))
  expect(cardHandles.length).toBeGreaterThan(0)
  for (const h of cardHandles) expect(inCollection, `${h} should be in ${handle}`).toContain(h)
})

test('7. a rejected request shows the server\'s own message', async ({ page }, testInfo) => {
  // Corrupt the store in the outgoing request; the server should explain, not just say "HTTP 400".
  await page.route('**/api/chat', async (route) => {
    const body = route.request().postDataJSON() as { forwardedProps?: Record<string, unknown> }
    await route.continue({ postData: JSON.stringify({ ...body, forwardedProps: { ...body.forwardedProps, store: 'not a domain' } }) })
  })
  await page.getByPlaceholder(/anything/).fill('hi')
  await page.keyboard.press('Enter')
  await expect(page.locator('.msg.error')).toContainText('Not a valid store domain')
  await expect(page.locator('.msg.error')).not.toContainText('HTTP error')
  await snap(page, testInfo, 'error message')
})

test('8. variant picker: pick an option, photo and price follow, add to cart', async ({ page }, testInfo) => {
  // Don't wait for the model's closing sentence (slow on a local model): the card is the point.
  await page.getByPlaceholder(/anything/).fill('Show me the options for the Cushioned Dog Harness so I can pick a color and size')
  await page.keyboard.press('Enter')
  const card = page.locator('.options-card').first()
  await expect(card).toBeVisible()
  await snap(page, testInfo, 'picker-open')

  const photo = card.locator('.opt-img')
  const before = await photo.getAttribute('src')

  // Pick a different color (its swatch carries that color's own photo).
  const swatches = card.locator('.opt-btn.swatch:not(.on):not([disabled])')
  await expect(swatches.first()).toBeVisible()
  await swatches.first().click()
  await expect(photo).not.toHaveAttribute('src', before!)
  await snap(page, testInfo, 'picker-picked')

  // Price shown is the real price of the selected variant.
  const product = await fetch(`https://${STORE}/products/${HARNESS}.js`).then((r) => r.json() as Promise<{ variants: Array<{ id: number; options: string[]; price: number }> }>)
  const chosen = await card.locator('.opt-group legend strong').allInnerTexts()
  const real = product.variants.find((v) => v.options.join('|') === chosen.join('|'))
  expect(real, `variant ${chosen.join(' / ')} should exist`).toBeTruthy()
  const shown = Number((await card.locator('.opt-price-now').innerText()).replace(/[^0-9.]/g, ''))
  expect(shown).toBeCloseTo(real!.price / 100, 2)

  // Add to cart uses the same cart as the add_to_cart tool.
  await card.getByRole('button', { name: 'Add to cart' }).click()
  await expect(page.locator('.cart .cart-item')).toHaveCount(1)
  await expect(page.locator('.cart-btn .badge')).toHaveText('1')
  const href = await page.locator('a.checkout').getAttribute('href')
  expect(href).toContain(`/cart/${real!.id}:1`)
  await snap(page, testInfo, 'picker-added')
})
