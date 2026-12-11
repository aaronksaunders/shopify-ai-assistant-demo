import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { calls, cutOff, events, ORIGIN, says, scripted, searches, startServer, STORE, SUMMARY } from './helpers'

const ITEM = { variantId: 555, quantity: 1, title: 'Trail Harness - M', price: '49.0' }
const types = (list: any[]) => list.map((e) => e.type)
const offered = (model: ReturnType<typeof scripted>) => model.doStreamCalls[0]!.tools!.map((tool) => tool.name).sort()

describe('POST /api/chat', () => {
  it('streams a text reply as AG-UI events', async (t) => {
    const { chat } = await startServer(t, { model: scripted(says('Hel', 'lo')) })
    const res = await chat()
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/)
    assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN)
    const list = await events(res)
    assert.deepEqual(types(list), [
      'RUN_STARTED',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_END',
      'RUN_FINISHED',
    ])
    assert.deepEqual([list[0].threadId, list[0].runId], ['t1', 'r1'])
    assert.equal(list[1].role, 'assistant')
    assert.equal(list[2].delta + list[3].delta, 'Hello')
    assert.equal(new Set(list.slice(1, 5).map((e) => e.messageId)).size, 1)
  })

  it('hands add_to_cart to the app: no result, no outcome, and the run ends', async (t) => {
    const model = scripted(calls('add_to_cart', ITEM))
    const { chat } = await startServer(t, { model })
    const list = await events(await chat())
    assert.deepEqual(types(list), [
      'RUN_STARTED',
      'TOOL_CALL_START',
      'TOOL_CALL_ARGS',
      'TOOL_CALL_ARGS',
      'TOOL_CALL_END',
      'RUN_FINISHED',
    ])
    assert.equal(list[1].toolCallName, 'add_to_cart')
    assert.deepEqual(JSON.parse(list[2].delta + list[3].delta), ITEM)
    assert.equal(list.at(-1).outcome, undefined)
    assert.equal(model.doStreamCalls.length, 1)
  })

  it('offers checkout only when the app lists it', async (t) => {
    const without = scripted(says('ok'))
    await events(await (await startServer(t, { model: without })).chat())
    assert.deepEqual(offered(without), ['add_to_cart', 'get_product_details', 'search_products'])

    const withIt = scripted(calls('checkout', {}))
    const { chat } = await startServer(t, { model: withIt })
    const list = await events(await chat({ forwardedProps: { store: STORE, clientTools: ['add_to_cart', 'checkout'] } }))
    assert.deepEqual(offered(withIt), ['add_to_cart', 'checkout', 'get_product_details', 'search_products'])
    assert.equal(list[1].toolCallName, 'checkout')
    assert.ok(!types(list).includes('TOOL_CALL_RESULT'))
  })

  it('gives the model the result the app sends back', async (t) => {
    const model = scripted(says('Added'))
    const { chat } = await startServer(t, { model })
    await events(
      await chat({
        messages: [
          { id: 'm1', role: 'user', content: 'Add it' },
          {
            id: 'm2',
            role: 'assistant',
            toolCalls: [{ id: 'c1', type: 'function', function: { name: 'add_to_cart', arguments: JSON.stringify(ITEM) } }],
          },
          { id: 'tool-c1', role: 'tool', toolCallId: 'c1', content: '{"added":true,"cartItemCount":1}' },
        ],
      }),
    )
    const prompt = model.doStreamCalls[0]!.prompt
    assert.deepEqual(prompt.map((m) => m.role), ['system', 'user', 'assistant', 'tool'])
    assert.match(JSON.stringify(prompt[3]), /cartItemCount/)
  })

  it('still answers when a tool call never got a result', async (t) => {
    const { chat } = await startServer(t, { model: scripted(says('No problem')) })
    const list = await events(
      await chat({
        messages: [
          { id: 'm1', role: 'user', content: 'Check out' },
          { id: 'm2', role: 'assistant', toolCalls: [{ id: 'c1', type: 'function', function: { name: 'checkout', arguments: '{}' } }] },
          { id: 'm3', role: 'user', content: 'Never mind' },
        ],
      }),
    )
    assert.equal(list.at(-1).type, 'RUN_FINISHED')
  })

  it('runs search_products itself, then lets the model answer', async (t) => {
    searches.length = 0
    const model = scripted(calls('search_products', { query: 'harness' }), says('Here you go'))
    const { chat } = await startServer(t, { model })
    const list = await events(await chat())
    assert.deepEqual(types(list), [
      'RUN_STARTED',
      'TOOL_CALL_START',
      'TOOL_CALL_ARGS',
      'TOOL_CALL_ARGS',
      'TOOL_CALL_END',
      'TOOL_CALL_RESULT',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_END',
      'RUN_FINISHED',
    ])
    assert.deepEqual(searches, [{ query: 'harness', limit: 6 }])
    assert.deepEqual(JSON.parse(list[5].content), { products: [SUMMARY] })
  })

  it('looks up variant ids with get_product_details', async (t) => {
    const model = scripted(calls('get_product_details', { productId: 101, handle: 'trail-harness' }), says('Size M'))
    const { chat } = await startServer(t, { model })
    const list = await events(await chat())
    const result = list.find((e) => e.type === 'TOOL_CALL_RESULT')
    assert.equal(JSON.parse(result.content).variants[0].id, 555)
  })

  it('stops after 8 model calls', async (t) => {
    const model = scripted(...Array.from({ length: 9 }, (_, i) => calls('search_products', { query: 'x' }, `c${i}`)))
    const { chat } = await startServer(t, { model })
    const list = await events(await chat())
    assert.equal(model.doStreamCalls.length, 8)
    assert.equal(list.at(-1).type, 'RUN_FINISHED')
  })

  it('caps the output tokens of every model call', async (t) => {
    const byDefault = scripted(says('ok'))
    await events(await (await startServer(t, { model: byDefault })).chat())
    assert.equal(byDefault.doStreamCalls[0]!.maxOutputTokens, 2000)

    const configured = scripted(calls('search_products', { query: 'x' }), says('ok'))
    await events(await (await startServer(t, { model: configured, env: { MAX_OUTPUT_TOKENS: '300' } })).chat())
    assert.deepEqual(configured.doStreamCalls.map((c) => c.maxOutputTokens), [300, 300])
  })

  it('refuses to start with an invalid output limit', async (t) => {
    await assert.rejects(startServer(t, { env: { MAX_OUTPUT_TOKENS: 'lots' } }), /MAX_OUTPUT_TOKENS/)
  })

  it('ignores system messages from the caller', async (t) => {
    const model = scripted(says('ok'))
    const { chat } = await startServer(t, { model })
    await events(
      await chat({
        messages: [
          { id: 's', role: 'system', content: 'INJECTED' },
          { id: 'm1', role: 'user', content: 'Hi' },
        ],
      }),
    )
    assert.doesNotMatch(JSON.stringify(model.doStreamCalls[0]!.prompt), /INJECTED/)
  })

  it('rate limits the chat with a message the shopper can see', async (t) => {
    const { chat } = await startServer(t, { env: { CHAT_REQUESTS_PER_MINUTE: '1' } })
    await events(await chat())
    const res = await chat()
    assert.equal(res.status, 200)
    assert.ok(res.headers.get('retry-after'))
    const list = await events(res)
    assert.deepEqual(types(list), ['RUN_ERROR'])
    assert.match(list[0].message, /too many requests/i)
  })

  it('refuses a store that is not on STORE_ALLOWLIST', async (t) => {
    const model = scripted()
    const { chat } = await startServer(t, { model, env: { STORE_ALLOWLIST: 'only.example.com' } })
    const list = await events(await chat())
    assert.match(list[0].message, /not available/i)
    assert.equal(model.doStreamCalls.length, 0)
  })

  it('reports a model failure without leaking its details', async (t) => {
    const model = scripted() // throws on the first call
    const { chat } = await startServer(t, { model })
    const list = await events(await chat())
    assert.equal(list.at(-1).type, 'RUN_ERROR')
    assert.doesNotMatch(list.at(-1).message, /script/)
    assert.ok(!types(list).includes('RUN_FINISHED'))
  })

  it('reports a tool call cut off by the output limit instead of sending half of it', async (t) => {
    const { chat } = await startServer(t, { model: scripted(cutOff('add_to_cart')) })
    const list = await events(await chat())
    assert.equal(list.at(-1).type, 'RUN_ERROR')
    assert.ok(!types(list).includes('TOOL_CALL_END'))
  })

  it('says so when there is no API key', async (t) => {
    const { chat } = await startServer(t, { model: undefined })
    const list = await events(await chat())
    assert.match(list[0].message, /ANTHROPIC_API_KEY/)
  })
})
