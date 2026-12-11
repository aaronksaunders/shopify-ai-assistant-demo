// Read-only access to any Shopify storefront through its public JSON endpoints.
// No store login or API token needed, so any public store works.
import type { ProductSummary } from '../shared/tools'
import { z } from 'zod'
import { readTextCapped } from './limits'
import { safeFetch } from './safe-fetch'

const DOMAIN_RE = /^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/

/**
 * Normalise "https://www.Store.com/products/x" -> "www.store.com"; throws on anything odd.
 * @throws Error if the input is not a public-looking domain name.
 */
export function normaliseDomain(input: string): string {
  let host = input.trim().toLowerCase()
  if (host.includes('://')) host = new URL(host).hostname
  host = host.split('/')[0]
  if (!DOMAIN_RE.test(host) || host.endsWith('.local') || host === 'localhost') {
    throw new Error(`Not a valid store domain: ${input}`)
  }
  return host
}

/** Milliseconds before a Shopify request is abandoned. */
export const REQUEST_TIMEOUT_MS = 10_000
/** Most bytes read from one Shopify response; a 250-product catalog page is well under this. */
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
/** Most characters of the store's own description that go into the system prompt. */
export const MAX_DESCRIPTION_CHARS = 300

// Schemas cover only the fields we read. Shopify adds fields freely, so objects are loose.

/** `/meta.json`: store name, currency and whether it is a Shopify shop. */
export const metaSchema = z.looseObject({
  name: z.string().nullish(),
  description: z.string().nullish(),
  currency: z.string().nullish(),
  myshopify_domain: z.string().nullish(),
})

/** `featured_image` is a protocol-relative string on products and an `{ src }` object on variants. */
const featuredImageSchema = z.union([z.string(), z.looseObject({ src: z.string() })])

/** One product from `/search/suggest.json`. */
export const suggestProductSchema = z.looseObject({
  id: z.number(),
  title: z.string(),
  handle: z.string(),
  price: z.string(),
  compare_at_price_max: z.string().nullish(),
  available: z.boolean().nullish(),
  image: z.string().nullish(),
  featured_image: z.looseObject({ url: z.string().nullish() }).nullish(),
  type: z.string().nullish(),
  tags: z.array(z.string()).nullish(),
  body: z.string().nullish(),
})

/** `/search/suggest.json` response; `products` is absent when predictive search is disabled. */
export const suggestSchema = z.looseObject({
  resources: z
    .looseObject({
      results: z.looseObject({ products: z.array(suggestProductSchema).nullish() }).nullish(),
    })
    .nullish(),
})

/** One product from `/products.json` (used for the fallback catalog scan). */
export const catalogProductSchema = z.looseObject({
  id: z.number(),
  title: z.string(),
  handle: z.string(),
  body_html: z.string().nullish(),
  product_type: z.string().nullish(),
  tags: z.array(z.string()).nullish(),
  variants: z
    .array(
      z.looseObject({
        price: z.string(),
        compare_at_price: z.string().nullish(),
        available: z.boolean().nullish(),
      }),
    )
    .nullish(),
  images: z.array(z.looseObject({ src: z.string() })).nullish(),
})

/** `/products.json` response. */
export const catalogSchema = z.looseObject({ products: z.array(catalogProductSchema).nullish() })

/** `/products/{handle}.js` response: prices are integer cents. */
export const productJsSchema = z.looseObject({
  id: z.number(),
  title: z.string(),
  handle: z.string(),
  description: z.string().nullish(),
  type: z.string().nullish(),
  tags: z.array(z.string()).nullish(),
  featured_image: featuredImageSchema.nullish(),
  options: z.array(z.looseObject({ name: z.string(), values: z.array(z.string()) })).nullish(),
  variants: z
    .array(
      z.looseObject({
        id: z.number(),
        title: z.string(),
        options: z.array(z.string()).nullish(),
        price: z.number(),
        compare_at_price: z.number().nullish(),
        available: z.boolean().nullish(),
        inventory_quantity: z.number().nullish(),
        featured_image: featuredImageSchema.nullish(),
      }),
    )
    .nullish(),
})

