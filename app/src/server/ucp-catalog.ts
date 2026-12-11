// Server-only: `CatalogSource` on a store's UCP catalog tools (`search_catalog`, `get_product`,
// `lookup_catalog` on https://{shop}/api/ucp/mcp). Argument shapes: fixtures/ucp/README.md.
//
// Stores rate limit this endpoint, so results are cached for a few minutes, identical requests
// made at the same time share one, and after a 429 the store is left alone until its Retry-After
// passes. Nothing is retried. Only the mapped fields are kept: the UCP envelope, checkout links and
// payment handlers never reach the caller.
import { z } from 'zod'
import { fromGid, toGid } from '../shared/gid'
import {
  CatalogError,
  assertSameProduct,
  formatMinor,
  matchesSelection,
  toProductSummary,
  type CatalogProduct,
  type CatalogSource,
  type SelectedOption,
} from './catalog'
import { TtlCache } from './limits'
import { stripHtml } from './shopify'
import {
  DEFAULT_RETRY_AFTER_SECONDS,
  agentProfileUrl,
  callUcpTool,
  hasMessageCode,
  shareRequest,
  sharedUcpCooldown,
  type PendingCall,
  type UcpCallOptions,
  type UcpCooldown,
} from './ucp'

/** How long a result is reused. */
const CACHE_TTL_MS = 5 * 60_000
/** Most results held at once. */
const MAX_CACHE_ENTRIES = 500
/** Most products one search asks for. */
const MAX_SEARCH_RESULTS = 10

const money = z.looseObject({ amount: z.number(), currency: z.string() })
const priceRange = z.looseObject({ min: money, max: money })
const media = z.array(z.looseObject({ type: z.string().nullish(), url: z.string().nullish() })).nullish()

const variantSchema = z.looseObject({
  id: z.string(),
  title: z.string().nullish(),
  price: money,
  list_price: money.nullish(),
  availability: z.looseObject({ available: z.boolean().nullish() }).nullish(),
  options: z.array(z.looseObject({ name: z.string(), label: z.string() })).nullish(),
  media,
})

/** A UCP product, loosely: only the fields read. */
export const ucpProductSchema = z.looseObject({
  id: z.string(),
  handle: z.string().min(1),
  title: z.string(),
  url: z.string().nullish(),
  description: z.looseObject({ html: z.string().nullish(), plain: z.string().nullish() }).nullish(),
  price_range: priceRange,
  list_price_range: priceRange.nullish(),
  media,
  tags: z.array(z.string()).nullish(),
  options: z
    .array(z.looseObject({ name: z.string(), values: z.array(z.looseObject({ label: z.string(), available: z.boolean().nullish() })) }))
    .nullish(),
  variants: z.array(variantSchema),
})

/** The list in a `search_catalog` or `lookup_catalog` result. */
const productListSchema = z.looseObject({ products: z.array(z.unknown()) })

/** `url` if it is an https URL, else null. */
const httpsUrl = (url: string | null | undefined): string | null =>
  url && URL.canParse(url) && new URL(url).protocol === 'https:' ? url : null

/** The first https image in a UCP `media` list. */
function imageOf(list: z.infer<typeof media>): string | null {
  for (const item of list ?? []) {
    const url = (item.type ?? 'image') === 'image' ? httpsUrl(item.url) : null
    if (url) return url
  }
  return null
}

/** `list` formatted, when it is a higher price than `price`. */
const compareAt = (price: z.infer<typeof money>, list: z.infer<typeof money> | null | undefined): string | null =>
  list && list.amount > price.amount ? formatMinor(list.amount, list.currency) : null

/**
 * Cards show prices in the store's currency, so a price in another one would be shown wrongly.
 * @throws CatalogError 'unavailable', which sends the call to the scraped catalog.
 */
