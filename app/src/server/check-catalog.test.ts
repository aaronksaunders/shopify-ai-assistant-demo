// npm run test:unit
// The live smoke script (scripts/check-catalog.ts), run here against a fake store. No network.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { checkCatalog } from '../../scripts/check-catalog'

// A different domain per test: the UCP cache and cool-down are shared per process and per store.
const search = (): any =>
  JSON.parse(readFileSync(new URL('./fixtures/ucp/test-store-sample-search_catalog-snowboard.json', import.meta.url), 'utf8'))
    .result.structuredContent

/** A UCP endpoint holding the recorded snowboards, whatever is searched for. */
const healthy = (tool: string, catalog: any) => {
  const { products, ...rest } = search()
  const body =
    tool === 'search_catalog'
      ? { ...rest, products }
      : tool === 'get_product'
        ? { ...rest, product: products.find((p: any) => p.id === catalog.id) }
        : { ...rest, products: products.filter((p: any) => catalog.ids.includes(p.id)) }
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: body } }))
}

async function check(domain: string, respond: (tool: string, catalog: any) => Response = healthy) {
  const requests: Array<{ path: string; tool: string }> = []
  const lines: string[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input))
    const params = init?.body ? JSON.parse(String(init.body)).params : undefined
    requests.push({ path: pathname, tool: params?.name })
    return params ? respond(params.name, params.arguments.catalog) : new Response('Not found', { status: 404 })
  }) as typeof fetch
  const ok = await checkCatalog(domain, { fetch: fetchImpl, log: (line) => void lines.push(line) })
  return { ok, requests, output: lines.join('\n'), lines }
}

describe('check-catalog', () => {
  it('exercises search, one product and a lookup in at most 6 calls, then reports OK', async () => {
    const { ok, requests, output, lines } = await check('smoke-ok.myshopify.com')
    assert.equal(ok, true, output)
    assert.ok(requests.length >= 3 && requests.length <= 6, `${requests.length} requests`)
    assert.deepEqual([...new Set(requests.map((r) => r.path))], ['/api/ucp/mcp'])
    for (const tool of ['search_catalog', 'get_product', 'lookup_catalog']) {
      assert.ok(requests.some((r) => r.tool === tool), `no ${tool} call`)
      assert.ok(output.includes(tool), `${tool} not printed`)
    }
    assert.equal(lines.at(-1), `CATALOG_LIVE_OK calls=${requests.length}`)
  })

  it('fails without falling back to scraping when the store has no UCP', async () => {
    const { ok, requests, output } = await check('smoke-404.myshopify.com', () => new Response('Not Found', { status: 404 }))
    assert.equal(ok, false)
    assert.deepEqual(requests.map((r) => r.path), ['/api/ucp/mcp'])
    assert.doesNotMatch(output, /CATALOG_LIVE_OK/)
    // The underlying error, from the CatalogError's cause.
    assert.match(output, /HTTP 404/)
  })

  it('stops at the first 429', async () => {
    const { ok, requests, output } = await check('smoke-429.myshopify.com', () => new Response('slow', { status: 429 }))
    assert.equal(ok, false)
    assert.equal(requests.length, 1)
    assert.doesNotMatch(output, /CATALOG_LIVE_OK/)
  })
})
