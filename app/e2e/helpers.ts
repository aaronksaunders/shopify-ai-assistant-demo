import { expect, type Page, type TestInfo } from '@playwright/test'

/** Store domain under test; override with `E2E_STORE`. */
export const STORE = process.env.E2E_STORE ?? 'your-store.myshopify.com'

/** Open a fresh demo chat for the store. */
export async function openDemo(page: Page) {
  await page.goto(`/?store=${STORE}`)
  // Wait for React to take over the server-rendered page, or typed input is lost.
  await expect(page.locator('.shell[data-ready="true"]')).toBeVisible({ timeout: 30_000 })
  await expect(page.getByPlaceholder(/anything/)).toBeEnabled()
}

/**
 * Send a message and wait for the assistant to finish (the Send button comes back).
 * Returns the text of every assistant bubble added for this turn.
 */
export async function ask(page: Page, text: string): Promise<string> {
  const before = await page.locator('.msg.assistant:not(.typing)').count()
  await page.getByPlaceholder(/anything/).fill(text)
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible()
  await expect(page.locator('.msg.error')).toHaveCount(0)
  const bubbles = await page.locator('.msg.assistant:not(.typing)').allInnerTexts()
  return bubbles.slice(before).join('\n')
}

/** Attaches a screenshot of the current page to the test report. */
export async function snap(page: Page, testInfo: TestInfo, name: string) {
  await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' })
}

// ---- Ground truth from the store itself ----

/**
 * Fetches a product's public `.js` data as ground truth.
 * @returns The product plus `text`, its description and variant titles as plain text.
 * @throws Error if the product request fails.
 */
export async function productData(handle: string) {
  const res = await fetch(`https://${STORE}/products/${handle}.js`)
  if (!res.ok) throw new Error(`product ${handle}: ${res.status}`)
  const p = (await res.json()) as {
    description: string
    variants: Array<{ id: number; title: string; available: boolean; price: number; compare_at_price: number | null }>
  }
  const text = `${p.description} ${p.variants.map((v) => v.title).join(' ')}`.replace(/<[^>]+>/g, ' ')
  return { ...p, text }
}

/** Agent profile sent with ground-truth UCP calls; override with `E2E_UCP_PROFILE`. */
const UCP_PROFILE =
  process.env.E2E_UCP_PROFILE ?? 'https://shopify.dev/ucp/agent-profiles/examples/2026-08-25/valid-with-capabilities.json'

/**
 * Asks the store's UCP `ask_business` tool one question directly (not through the app's client,
 * so it stays an independent oracle).
 * @returns The plain answer text.
 * @throws Error if the call fails or returns no answer.
 */
async function askStore(query: string): Promise<string> {
  const res = await fetch(`https://${STORE}/api/ucp/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'ask_business', arguments: { meta: { 'ucp-agent': { profile: UCP_PROFILE } }, ask: { query } } },
    }),
  })
  if (!res.ok) throw new Error(`ask_business on ${STORE}: HTTP ${res.status}`)
  const body = (await res.json()) as {
    error?: { message?: string }
    result?: { structuredContent?: { ucp?: { status?: string }; answer?: { plain?: string } }; content?: Array<{ text?: string }> }
  }
  if (body.error) throw new Error(`ask_business on ${STORE}: ${body.error.message}`)
  const payload = body.result?.structuredContent ?? JSON.parse(body.result?.content?.[0]?.text ?? '{}')
  const answer = payload?.answer?.plain
  if (payload?.ucp?.status !== 'success' || typeof answer !== 'string' || !answer.trim()) {
    throw new Error(`ask_business on ${STORE}: no answer (${JSON.stringify(payload).slice(0, 200)})`)
  }
  return answer
}

/**
 * The store's own published policy (e.g. "refund-policy"), as plain text, or '' if it has none.
 * This is what the merchant wrote, so numbers in it are true by definition.
 */
async function writtenPolicy(handle: string): Promise<string> {
  const res = await fetch(`https://${STORE}/policies/${handle}.json`)
  if (!res.ok) return ''
  const body = (await res.json()) as { policy?: { body?: string } }
  return (body.policy?.body ?? '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ')
}

/**
 * Ground truth for policy answers: the store's written policy plus `ask_business` answers to
 * several phrasings of the question, joined into one searchable string. `ask_business`
 * generates its text, so one call can leave out a term another includes; the union covers that
 * without admitting numbers that neither the merchant's text nor the store's own tool ever states.
 * @param queries Phrasings of the same question; each is asked once, in parallel.
 * @param policyHandle The written policy to include, e.g. "refund-policy".
 * @throws Error if every `ask_business` call fails (the store's tool is down, so there is no oracle).
 */
export async function policyText(queries: string[], policyHandle?: string) {
  const [written, ...answers] = await Promise.allSettled([
    policyHandle ? writtenPolicy(policyHandle) : Promise.resolve(''),
    ...queries.map(askStore),
  ])
  const ok = answers.filter((a): a is PromiseFulfilledResult<string> => a.status === 'fulfilled').map((a) => a.value)
  if (ok.length === 0) {
    const reasons = answers.map((a) => (a.status === 'rejected' ? String(a.reason) : '')).join('; ')
    throw new Error(`no ask_business answer for policy ground truth: ${reasons}`)
  }
  return [written.status === 'fulfilled' ? written.value : '', ...ok].join('\n').replace(/\s+/g, ' ')
}

/**
 * Pull checkable numeric claims out of an answer, e.g. "20–50 lbs", "$400", "30 days".
 * Returns every number in those claims; the caller checks each one exists in the source data.
 */
export function numericClaims(answer: string, kind: 'weight' | 'policy'): string[] {
  const patterns =
    kind === 'weight'
      ? [/(\d+)\s*(?:[–-]\s*(\d+))?\s*\+?\s*(?:lb|lbs|pounds|kg)\b/gi]
      : [/\$\s?(\d[\d,]*)/g, /(\d+)\s*(?:-|\s)?(?:day|days|business days)\b/gi]
  const out = new Set<string>()
  for (const re of patterns) {
    for (const m of answer.matchAll(re)) {
      for (const n of m.slice(1)) if (n) out.add(n.replace(/,/g, ''))
    }
  }
  return [...out]
}

/** Numbers the answer states that never appear in the source text. */
export function unsupported(claims: string[], source: string, ignore: string[] = []) {
  return claims.filter((n) => !ignore.includes(n) && !new RegExp(`(^|\\D)${n}(\\D|$)`).test(source))
}
