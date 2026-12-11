// Builds the variant picker card from a store's product data, and finds
// "sibling" products (the same item sold as a separate product per colour/style).
// The model never writes card content: it passes a handle, everything else comes from here.
import { initialSelection } from '../shared/options'
import type { OptionsCard, ProductSummary, SiblingGroup } from '../shared/tools'
import type { CatalogProduct } from './catalog'
import type { MerchSource } from './merch'

/** Most sibling products shown as choices. */
export const MAX_SIBLINGS = 12
/** Most variants in one card: the card is a tool result, so all of it goes into the model's context. */
const MAX_CARD_VARIANTS = 100

/**
 * Splits "Men's Knit Strider - Natural Grey (Light Grey Sole)" into the base title and the
 * colour/style label after the last " - ". The label is null when the title has no such part.
 */
export function splitTitle(title: string): { base: string; label: string | null } {
  const i = title.lastIndexOf(' - ')
  if (i <= 0 || i + 3 >= title.length) return { base: title.trim(), label: null }
  return { base: title.slice(0, i).trim(), label: title.slice(i + 3).trim() }
}

/** Product types that are bundles or freebies rather than a family of shades. */
const NOT_A_SHADE_FAMILY = /\b(kit|set|collection|bundle|gwp|gift|palette|sample)s?\b/i

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ')

/** What `groupSiblings` needs to know about the product the card is for. */
export interface SiblingSubject {
  productId: number
  title: string
  handle: string
  productType: string
  /** True when the product has real options (more than the single "Default Title" variant). */
  hasOptions: boolean
}

/**
 * Finds the products that are the same item in another colour/style, as one "Color/Style" choice.
 *
 * Two shapes are recognised, both requiring the same product type:
 * - Suffix titles (featherstep.example.com): "Men's Knit Strider - Natural Grey (Light Grey Sole)" and
 *   "... - Dark Navy (Blizzard Sole)" share the base title "Men's Knit Strider".
 * - Shade titles (huebloom.example.com): "Pink Aura" and "Monster", both type "Soft Glow Highlighter",
 *   each one a product with no options. The product type is the family.
 *
 * @param candidates Products from a catalog search; the subject itself may be among them.
 * @returns The group with the subject first, or null when fewer than two products qualify.
 */
export function groupSiblings(subject: SiblingSubject, candidates: ProductSummary[]): SiblingGroup | null {
  const type = norm(subject.productType)
  const mine = splitTitle(subject.title)
  const byBase = mine.label !== null
  if (!byBase && (subject.hasOptions || !type || NOT_A_SHADE_FAMILY.test(subject.productType))) return null

  const items: SiblingGroup['items'] = []
  const seen = new Set<string>()
  const consider = (p: Pick<ProductSummary, 'productId' | 'title' | 'handle' | 'productType' | 'image' | 'available'>) => {
    if (seen.has(p.handle) || norm(p.productType) !== type) return
    const parts = splitTitle(p.title)
    if (byBase ? parts.label === null || norm(parts.base) !== norm(mine.base) : parts.label !== null) return
    seen.add(p.handle)
    items.push({ productId: p.productId, handle: p.handle, label: parts.label ?? p.title.trim(), image: p.image, available: p.available })
  }
  // The subject goes first, then the rest in search order.
  consider({ productId: subject.productId, title: subject.title, handle: subject.handle, productType: subject.productType, image: null, available: true })
  const self = candidates.find((c) => c.handle === subject.handle)
  if (self) {
    items.length = 0
    seen.clear()
    consider(self)
  }
  for (const c of candidates) consider(c)
  if (items.length < 2) return null
  return { label: 'Color/Style', items: items.slice(0, MAX_SIBLINGS) }
}

/**
 * Builds the card for one product (pure; the caller supplies the siblings).
 * Option values get a swatch photo when the variants have their own photos per value
 * (every value's variants agree on one photo, and the values differ), as colour options do.
 * `lowStock` is the quantity when an available variant has 10 or fewer, else null.
 * Only the first 100 variants are included; every option value is.
 * @param preselect An option value to start on, e.g. "Bubblegum" (case-insensitive).
 */
export function buildOptionsCard(product: CatalogProduct, siblings: SiblingGroup | null, preselect?: string): OptionsCard {
  const productImage = product.image
  const variants: OptionsCard['variants'] = product.variants.slice(0, MAX_CARD_VARIANTS).map((v) => {
    const left = v.available && v.quantityAvailable !== null && v.quantityAvailable > 0 && v.quantityAvailable <= 10
    return {
      id: v.id,
      options: v.options,
      price: v.price,
      compareAtPrice: v.compareAtPrice,
      available: v.available,
      // Only a photo different from the product's own is "the variant's photo".
      image: v.image && v.image !== productImage ? v.image : null,
      lowStock: left ? v.quantityAvailable : null,
    }
  })

  const options = product.options.map((def, i) => {
    const photoByValue = new Map<string, Set<string>>()
    for (const v of variants) {
      const val = v.options[i]
      if (val === undefined) continue
      const set = photoByValue.get(val) ?? new Set<string>()
      set.add(v.image ?? productImage ?? '')
      photoByValue.set(val, set)
    }
    const photos = [...photoByValue.values()]
    const consistent = photos.length > 1 && photos.every((s) => s.size === 1 && !s.has(''))
    const distinct = new Set(photos.map((s) => [...s][0])).size > 1
    const isSwatch = consistent && distinct && variants.some((v) => v.image)
    return {
      name: def.name,
      values: def.values.map(({ value }) => ({ value, swatch: isSwatch ? [...(photoByValue.get(value) ?? [''])][0] || null : null })),
    }
  })

  return {
    productId: product.productId,
    title: product.title,
    handle: product.handle,
    url: product.url,
    productType: product.productType,
    image: productImage,
    options,
    variants,
    selected: initialSelection(variants, preselect),
    siblings,
  }
}

/**
 * Fetches a product and builds its picker card, including sibling products from a catalog search.
 * A failed sibling search only loses the siblings.
 * @param preselect An option value to start on.
 * @throws Error if the product doesn't exist or the response is malformed.
 */
export async function getOptionsCard(merch: MerchSource, handle: string, preselect?: string, signal?: AbortSignal): Promise<OptionsCard> {
  const p = await merch.productByHandle(handle, signal)
  const subject: SiblingSubject = {
    productId: p.productId,
    title: p.title,
    handle: p.handle,
    productType: p.productType,
    hasOptions: p.options.length > 0,
  }
  let siblings: SiblingGroup | null = null
  const mine = splitTitle(p.title)
  const query = mine.label !== null ? mine.base : p.productType
  // The picker still works without siblings, so a failed search must not fail the card.
  if (query && (mine.label !== null || (subject.productType && !subject.hasOptions && !NOT_A_SHADE_FAMILY.test(subject.productType)))) {
    try {
      // Predictive search returns at most 10 hits, and a long product line can crowd out colours,
      // so a second query shaped like "Base -" (which matches the suffix titles) fills the gaps.
      const queries = mine.label !== null ? [query, `${query} -`] : [query]
      const hits = (await Promise.all(queries.map((q) => merch.searchForSiblings(q, 10, signal)))).flat()
      siblings = groupSiblings(subject, hits)
    } catch {
      siblings = null
    }
  }
  if (siblings) {
    // The search result's image for the subject may be missing; use the product's own.
    siblings = { ...siblings, items: siblings.items.map((it) => (it.handle === p.handle && !it.image ? { ...it, image: p.image } : it)) }
  }
  return buildOptionsCard(p, siblings, preselect)
}
