// Server-only: which sources serve a store.
//
// Product tools read the store's UCP catalog and fall back to the scraped endpoints when it can't
// serve: the store has no UCP, is rate limiting it, fails, or prices in another currency. A product
// UCP doesn't return is not looked up on the fallback. Merchandising (categories, the picker,
// bundles, the welcome shelf) has no UCP equivalent and is scraped.
//
// For the one store the server has a Storefront API token for (see storefront.ts), the Storefront
// API replaces the scraped endpoints, both as the fallback catalog and for merchandising. It also
// comes first for single products (details and variant cards), because UCP lists only some of a
// product's variants; UCP is then the fallback.
import { CatalogError, type CatalogSource } from './catalog'
import { createScrapedCatalog, createScrapedMerch } from './catalog-scraped'
import { TtlCache } from './limits'
import type { MerchSource } from './merch'
import type { StoreConfig } from './store'
import { createStorefrontCatalog, createStorefrontMerch, storefrontConfigFor } from './storefront'
import { createUcpCatalog } from './ucp-catalog'

/** How long a store without a UCP catalog is served by the scraped one without asking again. */
const UNAVAILABLE_TTL_MS = 5 * 60_000

/** Stores recently found to have no UCP catalog. In memory, per process, at most 500. */
const withoutUcp = new TtlCache<true>(500, UNAVAILABLE_TTL_MS)

/** The two data sources the tools of one store use. */
export interface StoreSources {
  catalog: CatalogSource
  merch: MerchSource
}

/** For tests. */
export interface SourceOptions {
  /** Used for every store request instead of `safeFetch`. */
  fetch?: typeof fetch
  /** Clock in epoch milliseconds, for the UCP cache, the 429 cool-down and the fallback memory. Default `Date.now`. */
  now?: () => number
}

/**
 * A store's merchandising source, which needs only its domain: the Storefront API when the server
 * has a token for the store, else scraped.
 * @param domain A store domain already validated with `normaliseDomain`.
 * @param options `env` is where the Storefront settings are read from (default `process.env`).
 */
export function selectMerch(
  domain: string,
  options: SourceOptions & { env?: Record<string, string | undefined> } = {},
): MerchSource {
  const storefront = storefrontConfigFor(domain, options.env, { fetch: options.fetch })
  return storefront ? createStorefrontMerch(storefront) : createScrapedMerch(domain, options)
}

/**
 * The sources for a store. The catalog is UCP with a fallback: the Storefront API when the server
 * has a token for the store, else the scraped endpoints. With a token, `getProduct` instead asks
 * the Storefront API first and UCP second. `CATALOG_SOURCE=scraped` uses only the scraped catalog. A store without UCP (HTTP 404, unknown method or tool, password page) stays on
 * the fallback for 5 minutes before UCP is tried again; a rate-limiting one only until its
 * Retry-After passes; after any other failure only that call falls back. Merchandising is as
 * `selectMerch` picks it.
 */
export function selectSources(
  config: Pick<StoreConfig, 'domain' | 'currency'>,
  env: Record<string, string | undefined> = process.env,
  options: SourceOptions = {},
): StoreSources {
  const { domain, currency } = config
  const merch = selectMerch(domain, { ...options, env })
  if (env.CATALOG_SOURCE?.trim().toLowerCase() === 'scraped') return { catalog: createScrapedCatalog(domain, options), merch }
  const storefront = storefrontConfigFor(domain, env, { fetch: options.fetch })
  const fallback = storefront ? createStorefrontCatalog(storefront) : createScrapedCatalog(domain, options)

  const now = options.now ?? (() => Date.now())
  const catalog = withFallback(createUcpCatalog(domain, { ...options, currency }), fallback, {
    store: domain,
    skipPrimary: () => withoutUcp.get(domain, now()) !== undefined,
    onFallback: (error) => {
      // A 429 needs no memory here: the UCP catalog keeps its own cool-down.
      if (error.endpointMissing) withoutUcp.set(domain, true, now())
    },
  })
  if (!storefront) return { catalog, merch }
  const details = withFallback(listingAllVariants(fallback), createUcpCatalog(domain, { ...options, currency }), { store: domain })
  return { catalog: { ...catalog, getProduct: details.getProduct }, merch }
}

/**
 * `source`, with `getProduct` listing every variant whatever is selected, so a shopper who asks for
 * a sold-out choice can be offered the others. Only a product with too many variants to list is
 * narrowed to the selection, which takes a second request.
 */
function listingAllVariants(source: CatalogSource): CatalogSource {
  return {
    ...source,
    async getProduct(ref, selected, signal) {
      const product = await source.getProduct(ref, [], signal)
      return product.variantsComplete || selected.length === 0 ? product : source.getProduct(ref, selected, signal)
    },
  }
}

/** Options for `withFallback`. */
export interface FallbackOptions {
  /** Named in the log line. */
  store?: string
  /** Asked before each call; true sends it straight to the fallback. */
  skipPrimary?: () => boolean
  /** Called with the primary's error each time the fallback takes over. */
  onFallback?: (error: CatalogError) => void
}

/**
 * Uses `primary`, and `fallback` when `primary` throws CatalogError 'unavailable' or
 * 'rate_limited'. Every other error is passed on. A fallback is logged with `console.warn`,
 * including the original error in the CatalogError's `cause`.
 */
export function withFallback(primary: CatalogSource, fallback: CatalogSource, options: FallbackOptions = {}): CatalogSource {
  const { store = 'a store', skipPrimary, onFallback } = options

  /** Runs `use` against the primary, or against the fallback when the primary can't serve. */
  async function attempt<T>(use: (source: CatalogSource) => Promise<T>): Promise<T> {
    if (skipPrimary?.()) return use(fallback)
    try {
      return await use(primary)
    } catch (err) {
      if (!(err instanceof CatalogError) || (err.code !== 'unavailable' && err.code !== 'rate_limited')) throw err
      console.warn(`[catalog] ${store}: ${primary.kind} catalog ${err.code}, using the ${fallback.kind} one:`, err.cause ?? err)
      onFallback?.(err)
      return use(fallback)
    }
  }

  return {
    kind: primary.kind,
    search: (query, limit, signal) => attempt((s) => s.search(query, limit, signal)),
    getProduct: (ref, selected, signal) => attempt((s) => s.getProduct(ref, selected, signal)),
    getProducts: (refs, signal) => attempt((s) => s.getProducts(refs, signal)),
  }
}
