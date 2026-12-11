// Server-only: `CatalogSource` and `MerchSource` on the Shopify Storefront API, for the one store
// the server holds a token for. Unlike the public storefront endpoints, the API still answers when
// the store is password-protected.
//
// The store a request is about is chosen by the visitor, so the token is only ever sent to the
// domain named in SHOPIFY_STORE_DOMAIN: never to another store, never along a redirect. It must
// not appear in anything returned to the browser, in an error or in a log line.
//
// `dotenv/config` is imported here so `.env` is loaded before the first page load reads the
// settings, not only once the chat route has been imported.
import 'dotenv/config'
import { z } from 'zod'
import { fromGid, toGid } from '../shared/gid'
import type { ProductSummary } from '../shared/tools'
import { MIN_BUNDLE_ITEMS, RECOMMENDATION_LIMIT, selectRelated, type Candidate } from './bundle'
import {
  CatalogError,
  matchesSelection,
  type CatalogErrorCode,
  type CatalogErrorOptions,
  type CatalogProduct,
  type CatalogSource,
  type CatalogVariant,
} from './catalog'
import { BodyTooLargeError, readTextCapped } from './limits'
import type { MerchSource } from './merch'
import { safeFetch } from './safe-fetch'
import {
  CATALOG_PAGE_SIZE,
  MAX_DESCRIPTION_CHARS,
  MAX_RESPONSE_BYTES,
  REQUEST_TIMEOUT_MS,
  isShopperCategory,
  normaliseDomain,
  stripHtml,
  type Category,
  type StoreInfo,
} from './shopify'
import { BEST_SELLERS_FETCHED } from './starter'

/** Storefront API version every request uses. */
export const STOREFRONT_API_VERSION = '2026-10'

/** What is needed to call one store's Storefront API. */
export interface StorefrontConfig {
  /** The store's domain, as `normaliseDomain` returns it. */
  domain: string
  accessToken: string
  /** Decides the header: `Shopify-Storefront-Private-Token` or `X-Shopify-Storefront-Access-Token`. */
  tokenType: 'public' | 'private'
  /** Used instead of `safeFetch`; for tests. */
  fetch?: typeof fetch
}

/**
 * The Storefront settings for `domain`, or null when the server has no token for exactly that
 * store: SHOPIFY_STORE_DOMAIN (a domain or URL, any case) must equal `domain`, and
 * SHOPIFY_STOREFRONT_PRIVATE_TOKEN (preferred) or SHOPIFY_STOREFRONT_PUBLIC_TOKEN must be set.
 * A `www.` or sub-domain variant is a different domain. Never throws.
 * @param domain A store domain already validated with `normaliseDomain`.
 */
export function storefrontConfigFor(
  domain: string,
  env: Record<string, string | undefined> = process.env,
  options: { fetch?: typeof fetch } = {},
): StorefrontConfig | null {
  let configured: string
  try {
    configured = normaliseDomain(env.SHOPIFY_STORE_DOMAIN ?? '')
  } catch {
    return null
  }
  if (configured !== domain) return null
  const privateToken = env.SHOPIFY_STOREFRONT_PRIVATE_TOKEN?.trim()
  const accessToken = privateToken || env.SHOPIFY_STOREFRONT_PUBLIC_TOKEN?.trim()
  if (!accessToken) return null
  return { domain, accessToken, tokenType: privateToken ? 'private' : 'public', fetch: options.fetch }
}

/**
 * Nullable fields a token may be refused without the request being a failure: they need extra
 * scopes. `tags` needs one too, but is non-null, so a refusal takes the whole product with it and
 * the query is sent again without it.
 */
const OPTIONAL_FIELDS = new Set(['quantityAvailable'])

const responseSchema = z.looseObject({
  data: z.unknown(),
  errors: z
    .array(
      z.looseObject({
        message: z.string().nullish(),
        path: z.array(z.union([z.string(), z.number()])).nullish(),
        extensions: z.looseObject({ code: z.string().nullish() }).nullish(),
      }),
    )
    .nullish(),
})

type GraphQLError = NonNullable<z.infer<typeof responseSchema>['errors']>[number]

/** The field an ACCESS_DENIED error is about, or undefined for any other error. */
function deniedField({ extensions, path }: GraphQLError): string | undefined {
  const field = path?.findLast((part) => typeof part === 'string')
  return extensions?.code === 'ACCESS_DENIED' && typeof field === 'string' ? field : undefined
}