/**
 * Validates a decoded Shopify response against `schema`.
 * @param endpoint Path used in the error message, e.g. `/meta.json`.
 * @throws Error naming the endpoint and the first mismatching fields when the data doesn't match.
 */
export function parseShopifyResponse<T extends z.ZodType>(endpoint: string, schema: T, data: unknown): z.infer<T> {
  const result = schema.safeParse(data)
  if (result.success) return result.data
  const issues = result.error.issues
    .slice(0, 3)
    .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
    .join('; ')
  throw new Error(`Unexpected response from ${endpoint}: ${issues}`)
}

/**
 * True when a response came from a store's `/password` page: where a password-protected store
 * redirects its public endpoints.
 */
export const isPasswordPage = (res: Response): boolean => URL.canParse(res.url) && new URL(res.url).pathname === '/password'

/**
 * GETs a public Shopify JSON endpoint and validates it.
 * @param signal Caller's abort signal; combined with a 10s timeout.
 * @param fetchImpl Replaces `safeFetch`; for tests.
 * @throws StorePasswordError when the store redirects to its password page, else Error on timeout,
 * non-2xx status, invalid JSON, or a body that doesn't match `schema`.
 */
export async function getJson<T extends z.ZodType>(
  url: string,
  schema: T,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = safeFetch,
): Promise<z.infer<T>> {
  const endpoint = new URL(url).pathname
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    // safeFetch: public addresses only, every redirect hop re-checked (see safe-fetch.ts).
    const res = await fetchImpl(url, {
      signal: combined,
      headers: { Accept: 'application/json', 'User-Agent': 'storefront-assistant-demo/1.0' },
    })
    if (isPasswordPage(res)) {
      await res.body?.cancel().catch(() => {})
      throw new StorePasswordError()
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      throw new Error(`${res.status} from ${url}`)
    }
    // Capped read: a hostile store can't make us buffer an endless body.
    const text = await readTextCapped(res.body, MAX_RESPONSE_BYTES)
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      throw new Error(`Unexpected response from ${endpoint}: body is not valid JSON`)
    }
    return parseShopifyResponse(endpoint, schema, body)
  } catch (err) {
    // Only report a timeout when our timer fired, not when the caller aborted.
    if (timeout.aborted && !signal?.aborted) {
      throw new Error(`Timed out after ${REQUEST_TIMEOUT_MS / 1000}s waiting for ${endpoint}`)
    }
    throw err
  }
}

/** Reduces Shopify's HTML descriptions to plain text with line breaks. */
export const stripHtml = (html: string) =>
  html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|li|h\d|div)>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&rsquo;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim()

/** What a visitor is told when a store's public pages are behind its password page. */
export const PASSWORD_PROTECTED_MESSAGE =
  "This store is password-protected, so its public storefront can't be read. A Storefront API token for the store is needed."

/** A public storefront endpoint redirected to the store's `/password` page. */
export class StorePasswordError extends Error {
  constructor() {
    super(PASSWORD_PROTECTED_MESSAGE)
    this.name = 'StorePasswordError'
  }
}

/** Public facts about a store, read from `/meta.json` (or the Storefront API's `shop`). */
export interface StoreInfo {
  domain: string
  name: string
  description: string
  currency: string
  isShopify: boolean
}

/**
 * Reads the store's name, description and currency.
 * @param fetchImpl Replaces `safeFetch`; for tests.
 * @throws Error if the store is unreachable or isn't returning Shopify's meta format.
 */
export async function getStoreInfo(domain: string, fetchImpl?: typeof fetch): Promise<StoreInfo> {
  const meta = await getJson(`https://${domain}/meta.json`, metaSchema, undefined, fetchImpl)
  return {
    domain,
    name: meta.name ?? domain,
    // Store-controlled text that goes into every system prompt, so keep it short.
    description: (meta.description ?? '').slice(0, MAX_DESCRIPTION_CHARS),
    currency: meta.currency ?? 'USD',
    isShopify: Boolean(meta.myshopify_domain),
  }
}

/**
 * Searches the catalog with Shopify's predictive search, falling back to a catalog scan
 * when the theme has it disabled.
 * @param limit Maximum number of products to return.
 * @param signal Aborts the underlying requests.
 * @param fetchImpl Replaces `safeFetch`; for tests.
 */
