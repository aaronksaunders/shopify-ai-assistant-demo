// Live smoke test of a store's UCP catalog (no API key needed):
//   npx tsx scripts/check-catalog.ts test-store-sample.myshopify.com [query]
// Stores rate limit this endpoint, so it makes at most 6 requests.
import { pathToFileURL } from 'node:url'
import { TtlCache } from '../src/server/limits.ts'
import { normaliseDomain } from '../src/server/shopify.ts'
import { UcpCooldown } from '../src/server/ucp.ts'
import { createUcpCatalog } from '../src/server/ucp-catalog.ts'

/** What is searched for unless a query is given: the test store sells snowboards. */
const DEFAULT_QUERY = 'snowboard'

/** For tests. */
export interface CheckCatalogOptions {
  /** Used instead of `safeFetch`. */
  fetch?: typeof fetch
  /** Where each output line goes. Default `console.log`. */
  log?: (line: string) => void
  /** Search words. Default "snowboard". */
  query?: string
}

/** An error's message followed by those of its causes, which hold the store's own words. */
function explain(err: unknown): string {
  const messages: string[] = []
  for (let e = err; e instanceof Error && messages.length < 5; e = e.cause) messages.push(e.message)
  return messages.join(' <- ') || String(err)
}

/**
 * Searches the store's UCP catalog, loads one product and looks products up, with no scraped
 * fallback. Prints one line per call with the tool name and its outcome, then
 * `CATALOG_LIVE_OK calls=N` (N = requests made, at most 6) if everything worked. On failure it
 * prints the error and its `cause`, and no OK line.
 * @returns Whether every call worked.
 */
export async function checkCatalog(domain: string, options: CheckCatalogOptions = {}): Promise<boolean> {
  const { log = console.log, query = DEFAULT_QUERY } = options
  let calls = 0
  // Its own cache and cool-down, so every step really asks the store. At most 4 requests: one
  // each for search and get_product, and up to two for a lookup.
  const catalog = createUcpCatalog(domain, {
    fetch: options.fetch,
    cache: new TtlCache<unknown>(10, 60_000),
    cooldown: new UcpCooldown(),
    onRequest: () => void calls++,
  })

  let tool = 'search_catalog'
  try {
    const found = await catalog.search(query, 3)
    if (found.length === 0) throw new Error(`no products for "${query}"`)
    log(`${tool} ok: ${found.length} products for "${query}"`)

    tool = 'get_product'
    const refs = found.map(({ productId, handle }) => ({ productId, handle }))
    const product = await catalog.getProduct(refs[0], [])
    log(`${tool} ok: "${product.title}" ${product.priceMin}, ${product.variants.length} variant(s) listed`)

    tool = 'lookup_catalog'
    const { products, missing } = await catalog.getProducts(refs)
    if (missing.length > 0) throw new Error(`not returned: ${missing.map((m) => m.handle).join(', ')}`)
    log(`${tool} ok: ${products.length} of ${refs.length} products`)
  } catch (err) {
    log(`${tool} failed after ${calls} call(s): ${explain(err)}`)
    return false
  }
  log(`CATALOG_LIVE_OK calls=${calls}`)
  return true
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const domain = normaliseDomain(process.argv[2] ?? 'test-store-sample.myshopify.com')
  process.exitCode = (await checkCatalog(domain, { query: process.argv[3] })) ? 0 : 1
}
