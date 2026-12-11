// Server-only: binds the tool contracts (shared/tools.ts) to one store's data sources.
import type { AnyServerTool } from '@tanstack/ai'
import {
  addToCartDef,
  browseCategoryDef,
  checkoutDef,
  type ClientToolName,
  compareProductsDef,
  getProductDetailsDef,
  listCategoriesDef,
  searchProductsDef,
  showOptionsDef,
  showVariantDef,
  storePoliciesDef,
  suggestBundleDef,
} from '../shared/tools'
import { suggestBundle } from './bundle'
import { assertSameProduct, pickVariant, toProductDetails, toVariantCard, type ProductRef, type SelectedOption } from './catalog'
import { compareProducts } from './compare'
import { getOptionsCard } from './options'
import type { StoreSources } from './sources'
import { askBusiness } from './ucp'

/**
 * Every server tool for one store, plus the browser's `add_to_cart` definition, and its `checkout`
 * definition when `clientTools` lists it.
 * Product tools read `sources.catalog`; categories, the picker and bundles read `sources.merch`.
 * Policy questions go to the store's own UCP endpoint.
 * @param domain A store domain already validated with `normaliseDomain`.
 * @param clientTools The tools this client implements (`parseClientTools`). `add_to_cart` is always declared.
 */
export function buildServerTools(
  { catalog, merch }: StoreSources,
  domain: string,
  clientTools: ReadonlySet<ClientToolName> = new Set(['add_to_cart']),
): Array<AnyServerTool | typeof addToCartDef | typeof checkoutDef> {
  /** One product with the variants matching `selected`, checked against the handle the model passed. */
  const loadProduct = async (ref: ProductRef, selected: SelectedOption[], signal?: AbortSignal) => {
    const product = await catalog.getProduct(ref, selected, signal)
    assertSameProduct(ref, product)
    return product
  }

  return [
    searchProductsDef.server(({ query, limit }, ctx) =>
      catalog.search(query, limit ?? 6, ctx?.abortSignal).then((products) => ({ products })),
    ),
    listCategoriesDef.server((_input, ctx) =>
      merch.listCategories(ctx?.abortSignal).then((categories) => ({ categories })),
    ),
    browseCategoryDef.server(({ handle, limit }, ctx) => merch.browseCategory(handle, limit ?? 8, ctx?.abortSignal)),
    getProductDetailsDef.server(async ({ productId, handle, selected }, ctx) =>
      toProductDetails(await loadProduct({ productId, handle }, selected ?? [], ctx?.abortSignal)),
    ),
    showVariantDef.server(async ({ productId, handle, selected }, ctx) => {
      const product = await loadProduct({ productId, handle }, selected, ctx?.abortSignal)
      // Guard in code, not just the prompt: the card must show the options the shopper asked for.
      return toVariantCard(product, pickVariant(product, selected))
    }),
    showOptionsDef.server(({ handle, option }, ctx) => getOptionsCard(merch, handle, option, ctx?.abortSignal)),
    compareProductsDef.server((input, ctx) => compareProducts(catalog, input, ctx?.abortSignal)),
    suggestBundleDef.server(({ handle, variantId }, ctx) => suggestBundle(merch, domain, handle, variantId, ctx?.abortSignal)),
    // Policies + FAQs straight from the store's own UCP endpoint.
    storePoliciesDef.server(({ query }, ctx) =>
      askBusiness(domain, query, { signal: ctx?.abortSignal }).catch((err: unknown) => {
        console.warn(`[ucp] ask_business failed for ${domain}:`, (err as Error).message)
        throw err
      }),
    ),
    addToCartDef,
    ...(clientTools.has('checkout') ? [checkoutDef] : []),
  ]
}
