// "Complete the order": picks 2-4 items that go with a product, using Shopify's public
// recommendations endpoint, with a same-product-type fallback. Layout and data come from
// here; the model only decides when to show the bundle and for which product.
import { z } from 'zod'
import type { BundleLine, SuggestBundleOutput } from '../shared/tools'
import type { MerchSource } from './merch'

/** Most related items in a bundle (the main item is extra). */
export const MAX_BUNDLE_ITEMS = 4
/** Fewest related items worth showing as a bundle. */
export const MIN_BUNDLE_ITEMS = 2
/** How many recommendations to ask Shopify for, so filtering still leaves enough. */
export const RECOMMENDATION_LIMIT = 6

/** `featured_image`: a protocol-relative string on products and an `{ src }` object on variants. */
const imageSchema = z.union([z.string(), z.looseObject({ src: z.string() })])
/** Product options are objects on current themes and plain names on old ones. */
const optionSchema = z.union([z.string(), z.looseObject({ name: z.string() })])

/** A variant as the recommendation, `.js` and `products.json` endpoints return it. */
const variantSchema = z.looseObject({
  id: z.number(),
  title: z.string(),
  // Cents (integer) from /recommendations and .js; a decimal string from /products.json.
  price: z.union([z.number(), z.string()]),
  compare_at_price: z.union([z.number(), z.string()]).nullish(),
  available: z.boolean().nullish(),
  option1: z.string().nullish(),
  option2: z.string().nullish(),
  option3: z.string().nullish(),
  options: z.array(z.string()).nullish(),
  featured_image: imageSchema.nullish(),
})

/** One product from `/recommendations/products.json`. */
export const recommendedProductSchema = z.looseObject({
  id: z.number(),
  title: z.string(),
  handle: z.string(),
  type: z.string().nullish(),
  tags: z.array(z.string()).nullish(),
  featured_image: imageSchema.nullish(),
  options: z.array(optionSchema).nullish(),
  variants: z.array(variantSchema).nullish(),
})

/** `/recommendations/products.json` response; an unknown product or a store without it gives an empty list. */
export const recommendationsSchema = z.looseObject({ products: z.array(recommendedProductSchema).nullish() })

/** `/products/{handle}.js` with the numeric product id that the recommendations endpoint needs. */
export const bundleMainSchema = recommendedProductSchema

/** One product from `/products.json` for the fallback scan (prices are decimal strings). */
export const catalogCandidateSchema = z.looseObject({
  id: z.number(),
  title: z.string(),
  handle: z.string(),
  product_type: z.string().nullish(),
  tags: z.array(z.string()).nullish(),
  options: z.array(optionSchema).nullish(),
  variants: z.array(variantSchema).nullish(),
  images: z.array(z.looseObject({ src: z.string() })).nullish(),
})

/** `/products.json` response. */
export const catalogCandidatesSchema = z.looseObject({ products: z.array(catalogCandidateSchema).nullish() })

type RawVariant = z.infer<typeof variantSchema>

/** A product from any of the three endpoints, in one shape. */
export interface Candidate {
  id: number
  title: string
  handle: string
  type: string
  tags: string[]
  image: string | null
  optionNames: string[]
  variants: RawVariant[]
}

/** Products that exist for store plumbing, not shopping (fees, protection, tips, gift cards). */
const FEE_PRODUCT = /\b(fees?|shipping protection|package protection|insurance|donation|tip|gift ?card)\b/i

/** Product types for pre-made kits, which would double up on the main item. */
const BUNDLE_PRODUCT = /\bbundles?\b/i

/** Converts a price from either cents (number) or a decimal string to cents. */
function toCents(price: number | string): number {
  return typeof price === 'number' ? Math.round(price) : Math.round(Number(price) * 100)
}

/** Formats cents as a plain decimal string like "36.00", matching the other tools. */
const fromCents = (cents: number) => (cents / 100).toFixed(2)

/** Absolute https URL for a store image, or null. */
function absolute(src: string | null | undefined): string | null {
  if (!src) return null
  return src.startsWith('//') ? `https:${src}` : src
}

/** Reads a string-or-`{ src }` image as an absolute URL, or null. */
function imageOf(img: z.infer<typeof imageSchema> | null | undefined): string | null {
  return absolute(typeof img === 'string' ? img : img?.src)
}

/** Option values of one variant, in option order, from whichever fields the endpoint filled. */
export function variantOptions(v: RawVariant): string[] {
  return v.options ?? [v.option1, v.option2, v.option3].filter((o): o is string => typeof o === 'string')
}

/** Names of a product's options, e.g. `["Color", "Harness Size"]`. */
function optionNamesOf(options: z.infer<typeof optionSchema>[] | null | undefined): string[] {
  return (options ?? []).map((o) => (typeof o === 'string' ? o : o.name))
}

/** Normalises a recommendation or `.js` product. */
export function candidateFromProduct(p: z.infer<typeof recommendedProductSchema>): Candidate {
  return {
    id: p.id,
    title: p.title,
    handle: p.handle,
    type: p.type ?? '',
    tags: p.tags ?? [],
    image: imageOf(p.featured_image),
    optionNames: optionNamesOf(p.options),
    variants: p.variants ?? [],
  }
}

