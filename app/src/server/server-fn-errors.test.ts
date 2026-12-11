// npm run test:unit
// What the browser is told when loadStarter or loadOptionsCard fails: never raw server detail.
//
// These call the real server functions. Without TanStack Start's compiler the handler runs
// directly with `data` as given (no validator), and a returned `{ error }` surfaces as a rejection
// carrying that value. The failure is injected through a getter on `data.store`, which the
// handler reads inside its try block, so nothing reaches the network.
import assert from 'node:assert/strict'
import diagnostics from 'node:diagnostics_channel'
import dns from 'node:dns'
import { describe, it, mock } from 'node:test'
import { runWithStartContext, type StartStorageContext } from '@tanstack/start-storage-context'
import { publicMessage } from './chat-handler'
import { loadOptionsCard } from './options.functions'
import { loadStarter } from './starter.functions'

const failingData = (error: unknown) => ({
  handle: 'a-product',
  get store(): string {
    throw error
  },
})

/** The `error` string the function sends back when its work throws `error`. */
async function errorSentFor(fn: (opts: never) => Promise<unknown>, error: unknown): Promise<string> {
  const context = { startOptions: {}, contextAfterGlobalMiddlewares: {}, request: new Request('https://demo.example/') }
  return runWithStartContext(context as unknown as StartStorageContext, async () => {
    try {
      const result = await fn({ data: failingData(error) } as never)
      return assert.fail(`expected an error, got ${JSON.stringify(result)}`)
    } catch (sent) {
      assert.equal(typeof sent, 'string', `sent: ${String(sent)}`)
      return sent as string
    }
  })
}

const PATH_ERROR = new Error("Could not read /Users/someone/app/stores/shop.example.com.json: EACCES: permission denied")
const NETWORK_ERROR = new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 10.0.0.5:443') })
const SAFE_ERROR = new Error('Not a valid store domain: localhost')

for (const [name, fn] of [
  ['loadStarter', loadStarter],
  ['loadOptionsCard', loadOptionsCard],
] as const) {
  describe(`${name}: error messages`, () => {
    it('does not send a server file path to the browser', async () => {
      const sent = await errorSentFor(fn, PATH_ERROR)
      assert.doesNotMatch(sent, /\/Users\/|stores|EACCES/)
      assert.equal(sent, publicMessage(PATH_ERROR))
    })

    it('does not send network internals to the browser', async () => {
      const sent = await errorSentFor(fn, NETWORK_ERROR)
      assert.doesNotMatch(sent, /fetch failed|ECONNREFUSED|10\.0\.0\.5/)
      assert.equal(sent, publicMessage(NETWORK_ERROR))
    })

    it('still sends a message that is already safe', async () => {
      assert.equal(await errorSentFor(fn, SAFE_ERROR), SAFE_ERROR.message)
    })
  })
}

describe('loadOptionsCard: requests', () => {
  it('asks the store for the product only, not for its whole configuration', async () => {
    // DNS fails for every name, so nothing leaves the machine; undici still reports each request.
    mock.method(dns, 'lookup', (_host: string, _options: unknown, done: (err: Error) => void) => done(new Error('no network in tests')))
    const paths: string[] = []
    const record = (message: unknown) => void paths.push((message as { request: { path: string } }).request.path)
    diagnostics.subscribe('undici:request:create', record)
    try {
      const context = { startOptions: {}, contextAfterGlobalMiddlewares: {}, request: new Request('https://demo.example/') }
      await runWithStartContext(context as unknown as StartStorageContext, async () => {
        await (loadOptionsCard as (opts: never) => Promise<unknown>)({ data: { store: 'shop.invalid', handle: 'a-product' } } as never).catch(() => {})
      })
    } finally {
      diagnostics.unsubscribe('undici:request:create', record)
      mock.restoreAll()
    }
    assert.deepEqual(paths, ['/products/a-product.js'])
  })
})
