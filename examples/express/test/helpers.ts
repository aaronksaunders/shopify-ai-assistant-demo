// A server on a free local port with a scripted model and an in-memory catalog.
import type { AddressInfo } from 'node:net'
import type { TestContext } from 'node:test'
import { simulateReadableStream } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import type { CatalogProduct } from '../../../app/src/server/catalog'
import type { StoreConfig } from '../../../app/src/server/store'
import type { ProductSummary } from '../../../app/src/shared/tools'
import { createApp, type AppDeps } from '../src/app'

export const ORIGIN = 'capacitor://localhost'
export const STORE = 'shop.example.com'

export const SUMMARY: ProductSummary = {
  productId: 101,
  title: 'Trail Harness',
  handle: 'trail-harness',
  price: '49.0',
  compareAtPrice: null,
  available: true,
  image: null,
  url: `https://${STORE}/products/trail-harness`,
  productType: 'Harness',
  tags: [],
  snippet: 'A harness.',
}

const PRODUCT: CatalogProduct = {
  productId: 101,
  title: 'Trail Harness',
  handle: 'trail-harness',
  url: SUMMARY.url,
  description: 'A harness.',
  productType: 'Harness',
  tags: [],
  image: null,
  options: [{ name: 'Size', values: [{ value: 'M', available: true }] }],
  variants: [
    {
      id: 555,
      title: 'M',
      options: ['M'],
      price: '49.0',
      compareAtPrice: null,
      available: true,
      image: null,
      quantityAvailable: null,
    },
  ],
  variantsComplete: true,
  priceMin: '49.0',
  priceMax: '49.0',
  compareAtPrice: null,
}

/** Everything the catalog was asked, in order. */
export const searches: Array<{ query: string; limit: number }> = []

const sources: AppDeps['sources'] = () => ({
  catalog: {
    kind: 'scraped',
    search: async (query, limit) => {
      searches.push({ query, limit })
      return [SUMMARY]
    },
    getProduct: async () => PRODUCT,
    getProducts: async () => ({ products: [PRODUCT], missing: [] }),
  },
  merch: {} as never,
})

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
}
const finish = (unified: 'stop' | 'tool-calls' | 'length') => ({ type: 'finish', finishReason: { unified, raw: unified }, usage })

/** A model turn that answers in text. */
export const says = (...deltas: string[]) => [
  { type: 'text-start', id: '0' },
  ...deltas.map((delta) => ({ type: 'text-delta', id: '0', delta })),
  { type: 'text-end', id: '0' },
  finish('stop'),
]

/** A model turn that calls one tool, with the arguments streamed in two pieces. */
export const calls = (toolName: string, input: unknown, id = 'call-1') => {
  const json = JSON.stringify(input)
  return [
    { type: 'tool-input-start', id, toolName },
    { type: 'tool-input-delta', id, delta: json.slice(0, 5) },
    { type: 'tool-input-delta', id, delta: json.slice(5) },
    { type: 'tool-input-end', id },
    { type: 'tool-call', toolCallId: id, toolName, input: json },
    finish('tool-calls'),
  ]
}

/** A model turn that runs out of output tokens in the middle of a tool call. */
export const cutOff = (toolName: string) => [
  { type: 'tool-input-start', id: 'call-1', toolName },
  { type: 'tool-input-delta', id: 'call-1', delta: '{"vari' },
  finish('length'),
]

/** A model that plays `turns` in order. */
export function scripted(...turns: unknown[][]) {
  let next = 0
  return new MockLanguageModelV4({
    doStream: async () => {
      const chunks = turns[next++]
      if (!chunks) throw new Error('The model was called more often than the script allows')
      return { stream: simulateReadableStream({ chunks, initialDelayInMs: null, chunkDelayInMs: null }) as never }
    },
  })
}

export async function startServer(t: TestContext, deps: Partial<AppDeps> = {}) {
  const app = createApp({
    model: scripted(says('Hello')),
    loadStore: async (domain) => ({ domain, name: 'Shop', assistantName: 'Sam', currency: 'USD' }) as StoreConfig,
    sources,
    log: { warn: () => {}, error: () => {} },
    ...deps,
    env: { SESSION_SECRET: 'test-secret-that-is-at-least-32-bytes-long', ...deps.env },
  })
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  const session = () => fetch(`${url}/api/session`, { method: 'POST', headers: { origin: ORIGIN } })
  const token = async () => ((await (await session()).json()) as { token: string }).token

  /** Posts a chat request with a fresh token. `body` overrides parts of the request. */
  const chat = async (body: Record<string, unknown> = {}) =>
    fetch(`${url}/api/chat`, {
      method: 'POST',
      headers: { origin: ORIGIN, authorization: `Bearer ${await token()}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        threadId: 't1',
        runId: 'r1',
        state: {},
        tools: [],
        context: [],
        messages: [{ id: 'm1', role: 'user', content: 'Hi' }],
        forwardedProps: { store: STORE },
        ...body,
      }),
    })

  return { url, session, token, chat }
}

/** The events of a server-sent-events response. */
export async function events(response: Response): Promise<any[]> {
  const text = await response.text()
  return text
    .split('\n\n')
    .filter((block) => block.startsWith('data: ') && block !== 'data: [DONE]')
    .map((block) => JSON.parse(block.slice('data: '.length)))
}