function assertCurrency(p: z.infer<typeof ucpProductSchema>, currency: string): void {
  const prices = [
    ...[p.price_range, p.list_price_range].flatMap((range) => (range ? [range.min, range.max] : [])),
    ...p.variants.flatMap((v) => (v.list_price ? [v.price, v.list_price] : [v.price])),
  ]
  const other = prices.find((price) => price.currency.toUpperCase() !== currency.toUpperCase())
  if (!other) return
  throw new CatalogError('unavailable', MESSAGES.unavailable, {
    cause: new Error(`UCP priced "${p.handle}" in ${other.currency}, but the store sells in ${currency}`),
  })
}

/** `mapUcpProduct` without the error wrapping. */
function toCatalogProduct(domain: string, raw: unknown, { selected, complete, currency }: MapOptions): CatalogProduct {
  const p = ucpProductSchema.parse(raw)
  if (currency) assertCurrency(p, currency)
  // The sale to show on the card is that of the variant the card's price belongs to.
  const cheapest = p.variants.find((v) => v.price.amount === p.price_range.min.amount)
  const defs = p.options ?? []
  // Shopify's placeholder for a product with nothing to choose.
  const defaultOnly =
    defs.length === 0 || (defs.length === 1 && defs[0].values.length === 1 && /^default title$/i.test(defs[0].values[0].label))
  const options = (defaultOnly ? [] : defs).map((o) => ({
    name: o.name,
    values: o.values.map((v) => ({ value: v.label, available: v.available ?? null })),
  }))
  const product: CatalogProduct = {
    productId: fromGid('Product', p.id),
    handle: p.handle,
    title: p.title,
    url: httpsUrl(p.url) ?? `https://${domain}/products/${encodeURIComponent(p.handle)}`,
    productType: '',
    tags: (p.tags ?? []).slice(0, 8),
    description: stripHtml(p.description?.html ?? p.description?.plain ?? '').slice(0, 2500),
    image: imageOf(p.media),
    priceMin: formatMinor(p.price_range.min.amount, p.price_range.min.currency),
    priceMax: formatMinor(p.price_range.max.amount, p.price_range.max.currency),
    compareAtPrice: cheapest ? compareAt(cheapest.price, cheapest.list_price) : null,
    options,
    variants: [],
    variantsComplete: complete,
  }
  product.variants = p.variants.map((v) => {
    // In the product's option order, whatever order the variant lists them in.
    const values = options.map((o) => v.options?.find((chosen) => chosen.name === o.name)?.label ?? '')
    return {
      id: fromGid('ProductVariant', v.id),
      title: defaultOnly ? '' : (v.title ?? values.join(' / ')),
      options: values,
      price: formatMinor(v.price.amount, v.price.currency),
      compareAtPrice: compareAt(v.price, v.list_price),
      available: v.availability?.available ?? false,
      image: imageOf(v.media),
      quantityAvailable: null,
    }
  })
  product.variants = product.variants.filter((v) => matchesSelection(product, v, selected))
  return product
}

/** The error for a result that can't be read. */
const unreadable = (cause: unknown) => new CatalogError('bad_response', "The store sent product data we couldn't read.", { cause })

/** How to map one UCP product. */
export interface MapOptions {
  selected: SelectedOption[]
  /** Whether `raw.variants` lists every variant of the product. */
  complete: boolean
  /** The store's currency; when given, every price must be in it. */
  currency?: string
}

/**
 * Maps one UCP product to the normalized product. Variants are re-filtered by `selected` here, so
 * the result doesn't depend on how the store reads a partial selection.
 * @throws CatalogError 'bad_response' if `raw` isn't a product, 'unavailable' if a price is not in
 * `currency`.
 */
export function mapUcpProduct(domain: string, raw: unknown, opts: MapOptions): CatalogProduct {
  try {
    return toCatalogProduct(domain, raw, opts)
  } catch (err) {
    if (err instanceof CatalogError) throw err
    throw unreadable(err)
  }
}

/**
 * Maps a product and works out whether its variant list is whole: UCP doesn't say, so it counts
 * as whole only when there is a variant for every combination of option values. A product that
 * doesn't sell every combination is therefore reported as partial.
 */