export async function searchProducts(
  domain: string,
  query: string,
  limit = 6,
  signal?: AbortSignal,
  fetchImpl?: typeof fetch,
): Promise<ProductSummary[]> {
  const url =
    `https://${domain}/search/suggest.json?q=${encodeURIComponent(query)}` +
    `&resources[type]=product&resources[limit]=${limit}&resources[options][unavailable_products]=last`
  const data = await getJson(url, suggestSchema, signal, fetchImpl)
  const hits = data.resources?.results?.products ?? []
  if (hits.length > 0) {
    return hits.map((p) => ({
      productId: p.id,
      title: p.title,
      handle: p.handle,
      price: p.price,
      compareAtPrice: p.compare_at_price_max && p.compare_at_price_max !== '0.00' ? p.compare_at_price_max : null,
      available: Boolean(p.available),
      image: p.image ?? p.featured_image?.url ?? null,
      url: `https://${domain}/products/${p.handle}`,
      productType: p.type ?? '',
      tags: (p.tags ?? []).slice(0, 8),
      snippet: stripHtml(p.body ?? '').slice(0, 240),
    }))
  }
  return fallbackSearch(domain, query, limit, signal, fetchImpl)
}

/**
 * Which of the wanted option values a variant title (e.g. "Bubblegum / M") lacks.
 * Matching is case-insensitive and whole-value, so "M" doesn't match "Medium".
 * @returns The wanted values not present in the title.
 */
export function missingOptions(variantTitle: string, wanted: string[]): string[] {
  const have = new Set(variantTitle.split(' / ').map((o) => o.trim().toLowerCase()))
  return wanted.filter((w) => !have.has(w.trim().toLowerCase()))
}

/** Maps a `/products.json`-shaped product (also used by collection listings) to a card. */
function catalogToSummary(domain: string, p: z.infer<typeof catalogProductSchema>): ProductSummary {
  const v = p.variants?.[0]
  return {
    productId: p.id,
    title: p.title,
    handle: p.handle,
    price: v?.price ?? '',
    compareAtPrice: v?.compare_at_price ?? null,
    available: (p.variants ?? []).some((x) => x.available),
    image: p.images?.[0]?.src ?? null,
    url: `https://${domain}/products/${p.handle}`,
    productType: p.product_type ?? '',
    tags: (p.tags ?? []).slice(0, 8),
    snippet: stripHtml(p.body_html ?? '').slice(0, 240),
  }
}

/** Most products `/products.json` returns in one page; a catalog this size may have more. */
export const CATALOG_PAGE_SIZE = 250

/**
 * The first page of the store's public catalog (up to 250 products) as cards.
 * @throws Error if the catalog can't be fetched or parsed.
 */
export async function getCatalog(domain: string, signal?: AbortSignal, fetchImpl?: typeof fetch): Promise<ProductSummary[]> {
  const data = await getJson(`https://${domain}/products.json?limit=${CATALOG_PAGE_SIZE}`, catalogSchema, signal, fetchImpl)
  return (data.products ?? []).map((p) => catalogToSummary(domain, p))
}

