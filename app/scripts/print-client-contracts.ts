// Prints the client-tool contracts as JSON, to compare with the assistant package's
// contracts/client-tools.json: npx tsx scripts/print-client-contracts.ts
import { z } from 'zod'
import { addToCartDef, checkoutDef } from '../src/shared/tools'

/**
 * Converts a tool definition to its comparable form. Copied from the assistant package's
 * `contractJson`; the two must convert identically, otherwise equal contracts compare as different.
 */
function contractJson(def: { name: string; description: string; inputSchema?: unknown; outputSchema?: unknown }) {
  return {
    name: def.name,
    description: def.description,
    input: z.toJSONSchema(def.inputSchema as z.ZodType, { io: 'input' }),
    output: z.toJSONSchema(def.outputSchema as z.ZodType, { io: 'output' }),
  }
}

console.log(JSON.stringify({ add_to_cart: contractJson(addToCartDef), checkout: contractJson(checkoutDef) }, null, 2))
