// The tool contracts from app/, as AI SDK tools.
import { tool, type ToolSet } from 'ai'
import { assertSameProduct, toProductDetails } from '../../../app/src/server/catalog'
import { publicMessage } from '../../../app/src/server/chat-handler'
import type { StoreSources } from '../../../app/src/server/sources'
import {
  addToCartDef,
  checkoutDef,
  type ClientToolName,
  getProductDetailsDef,
  searchProductsDef,
} from '../../../app/src/shared/tools'

/**
 * The tools for one store. A tool without `execute` is a client tool: the AI SDK stops there and
 * the app runs it. `checkout` is declared only when the app says it has it.
 *
 * A server tool that fails is logged in full, and returns `{ error }` with a message that is safe
 * to show: the model reads tool results and may repeat them to the shopper.
 */
export function buildTools(
  { catalog }: StoreSources,
  clientTools: ReadonlySet<ClientToolName>,
  log: Pick<Console, 'error'>,
): ToolSet {
  const guarded =
    <Input, Output>(name: string, run: (input: Input, options: { abortSignal?: AbortSignal }) => Promise<Output>) =>
    async (input: Input, options: { abortSignal?: AbortSignal }): Promise<Output | { error: string }> => {
      try {
        return await run(input, options)
      } catch (error) {
        log.error(`[chat] ${name} failed:`, error)
        return { error: publicMessage(error) }
      }
    }

  return {
    search_products: tool({
      description: searchProductsDef.description,
      inputSchema: searchProductsDef.inputSchema!,
      execute: guarded('search_products', async ({ query, limit }: { query: string; limit?: number }, { abortSignal }) => ({
        products: await catalog.search(query, limit ?? 6, abortSignal),
      })),
    }),
    // search_products returns no variant ids; add_to_cart needs one from here.
    get_product_details: tool({
      description: getProductDetailsDef.description,
      inputSchema: getProductDetailsDef.inputSchema!,
      execute: guarded(
        'get_product_details',
        async (
          { productId, handle, selected }: { productId: number; handle: string; selected?: { name: string; value: string }[] },
          { abortSignal },
        ) => {
          const ref = { productId, handle }
          const product = await catalog.getProduct(ref, selected ?? [], abortSignal)
          assertSameProduct(ref, product)
          return toProductDetails(product)
        },
      ),
    }),
    add_to_cart: tool({ description: addToCartDef.description, inputSchema: addToCartDef.inputSchema! }),
    ...(clientTools.has('checkout')
      ? { checkout: tool({ description: checkoutDef.description, inputSchema: checkoutDef.inputSchema! }) }
      : {}),
  }
}
