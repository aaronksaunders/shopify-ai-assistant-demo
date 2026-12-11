// A real chat client (the one the mobile app is built on) against this server: it receives
// add_to_cart, runs it, sends the result back and shows the model's answer.
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { ChatClient, clientTools, fetchServerSentEvents } from '@tanstack/ai-client'
import { addToCartDef } from '../../../app/src/shared/tools'
import { calls, ORIGIN, says, scripted, startServer, STORE } from './helpers'

const ITEM = { variantId: 555, quantity: 1, title: 'Trail Harness - M', price: '49.0' }

it('completes the add_to_cart round trip', async (t) => {
  const model = scripted(calls('add_to_cart', ITEM), says('Added it to your cart'))
  const { url, token } = await startServer(t, { model })
  const bearer = await token()

  const added: unknown[] = []
  const errors: string[] = []
  const client = new ChatClient({
    threadId: 'thread-loop',
    connection: fetchServerSentEvents(`${url}/api/chat`, {
      headers: { origin: ORIGIN, authorization: `Bearer ${bearer}` },
    }),
    tools: clientTools(
      addToCartDef.client((item) => {
        added.push(item)
        return { added: true, cartItemCount: 1 }
      }) as never,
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
  while (!answer() && errors.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))

  assert.deepEqual(errors, [])
  assert.deepEqual(added, [ITEM])
  assert.equal(answer(), 'Added it to your cart')
  assert.equal(model.doStreamCalls.length, 2)
  assert.match(JSON.stringify(model.doStreamCalls[1]!.prompt), /cartItemCount/)
})
