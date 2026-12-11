// Server-only: `CatalogSource` and `MerchSource` on a store's public storefront endpoints
// (`/search/suggest.json`, `/products/{handle}.js`, `/collections*.json`, recommendations).
import type { z } from 'zod'
import {
  MIN_BUNDLE_ITEMS,
  RECOMMENDATION_LIMIT,
  bundleMainSchema,
  candidateFromCatalog,
  candidateFromProduct,
  catalogCandidatesSchema,
  recommendationsSchema,
  selectRelated,
  type Candidate,
} from './bundle'
import { CatalogError, matchesSelection, type CatalogProduct, type CatalogSource, type CatalogVariant, type ProductRef } from './catalog'
import type { MerchSource } from './merch'
import {
  CATALOG_PAGE_SIZE,
  StorePasswordError,
  browseCategory,
  getCatalog,
  getJson,
  getProductJs,
  imageUrl,
  listCategories,
  searchProducts,
  stripHtml,
  type Category,
  type productJsSchema,
} from './shopify'
import { BEST_SELLERS_FETCHED, pickBestSellerCategory } from './starter'

/** Options for the scraped sources. */
export interface ScrapedOptions {
  /** Used for every request instead of `safeFetch`; for tests. */
  fetch?: typeof fetch
}

/** Most variants the product tools list at once, so a huge product doesn't flood the model. */
const MAX_TOOL_VARIANTS = 100

/** Integer cents to "12.00". */
const cents = (n: number) => (n / 100).toFixed(2)

/** Maps `/products/{handle}.js` to the normalized product, with every variant the store returned. */
function fromProductJs(domain: string, p: z.infer<typeof productJsSchema>): CatalogProduct {
  const defs = p.options ?? []
  // Shopify's placeholder for a product with nothing to choose.
  const defaultOnly =
    defs.length === 0 || (defs.length === 1 && defs[0].values.length === 1 && /^default title$/i.test(defs[0].values[0]))
  const raw = p.variants ?? []
  const variants: CatalogVariant[] = raw.map((v) => ({
    id: v.id,
    title: defaultOnly ? '' : v.title,
    options: defaultOnly ? [] : (v.options ?? v.title.split(' / ')).slice(0, defs.length),
    price: cents(v.price),
    compareAtPrice: v.compare_at_price && v.compare_at_price > v.price ? cents(v.compare_at_price) : null,
    available: Boolean(v.available),
    image: imageUrl(v.featured_image),
    quantityAvailable: v.inventory_quantity ?? null,
  }))
  const byPrice = [...raw.keys()].sort((a, b) => raw[a].price - raw[b].price)
  const cheapest = variants[byPrice[0]]
  const dearest = variants[byPrice[byPrice.length - 1]]
  return {
    productId: p.id,
    handle: p.handle,
    title: p.title,
    url: `https://${domain}/products/${p.handle}`,
    productType: p.type ?? '',
    tags: (p.tags ?? []).slice(0, 8),
    description: stripHtml(p.description ?? '').slice(0, 2500),
    image: imageUrl(p.featured_image),
    priceMin: cheapest?.price ?? cents(0),
    priceMax: dearest?.price ?? cents(0),
    compareAtPrice: cheapest?.compareAtPrice ?? null,
    options: (defaultOnly ? [] : defs).map((o, i) => ({
      name: o.name,
      values: o.values.map((value) => ({ value, available: variants.some((v) => v.options[i] === value && v.available) })),
    })),
    variants,
    variantsComplete: true,
  }
}

/** Turns a failed `/products/{handle}.js` request into a `CatalogError` with a message safe to show. */
function productError(handle: string, err: unknown, signal?: AbortSignal): CatalogError {
  const message = (err as Error).message ?? ''
  const options = { cause: err }
  if (signal?.aborted) return new CatalogError('cancelled', 'The request was cancelled.', options)
  if (err instanceof StorePasswordError) return new CatalogError('unavailable', message, options)
  if (/^404 /.test(message)) {
    return new CatalogError('not_found', `No product "${handle}" in this store. Use a handle from search_products.`, options)
  }
  if (/^429 /.test(message)) return new CatalogError('rate_limited', 'The store is limiting requests. Try again shortly.', options)
  if (/^Timed out/.test(message)) return new CatalogError('timeout', 'The store took too long to answer.', options)
  if (/^Unexpected response/.test(message)) {
    return new CatalogError('bad_response', "The store sent product data we couldn't read.", options)
  }
  return new CatalogError('unavailable', "Couldn't reach the store.", options)
}

/**
 * One product with all its variants.
 * @throws CatalogError
 */
async function loadProduct(domain: string, handle: string, options: ScrapedOptions, signal?: AbortSignal): Promise<CatalogProduct> {
  try {
    return fromProductJs(domain, await getProductJs(domain, handle, signal, options.fetch))
  } catch (err) {
    throw productError(handle, err, signal)
  }
}