/** Some themes disable predictive search; scan the public catalog instead. */
async function fallbackSearch(
  domain: string,
  query: string,
  limit: number,
  signal?: AbortSignal,
  fetchImpl?: typeof fetch,
): Promise<ProductSummary[]> {
  const data = await getJson(`https://${domain}/products.json?limit=250`, catalogSchema, signal, fetchImpl)
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const scored = (data.products ?? [])
    .map((p) => {
      const hay = `${p.title} ${p.product_type ?? ''} ${(p.tags ?? []).join(' ')} ${stripHtml(p.body_html ?? '')}`.toLowerCase()
      return { p, score: words.filter((w) => hay.includes(w)).length }
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
  return scored.map(({ p }) => catalogToSummary(domain, p))
}

/** Reads a `featured_image` (string or `{ src }`) as an absolute https URL, or null. */
export const imageUrl = (img: z.infer<typeof productJsSchema>['featured_image']): string | null => {
  const u = typeof img === 'string' ? img : img?.src
  if (!u) return null
  return u.startsWith('//') ? `https:${u}` : u
}

/**
 * Raw `/products/{handle}.js` data for one product.
 * @throws Error if the product doesn't exist or the response is malformed.
 */
export function getProductJs(domain: string, handle: string, signal?: AbortSignal, fetchImpl?: typeof fetch) {
  return getJson(`https://${domain}/products/${encodeURIComponent(handle)}.js`, productJsSchema, signal, fetchImpl)
}

/**
 * Full details for one product: description, options and up to 60 variants with ids and stock.
 * @throws Error if the product doesn't exist or the response is malformed.
 */
export async function getProductDetails(domain: string, handle: string, signal?: AbortSignal) {
  const p = await getJson(`https://${domain}/products/${encodeURIComponent(handle)}.js`, productJsSchema, signal)
  const cents = (n: number) => (n / 100).toFixed(2)
  return {
    title: p.title,
    handle: p.handle,
    url: `https://${domain}/products/${p.handle}`,
    description: stripHtml(p.description ?? '').slice(0, 2500),
    options: (p.options ?? []).map((o) => ({ name: o.name, values: o.values })),
    variants: (p.variants ?? []).slice(0, 60).map((v) => ({
      id: v.id,
      title: v.title,
      price: cents(v.price),
      available: Boolean(v.available),
    })),
    image: imageUrl(p.featured_image),
  }
}

// ---- Categories ----
// Shoppers say "categories"; Shopify calls them collections (/collections/...).

/** `/collections.json`: one entry per collection. */
export const collectionsSchema = z.looseObject({
  collections: z.array(
    z.looseObject({
      handle: z.string(),
      title: z.string(),
      description: z.string().nullish(),
      products_count: z.number().nullish(),
    }),
  ),
})

/** `/collections/{handle}.json`: a single collection's metadata. */
export const collectionSchema = z.looseObject({
  collection: z.looseObject({ handle: z.string(), title: z.string() }),
})

/**
 * Collections that exist for store plumbing rather than shopping: review-widget size groups,
 * fee products, page-builder and homepage sections, tests, and "everything" catch-alls.
 */
const INTERNAL_COLLECTION = /okendo|fees?-|frontpage|home-?page|landing|storefront|test|cart-|gift-with-purchase|kits?-menu|^all$|^all-products$|^every-product$|^shop-all$/

/** False for a collection that is store plumbing, such as the home page's. */
export const isShopperCategory = (handle: string): boolean => !INTERNAL_COLLECTION.test(handle)

/** A category as shown to the model. `handle` is what `browse_category` takes. */
export interface Category {
  name: string
  handle: string
  productCount: number | null
}

/**
 * Lists the store's shopper-facing categories (Shopify collections), skipping empty and
 * internal ones.
 * @throws Error if the store's collection list can't be fetched or parsed.
 */
export async function listCategories(domain: string, signal?: AbortSignal, fetchImpl?: typeof fetch): Promise<Category[]> {
  const data = await getJson(`https://${domain}/collections.json?limit=250`, collectionsSchema, signal, fetchImpl)
  return data.collections
    .filter((c) => c.products_count !== 0 && isShopperCategory(c.handle))
    .map((c) => ({ name: c.title, handle: c.handle, productCount: c.products_count ?? null }))
}

/**
 * Fetches the products in one category (Shopify collection) as cards.
 * @throws Error naming the handle if the store has no such category.
 */
export async function browseCategory(
  domain: string,
  handle: string,
  limit = 8,
  signal?: AbortSignal,
  fetchImpl?: typeof fetch,
): Promise<{ name: string; handle: string; products: ProductSummary[] }> {
  const safeHandle = encodeURIComponent(handle)
  let name: string
  try {
    const meta = await getJson(`https://${domain}/collections/${safeHandle}.json`, collectionSchema, signal, fetchImpl)
    name = meta.collection.title
  } catch (err) {
    if (/^404 /.test((err as Error).message)) {
      throw new Error(`No category "${handle}" in this store. Call list_categories and use one of its handles.`)
    }
    throw err
  }
  const data = await getJson(`https://${domain}/collections/${safeHandle}/products.json?limit=${limit}`, catalogSchema, signal, fetchImpl)
  return { name, handle, products: (data.products ?? []).map((p) => catalogToSummary(domain, p)) }
}
