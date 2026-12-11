// Tool contracts shared by the server and the browser.
// Server tools get their implementation in src/server/server-tools.ts (.server()),
// client tools (add_to_cart, checkout) get theirs on the client (.client()).
import { toolDefinition } from '@tanstack/ai'
import { z } from 'zod'

/** Card data for one product, as returned by `search_products` and shown in the UI. */
export const productSummary = z.object({
  /** Numeric Shopify product id. GIDs exist only at the source boundary (see gid.ts). */
  productId: z.number().int().positive(),
  title: z.string(),
  handle: z.string(),
  price: z.string(),
  compareAtPrice: z.string().nullable(),
  available: z.boolean(),
  image: z.string().nullable(),
  url: z.string(),
  productType: z.string(),
  tags: z.array(z.string()),
  snippet: z.string(),
})
/** A product card payload. */
export type ProductSummary = z.infer<typeof productSummary>

/** Output of `search_products`. */
export const searchProductsOutput = z.object({ products: z.array(productSummary) })
/** Parsed `search_products` output. */
export type SearchProductsOutput = z.infer<typeof searchProductsOutput>

/** Server tool: keyword search over the store catalog. */
export const searchProductsDef = toolDefinition({
  name: 'search_products',
  description:
    'Search the store catalog. Use short keyword queries ("dog harness", "cat toy", "chew"). ' +
    'Results are shown to the shopper as product cards, so do not repeat every detail in text.',
  inputSchema: z.object({
    query: z.string().meta({ description: 'Short keyword search, 1-4 words' }),
    limit: z.number().int().min(1).max(10).optional().meta({ description: 'Max results, default 6' }),
  }),
  outputSchema: searchProductsOutput,
})

/** A product reference the model copies from a card. */
export const productRef = z.object({
  productId: z.number().int().positive().meta({ description: 'productId from a product card' }),
  handle: z.string().min(1).max(255).meta({ description: 'handle from the same card' }),
})

/** One chosen option value, in the store's own words, e.g. `{ name: "Color", value: "Oxford" }`. */
export const selectedOption = z.object({ name: z.string().min(1).max(100), value: z.string().min(1).max(200) })

/** Output of `get_product_details`. */
export const getProductDetailsOutput = z.object({
  productId: z.number().int().positive(),
  title: z.string(),
  handle: z.string(),
  url: z.string(),
  description: z.string(),
  /** Every option and every value, even when `variants` is partial. */
  options: z.array(z.object({ name: z.string(), values: z.array(z.string()) })),
  variants: z.array(
    z.object({
      id: z.number(),
      title: z.string(),
      price: z.string(),
      available: z.boolean(),
    }),
  ),
  /** False when only the variants matching `selected` (or the default one) are listed. */
  variantsComplete: z.boolean(),
  /** Tells the model how to list the other variants; null when they are all here. */
  note: z.string().nullable(),
  image: z.string().nullable(),
})
/** Parsed `get_product_details` output. */
export type GetProductDetailsOutput = z.infer<typeof getProductDetailsOutput>

/** Server tool: full details, options and variant ids for one product. */
export const getProductDetailsDef = toolDefinition({
  name: 'get_product_details',
  description:
    'Get full details for one product: description, every size/option, and variants with ids, prices and stock. ' +
    'Pass productId and handle from the same product card. Pass "selected" to list the variants of one choice ' +
    '(for example every size in one color). Call this before recommending a size or adding to cart.',
  inputSchema: productRef.extend({
    selected: z
      .array(selectedOption)
      .max(3)
      .optional()
      .meta({ description: 'Option values to narrow the variants to, e.g. [{"name":"Color","value":"Oxford"}]' }),
  }),
  outputSchema: getProductDetailsOutput,
})

/** A product card for one specific variant (adds `variantId` and `variantTitle`). */
export const variantCard = productSummary.extend({
  variantId: z.number(),
  variantTitle: z.string().meta({ description: 'e.g. "Bubblegum / M"' }),
})
/** A variant card payload. */
export type VariantCard = z.infer<typeof variantCard>

