// What the chat shows while the assistant works: one step per tool call, naming what it is doing
// with the tool's real input ("Searching the catalog for “knit strider”…"), and the shape of the
// placeholder to show until a card tool's result arrives. Text only; Demo.tsx renders it.

/** Step labels per tool: [while running, when done]. No trailing ellipsis; `stepText` adds it. */
const LABELS: Record<string, [string, string]> = {
  show_options: ['Loading the options', 'Showing the options'],
  show_variant: ['Finding that option', 'Showing that option'],
  list_categories: ['Checking categories', 'Checked categories'],
  browse_category: ['Opening that category', 'Opened that category'],
  search_products: ['Searching the catalog', 'Searched the catalog'],
  get_product_details: ['Checking product details', 'Checked product details'],
  ask_business: ['Looking up store policies', 'Checked store policies'],
  compare_products: ['Comparing products', 'Compared products'],
  add_to_cart: ['Adding to cart', 'Added to cart'],
  suggest_bundle: ['Finding what goes with it', 'Found what goes with it'],
}

/** Longest piece of tool input shown in a step, in characters. */
const MAX_DETAIL = 40

const clip = (s: string) => (s.length > MAX_DETAIL ? `${s.slice(0, MAX_DETAIL).trimEnd()}…` : s)

/** Reads a non-empty string field from (possibly partial, still streaming) tool input. */
function field(input: unknown, key: string): string | undefined {
  if (typeof input !== 'object' || input === null || !(key in input)) return undefined
  const v = (input as Record<string, unknown>)[key]
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

/** "cushioned-dog-harness" -> "cushioned dog harness". */
const handleWords = (handle: string) => handle.replace(/[-_]+/g, ' ')

/**
 * How a step reads for a tool call: the tool's label plus what it is working on, when the input
 * says. Done text starts with the plain done label ("Checked product details"), so it reads the
 * same as before for anyone looking for it.
 * @param input The call's arguments; may be partial or missing while they stream.
 */
export function stepText(name: string, input: unknown, done: boolean): string {
  const [running, finished] = LABELS[name] ?? ['Working', 'Done']
  let label = done ? finished : running
  const query = field(input, 'query')
  const handle = field(input, 'handle')
  const title = field(input, 'title')
  const products = typeof input === 'object' && input !== null && 'products' in input ? (input as { products: unknown }).products : undefined

  if (name === 'search_products' && query) label += ` for “${clip(query)}”`
  else if (name === 'ask_business' && query) label += `: “${clip(query)}”`
  else if (name === 'compare_products' && Array.isArray(products) && products.length > 1) label = `${done ? 'Compared' : 'Comparing'} ${products.length} products`
  else if (name === 'add_to_cart' && title) label += `: ${clip(title)}`
  else if (handle && name in LABELS && name !== 'add_to_cart') label += `: ${clip(handleWords(handle))}`
  return done ? label : `${label}…`
}

/** The placeholder shape for a card tool while its result loads. */
export type SkeletonKind = 'grid' | 'card'

const GRID_TOOLS = new Set(['search_products', 'browse_category', 'show_variant'])
const CARD_TOOLS = new Set(['show_options', 'compare_products', 'suggest_bundle'])

/** Which placeholder a running tool gets: product tiles, one wide card, or none (text and cart tools). */
export function skeletonKind(name: string): SkeletonKind | null {
  if (GRID_TOOLS.has(name)) return 'grid'
  if (CARD_TOOLS.has(name)) return 'card'
  return null
}
