// "Complete the order" bundle, end to end on pawpine.example.com.
//   E2E_PORT=5176 npx playwright test -g "complete the order"
import { expect, test } from '@playwright/test'
import { STORE, openDemo, snap } from './helpers'

test('complete the order: bundle card totals, add all, cart and checkout link', async ({ page }, testInfo) => {
  test.setTimeout(300_000) // the shared local model can take minutes
  await openDemo(page)
  await page.getByPlaceholder(/anything/).fill('What goes with the Cushioned Dog Harness?')
  await page.keyboard.press('Enter')

  const card = page.getByRole('region', { name: 'Complete the order' })
  await expect(card).toBeVisible()
  const boxes = card.getByRole('checkbox')
  const count = await boxes.count()
  expect(count, 'main item plus 2-4 related items').toBeGreaterThanOrEqual(3)
  expect(count).toBeLessThanOrEqual(5)
  for (let i = 0; i < count; i++) await expect(boxes.nth(i)).toBeChecked()
  await snap(page, testInfo, 'bundle')

  const readTotal = async () =>
    Number((await card.getByTestId('bundle-total').innerText()).replace(/[^0-9.]/g, ''))
  const before = await readTotal()
  expect(before).toBeGreaterThan(0)

  // Untick the last item: the total drops by its price and it stays out of the cart.
  const last = boxes.nth(count - 1)
  const droppedId = Number(await last.getAttribute('data-variant-id'))
  const priceText = await card.locator('li').nth(count - 1).locator('.b-price').innerText()
  const droppedPrice = Number(priceText.match(/\d[\d,]*\.\d{2}/)?.[0].replace(/,/g, ''))
  await last.uncheck()
  await expect.poll(readTotal).toBeCloseTo(before - droppedPrice, 2)

  const wantedIds = (
    await boxes.evaluateAll((els) => els.filter((e) => (e as HTMLInputElement).checked).map((e) => Number((e as HTMLElement).dataset.variantId)))
  ).sort()
  expect(wantedIds).not.toContain(droppedId)

  await card.getByRole('button', { name: 'Add all to cart' }).click()
  await expect(page.locator('.badge')).toHaveText(String(wantedIds.length))
  await snap(page, testInfo, 'bundle-added')

  const href = await page.getByRole('link', { name: /Check out on/ }).getAttribute('href')
  expect(href).toContain(`https://${STORE}/cart/`)
  const inLink = (href ?? '').split('/cart/')[1].split(',').map((p) => Number(p.split(':')[0])).sort()
  expect(inLink).toEqual(wantedIds)
})
