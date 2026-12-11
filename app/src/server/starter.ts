// Server-only: the welcome shelf and starter chips, built from the store's catalog in code, so
// the shopper sees real products before the model has said anything.
import type { ProductSummary } from '../shared/tools'
import type { Category } from './shopify'
import type { MerchSource } from './merch'
import { splitTitle } from './options'
import { TtlCache } from './limits'

/** What the page shows under the greeting before the first message. */
export interface Starter {
  /** Shelf heading, e.g. the store's "Best Sellers" category name or "On sale now". */
  label: string
  /** Up to 8 in-stock products with photos. */
  products: ProductSummary[]
  /** Products read from the catalog's first page. */
  productCount: number
  /** True when the first page was full, so the store has at least `productCount` products. */
  productCountCapped: boolean
  /** Shopper-facing categories (collections). */
  categoryCount: number
  /** Up to 4 chips that fit the store's own catalog. */
  suggestions: string[]
}

/** Most products on the shelf. */
export const SHELF_SIZE = 8
/** Best sellers fetched: enough to fill the shelf after colourways of one product are merged. */
export const BEST_SELLERS_FETCHED = 30
/** Fewest products that make a shelf worth showing under a label. */
const MIN_SHELF = 4

/** Product types that aren't merchandise a shopper would ask about. */
const NOT_MERCHANDISE = /\b(gift ?cards?|shipping|insurance|warranty|protection|samples?|donations?|fees?)\b/i
/** Placeholder product types themes and apps leave behind; they say nothing about the store. */
const PLACEHOLDER_TYPE = /^(content|default|products?|misc|other|all|test|hidden|bundles?|none|n\/a)$/i

/** Handles of best-seller lists, best first: exact, then prefixed ("best-sellers-shop"), then anywhere. */
const BEST_SELLER_HANDLES = [/^(best-?sellers?|bestsellers?)$/, /^(best-?sellers?|bestsellers?)-/, /(^|-)(best-?sellers?|bestsellers?)(-|$)/]

/** The store's best-seller category, if it has a non-empty one. */
export function pickBestSellerCategory(categories: Category[]): Category | undefined {
  for (const re of BEST_SELLER_HANDLES) {
    const hit = categories.find((c) => c.productCount !== 0 && re.test(c.handle))
    if (hit) return hit
  }
  return undefined
}

/** In stock, with a photo: the only products worth putting on a first screen. */
const showable = (p: ProductSummary) => p.available && Boolean(p.image)
const onSale = (p: ProductSummary) => p.compareAtPrice !== null && Number(p.compareAtPrice) > Number(p.price)

/**
 * One product per base title. Stores like Featherstep list each colour as its own product
 * ("Tree Breezer - Navy", "Tree Breezer - Mist"), which would fill the shelf with one shoe.
 */
function onePerProduct(products: ProductSummary[]): ProductSummary[] {
  const seen = new Set<string>()
  return products.filter((p) => {
    const base = splitTitle(p.title).base.toLowerCase()
    if (seen.has(base)) return false
    seen.add(base)
    return true
  })
}

/** A best-seller category's own name when it reads like one ("Best Sellers"), else a plain label. */
const bestSellerLabel = (name: string) => (/^best[\s-]?sellers?$/i.test(name.trim()) ? name.trim() : 'Best sellers')

/** One product of each type in turn, so the shelf shows the store's range. */
function mixTypes(products: ProductSummary[]): ProductSummary[] {
  const byType = new Map<string, ProductSummary[]>()
  for (const p of products) byType.set(p.productType, [...(byType.get(p.productType) ?? []), p])
  const queues = [...byType.values()]
  const out: ProductSummary[] = []
  for (let round = 0; out.length < products.length; round++) {
    for (const q of queues) if (q[round]) out.push(q[round])
  }
  return out
}

/**
 * Chooses the welcome shelf: the store's best-seller category under its own name, else items on
 * sale, else a mix of product types.
 * @param bestSellers The best-seller category's name and products, when the store has one.
 */
