// Side-by-side product comparison, end to end against a live store and the model in .env.
//   E2E_PORT=5175 npx playwright test -g "comparison"
import { expect, test } from '@playwright/test'
import { STORE, ask, openDemo, productData, snap } from './helpers'

test('comparison: two best-selling harnesses side by side with real prices and links', async ({ page }, testInfo) => {
  await openDemo(page)
  await ask(page, 'Compare the two best-selling harnesses side by side in a comparison table')
  const table = page.locator('.compare').first()
  await expect(table, 'a comparison table should be shown').toBeVisible()
  await snap(page, testInfo, 'comparison')

  const columns = table.locator('thead th[data-handle]')
  expect(await columns.count()).toBeGreaterThanOrEqual(2)
  await expect(table.locator('tbody th', { hasText: 'Availability' })).toBeVisible()

  for (const col of await columns.all()) {
    const handle = (await col.getAttribute('data-handle')) ?? ''
    // Every column links to a real product on the store.
    const href = (await col.locator('a.c-product').getAttribute('href')) ?? ''
    expect(href).toBe(`https://${STORE}/products/${handle}`)
    const product = await productData(handle) // throws if the product doesn't exist

    // The price shown is the store's lowest variant price; compare-at only if it's really on sale.
    const cheapest = product.variants.reduce((a, v) => (v.price < a.price ? v : a))
    expect(await col.locator('.p-price').getAttribute('data-price')).toBe((cheapest.price / 100).toFixed(2))
    const onSale = cheapest.compare_at_price && cheapest.compare_at_price > cheapest.price
    await expect(col.locator('.p-price s')).toHaveCount(onSale ? 1 : 0)
  }
})
