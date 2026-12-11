// Merchandising data (categories, welcome shelf, the picker's full product, bundle candidates):
// the things UCP's catalog tools can't provide. Interface only.
import type { BrowseCategoryOutput, ProductSummary } from '../shared/tools'
import type { Candidate } from './bundle'
import type { CatalogProduct } from './catalog'
import type { Category } from './shopify'

/** Inputs for the welcome shelf and starter chips (see starter.ts). */
export interface StarterInputs {
  /** The first page of the catalog. */
  catalog: ProductSummary[]
  /** True when that page was full, so the store may have more. */
  catalogCapped: boolean
  /** The best-seller category's name and products, when the store has one. */
  bestSellers?: { name: string; products: ProductSummary[] }
  categories: Category[]
}

/** Where merchandising data comes from. */
export interface MerchSource {
  readonly kind: 'storefront' | 'scraped'
  listCategories(signal?: AbortSignal): Promise<Category[]>
  browseCategory(handle: string, limit: number, signal?: AbortSignal): Promise<BrowseCategoryOutput>
  starterInputs(signal?: AbortSignal): Promise<StarterInputs>
  /** Full product with every variant (up to 250), for the picker. */
  productByHandle(handle: string, signal?: AbortSignal): Promise<CatalogProduct>
  /** Search used only for sibling grouping; results must carry productType. */
  searchForSiblings(query: string, limit: number, signal?: AbortSignal): Promise<ProductSummary[]>
  /** Main product and related candidates for `suggest_bundle`. */
  bundleCandidates(
    handle: string,
    signal?: AbortSignal,
  ): Promise<{ main: Candidate; related: Candidate[]; source: 'recommendations' | 'category' | 'none' }>
}