export function pickShelf(catalog: ProductSummary[], bestSellers?: { name: string; products: ProductSummary[] }): { label: string; products: ProductSummary[] } {
  const best = onePerProduct((bestSellers?.products ?? []).filter(showable))
  if (bestSellers && best.length >= MIN_SHELF) return { label: bestSellerLabel(bestSellers.name), products: best.slice(0, SHELF_SIZE) }
  const inStock = onePerProduct(catalog.filter((p) => showable(p) && !NOT_MERCHANDISE.test(p.productType)))
  const sale = inStock.filter(onSale)
  if (sale.length >= MIN_SHELF) return { label: 'On sale now', products: sale.slice(0, SHELF_SIZE) }
  return { label: 'From the shop', products: mixTypes(inStock).slice(0, SHELF_SIZE) }
}

/** Round gift budgets, in the store's currency units. */
const BUDGETS = [25, 50, 75, 100, 150, 200, 250, 500, 1000]

/**
 * A round gift budget just above the typical (median) price.
 * @param prices Prices as Shopify prints them, e.g. "36.00".
 * @returns The budget, or null when there are no prices.
 */
export function giftBudget(prices: string[]): number | null {
  const nums = prices.map(Number).filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b)
  if (nums.length === 0) return null
  const median = nums[Math.floor((nums.length - 1) / 2)]
  return BUDGETS.find((b) => b > median) ?? BUDGETS[BUDGETS.length - 1]
}

const isMerch = (p: ProductSummary) => !NOT_MERCHANDISE.test(p.productType) && !NOT_MERCHANDISE.test(p.title)

/** The most common real product type, or undefined when none is set. */
function topType(products: ProductSummary[]): string | undefined {
  const counts = new Map<string, number>()
  for (const p of products) {
    const t = p.productType.trim()
    if (t && !PLACEHOLDER_TYPE.test(t)) counts.set(t, (counts.get(t) ?? 0) + 1)
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0]
}

/**
 * Up to 4 starter chips that fit this store: its main product type, best sellers or sales,
 * a gift budget from its own prices, and the return policy.
 * @param opts.bestSellers The best-seller category's products (empty when there is none). They say
 *   what the store is known for better than the catalog, which merch and accessories can dominate.
 */
export function buildSuggestions(catalog: ProductSummary[], opts: { bestSellers: ProductSummary[]; currency: string }): string[] {
  const merch = catalog.filter(isMerch)
  const type = topType(opts.bestSellers.filter(isMerch)) ?? topType(merch)

  const out: string[] = []
  if (type) out.push(`Which ${type.toLowerCase()} should I get?`)
  if (opts.bestSellers.length > 0) out.push('What are your best sellers?')
  else if (merch.some((p) => p.available && onSale(p))) out.push("What's on sale right now?")
  const budget = giftBudget(merch.filter((p) => p.available).map((p) => p.price))
  if (budget !== null) {
    const amount = new Intl.NumberFormat('en-US', { style: 'currency', currency: opts.currency, maximumFractionDigits: 0 }).format(budget)
    out.push(`Gift ideas under ${amount}`)
  }
  out.push("What's your return policy?")
  return out.slice(0, 4)
}

// Same lifetime as store info: the catalog changes, but not minute to minute.
const cache = new TtlCache<Starter>(500, 60 * 60 * 1000)

/**
 * The welcome shelf, counts and starter chips for a store (cached per process for an hour).
 * @param domain Cache key.
 * @throws Error if the merch source can't read the catalog.
 */
export async function getStarter(merch: MerchSource, domain: string, currency: string): Promise<Starter> {
  const hit = cache.get(domain)
  if (hit) return hit
  const { catalog, catalogCapped, bestSellers, categories } = await merch.starterInputs()
  const starter: Starter = {
    ...pickShelf(catalog, bestSellers),
    productCount: catalog.length,
    productCountCapped: catalogCapped,
    categoryCount: categories.length,
    suggestions: buildSuggestions(catalog, { bestSellers: bestSellers?.products ?? [], currency }),
  }
  cache.set(domain, starter)
  return starter
}
