// Builds the data behind the side-by-side comparison table, in code, from real product data.
// The model only supplies the pick and short "best for" lines.
import { MAX_BEST_FOR_CHARS, type ComparisonCell, type ComparisonOutput, type ComparisonRow } from '../shared/tools'
import { assertSameProduct, toProductSummary, type CatalogProduct, type CatalogSource, type ProductRef } from './catalog'

/** The model's input to `compare_products`. */
export interface CompareInput {
  products: ProductRef[]
  recommended?: string
  bestFor?: Record<string, string>
}

/** Accepts a handle, "/products/x" or a full product URL and returns the bare handle. */
export function toHandle(raw: string): string {
  const path = raw.trim().split(/[?#]/)[0].replace(/\/+$/, '')
  return (path.split('/').pop() ?? '').toLowerCase()
}

/** Shortens `text` to at most `max` characters, ending in an ellipsis when cut. */
function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`
}

/**
 * Stock cell. "In stock" if a listed variant can be bought, "Sold out" if none can and the list is
 * whole, else "Check options": the variants that weren't listed may be in stock.
 */
function stockCell(p: CatalogProduct): ComparisonCell {
  if (p.variants.some((v) => v.available)) return { values: ['In stock'], tone: 'good' }
  return p.variantsComplete ? { values: ['Sold out'], tone: 'bad' } : { values: ['Check options'] }
}

/**
 * Builds the table from fetched products. Rows with no data for any product are dropped
 * (for example "Color" when none of them has a color option). Availability reads "In stock",
 * "Sold out" or "Check options": a source may list only some variants, so it can't count them.
 * @param products Products in display order.
 * @param input The model's pick and "best for" lines.
 * @throws Error if `input.recommended` isn't one of the products.
 */
export function buildComparison(products: CatalogProduct[], input: Pick<CompareInput, 'recommended' | 'bestFor'>): ComparisonOutput {
  const handles = products.map((p) => p.handle)
  let recommended: string | null = null
  if (input.recommended) {
    recommended = toHandle(input.recommended)
    if (!handles.includes(recommended)) {
      throw new Error(`recommended "${input.recommended}" is not one of the compared products (${handles.join(', ')}).`)
    }
  }

  const bestFor: Record<string, string> = {}
  for (const [key, line] of Object.entries(input.bestFor ?? {})) {
    const handle = toHandle(key)
    const text = clip(line, MAX_BEST_FOR_CHARS)
    if (handles.includes(handle) && text) bestFor[handle] = text
  }

  const header = products.map((p) => ({
    productId: p.productId,
    handle: p.handle,
    title: p.title,
    url: p.url,
    image: p.image,
    price: p.priceMin, // like the store's own "from" price: lowest across all variants
    priceVaries: Number(p.priceMax) > Number(p.priceMin),
    compareAtPrice: p.compareAtPrice,
    available: toProductSummary(p).available,
  }))

  const rows: ComparisonRow[] = []
  const types = products.map((p) => p.productType.trim())
  if (types.some(Boolean)) {
    rows.push({ key: 'type', label: 'Type', cells: types.map((t) => ({ values: t ? [t] : [] })) })
  }

  // One row per option name (Size, Color, ...), matched case-insensitively across products.
  const optionRows = new Map<string, { label: string; values: string[][] }>()
  products.forEach((p, i) => {
    for (const o of p.options) {
      const values = o.values.map((v) => v.value).filter((v) => v.trim() && v !== 'Default Title')
      if (values.length === 0) continue
      const key = o.name.trim().toLowerCase()
      const row = optionRows.get(key) ?? { label: o.name.trim(), values: products.map(() => []) }
      row.values[i] = values
      optionRows.set(key, row)
    }
  })
  for (const [key, row] of optionRows) {
    rows.push({ key: `option-${key}`, label: row.label, cells: row.values.map((values) => ({ values })) })
  }

  rows.push({ key: 'stock', label: 'Availability', cells: products.map(stockCell) })

  return {
    products: header,
    rows: rows.filter((r) => r.cells.some((c) => c.values.length > 0)),
    recommended,
    bestFor,
  }
}

/**
 * Fetches 2-4 products with one `getProducts` call and builds their comparison.
 * @throws Error naming any handle the store doesn't return, or if fewer than 2 distinct products were asked for.
 * @throws CatalogError if an id belongs to a product with another handle.
 */
export async function compareProducts(catalog: CatalogSource, input: CompareInput, signal?: AbortSignal): Promise<ComparisonOutput> {
  // One entry per handle; the model sometimes passes a URL or path as the handle.
  const byHandle = new Map<string, ProductRef>()
  for (const { productId, handle } of input.products) {
    const h = toHandle(handle)
    if (h && !byHandle.has(h)) byHandle.set(h, { productId, handle: h })
  }
  const refs = [...byHandle.values()]
  if (refs.length < 2 || refs.length > 4) throw new Error('Pass 2 to 4 different products.')
  const { products, missing } = await catalog.getProducts(refs, signal)
  if (missing.length > 0) {
    throw new Error(`Couldn't load ${missing.map((m) => m.handle).join(', ')}. Use productId and handle returned by search_products.`)
  }
  // Nothing is missing, so products[i] answers refs[i].
  products.forEach((p, i) => assertSameProduct(refs[i], p))
  return buildComparison(products, input)
}