function mapListed(domain: string, raw: unknown, selected: SelectedOption[], currency?: string): CatalogProduct {
  const product = mapUcpProduct(domain, raw, { selected, complete: false, currency })
  const combinations = product.options.reduce((n, o) => n * o.values.length, 1)
  return { ...product, variantsComplete: product.variants.length >= combinations }
}

/** The products that can be read; each one that can't is logged and left out. */
function mapReadable(domain: string, raws: unknown[], currency?: string): CatalogProduct[] {
  return raws.flatMap((raw) => {
    try {
      return [mapListed(domain, raw, [], currency)]
    } catch (err) {
      if (!(err instanceof CatalogError) || err.code !== 'bad_response') throw err
      console.warn(`[catalog] ${domain}: skipped a product we couldn't read:`, (err.cause as Error | undefined)?.message)
      return []
    }
  })
}

/** The raw products in a search or lookup result. */
function productsIn(payload: Record<string, unknown>): unknown[] {
  const parsed = productListSchema.safeParse(payload)
  if (!parsed.success) throw unreadable(parsed.error)
  return parsed.data.products
}

/** The error while a store is rate limiting us. */
const limited = (seconds: number, cause?: unknown) =>
  new CatalogError('rate_limited', `The store is limiting requests. Try again in ${seconds} seconds.`, { retryAfterSeconds: seconds, cause })

/** What the shopper is told for each failure. The store's own text stays in `cause`. */
const MESSAGES = {
  not_found: 'No such product in this store. Use productId and handle from search_products.',
  unavailable: "Couldn't reach the store's catalog.",
  timeout: 'The store took too long to answer.',
  cancelled: 'The request was cancelled.',
  bad_response: "The store sent product data we couldn't read.",
}

/** Options for `createUcpCatalog`. */
export interface UcpCatalogOptions extends Pick<UcpCallOptions, 'fetch' | 'profileUrl'> {
  /** The store's currency. When given, a result priced in another one is 'unavailable'. */
  currency?: string
  /** Results by store, tool and arguments. Default: module-level, 500 entries, 5 minutes. */
  cache?: TtlCache<unknown>
  /** Rate-limit cool-down. Default: `sharedUcpCooldown`, which `askBusiness` also uses. */
  cooldown?: UcpCooldown
  /** Clock for the cache and the cool-down, in epoch milliseconds. Default `Date.now`. */
  now?: () => number
  /** Called once per HTTP request, with the tool name. */
  onRequest?: (tool: string) => void
}

const sharedCache = new TtlCache<unknown>(MAX_CACHE_ENTRIES, CACHE_TTL_MS)

/** Requests in progress, per cache: sources that share results also share requests. */
const inFlight = new WeakMap<TtlCache<unknown>, Map<string, PendingCall<unknown>>>()

/**
 * Product search and lookup over UCP.
 * @param domain A store domain already validated with `normaliseDomain`.
 */