/** Server tool: shows one variant (color/size) as a card with that variant's own photo. */
export const showVariantDef = toolDefinition({
  name: 'show_variant',
  description:
    'Show the shopper one specific variant (for example a color) as a product card with that variant\'s own photo. ' +
    'Use whenever the shopper asks to see a product in a particular color or option. ' +
    'Pass productId and handle from the same card, and the option names and values from get_product_details.',
  inputSchema: productRef.extend({
    selected: z
      .array(selectedOption)
      .min(1)
      .max(3)
      .meta({
        description:
          'The options the shopper asked for, using the store\'s names, e.g. [{"name":"Color","value":"Bubblegum"}]. ' +
          'The variant shown has every one of them.',
      }),
  }),
  outputSchema: variantCard,
})

/** Output of `ask_business`: the store's own answer, plus any pages it points to. */
export const askBusinessOutput = z.object({
  answer: z.string(),
  links: z.array(z.object({ title: z.string(), url: z.string() })),
})

/** Server tool: policy and FAQ questions, answered by the store's own UCP `ask_business` tool. */
export const storePoliciesDef = toolDefinition({
  name: 'ask_business',
  description:
    'Ask the store a question about its policies and FAQs: returns, shipping, contact info, hours, subscriptions. ' +
    'Ask one question per call, as a full sentence. Returns the store\'s own answer and sometimes links to its pages.',
  inputSchema: z.object({
    query: z.string().min(1).max(10_000).meta({ description: 'One question, e.g. "What is your return policy?"' }),
  }),
  outputSchema: askBusinessOutput,
})

/** Arguments the model passes to `add_to_cart`. */
export const addToCartInput = z.object({
  variantId: z.number(),
  quantity: z.number().int().min(1).default(1),
  title: z.string().meta({ description: 'Product title plus variant, e.g. "Harness - Medium / Blue"' }),
  price: z.string(),
  image: z.string().nullable().optional(),
})
/** Parsed `add_to_cart` arguments. */
export type AddToCartInput = z.infer<typeof addToCartInput>
/** `add_to_cart` arguments before defaults apply (quantity optional); what callers pass. */
export type AddToCartArgs = z.input<typeof addToCartInput>

/** Client tool: runs in the browser and puts the item in the demo cart drawer. */
export const addToCartDef = toolDefinition({
  name: 'add_to_cart',
  description:
    'Add a specific variant to the shopper\'s cart. Only use a variant id returned by get_product_details, ' +
    'and only when the shopper asks to add or buy something.',
  inputSchema: addToCartInput,
  outputSchema: z.object({ added: z.boolean(), cartItemCount: z.number() }),
})

/** Arguments of `checkout`: none; it always checks out the whole cart. */
export const checkoutInput = z.object({})
/** What `checkout` returns. `opened` means the checkout screen is showing, not that an order exists. */
export const checkoutOutput = z.object({
  opened: z.boolean(),
  /** Why `opened` is false. */
  reason: z.enum(['empty_cart', 'already_open', 'busy', 'failed']).optional(),
})

/** Client tool: the app opens Shopify's checkout. Declared only for clients that list it (`parseClientTools`). */
export const checkoutDef = toolDefinition({
  name: 'checkout',
  description:
    "Open Shopify's secure checkout for everything in the shopper's cart. Only call it when the shopper asks to " +
    'check out or pay. opened: true means the checkout screen is showing, NOT that an order was placed; the ' +
    'shopper still has to pay. reason explains opened: false.',
  inputSchema: checkoutInput,
  outputSchema: checkoutOutput,
})

/** Every tool a client can implement, as listed in `forwardedProps.clientTools`. */
export const CLIENT_TOOL_NAMES = ['add_to_cart', 'checkout'] as const
/** The name of one client tool. */
export type ClientToolName = (typeof CLIENT_TOOL_NAMES)[number]

/**
 * `forwardedProps.clientTools` as the set of client tools to declare. Always contains
 * `add_to_cart`; unknown names and anything that is not an array are ignored.
 */
export function parseClientTools(value: unknown): ReadonlySet<ClientToolName> {
  const listed: unknown[] = Array.isArray(value) ? value : []
  return new Set(CLIENT_TOOL_NAMES.filter((name) => name === 'add_to_cart' || listed.includes(name)))
}

/** One shopper-facing category (a Shopify collection). */
export const categorySummary = z.object({
  name: z.string(),
  handle: z.string(),
  productCount: z.number().nullable(),
})

