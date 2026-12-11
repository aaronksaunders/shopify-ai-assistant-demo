// Failures during a run, and the less common message shapes.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MockLanguageModelV4 } from 'ai/test'
import { calls, events, says, scripted, startServer } from './helpers'

function recorder() {
  const lines: string[] = []
  const write = (...parts: unknown[]) => void lines.push(parts.map(String).join(' '))
  return { log: { warn: write, error: write }, text: () => lines.join('\n') }
}

/** Waits until `done` is true, for at most two seconds. */
async function until(done: () => boolean) {
  const deadline = Date.now() + 2000
  while (!done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
}

describe('failures during a run', () => {
  it('tells the app and the model a tool failed without its details, and logs them', async (t) => {
    const { log, text } = recorder()
    const model = scripted(calls('search_products', { query: 'x' }), says('Sorry'))
    const { chat } = await startServer(t, {
      log,
      model,
      sources: () => ({
        catalog: {
          kind: 'scraped',
          search: async () => {
            throw new Error('catalog is down at 10.0.0.1')
          },
          getProduct: async () => assert.fail(),
          getProducts: async () => assert.fail(),
        },
        merch: {} as never,
      }),
    })
    const list = await events(await chat())
    const result = list.find((e) => e.type === 'TOOL_CALL_RESULT')
    assert.deepEqual(JSON.parse(result.content), { error: "The server couldn't reach the store. Please try again." })
    // The model must not see the details either: it could repeat them to the shopper.
    assert.doesNotMatch(JSON.stringify(model.doStreamCalls[1]!.prompt), /10\.0\.0\.1/)
    assert.equal(list.at(-1).type, 'RUN_FINISHED')
    assert.match(text(), /catalog is down/)
  })

  it('stops the model when the shopper disconnects, and logs it', async (t) => {
    const { log, text } = recorder()
    let signal: AbortSignal | undefined
    // Starts a reply and never finishes it.
    const model = new MockLanguageModelV4({
      doStream: async ({ abortSignal }) => {
        signal = abortSignal
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'text-start', id: '0' })
            controller.enqueue({ type: 'text-delta', id: '0', delta: 'Let me' })
            abortSignal?.addEventListener('abort', () => controller.error(abortSignal.reason))
          },
        })
        return { stream: stream as never }
      },
    })
    const { url, token } = await startServer(t, { model, log })
    const leave = new AbortController()
    const res = await fetch(`${url}/api/chat`, {
      method: 'POST',
      signal: leave.signal,
      headers: { authorization: `Bearer ${await token()}` },
      body: JSON.stringify({
        threadId: 't',
        runId: 'r',
        state: {},
        tools: [],
        context: [],
        messages: [{ id: 'm', role: 'user', content: 'Hi' }],
        forwardedProps: { store: 'shop.example.com' },
      }),
    })
    await res.body!.getReader().read()
    leave.abort()
    await until(() => signal?.aborted === true && /disconnected/.test(text()))
    assert.equal(signal?.aborted, true)
    assert.match(text(), /disconnected/)
  })
})

describe('message shapes', () => {
  it('joins a message sent as text parts', async (t) => {
    const model = scripted(says('ok'))
    const { chat } = await startServer(t, { model })
    await events(
      await chat({
        messages: [
          {
            id: 'm1',
            role: 'user',
            content: [
              { type: 'text', text: 'Show me ' },
              { type: 'text', text: 'harnesses' },
            ],
          },
        ],
      }),
    )
    assert.match(JSON.stringify(model.doStreamCalls[0]!.prompt), /Show me harnesses/)
  })

  it('keeps earlier text and drops empty assistant messages', async (t) => {
    const model = scripted(says('ok'))
    const { chat } = await startServer(t, { model })
    await events(
      await chat({
        messages: [
          { id: 'm1', role: 'user', content: 'Hi' },
          { id: 'm2', role: 'assistant', content: 'Hello there' },
          { id: 'm3', role: 'assistant' },
          { id: 'm4', role: 'user', content: 'More' },
        ],
      }),
    )
    const prompt = model.doStreamCalls[0]!.prompt
    assert.deepEqual(prompt.map((m) => m.role), ['system', 'user', 'assistant', 'user'])
    assert.match(JSON.stringify(prompt), /Hello there/)
  })
})
