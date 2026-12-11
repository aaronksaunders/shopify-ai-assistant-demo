// Check that a store works with the server (no API key needed):
//   npm run check -- somepetstore.com "dog harness"
import 'dotenv/config'
import { getProductDetails, getStoreInfo, normaliseDomain, searchProducts } from '../src/server/shopify.ts'
import { safeFetch } from '../src/server/safe-fetch.ts'
import { readTextCapped } from '../src/server/limits.ts'
import { agentProfileUrl, askBusiness } from '../src/server/ucp.ts'

const [input = process.env.SHOPIFY_STORE_DOMAIN ?? '', query = 'shirt'] = process.argv.slice(2)
if (!input) throw new Error('usage: npm run check -- your-store.myshopify.com "query"')
const domain = normaliseDomain(input)

const info = await getStoreInfo(domain)
console.log(`✓ Store: ${info.name} (${info.currency})${info.isShopify ? '' : '  ⚠ may not be Shopify'}`)

const hits = await searchProducts(domain, query, 5)
console.log(`✓ Search "${query}": ${hits.length} results`)
for (const h of hits) console.log(`   - ${h.title}  ${h.price}${h.available ? '' : '  (sold out)'}`)

if (hits[0]) {
  const d = await getProductDetails(domain, hits[0].handle)
  console.log(`✓ Details "${d.title}": ${d.variants.length} variants, options: ${d.options.map((o: { name: string }) => o.name).join(', ') || 'none'}`)
}

/** The tool names the store's UCP endpoint advertises to our agent profile. */
async function listUcpTools(): Promise<string[]> {
  const res = await safeFetch(`https://${domain}/api/ucp/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: { arguments: { meta: { 'ucp-agent': { profile: agentProfileUrl() } } } },
    }),
    signal: AbortSignal.timeout(8_000),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const body = JSON.parse(await readTextCapped(res.body, 2 * 1024 * 1024)) as {
    error?: { message?: string }
    result?: { tools?: Array<{ name: string }> }
  }
  if (!body.result?.tools) throw new Error(body.error?.message ?? 'no tool list returned')
  return body.result.tools.map((t) => t.name)
}

try {
  console.log(`✓ UCP endpoint: ${(await listUcpTools()).join(', ')}`)
  const { answer } = await askBusiness(domain, 'What is your return policy?')
  console.log(`✓ Policies/FAQ (ask_business): ${answer.replace(/\s+/g, ' ').slice(0, 160)}`)
} catch (err) {
  console.log(`⚠ Policies/FAQ unavailable (${(err as Error).message}). The demo still works without it.`)
}