export function createUcpCatalog(domain: string, options: UcpCatalogOptions = {}): CatalogSource {
  const cache = options.cache ?? sharedCache
  const cooldown = options.cooldown ?? sharedUcpCooldown
  const now = options.now ?? (() => Date.now())
  const { currency } = options
  const pending = inFlight.get(cache) ?? new Map<string, PendingCall<unknown>>()
  inFlight.set(cache, pending)

  /**
   * One catalog tool call, mapped by `map`. A cached result needs no request, even while the store
   * is rate limiting us, and identical calls made at the same time share one. Failures are not
   * cached.
   * @throws CatalogError
   */
  async function call<T>(
    tool: string,
    catalog: Record<string, unknown>,
    map: (payload: Record<string, unknown>) => T,
    signal?: AbortSignal,
  ): Promise<T> {
    const cancelled = (reason: unknown) => new CatalogError('cancelled', MESSAGES.cancelled, { cause: reason })
    if (signal?.aborted) throw cancelled(signal.reason)
    const profileUrl = options.profileUrl ?? agentProfileUrl()
    // The arguments are always built with the same key order, so equal calls give equal keys.
    const key = JSON.stringify([domain, profileUrl, currency, tool, catalog])
    const hit = cache.get(key, now()) as T | undefined
    if (hit !== undefined) return structuredClone(hit)
    if (!pending.has(key)) {
      const wait = cooldown.secondsBlocked(domain, now())
      if (wait) throw limited(wait)
    }

    const start = async (shared: AbortSignal) => {
      options.onRequest?.(tool)
      let payload: Record<string, unknown>
      try {
        payload = await callUcpTool(domain, tool, { catalog }, { fetch: options.fetch, profileUrl, signal: shared })
      } catch (err) {
        if (!(err instanceof CatalogError)) throw err
        if (err.code !== 'rate_limited') {
          throw new CatalogError(err.code, MESSAGES[err.code], { endpointMissing: err.endpointMissing, cause: err })
        }
        const seconds = err.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS
        cooldown.block(domain, now() + seconds * 1000)
        throw limited(seconds, err)
      }
      const value = map(payload)
      cache.set(key, value, now())
      return value
    }
    return structuredClone((await shareRequest(pending, key, start, cancelled, signal)) as T)
  }

  /** The products the store returns for these gids; none if it says they don't exist. */
  async function lookup(catalog: { ids: string[]; filters?: { available: boolean } }, signal?: AbortSignal): Promise<CatalogProduct[]> {
    try {
      return await call('lookup_catalog', catalog, (payload) => mapReadable(domain, productsIn(payload), currency), signal)
    } catch (err) {
      if (err instanceof CatalogError && err.code === 'not_found') return []
      throw err
    }
  }

  return {
    kind: 'ucp',
    search(query, limit, signal) {
      const size = Math.max(1, Math.min(limit, MAX_SEARCH_RESULTS))
      return call(
        'search_catalog',
        // No `filters`: on search, `available: false` keeps only products with something sold out.
        { query, pagination: { limit: size } },
        (payload) => {
          const listed = productsIn(payload).slice(0, size)
          const products = mapReadable(domain, listed, currency)
          // Nothing readable is a broken reply, not a search with no matches.
          if (listed.length > 0 && products.length === 0) throw unreadable(new Error('no product in the result could be read'))
          return products.map(toProductSummary)
        },
        signal,
      )
    },
    async getProduct(ref, selected, signal) {
      const product = await call(
        'get_product',
        {
          id: toGid('Product', ref.productId),
          ...(selected.length > 0 && { selected: selected.map(({ name, value }) => ({ name, label: value })) }),
          // Sold-out variants too: the shopper may ask about one.
          filters: { available: false },
        },
        (payload) => {
          if (!payload.product && hasMessageCode(payload.messages, 'product_not_found')) {
            throw new CatalogError('not_found', MESSAGES.not_found)
          }
          return mapListed(domain, payload.product, selected, currency)
        },
        signal,
      )
      assertSameProduct(ref, product)
      return product
    },
    // A first lookup leaves out sold-out products, so those missing are asked for once more.
    async getProducts(refs, signal) {
      const found = new Map<number, CatalogProduct>()
      const notFound = () => refs.filter((r) => !found.has(r.productId))
      const gids = () => [...new Set(notFound().map((r) => toGid('Product', r.productId)))]
      for (const product of await lookup({ ids: gids() }, signal)) found.set(product.productId, product)
      if (notFound().length > 0) {
        for (const product of await lookup({ ids: gids(), filters: { available: false } }, signal)) found.set(product.productId, product)
      }
      return { products: refs.flatMap((r) => found.get(r.productId) ?? []), missing: notFound() }
    },
  }
}

/** True while a 429 from this store is still within its Retry-After, per `sharedUcpCooldown`. */
export function isRateLimited(domain: string, now: number = Date.now()): boolean {
  return sharedUcpCooldown.secondsBlocked(domain, now) > 0
}
