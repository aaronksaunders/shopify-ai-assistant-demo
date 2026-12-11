// The normalized product every card is built from, the interface product sources implement, and
// the pure helpers over it. No I/O and no framework imports: the client package reuses this.
import type { GetProductDetailsOutput, ProductSummary, VariantCard } from '../shared/tools'

/** Which product, as the model copies it from a card. */
export type ProductRef = { productId: number; handle: string }
/** One chosen option value, in the store's own words. */
export type SelectedOption = { name: string; value: string }

/** One purchasable variant. */
export interface CatalogVariant {
  id: number
  /** "Oxford / XS"; "" for a lone Default Title. */
  title: string
  /** One value per `CatalogProduct.options` entry, same order. */
  options: string[]
  /** Decimal string, e.g. "38.40". */
  price: string
  /** Only when higher than `price`. */
  compareAtPrice: string | null
  available: boolean
  /** The variant's own photo, absolute https. */
  image: string | null
  /** Units in stock, or null when the source doesn't say. */
  quantityAvailable: number | null
}

/** One product, whatever source it came from. */
export interface CatalogProduct {
  productId: number
  handle: string
  title: string
  /** The source's product URL, else `https://{domain}/products/{handle}`. */
  url: string
  /** "" when the source has none (UCP). */
  productType: string
  /** At most 8. */
  tags: string[]
  /** Plain text, at most 2500 characters. */
  description: string
  image: string | null
  priceMin: string
  priceMax: string
  /** Compare-at price of the cheapest price, only when higher. */
  compareAtPrice: string | null
  /** Every option and value; [] for a product whose only option is Default Title. */
  options: Array<{ name: string; values: Array<{ value: string; available: boolean | null }> }>
  variants: CatalogVariant[]
  /** False when `variants` doesn't list every variant of the product. */
  variantsComplete: boolean
}

/** Why a catalog call failed. Stable: UI and client code may switch on it. */
export type CatalogErrorCode = 'not_found' | 'rate_limited' | 'unavailable' | 'timeout' | 'cancelled' | 'bad_response'

/** A catalog failure. The message is short, one line and safe to show the model and the shopper. */
export class CatalogError extends Error {
  readonly code: CatalogErrorCode
  readonly retryAfterSeconds?: number
  /** True when the store plainly doesn't offer the endpoint or tool, so asking again soon is pointless. */
  readonly endpointMissing: boolean

  constructor(code: CatalogErrorCode, message: string, options: CatalogErrorOptions = {}) {
    super(message, { cause: options.cause })
    this.name = 'CatalogError'
    this.code = code
    this.retryAfterSeconds = options.retryAfterSeconds
    this.endpointMissing = options.endpointMissing ?? false
  }
}

/** The optional parts of a `CatalogError`. */
export interface CatalogErrorOptions {
  retryAfterSeconds?: number
  endpointMissing?: boolean
  cause?: unknown
}

/** Product tools' data source. */
export interface CatalogSource {
  readonly kind: 'ucp' | 'scraped' | 'storefront'
  search(query: string, limit: number, signal?: AbortSignal): Promise<ProductSummary[]>
  /**
   * Variants are those matching `selected` (all of them when it is empty, if the source can list them).
   * @throws CatalogError
   */
  getProduct(ref: ProductRef, selected: SelectedOption[], signal?: AbortSignal): Promise<CatalogProduct>
  /** 1 to 10 refs. Products come back in ref order; refs the store doesn't return are in `missing`. */
  getProducts(refs: ProductRef[], signal?: AbortSignal): Promise<{ products: CatalogProduct[]; missing: ProductRef[] }>
}

/** Case- and edge-space-insensitive form of an option name, value or handle. */
const fold = (s: string) => s.trim().toLowerCase()

/** Most values of one option listed in a "no such variant" message, to keep it short. */
const MAX_LISTED_VALUES = 40

/**
 * True when the variant has every selected value. Names and values match case-insensitively and
 * whole, so "M" doesn't match "Medium". A name the product doesn't have never matches, except that
 * the only variant of a product with no options matches any selection: there is nothing to choose.
 */
