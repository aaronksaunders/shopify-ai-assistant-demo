// npm run test:unit
// A client tool's full round trip: a real `ChatClient` asks, the real `/api/chat` route (real auth
// gate, handler, tools and `chat()`) streams an `add_to_cart` call, the client runs it and sends the
// result back, and the model answers. Offline. Replaced, for the route only: the model (a scripted
// adapter), the store config (no storefront requests), the socket address (needs the TanStack Start
// runtime) and `dotenv/config` (a test must not read .env).
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { describe, it } from 'node:test'
import type { AnyTextAdapter } from '@tanstack/ai/adapters'
import { ChatClient, clientTools, fetchServerSentEvents } from '@tanstack/ai-client'
import { addToCartDef } from '../shared/tools'

const ORIGIN = 'https://demo.example'
const CHAT_URL = `${ORIGIN}/api/chat`
const STORE = 'shop.example.com'
const ITEM = { variantId: 44713213985049, quantity: 1, title: 'Trail Harness - Medium', price: '49.0' }
const FINAL_TEXT = 'Added it to your cart'

/** The messages the model was given, one entry per turn. */
const turns: any[][] = []
/** The provider options of each turn. */
const modelOptions: unknown[] = []

/** First turn: call add_to_cart. Second turn: answer in text. */
async function* chatStream(options: { messages: any[]; modelOptions?: unknown; threadId?: string; runId?: string }) {
  turns.push(options.messages)
  modelOptions.push(options.modelOptions)
  const base = { model: 'scripted', timestamp: Date.now() }
  const ids = { threadId: options.threadId ?? 'thread', runId: options.runId ?? `run-${turns.length}` }
  yield { type: 'RUN_STARTED', ...ids, ...base }
  if (turns.length === 1) {
    const call = { toolCallId: 'call-add', toolCallName: 'add_to_cart', toolName: 'add_to_cart' }
    yield { type: 'TOOL_CALL_START', ...call, ...base }
    yield { type: 'TOOL_CALL_ARGS', toolCallId: 'call-add', delta: JSON.stringify(ITEM), ...base }
    yield { type: 'TOOL_CALL_END', ...call, input: ITEM, ...base }
    yield { type: 'RUN_FINISHED', ...ids, finishReason: 'tool_calls', ...base }
  } else if (turns.length === 2) {
    yield { type: 'TEXT_MESSAGE_START', messageId: 'answer', role: 'assistant', ...base }
    yield { type: 'TEXT_MESSAGE_CONTENT', messageId: 'answer', delta: FINAL_TEXT, ...base }
    yield { type: 'TEXT_MESSAGE_END', messageId: 'answer', ...base }
    yield { type: 'RUN_FINISHED', ...ids, finishReason: 'stop', ...base }
  } else {
    throw new Error('The model was called more often than the script allows')
  }
}

const adapter = { kind: 'text', name: 'scripted', model: 'scripted', '~types': {}, chatStream } as unknown as AnyTextAdapter
Object.assign(globalThis, { scriptedAdapter: adapter })

const STUBS: Record<string, string> = {
  'dotenv/config': '',
  '@tanstack/react-start/server': "export const getRequestIP = () => '203.0.113.1'",
  '../../server/model':
    'export const getAdapter = () => globalThis.scriptedAdapter; export const checkProviderReady = async () => undefined; export const getModelOptions = () => ({ max_tokens: 2000 })',
  '../../server/store': 'export const getStoreConfig = async (domain) => ({ domain, name: "Shop", suggestions: [] })',
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const stub = context.parentURL?.endsWith('/routes/api/chat.ts') ? STUBS[specifier] : undefined
    if (stub === undefined) return nextResolve(specifier, context)
    return { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true }
  },
})

Object.assign(process.env, { SESSION_SECRET: 'test-secret-that-is-at-least-32-bytes-long', PUBLIC_ORIGIN: ORIGIN })

describe('/api/chat: client tool round trip', () => {
  it('runs add_to_cart in the client and answers on the follow-up turn', async () => {
    const { Route } = await import('../routes/api/chat')
    const { getAuth } = await import('./auth')
    const post = (Route.options as any).server.handlers.POST as (ctx: { request: Request }) => Promise<Response>

    const session = await getAuth().session(
      new Request(`${ORIGIN}/api/session`, { method: 'POST', headers: { origin: ORIGIN } }),
      { clientIp: '203.0.113.1' },
    )
    const { token } = (await session.json()) as { token: string }

    /** The body of every chat request. */
    const bodies: any[] = []
    const fetchClient = (async (input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)))
      const headers = new Headers(init?.headers)
      headers.set('origin', ORIGIN)
      headers.set('authorization', `Bearer ${token}`)
      return post({ request: new Request(String(input), { ...init, headers }) })
    }) as typeof fetch

    const added: unknown[] = []
    const errors: string[] = []
    const client = new ChatClient({
      connection: fetchServerSentEvents(CHAT_URL, { fetchClient }),
      threadId: 'thread-loop',
      tools: clientTools(
        addToCartDef.client((item) => {
          added.push(item)
          return { added: true, cartItemCount: 1 }
        }),
      ),
      forwardedProps: { store: STORE },
      onError: (error) => void errors.push(error.message),
    })

    const answer = () =>
      client
        .getMessages()
        .filter((m) => m.role === 'assistant')
        .flatMap((m) => m.parts)
        .map((p) => (p.type === 'text' ? p.content : ''))
        .join('')

    await client.sendMessage('Add the medium one')
    const deadline = Date.now() + 3000
    while (answer() !== FINAL_TEXT && errors.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }

    assert.deepEqual(errors, [])
    assert.equal(answer(), FINAL_TEXT)
    assert.deepEqual(added, [ITEM])
    assert.equal(bodies.length, 2)
    assert.equal(turns.length, 2)
    const result = turns[1].find((m) => m.role === 'tool' && m.toolCallId === 'call-add')
    assert.deepEqual(JSON.parse(result.content), { added: true, cartItemCount: 1 })
    assert.deepEqual(modelOptions, [{ max_tokens: 2000 }, { max_tokens: 2000 }], 'every model call is capped')
  })

  it('refuses a store that is not on STORE_ALLOWLIST without calling the model', async () => {
    const { Route } = await import('../routes/api/chat')
    const { getAuth } = await import('./auth')
    const post = (Route.options as any).server.handlers.POST as (ctx: { request: Request }) => Promise<Response>
    const session = await getAuth().session(
      new Request(`${ORIGIN}/api/session`, { method: 'POST', headers: { origin: ORIGIN } }),
      { clientIp: '203.0.113.2' },
    )
    const { token } = (await session.json()) as { token: string }
    const before = turns.length
    process.env.STORE_ALLOWLIST = 'only.example.com'
    try {
      const res = await post({
        request: new Request(CHAT_URL, {
          method: 'POST',
          headers: { origin: ORIGIN, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            threadId: 't',
            runId: 'r',
            state: {},
            tools: [],
            context: [],
            messages: [{ id: 'm', role: 'user', content: 'hi' }],
            forwardedProps: { store: STORE },
          }),
        }),
      })
      assert.match(await res.text(), /not available/i)
      assert.equal(turns.length, before)
    } finally {
      delete process.env.STORE_ALLOWLIST
    }
  })
})
