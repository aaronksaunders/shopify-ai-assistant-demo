// npm run test:unit
// Which tools the model is offered. Building the list touches no data source, so there is no network.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import { checkoutDef, type ClientToolName } from '../shared/tools'
import { buildServerTools } from './server-tools'
import type { StoreSources } from './sources'

const SOURCES = { catalog: {}, merch: {} } as StoreSources
const SERVER_TOOLS = [
  'search_products',
  'list_categories',
  'browse_category',
  'get_product_details',
  'show_variant',
  'show_options',
  'compare_products',
  'suggest_bundle',
  'ask_business',
]

const build = (...clientTools: [ReadonlySet<ClientToolName>?]) => buildServerTools(SOURCES, 'shop.example.com', ...clientTools)
const names = (tools: ReturnType<typeof build>) => tools.map((t) => t.name).sort()
const set = (...n: ClientToolName[]) => new Set(n)

describe('buildServerTools: client tools', () => {
  it('declares add_to_cart but not checkout by default (the web demo)', () => {
    assert.deepEqual(names(build()), [...SERVER_TOOLS, 'add_to_cart'].sort())
  })

  it('declares checkout when the client lists it', () => {
    assert.deepEqual(names(build(set('add_to_cart', 'checkout'))), [...SERVER_TOOLS, 'add_to_cart', 'checkout'].sort())
  })

  it('does not declare checkout when the set lacks it', () => {
    assert.deepEqual(names(build(set('add_to_cart'))), [...SERVER_TOOLS, 'add_to_cart'].sort())
  })

  it('always declares add_to_cart, once', () => {
    assert.deepEqual(names(build(set('checkout'))), [...SERVER_TOOLS, 'add_to_cart', 'checkout'].sort())
  })

  it('declares checkout as the shared definition, with nothing to run on the server', () => {
    const checkout = build(set('add_to_cart', 'checkout')).find((t) => t.name === 'checkout')
    assert.ok(checkout, 'checkout is declared')
    assert.equal(checkout.description, checkoutDef.description)
    assert.equal((checkout as { execute?: unknown }).execute, undefined)
  })
})

// The route needs the TanStack Start runtime, so this reads its source (as auth-wiring.test.ts does).
describe('/api/chat: client tools', () => {
  const route = () => readFile(new URL('../routes/api/chat.ts', import.meta.url), 'utf8')

  it('reads the list from forwardedProps.clientTools', async () => {
    assert.match(await route(), /\bparseClientTools\(\s*params\.forwardedProps\??\.clientTools\s*\)/)
  })

  it('passes it to the tools', async () => {
    assert.match(await route(), /\bbuildServerTools\(\s*selectSources\(config\),\s*config\.domain,\s*[A-Za-z_]/)
  })

  it('adds the checkout rules to the prompt only when checkout is listed', async () => {
    assert.match(await route(), /\bsystemPrompt\(\s*config,\s*\{\s*checkout:\s*\w+\.has\(\s*['"]checkout['"]\s*\)\s*,?\s*\}\s*\)/)
  })
})