export function matchesSelection(product: CatalogProduct, variant: CatalogVariant, selected: SelectedOption[]): boolean {
  if (product.options.length === 0 && product.variants.length === 1) return true
  return selected.every(({ name, value }) => {
    const i = product.options.findIndex((o) => fold(o.name) === fold(name))
    const have = i < 0 ? undefined : variant.options[i]
    return have !== undefined && fold(have) === fold(value)
  })
}

/**
 * The variant matching `selected`, preferring one in stock.
 * @throws CatalogError 'not_found' listing the real option names and values.
 */
export function pickVariant(product: CatalogProduct, selected: SelectedOption[]): CatalogVariant {
  const matches = product.variants.filter((v) => matchesSelection(product, v, selected))
  const picked = matches.find((v) => v.available) ?? matches[0]
  if (picked) return picked
  const wanted = selected.map((s) => `${s.name}: ${s.value}`).join(', ')
  const real = product.options
    .map((o) => {
      const values = o.values.slice(0, MAX_LISTED_VALUES).map((v) => v.value)
      return `${o.name} (${values.join(', ')}${o.values.length > values.length ? ', …' : ''})`
    })
    .join('; ')
  const hint = real ? `Its options are ${real}.` : 'It has no options to choose.'
  throw new CatalogError('not_found', `No variant of "${product.title}" matches ${wanted}. ${hint}`.replace(/\s+/g, ' '))
}

/** The `get_product_details` output, with a `note` when the variant list is partial. */
export function toProductDetails(product: CatalogProduct): GetProductDetailsOutput {
  let note: string | null = null
  if (!product.variantsComplete) {
    note =
      (product.variants.length === 0 ? 'No variant matches that selection. ' : 'Only some variants are listed. ') +
      'Call get_product_details again with "selected" (option names and values from "options") to list the variants of another choice.'
  }
  return {
    productId: product.productId,
    title: product.title,
    handle: product.handle,
    url: product.url,
    description: product.description,
    options: product.options.map((o) => ({ name: o.name, values: o.values.map((v) => v.value) })),
    variants: product.variants.map(({ id, title, price, available }) => ({ id, title, price, available })),
    variantsComplete: product.variantsComplete,
    note,
    image: product.image,
  }
}

/**
 * The product as a card. It reads as sold out only when every variant is listed and none can be
 * bought: with a partial list another variant may be in stock, and the picker shows the real stock.
 */
export function toProductSummary(product: CatalogProduct): ProductSummary {
  return {
    productId: product.productId,
    title: product.title,
    handle: product.handle,
    price: product.priceMin,
    compareAtPrice: product.compareAtPrice,
    available: !product.variantsComplete || product.variants.some((v) => v.available),
    image: product.image,
    url: product.url,
    productType: product.productType,
    tags: product.tags,
    snippet: product.description.replace(/\s+/g, ' ').trim().slice(0, 240),
  }
}

/** One variant as a card, with its own photo when it has one. */
export function toVariantCard(product: CatalogProduct, variant: CatalogVariant): VariantCard {
  // A source's product URL may already carry a query string.
  const url = new URL(product.url)
  url.searchParams.set('variant', String(variant.id))
  return {
    ...toProductSummary(product),
    variantId: variant.id,
    variantTitle: variant.title,
    price: variant.price,
    compareAtPrice: variant.compareAtPrice,
    available: variant.available,
    image: variant.image ?? product.image,
    url: url.toString(),
    snippet: '',
  }
}

/**
 * Guards against the model pairing one product's id with another's handle.
 * @throws CatalogError 'not_found' when the product's handle differs from the ref's.
 */
export function assertSameProduct(ref: ProductRef, product: CatalogProduct): void {
  if (fold(ref.handle) === fold(product.handle)) return
  throw new CatalogError(
    'not_found',
    `productId ${ref.productId} is "${product.handle}", not "${ref.handle}". Copy productId and handle from the same product card.`,
  )
}

/** Minor units to a decimal string using the currency's own digits (JPY has 0). */
export function formatMinor(amount: number, currency: string): string {
  const digits = new Intl.NumberFormat('en-US', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2
  return (amount / 10 ** digits).toFixed(digits)
}