/** The product with at most `MAX_TOOL_VARIANTS` of its variants, saying whether any were left out. */
function withVariants(product: CatalogProduct, variants: CatalogVariant[]): CatalogProduct {
  const listed = variants.slice(0, MAX_TOOL_VARIANTS)
  return { ...product, variants: listed, variantsComplete: listed.length === product.variants.length }
}

/**
 * Product search and lookup on the scraped endpoints. `getProduct` lists at most 100 variants
 * (after filtering by the selection) and says so with `variantsComplete: false`.
 * @param domain A store domain already validated with `normaliseDomain`.
 */
export function createScrapedCatalog(domain: string, options: ScrapedOptions = {}): CatalogSource {
  return {
    kind: 'scraped',
    search: (query, limit, signal) => searchProducts(domain, query, limit, signal, options.fetch),
    async getProduct(ref, selected, signal) {
      const product = await loadProduct(domain, ref.handle, options, signal)
      return withVariants(
        product,
        product.variants.filter((v) => matchesSelection(product, v, selected)),
      )
    },
    // One request per product: the storefront has no bulk lookup.
    async getProducts(refs, signal) {
      const results = await Promise.all(
        refs.map(async (ref) => {
          try {
            const product = await loadProduct(domain, ref.handle, options, signal)
            return withVariants(product, product.variants)
          } catch (err) {
            if (err instanceof CatalogError && err.code === 'not_found') return null
            throw err
          }
        }),
      )
      const missing: ProductRef[] = refs.filter((_, i) => results[i] === null)
      return { products: results.filter((p) => p !== null), missing }
    },
  }
}

/**
 * The main product and what might go with it: Shopify's recommendations; if they are empty, fail
 * or leave fewer than `MIN_BUNDLE_ITEMS` usable items, topped up with products of the same type.
 * @throws Error if the main product can't be loaded.
 */
async function bundleCandidates(domain: string, handle: string, options: ScrapedOptions, signal?: AbortSignal) {
  const url = `https://${domain}/products/${encodeURIComponent(handle)}.js`
  const main = candidateFromProduct(await getJson(url, bundleMainSchema, signal, options.fetch))
  if (main.variants.length === 0) return { main, related: [], source: 'none' as const }
  const usable = (candidates: Candidate[]) => selectRelated(domain, main, undefined, candidates)

  let related: Candidate[] = []
  try {
    const recs = await getJson(
      `https://${domain}/recommendations/products.json?product_id=${main.id}&limit=${RECOMMENDATION_LIMIT}`,
      recommendationsSchema,
      signal,
      options.fetch,
    )
    related = (recs.products ?? []).map(candidateFromProduct)
  } catch (err) {
    if (signal?.aborted) throw err
    console.warn(`[bundle] recommendations unavailable for ${domain}/${handle}:`, (err as Error).message)
  }
  if (usable(related).length >= MIN_BUNDLE_ITEMS) return { main, related, source: 'recommendations' as const }

  // Fallback: other products of the same type (e.g. other harnesses), after any usable recommendation.
  const good = new Set(usable(related).map((line) => line.handle))
  related = related.filter((c) => good.has(c.handle))
  if (main.type) {
    try {
      const catalog = await getJson(`https://${domain}/products.json?limit=250`, catalogCandidatesSchema, signal, options.fetch)
      const sameType = (catalog.products ?? [])
        .map(candidateFromCatalog)
        .filter((c) => c.type.toLowerCase() === main.type.toLowerCase())
      related = [...related, ...sameType]
    } catch (err) {
      if (signal?.aborted) throw err
      console.warn(`[bundle] category fallback failed for ${domain}/${handle}:`, (err as Error).message)
    }
  }
  return { main, related, source: usable(related).length > 0 ? ('category' as const) : ('none' as const) }
}

/**
 * Merchandising data on the scraped endpoints.
 * @param domain A store domain already validated with `normaliseDomain`.
 */
export function createScrapedMerch(domain: string, options: ScrapedOptions = {}): MerchSource {
  return {
    kind: 'scraped',
    listCategories: (signal) => listCategories(domain, signal, options.fetch),
    browseCategory: (handle, limit, signal) => browseCategory(domain, handle, limit, signal, options.fetch),
    // A missing category list or best-seller category only loses the best-seller shelf.
    async starterInputs(signal) {
      const [catalog, categories] = await Promise.all([
        getCatalog(domain, signal, options.fetch),
        listCategories(domain, signal, options.fetch).catch(() => [] as Category[]),
      ])
      const best = pickBestSellerCategory(categories)
      const bestSellers = best
        ? await browseCategory(domain, best.handle, BEST_SELLERS_FETCHED, signal, options.fetch).then(
            ({ name, products }) => ({ name, products }),
            () => undefined,
          )
        : undefined
      return { catalog, catalogCapped: catalog.length >= CATALOG_PAGE_SIZE, bestSellers, categories }
    },
    productByHandle: (handle, signal) => loadProduct(domain, handle, options, signal),
    searchForSiblings: (query, limit, signal) => searchProducts(domain, query, limit, signal, options.fetch),
    bundleCandidates: (handle, signal) => bundleCandidates(domain, handle, options, signal),
  }
}