/** Normalises a `/products.json` product. */
export function candidateFromCatalog(p: z.infer<typeof catalogCandidateSchema>): Candidate {
  return {
    id: p.id,
    title: p.title,
    handle: p.handle,
    type: p.product_type ?? '',
    tags: p.tags ?? [],
    image: absolute(p.images?.[0]?.src),
    optionNames: optionNamesOf(p.options),
    variants: p.variants ?? [],
  }
}

/** The value of the product's color option for `variant`, lowercased, or undefined. */
export function colorOf(c: Candidate, variant: RawVariant): string | undefined {
  const idx = c.optionNames.findIndex((n) => /colou?r/i.test(n))
  const value = idx >= 0 ? variantOptions(variant)[idx] : undefined
  return value?.trim().toLowerCase()
}

/**
 * Chooses which variant of a related product to offer: an in-stock one in the main item's
 * color when the product has that color (Bubblegum harness -> Bubblegum leash), otherwise
 * the first in-stock variant. Free variants are never picked.
 * @returns The variant, or undefined when nothing is buyable.
 */
export function pickVariant(c: Candidate, mainColor: string | undefined): RawVariant | undefined {
  const buyable = c.variants.filter((v) => v.available && toCents(v.price) > 0)
  if (mainColor) {
    const match = buyable.find((v) => colorOf(c, v) === mainColor)
    if (match) return match
  }
  return buyable[0]
}

/** Turns a product and one of its variants into a cart-ready bundle line. */
export function toLine(domain: string, c: Candidate, v: RawVariant): BundleLine {
  const cents = toCents(v.price)
  const compare = v.compare_at_price == null ? 0 : toCents(v.compare_at_price)
  const single = c.variants.length <= 1 || v.title === 'Default Title'
  return {
    productId: c.id,
    title: c.title,
    handle: c.handle,
    variantId: v.id,
    variantTitle: single ? '' : v.title,
    price: fromCents(cents),
    compareAtPrice: compare > cents ? fromCents(compare) : null,
    available: Boolean(v.available),
    image: imageOf(v.featured_image) ?? c.image,
    url: `https://${domain}/products/${c.handle}?variant=${v.id}`,
  }
}

/**
 * Filters and orders related products into at most `MAX_BUNDLE_ITEMS` bundle lines.
 * Drops the main product (and kits that contain it), duplicates, sold-out items, $0 items and
 * fee products. Each line carries a concrete in-stock variant, matching the main color if possible.
 * @param main The product the shopper is looking at.
 * @param mainVariant The chosen variant of `main`; sets the color to match.
 */
export function selectRelated(domain: string, main: Candidate, mainVariant: RawVariant | undefined, related: Candidate[]): BundleLine[] {
  const mainColor = mainVariant ? colorOf(main, mainVariant) : undefined
  const seen = new Set<string>([main.handle])
  const lines: BundleLine[] = []
  for (const c of related) {
    if (lines.length >= MAX_BUNDLE_ITEMS) break
    if (seen.has(c.handle)) continue
    seen.add(c.handle)
    // Kits such as "Cushioned Harness + Leash Walk Kit" (type "Custom Bundle") already contain the main item.
    if (c.title.toLowerCase().includes(main.title.toLowerCase()) || BUNDLE_PRODUCT.test(c.type) || BUNDLE_PRODUCT.test(c.title)) continue
    if (FEE_PRODUCT.test(c.title) || FEE_PRODUCT.test(c.type) || c.tags.some((t) => FEE_PRODUCT.test(t))) continue
    const v = pickVariant(c, mainColor)
    if (!v) continue
    lines.push(toLine(domain, c, v))
  }
  return lines
}

/**
 * Builds the main line: the requested variant if it exists, else the first in-stock one, else the first.
 * @returns The line and the chosen raw variant, or undefined when the product has no variants.
 */
export function pickMain(domain: string, main: Candidate, variantId?: number): { line: BundleLine; variant: RawVariant } | undefined {
  const variant =
    main.variants.find((v) => v.id === variantId) ?? main.variants.find((v) => v.available) ?? main.variants[0]
  return variant ? { line: toLine(domain, main, variant), variant } : undefined
}

/** Result for a product with nothing worth suggesting; the UI hides the card. */
const NONE: SuggestBundleOutput = { main: null, items: [], source: 'none' }

/**
 * Suggests items that go with a product, from the candidates the store's merch source returns
 * (recommendations, topped up with products of the same type when those are too few).
 * @param handle The main product's handle.
 * @param variantId The variant the shopper picked or added, if any.
 * @returns A bundle, or `source: 'none'` with no items when nothing fits (never throws for missing suggestions).
 * @throws Error if the main product itself can't be loaded.
 */
export async function suggestBundle(
  merch: MerchSource,
  domain: string,
  handle: string,
  variantId?: number,
  signal?: AbortSignal,
): Promise<SuggestBundleOutput> {
  const { main, related, source } = await merch.bundleCandidates(handle, signal)
  const picked = pickMain(domain, main, variantId)
  if (!picked) return NONE
  const items = selectRelated(domain, main, picked.variant, related)
  return items.length === 0 ? NONE : { main: picked.line, items, source }
}
