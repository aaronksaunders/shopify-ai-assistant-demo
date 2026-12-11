// The auth gate in the running app. No model and no Shopify calls: every chat request here is
// refused at the gate, and the page is opened without a store.
// E2E_PORT=5199 ALLOWED_ORIGINS=http://localhost:5199 npx playwright test auth
import { expect, test } from '@playwright/test'

const CHAT = { threadId: 't', runId: 'r', state: {}, messages: [], tools: [], context: [], forwardedProps: {} }

test('chat without a token is refused with 401', async ({ request }) => {
  const res = await request.post('/api/chat', { data: CHAT })
  expect(res.status()).toBe(401)
})

test('chat with a made-up token is refused with 401', async ({ request }) => {
  const res = await request.post('/api/chat', { data: CHAT, headers: { Authorization: 'Bearer x.y' } })
  expect(res.status()).toBe(401)
})

test('chat and session refuse a foreign origin with 403', async ({ request }) => {
  const headers = { Origin: 'https://evil.example' }
  expect((await request.post('/api/chat', { data: CHAT, headers })).status()).toBe(403)
  expect((await request.post('/api/session', { headers })).status()).toBe(403)
})

test('the page origin gets a session token', async ({ page }) => {
  await page.goto('/')
  // From inside the page, so the browser sets Origin itself.
  const result = await page.evaluate(async () => {
    const res = await fetch('/api/session', { method: 'POST' })
    return { status: res.status, cacheControl: res.headers.get('cache-control'), body: res.ok ? await res.json() : null }
  })
  expect(result.status).toBe(200)
  expect(result.cacheControl).toBe('no-store')
  expect(result.body.token).toMatch(/^[\w-]+\.[\w-]+$/)
})