/** Server tool: lists the store's categories (Shopify calls them collections). */
export const listCategoriesDef = toolDefinition({
  name: 'list_categories',
  description:
    'List the store\'s product categories (Shopify calls them collections), such as "Best Sellers", ' +
    '"Cat Collection" or "Sale". Use for broad questions like "what do you sell?", "what categories ' +
    'do you have?" or "what\'s on sale?", then open one with browse_category.',
  inputSchema: z.object({}),
  outputSchema: z.object({ categories: z.array(categorySummary) }),
})

/** Output of `browse_category`: the category name plus its products as cards. */
export const browseCategoryOutput = z.object({
  name: z.string(),
  handle: z.string(),
  products: z.array(productSummary),
})
/** Parsed `browse_category` output. */
export type BrowseCategoryOutput = z.infer<typeof browseCategoryOutput>

/** Server tool: shows the products in one category as cards. */
export const browseCategoryDef = toolDefinition({
  name: 'browse_category',
  description:
    'Show the products in one category (a Shopify collection) as product cards. Use a handle from ' +
    'list_categories. Good for "show me your best sellers", "everything for cats" or "what\'s on sale".',
  inputSchema: z.object({
    handle: z.string().meta({ description: 'A category handle returned by list_categories' }),
    limit: z.number().int().min(1).max(12).optional().meta({ description: 'Max products, default 8' }),
  }),
  outputSchema: browseCategoryOutput,
})

/** One selectable value of a product option, e.g. "Bubblegum" under "Color". */
export const optionValue = z.object({
  value: z.string(),
  /** The photo for this value when the variants have their own photos per value (a colour swatch). */
  swatch: z.string().nullable(),
})

/** One purchasable variant inside an options card. */
export const optionsVariant = z.object({
  id: z.number(),
  /** One value per option, in the same order as the card's `options`. */
  options: z.array(z.string()),
  price: z.string(),
  compareAtPrice: z.string().nullable(),
  available: z.boolean(),
  /** The variant's own photo, or null to keep the product photo. */
  image: z.string().nullable(),
  /** Units left when the store reports a small number (10 or fewer), else null. */
  lowStock: z.number().nullable(),
})

/** Other products that are really the same item in another colour/style (see `groupSiblings`). */
export const siblingGroup = z.object({
  label: z.string().meta({ description: 'Heading shown to the shopper, e.g. "Color/Style"' }),
  items: z.array(
    z.object({
      productId: z.number().int().positive(),
      handle: z.string(),
      label: z.string(),
      image: z.string().nullable(),
      available: z.boolean(),
    }),
  ),
})
/** A group of sibling products. */
export type SiblingGroup = z.infer<typeof siblingGroup>

/** Everything the variant picker / quick-buy card shows. Built in code from the store's own data. */
export const optionsCard = z.object({
  productId: z.number().int().positive(),
  title: z.string(),
  handle: z.string(),
  url: z.string(),
  productType: z.string(),
  /** The product's main photo. */
  image: z.string().nullable(),
  options: z.array(z.object({ name: z.string(), values: z.array(optionValue) })),
  variants: z.array(optionsVariant),
  /** The preselected value of each option, in `options` order. */
  selected: z.array(z.string()),
  siblings: siblingGroup.nullable(),
})
/** A variant picker card payload. */
export type OptionsCard = z.infer<typeof optionsCard>

/** Server tool: shows a product's options as a picker with photo, price, stock and Add to cart. */
export const showOptionsDef = toolDefinition({
  name: 'show_options',
  description:
    'Show the shopper an interactive picker for ONE product: its options as buttons (colour swatches, sizes), ' +
    'the photo, price and stock for their choice, and an Add to cart button. Use when the shopper wants to see ' +
    'the options, choose a size or colour, or buy a specific product. Pass only the handle (from search_products) ' +
    'and, if they named one, the option value to preselect. The card builds itself; do not describe every option in text.',
  inputSchema: z.object({
    handle: z.string(),
    option: z
      .string()
      .optional()
      .meta({ description: 'Optional option value to preselect, in the store\'s own words, e.g. "Bubblegum"' }),
  }),
  outputSchema: optionsCard,
})

/** Longest "best for" line kept per product, in characters. */
export const MAX_BEST_FOR_CHARS = 80