const TAGS_FIELD = /\btags\b/g

/**
 * One GraphQL request to `https://{domain}/api/{version}/graphql.json`, without following
 * redirects. Errors that only deny the inventory count (the token lacks that scope; it comes back
 * null) are not failures. If `tags` is denied, the query is sent once more without it.
 * @param schema Describes the expected `data`.
 * @throws CatalogError 'unavailable' (token refused, redirect, other HTTP status, network failure,
 * GraphQL errors), 'rate_limited' (HTTP 429), 'timeout', 'cancelled' or 'bad_response' (too large,
 * not JSON, not matching `schema`). Neither the message nor the cause contains the token.
 */
export async function storefrontQuery<T>(
  config: StorefrontConfig,
  query: string,
  variables: Record<string, unknown>,
  schema: z.ZodType<T>,
  signal?: AbortSignal,
): Promise<T> {
  /**
   * The error to throw. `detail` is for the server log only. It may quote the store or the HTTP
   * library, either of which could echo the token, so the token is removed and the original error
   * object is never attached.
   */
  const fail = (code: CatalogErrorCode, message: string, detail?: string, options: CatalogErrorOptions = {}) => {
    const cause = detail ? new Error(detail.split(config.accessToken).join('[redacted]').slice(0, 500)) : undefined
    return new CatalogError(code, message, { ...options, cause })
  }
  const cancelled = () => fail('cancelled', 'The request was cancelled.')
  if (signal?.aborted) throw cancelled()
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const tokenHeader = config.tokenType === 'private' ? 'Shopify-Storefront-Private-Token' : 'X-Shopify-Storefront-Access-Token'

  let text: string
  try {
    const res = await (config.fetch ?? safeFetch)(`https://${config.domain}/api/${STOREFRONT_API_VERSION}/graphql.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', [tokenHeader]: config.accessToken },
      body: JSON.stringify({ query, variables }),
      // A redirect would carry the token to wherever the store points.
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      if (res.status === 429) {
        const header = res.headers.get('retry-after')?.trim() ?? ''
        throw fail('rate_limited', 'The store is limiting requests. Try again shortly.', undefined, {
          retryAfterSeconds: /^\d+$/.test(header) ? Number(header) : undefined,
        })
      }
      const message =
        res.status === 401 || res.status === 403
          ? 'The store refused the Storefront API token.'
          : "Couldn't reach the store's Storefront API."
      throw fail('unavailable', message, `HTTP ${res.status} from the Storefront API of ${config.domain}`)
    }
    text = await readTextCapped(res.body, MAX_RESPONSE_BYTES)
  } catch (err) {
    if (signal?.aborted) throw cancelled()
    if (timeout.aborted) throw fail('timeout', 'The store took too long to answer.')
    if (err instanceof CatalogError) throw err
    const { message, cause } = err as Error
    if (err instanceof BodyTooLargeError) throw fail('bad_response', 'The store sent more data than we can read.', message)
    const reason = cause instanceof Error ? ` (${cause.message})` : ''
    throw fail('unavailable', "Couldn't reach the store's Storefront API.", `${message}${reason}`)
  }

  const unreadable = "The store sent product data we couldn't read."
  let body: z.infer<typeof responseSchema>
  try {
    body = responseSchema.parse(JSON.parse(text))
  } catch {
    // The parser's message quotes the body, so it is left out.
    throw fail('bad_response', unreadable, 'The Storefront API response is not the expected JSON')
  }
  const errors = body.errors ?? []
  const withoutTags = query.replace(TAGS_FIELD, '')
  if (withoutTags !== query && errors.some((e) => deniedField(e) === 'tags')) {
    return storefrontQuery(config, withoutTags, variables, schema, signal)
  }
  if (errors.length > 0 && (!body.data || !errors.every((e) => OPTIONAL_FIELDS.has(deniedField(e) ?? '')))) {
    const detail = errors.map((e) => e.message ?? 'unknown error').join('; ')
    throw fail('unavailable', "The store's Storefront API reported an error.", `Storefront API: ${detail}`)
  }
  const parsed = schema.safeParse(body.data)
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
    throw fail('bad_response', unreadable, issues.join('; '))
  }
  return parsed.data
}

// ---- Queries and the shapes they return ----

const MONEY = 'amount currencyCode'
/** What a product card needs. */
const CARD = `id handle title productType tags availableForSale
  description(truncateAt: ${MAX_DESCRIPTION_CHARS})
  featuredImage { url }
  priceRange { minVariantPrice { ${MONEY} } maxVariantPrice { ${MONEY} } }
  compareAtPriceRange { minVariantPrice { ${MONEY} } maxVariantPrice { ${MONEY} } }`
const VARIANT = `id title availableForSale quantityAvailable
  price { ${MONEY} } compareAtPrice { ${MONEY} }
  selectedOptions { name value }
  image { url }`
/** A whole product with its first `variants` variants. */
const full = (variants: number) => `id handle title productType tags availableForSale description
  featuredImage { url }
  priceRange { minVariantPrice { ${MONEY} } maxVariantPrice { ${MONEY} } }
  options { name optionValues { name } }
  variants(first: ${variants}) { nodes { ${VARIANT} } pageInfo { hasNextPage } }`

/** Most variants of one product Shopify returns at once. */
const MAX_VARIANTS = 250
/** Most variants of a suggested product that are looked at for a bundle. */
const BUNDLE_VARIANTS = 50
/** Most variants the product tools list at once, so a huge product doesn't flood the model. */
const MAX_TOOL_VARIANTS = 100
/** Most collections read for the category list (Shopify's page limit). */
const MAX_COLLECTIONS = 250
/** Most products of the same type looked at when too little is recommended. */
const SAME_TYPE_FETCHED = 20

const money = z.object({ amount: z.string(), currencyCode: z.string() })
const image = z.object({ url: z.string() }).nullish()

const cardSchema = z.object({
  id: z.string(),
  handle: z.string(),
  title: z.string(),
  productType: z.string().nullish(),
  tags: z.array(z.string()).nullish(),
  availableForSale: z.boolean(),
  description: z.string().nullish(),
  featuredImage: image,
  priceRange: z.object({ minVariantPrice: money, maxVariantPrice: money }),
  compareAtPriceRange: z.object({ minVariantPrice: money, maxVariantPrice: money }).nullish(),
})

const variantSchema = z.object({
  id: z.string(),
  title: z.string(),
  availableForSale: z.boolean(),
  quantityAvailable: z.number().nullish(),
  price: money,
  compareAtPrice: money.nullish(),
  selectedOptions: z.array(z.object({ name: z.string(), value: z.string() })),
  image,
})

const productSchema = cardSchema.omit({ compareAtPriceRange: true }).extend({
  options: z.array(z.object({ name: z.string(), optionValues: z.array(z.object({ name: z.string() })) })),
  variants: z.object({ nodes: z.array(variantSchema), pageInfo: z.object({ hasNextPage: z.boolean() }) }),
})

type RawCard = z.infer<typeof cardSchema>
type RawProduct = z.infer<typeof productSchema>

const connection = <T extends z.ZodType>(node: T) => z.object({ nodes: z.array(node) })

// ---- Mapping ----

/** A Storefront amount ("36.0") as "36.00", in any currency, like bundles and the storefront JSON. */
const price = ({ amount }: z.infer<typeof money>): string => Number(amount).toFixed(2)

/** The compare-at price, only when higher than the price. Shopify sends 0 for "none". */
const compareAt = (now: z.infer<typeof money>, was: z.infer<typeof money> | null | undefined): string | null =>
  was && Number(was.amount) > Number(now.amount) ? price(was) : null

const productUrl = (domain: string, handle: string) => `https://${domain}/products/${handle}`

/**
 * The compare-at price for a card. The two ranges don't say which variant an amount belongs to, and
 * variants can't be asked for by price, so it is shown only when every variant has the same price
 * and the same compare-at price.
 */
function cardCompareAt({ priceRange, compareAtPriceRange: was }: RawCard): string | null {
  const same = (a: z.infer<typeof money>, b: z.infer<typeof money>) => Number(a.amount) === Number(b.amount)
  if (!was || !same(priceRange.minVariantPrice, priceRange.maxVariantPrice)) return null
  return same(was.minVariantPrice, was.maxVariantPrice) ? compareAt(priceRange.minVariantPrice, was.minVariantPrice) : null
}

function toCard(domain: string, p: RawCard): ProductSummary {
  return {
    productId: fromGid('Product', p.id),
    title: p.title,
    handle: p.handle,
    price: price(p.priceRange.minVariantPrice),
    compareAtPrice: cardCompareAt(p),
    available: p.availableForSale,
    image: p.featuredImage?.url ?? null,
    url: productUrl(domain, p.handle),
    productType: p.productType ?? '',
    tags: (p.tags ?? []).slice(0, 8),
    snippet: stripHtml(p.description ?? '').replace(/\s+/g, ' ').slice(0, 240),
  }
}

/** Shopify's placeholder for a product with nothing to choose. */
const isDefaultOnly = ({ options }: RawProduct) =>
  options.length === 0 ||
  (options.length === 1 && options[0].optionValues.length === 1 && /^default title$/i.test(options[0].optionValues[0].name))

function toProduct(domain: string, p: RawProduct): CatalogProduct {
  const defs = isDefaultOnly(p) ? [] : p.options
  const complete = !p.variants.pageInfo.hasNextPage
  const variants: CatalogVariant[] = p.variants.nodes.map((v) => ({
    id: fromGid('ProductVariant', v.id),
    title: defs.length === 0 ? '' : v.title,
    // In the product's option order.
    options: defs.map((o) => v.selectedOptions.find((s) => s.name === o.name)?.value ?? ''),
    price: price(v.price),
    compareAtPrice: compareAt(v.price, v.compareAtPrice),
    available: v.availableForSale,
    image: v.image?.url ?? null,
    quantityAvailable: v.quantityAvailable ?? null,
  }))
  // The sale to show is that of the variant the lowest price belongs to, which may not have been read.
  const cheapest = variants.find((v) => v.price === price(p.priceRange.minVariantPrice))
  return {
    productId: fromGid('Product', p.id),
    handle: p.handle,
    title: p.title,
    url: productUrl(domain, p.handle),
    productType: p.productType ?? '',
    tags: (p.tags ?? []).slice(0, 8),
    description: stripHtml(p.description ?? '').slice(0, 2500),
    image: p.featuredImage?.url ?? null,
    priceMin: price(p.priceRange.minVariantPrice),
    priceMax: price(p.priceRange.maxVariantPrice),
    compareAtPrice: cheapest?.compareAtPrice ?? null,
    options: defs.map((o, i) => ({
      name: o.name,
      values: o.optionValues.map(({ name }) => {
        const inStock = variants.some((v) => v.options[i] === name && v.available)
        // With variants left unread, one of them may be in stock.
        return { value: name, available: inStock ? true : complete ? false : null }
      }),
    })),
    variants,
    variantsComplete: complete,
  }
}

function toCandidate(p: RawProduct): Candidate {
  return {
    id: fromGid('Product', p.id),
    title: p.title,
    handle: p.handle,
    type: p.productType ?? '',
    tags: p.tags ?? [],
    image: p.featuredImage?.url ?? null,
    optionNames: p.options.map((o) => o.name),
    variants: p.variants.nodes.map((v) => ({
      id: fromGid('ProductVariant', v.id),
      title: v.title,
      price: v.price.amount,
      compare_at_price: v.compareAtPrice?.amount ?? null,
      available: v.availableForSale,
      options: v.selectedOptions.map((s) => s.value),
      featured_image: v.image?.url ?? null,
    })),
  }
}

// ---- Store info ----

const shopSchema = z.object({
  shop: z.object({
    name: z.string(),
    description: z.string().nullish(),
    paymentSettings: z.object({ currencyCode: z.string() }),
  }),
})

/**
 * The store's name, description (at most 300 characters) and currency, from `shop`.
 * @throws CatalogError
 */
export async function getShopInfo(config: StorefrontConfig, signal?: AbortSignal): Promise<StoreInfo> {
  const { shop } = await storefrontQuery(
    config,
    'query Shop { shop { name description paymentSettings { currencyCode } } }',
    {},
    shopSchema,
    signal,
  )
  return {
    domain: config.domain,
    name: shop.name,
    description: (shop.description ?? '').slice(0, MAX_DESCRIPTION_CHARS),
    currency: shop.paymentSettings.currencyCode,
    isShopify: true,
  }
}

// ---- Merchandising ----

/** Each collection with at most one product: enough to tell an empty one apart. */
const COLLECTIONS = `collections(first: ${MAX_COLLECTIONS}) { nodes { handle title products(first: 1) { nodes { id } } } }`
const collectionsSchema = connection(z.object({ handle: z.string(), title: z.string(), products: connection(z.object({ id: z.string() })) }))

/** The shopper-facing, non-empty collections. The API doesn't count a collection's products. */
const toCategories = (collections: z.infer<typeof collectionsSchema>): Category[] =>
  collections.nodes
    .filter((c) => c.products.nodes.length > 0 && isShopperCategory(c.handle))
    .map((c) => ({ name: c.title, handle: c.handle, productCount: null }))

const noProduct = (handle: string) =>
  new CatalogError('not_found', `No product "${handle}" in this store. Use a handle from search_products.`)

/** Product search, shared by the catalog and the picker's sibling search. */
async function search(config: StorefrontConfig, query: string, limit: number, signal?: AbortSignal): Promise<ProductSummary[]> {
  const data = await storefrontQuery(
    config,
    `query Search($query: String!, $first: Int!) {
      search(query: $query, first: $first, types: [PRODUCT], unavailableProducts: LAST) { nodes { ... on Product { ${CARD} } } }
    }`,
    { query, first: Math.max(1, Math.min(limit, 50)) },
    z.object({ search: connection(cardSchema) }),
    signal,
  )
  return data.search.nodes.map((p) => toCard(config.domain, p))
}

/**
 * The main product and what might go with it: Shopify's complementary products; if fewer than
 * `MIN_BUNDLE_ITEMS` are usable, related ones too; if still too few, products of the same type.
 */
async function bundleCandidates(config: StorefrontConfig, handle: string, signal?: AbortSignal) {
  const recommended = z.array(productSchema).nullish()
  const data = await storefrontQuery(
    config,
    `query Bundle($handle: String!) {
      product(handle: $handle) { ${full(MAX_VARIANTS)} }
      complementary: productRecommendations(productHandle: $handle, intent: COMPLEMENTARY) { ${full(BUNDLE_VARIANTS)} }
      related: productRecommendations(productHandle: $handle, intent: RELATED) { ${full(BUNDLE_VARIANTS)} }
    }`,
    { handle },
    z.object({ product: productSchema.nullable(), complementary: recommended, related: recommended }),
    signal,
  )
  if (!data.product) throw noProduct(handle)
  const main = toCandidate(data.product)
  if (main.variants.length === 0) return { main, related: [], source: 'none' as const }
  const usable = (candidates: Candidate[]) => selectRelated(config.domain, main, undefined, candidates)

  let related = (data.complementary ?? []).slice(0, RECOMMENDATION_LIMIT).map(toCandidate)
  if (usable(related).length < MIN_BUNDLE_ITEMS) {
    related = [...related, ...(data.related ?? []).slice(0, RECOMMENDATION_LIMIT).map(toCandidate)]
  }
  if (usable(related).length >= MIN_BUNDLE_ITEMS) return { main, related, source: 'recommendations' as const }

  const good = new Set(usable(related).map((line) => line.handle))
  related = related.filter((c) => good.has(c.handle))
  if (main.type) {
    try {
      const sameType = await storefrontQuery(
        config,
        `query SameType($query: String!) { products(first: ${SAME_TYPE_FETCHED}, query: $query) { nodes { ${full(BUNDLE_VARIANTS)} } } }`,
        { query: `product_type:'${main.type.replace(/['\\]/g, '\\$&')}'` },
        z.object({ products: connection(productSchema) }),
        signal,
      )
      related = [...related, ...sameType.products.nodes.map(toCandidate)]
    } catch (err) {
      if (signal?.aborted) throw err
      console.warn(`[bundle] category fallback failed for ${config.domain}/${handle}:`, (err as Error).message)
    }
  }
  return { main, related, source: usable(related).length > 0 ? ('category' as const) : ('none' as const) }
}

/**
 * Merchandising data from the Storefront API, one request per call (bundle candidates may take
 * more when the store has no complementary products).
 */
export function createStorefrontMerch(config: StorefrontConfig): MerchSource {
  const { domain } = config
  return {
    kind: 'storefront',
    async listCategories(signal) {
      const data = await storefrontQuery(
        config,
        `query Categories { ${COLLECTIONS} }`,
        {},
        z.object({ collections: collectionsSchema }),
        signal,
      )
      return toCategories(data.collections)
    },
    async browseCategory(handle, limit, signal) {
      const { collection } = await storefrontQuery(
        config,
        `query Category($handle: String!, $first: Int!) {
          collection(handle: $handle) { handle title products(first: $first) { nodes { ${CARD} } } }
        }`,
        { handle, first: Math.max(1, Math.min(limit, 50)) },
        z.object({ collection: z.object({ handle: z.string(), title: z.string(), products: connection(cardSchema) }).nullable() }),
        signal,
      )
      if (!collection) throw new Error(`No category "${handle}" in this store. Call list_categories and use one of its handles.`)
      return { name: collection.title, handle, products: collection.products.nodes.map((p) => toCard(domain, p)) }
    },
    async starterInputs(signal) {
      const data = await storefrontQuery(
        config,
        `query Starter {
          catalog: products(first: ${CATALOG_PAGE_SIZE}) { nodes { ${CARD} } pageInfo { hasNextPage } }
          best: products(first: ${BEST_SELLERS_FETCHED}, sortKey: BEST_SELLING) { nodes { ${CARD} } }
          ${COLLECTIONS}
        }`,
        {},
        z.object({
          catalog: connection(cardSchema).extend({ pageInfo: z.object({ hasNextPage: z.boolean() }) }),
          best: connection(cardSchema),
          collections: collectionsSchema,
        }),
        signal,
      )
      return {
        catalog: data.catalog.nodes.map((p) => toCard(domain, p)),
        catalogCapped: data.catalog.pageInfo.hasNextPage,
        bestSellers: { name: 'Best sellers', products: data.best.nodes.map((p) => toCard(domain, p)) },
        categories: toCategories(data.collections),
      }
    },
    async productByHandle(handle, signal) {
      const { product } = await storefrontQuery(
        config,
        `query Product($handle: String!) { product(handle: $handle) { ${full(MAX_VARIANTS)} } }`,
        { handle },
        z.object({ product: productSchema.nullable() }),
        signal,
      )
      if (!product) throw noProduct(handle)
      return toProduct(domain, product)
    },
    searchForSiblings: (query, limit, signal) => search(config, query, limit, signal),
    bundleCandidates: (handle, signal) => bundleCandidates(config, handle, signal),
  }
}

// ---- Product tools ----

/** The product with at most `MAX_TOOL_VARIANTS` of `variants`, saying whether any were left out. */
function withVariants(product: CatalogProduct, variants: CatalogVariant[]): CatalogProduct {
  const listed = variants.slice(0, MAX_TOOL_VARIANTS)
  return { ...product, variants: listed, variantsComplete: product.variantsComplete && listed.length === product.variants.length }
}

/**
 * Product search and lookup on the Storefront API; the fallback behind UCP for a store with a
 * token. Like the scraped catalog, `getProduct` lists at most 100 variants after filtering by the
 * selection. `getProducts` makes one request however many refs it is given.
 */
export function createStorefrontCatalog(config: StorefrontConfig): CatalogSource {
  const { domain } = config
  return {
    kind: 'storefront',
    search: (query, limit, signal) => search(config, query, limit, signal),
    async getProduct(ref, selected, signal) {
      const data = await storefrontQuery(
        config,
        `query ProductById($id: ID!) { product(id: $id) { ${full(MAX_VARIANTS)} } }`,
        { id: toGid('Product', ref.productId) },
        z.object({ product: productSchema.nullable() }),
        signal,
      )
      if (!data.product) throw noProduct(ref.handle)
      const product = toProduct(domain, data.product)
      return withVariants(
        product,
        product.variants.filter((v) => matchesSelection(product, v, selected)),
      )
    },
    async getProducts(refs, signal) {
      const { nodes } = await storefrontQuery(
        config,
        `query ProductsById($ids: [ID!]!) { nodes(ids: $ids) { ... on Product { ${full(MAX_TOOL_VARIANTS)} } } }`,
        { ids: refs.map((ref) => toGid('Product', ref.productId)) },
        z.object({ nodes: z.array(productSchema.nullable()) }),
        signal,
      )
      const found = new Map(nodes.flatMap((p) => (p ? [[fromGid('Product', p.id), toProduct(domain, p)] as const] : [])))
      return {
        products: refs.flatMap((ref) => {
          const product = found.get(ref.productId)
          return product ? [withVariants(product, product.variants)] : []
        }),
        missing: refs.filter((ref) => !found.has(ref.productId)),
      }
    },
  }
}
