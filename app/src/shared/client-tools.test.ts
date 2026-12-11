// npm run test:unit
// The client-tool contracts shared with the capacitor-shopify-assistant package.
// fixtures/client-tools.json is a verbatim copy of that package's contracts/client-tools.json.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { z } from 'zod'
import { addToCartDef, addToCartInput, CLIENT_TOOL_NAMES, checkoutDef, checkoutInput, checkoutOutput, parseClientTools } from './tools'

const snapshot = JSON.parse(await readFile(new URL('./fixtures/client-tools.json', import.meta.url), 'utf8'))

/** The comparable form of a contract, the same as the package's `contractJson`. */
function contractJson(def: { name: string; description: string; inputSchema?: unknown; outputSchema?: unknown }) {
  const json = {
    name: def.name,
    description: def.description,
    input: z.toJSONSchema(def.inputSchema as z.ZodType, { io: 'input' }),
    output: z.toJSONSchema(def.outputSchema as z.ZodType, { io: 'output' }),
  }
  return JSON.parse(JSON.stringify(json))
}

describe('client tool contracts', () => {
  it('add_to_cart matches the assistant package', () => {
    assert.ok(addToCartInput)
    assert.deepEqual(contractJson(addToCartDef), snapshot.add_to_cart)
  })

  it('checkout matches the assistant package', () => {
    assert.deepEqual(contractJson(checkoutDef), snapshot.checkout)
  })

  it('checkout takes no arguments', () => {
    assert.deepEqual(checkoutInput.parse({}), {})
  })

  it('checkout output needs "opened" and accepts only the four reasons', () => {
    assert.deepEqual(checkoutOutput.parse({ opened: true }), { opened: true })
    for (const reason of ['empty_cart', 'already_open', 'busy', 'failed']) {
      assert.deepEqual(checkoutOutput.parse({ opened: false, reason }), { opened: false, reason })
    }
    assert.equal(checkoutOutput.safeParse({}).success, false)
    assert.equal(checkoutOutput.safeParse({ opened: 'yes' }).success, false)
    assert.equal(checkoutOutput.safeParse({ opened: false, reason: 'order_placed' }).success, false)
  })

  it('names exactly the two client tools', () => {
    assert.deepEqual([...CLIENT_TOOL_NAMES], ['add_to_cart', 'checkout'])
  })
})

describe('parseClientTools', () => {
  const parsed = (value: unknown) => [...parseClientTools(value)].sort()

  it('gives only add_to_cart for anything that is not an array of known names', () => {
    for (const value of [undefined, null, 'checkout', 1, true, {}, { checkout: true }, { 0: 'checkout', length: 1 }, [], [1], ['nope'], [['checkout']], ['CHECKOUT']]) {
      assert.deepEqual(parsed(value), ['add_to_cart'], JSON.stringify(value))
    }
  })

  it('adds checkout when it is listed, ignoring unknown names', () => {
    assert.deepEqual(parsed(['checkout', 'nope']), ['add_to_cart', 'checkout'])
    assert.deepEqual(parsed([1, null, 'checkout']), ['add_to_cart', 'checkout'])
  })

  it('does not repeat names', () => {
    assert.deepEqual(parsed(['add_to_cart', 'checkout', 'checkout', 'add_to_cart']), ['add_to_cart', 'checkout'])
  })
})

describe('scripts/print-client-contracts.ts', () => {
  it('prints both contracts as JSON equal to the assistant package snapshot', async () => {
    const app = fileURLToPath(new URL('../../', import.meta.url))
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/print-client-contracts.ts'], { cwd: app })
    assert.deepEqual(JSON.parse(stdout), snapshot)
  })
})