/** One column header of a comparison: real data for one product. */
export const comparisonProduct = z.object({
  productId: z.number().int().positive(),
  handle: z.string(),
  title: z.string(),
  url: z.string(),
  image: z.string().nullable(),
  /** Lowest variant price (in stock if any is), e.g. "36.00". */
  price: z.string(),
  /** True when other variants cost more, so the UI says "From". */
  priceVaries: z.boolean(),
  compareAtPrice: z.string().nullable(),
  available: z.boolean(),
})
/** A comparison column header. */
export type ComparisonProduct = z.infer<typeof comparisonProduct>

/** One cell of a comparison row; no `values` means the product has nothing for this row. */
export const comparisonCell = z.object({
  values: z.array(z.string()),
  tone: z.enum(['good', 'warn', 'bad']).optional(),
})
/** One comparison cell. */
export type ComparisonCell = z.infer<typeof comparisonCell>

/** One row (e.g. "Size"); `cells` has one entry per product, in the same order as `products`. */
export const comparisonRow = z.object({
  key: z.string(),
  label: z.string(),
  cells: z.array(comparisonCell),
})
/** A comparison row. */
export type ComparisonRow = z.infer<typeof comparisonRow>

/** Output of `compare_products`: everything the table shows, built from store data. */
export const comparisonOutput = z.object({
  products: z.array(comparisonProduct),
  rows: z.array(comparisonRow),
  /** Handle of the assistant's pick, or null. */
  recommended: z.string().nullable(),
  /** Short "best for" line per handle (only those the model wrote). */
  bestFor: z.record(z.string(), z.string()),
})
/** Parsed `compare_products` output. */
export type ComparisonOutput = z.infer<typeof comparisonOutput>

/** Server tool: a side-by-side comparison table of 2-4 products. */
export const compareProductsDef = toolDefinition({
  name: 'compare_products',
  description:
    'Show a side-by-side comparison table of 2-4 products (photo, price, options, stock, link). ' +
    'Use when the shopper asks to compare products or which one is better. Find the products with ' +
    'search_products first and pass productId and handle for each. The table is built from real store data; you only add ' +
    `a short "best for" line per product (max ${MAX_BEST_FOR_CHARS} characters, only facts from the tool results) and your pick.`,
  inputSchema: z.object({
    products: z.array(productRef).min(2).max(4).meta({ description: 'The 2-4 products, each copied from one product card' }),
    recommended: z.string().optional().meta({ description: 'The handle of your pick; must be one of products' }),
    bestFor: z
      .record(z.string(), z.string())
      .optional()
      .meta({ description: `Handle -> one short line on who it suits, under ${MAX_BEST_FOR_CHARS} characters` }),
  }),
  outputSchema: comparisonOutput,
})

/** One line of a "complete the order" bundle: a concrete, cart-ready variant. */
export const bundleLine = z.object({
  productId: z.number().int().positive(),
  title: z.string(),
  handle: z.string(),
  variantId: z.number(),
  variantTitle: z.string().meta({ description: 'e.g. "Bubblegum / M"; empty for single-variant products' }),
  price: z.string(),
  compareAtPrice: z.string().nullable(),
  available: z.boolean(),
  image: z.string().nullable(),
  url: z.string(),
})
/** A bundle line payload. */
export type BundleLine = z.infer<typeof bundleLine>

/** Output of `suggest_bundle`: the main item plus related ones; `items` is empty when nothing fits. */
export const suggestBundleOutput = z.object({
  main: bundleLine.nullable(),
  items: z.array(bundleLine),
  source: z.enum(['recommendations', 'category', 'none']),
})
/** Parsed `suggest_bundle` output. */
export type SuggestBundleOutput = z.infer<typeof suggestBundleOutput>

/** Server tool: shows a "complete the order" card for a product (main item plus related items). */
export const suggestBundleDef = toolDefinition({
  name: 'suggest_bundle',
  description:
    'Show a "complete the order" card: the product plus 2-4 items that go with it, with a running total and an ' +
    'add-all button. Use after the shopper adds something to cart, or when they ask what goes with a product. ' +
    'The card is the answer, so add at most one short sentence. If it returns no items, say nothing about it.',
  inputSchema: z.object({
    handle: z.string().meta({ description: 'Handle of the product the shopper picked or added' }),
    variantId: z.number().optional().meta({ description: 'The variant they picked or added, if known' }),
  }),
  outputSchema: suggestBundleOutput,
})
