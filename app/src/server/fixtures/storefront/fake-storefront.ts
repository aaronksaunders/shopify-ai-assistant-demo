// SYNTHETIC test data: hand-written from the Storefront API schema, not recorded from a store.
//
// A fake Storefront GraphQL endpoint that doesn't care how a query is written. It reads the root
// fields (with their aliases and arguments) and answers each one under the alias the query used.
// Every object carries all the fields below under their schema names, so nested selections must not
// be aliased. Root fields it knows: shop, product, products, search, nodes, collections,
// collection, productRecommendations.

const money = (amount: string, currencyCode = 'USD') => ({ amount, currencyCode })
const image = (name: string) => ({ url: `https://cdn.shopify.com/${name}.jpg`, altText: null, width: 800, height: 800 })

interface VariantSpec {
  id: number
  options: Array<[string, string]>
  price: string
  compareAt?: string
  available?: boolean
  quantity?: number
}

/** A product node as the Storefront API returns it. */
function product(id: number, handle: string, title: string, productType: string, variants: VariantSpec[], currency = 'USD') {
  const names = variants[0].options.map(([name]) => name)
  const options = names.map((name, i) => {
    const values = [...new Set(variants.map((v) => v.options[i][1]))]
    return { name, values, optionValues: values.map((value) => ({ name: value })) }
  })
  const nodes = variants.map((v) => ({
    id: `gid://shopify/ProductVariant/${v.id}`,
    title: v.options.map(([, value]) => value).join(' / '),
    availableForSale: v.available ?? true,
    quantityAvailable: v.quantity ?? 50,
    price: money(v.price, currency),
    compareAtPrice: v.compareAt ? money(v.compareAt, currency) : null,
    selectedOptions: v.options.map(([name, value]) => ({ name, value })),
    image: null,
  }))
  const prices = variants.map((v) => Number(v.price))
  const range = (n: number) => money(n.toFixed(1), currency)
  // A variant without a compare-at price counts as 0.
  const was = variants.map((v) => Number(v.compareAt ?? 0))
  return {
    id: `gid://shopify/Product/${id}`,
    handle,
    title,
    productType,
    tags: ['walk'],
    description: `${title} for daily walks.`,
    descriptionHtml: `<p>${title} for daily walks.</p>`,
    availableForSale: nodes.some((v) => v.availableForSale),
    onlineStoreUrl: null as string | null,
    featuredImage: image(handle),
    images: { nodes: [image(handle)] },
    options,
    priceRange: { minVariantPrice: range(Math.min(...prices)), maxVariantPrice: range(Math.max(...prices)) },
    compareAtPriceRange: {
      minVariantPrice: range(Math.min(...was)),
      maxVariantPrice: range(Math.max(...was)),
    },
    variants: { nodes, pageInfo: { hasNextPage: false } },
  }
}

export type FakeProduct = ReturnType<typeof product>

/** A product with one variant per `[price, compareAt]` pair. */
export const sized = (id: number, handle: string, prices: Array<[string, string?]>) =>
  product(id, handle, handle, 'Sized', prices.map(([price, compareAt], i) => ({
    id: id * 10 + i,
    options: [['Size', String(i)]],
    price,
    compareAt,
  })))

const single = (id: number, price: string, available = true): VariantSpec[] => [
  { id, options: [['Title', 'Default Title']], price, available },
]

export const HARNESS = { productId: 101, handle: 'trail-harness' }
export const LEASH = { productId: 102, handle: 'rope-leash' }

export const harness = product(101, 'trail-harness', 'Trail Harness', 'Harness', [
  { id: 1011, options: [['Color', 'Oxford'], ['Size', 'S']], price: '36.0', compareAt: '48.0', quantity: 3 },
  { id: 1012, options: [['Color', 'Oxford'], ['Size', 'M']], price: '36.0', available: false, quantity: 0 },
  { id: 1013, options: [['Color', 'Navy'], ['Size', 'S']], price: '42.0' },
  { id: 1014, options: [['Color', 'Navy'], ['Size', 'M']], price: '42.0' },
])
export const leash = product(102, 'rope-leash', 'Rope Leash', 'Leash', single(1021, '24.0'))
export const collar = product(103, 'rope-collar', 'Rope Collar', 'Collar', single(1031, '18.0'))
export const bowl = product(104, 'steel-bowl', 'Steel Bowl', 'Bowl', single(1041, '15.0'))
export const toy = product(105, 'ball-toy', 'Ball Toy', 'Toy', single(1051, '10.0'))
export const mesh = product(106, 'mesh-harness', 'Mesh Harness', 'Harness', single(1061, '30.0'))
export const web = product(107, 'web-harness', 'Web Harness', 'Harness', single(1071, '28.0'))
/** A product priced in a currency without decimals. */
export const yen = product(108, 'yen-tag', 'Yen Tag', 'Tag', single(1081, '1200.0'), 'JPY')

/** In best-selling order. */
export const ALL_PRODUCTS: FakeProduct[] = [harness, leash, collar, bowl, toy, mesh, web, yen]

const collection = (handle: string, title: string, products: FakeProduct[]) => ({
  id: `gid://shopify/Collection/${handle.length}`,
  handle,
  title,
  description: '',
  products,
})

const COLLECTIONS = [
  collection('harnesses', 'Harnesses', [harness, mesh, web]),
  collection('walk', 'Walk', [leash, collar]),
  collection('frontpage', 'Home page', [harness]),
  collection('coming-soon', 'Coming soon', []),
]

export const SHOP = {
  name: 'Clearly Test Store',
  description: 'Gear for dogs. '.repeat(40),
  paymentSettings: { currencyCode: 'USD' },
  primaryDomain: { url: 'https://unrelated.example.com', host: 'unrelated.example.com' },
  brand: null,
}

// ---- reading the query ----

/** `text` from the `{` or `(` at `start` to its partner; returns the index after it. */
function skipBalanced(text: string, start: number): number {
  const open = text[start]
  const close = open === '{' ? '}' : ')'
  let depth = 0
  for (let i = start; i < text.length; i++) {
    if (text[i] === '"') i = text.indexOf('"', i + 1)
    else if (text[i] === open) depth++
    else if (text[i] === close && --depth === 0) return i + 1
  }
  throw new Error('unbalanced query')
}

interface RootField {
  alias: string
  name: string
  args: Record<string, unknown>
}

/** The operation's top-level fields, with variables substituted into their arguments. */
function rootFields(source: string, variables: Record<string, unknown>): RootField[] {
  let query = source.replace(/#[^\n]*/g, '')
  for (let m; (m = /\bfragment\s+\w+\s+on\s+\w+\s*/.exec(query)); ) {
    query = query.slice(0, m.index) + query.slice(skipBalanced(query, query.indexOf('{', m.index)))
  }
  let i = 0
  while (i < query.length && query[i] !== '{') i = query[i] === '(' ? skipBalanced(query, i) : i + 1
  const body = query.slice(i + 1, skipBalanced(query, i) - 1)

  const fields: RootField[] = []
  const field = /\s*,?\s*(\w+)(?:\s*:\s*(\w+))?\s*/y
  let at = 0
  for (let m; ((field.lastIndex = at), (m = field.exec(body))); ) {
    at = field.lastIndex
    const args: Record<string, unknown> = {}
    if (body[at] === '(') {
      const end = skipBalanced(body, at)
      for (const [, key, raw] of body.slice(at + 1, end - 1).matchAll(/(\w+)\s*:\s*(\$\w+|"[^"]*"|\[[^\]]*\]|[\w.]+)/g)) {
        args[key] = raw.startsWith('$') ? variables[raw.slice(1)] : raw.replace(/^"|"$/g, '')
      }
      at = end
    }
    while (/\s/.test(body[at] ?? '')) at++
    if (body[at] === '{') at = skipBalanced(body, at)
    fields.push({ alias: m[1], name: m[2] ?? m[1], args })
  }
  return fields
}

// ---- answering ----

export interface FakeStoreData {
  complementary?: FakeProduct[]
  related?: FakeProduct[]
  products?: FakeProduct[]
  /**
   * The token lacks these scopes, giving an ACCESS_DENIED error. `quantityAvailable` is nullable
   * and comes back null. `Product.tags` is not, so the null moves up to the nearest nullable
   * parent: the product, the recommendation list, the collection or, failing that, all of `data`.
   */
  deny?: Array<'quantityAvailable' | 'tags'>
}

/** `handle:x` terms select by handle; otherwise every word must appear in the title or type. */
function matching(products: FakeProduct[], query: unknown): FakeProduct[] {
  const text = typeof query === 'string' ? query : ''
  const handles = [...text.matchAll(/handle:\s*['"]?([\w-]+)/g)].map((m) => m[1])
  if (handles.length) return products.filter((p) => handles.includes(p.handle))
  const type = /product_type:\s*['"]?([\w ]+?)['"]?(?:$|\s+(?:AND|OR)\b|\))/.exec(text)?.[1]
  if (type) return products.filter((p) => p.productType.toLowerCase() === type.toLowerCase())
  const words = text.toLowerCase().match(/[a-z]+/g) ?? []
  return products.filter((p) => words.every((w) => `${p.title} ${p.productType}`.toLowerCase().includes(w)))
}

/** The GraphQL response body for one request. */
export function answerStorefront(request: { query: string; variables?: Record<string, unknown> }, data: FakeStoreData = {}): { data: any; errors?: unknown[] } {
  const products = data.products ?? ALL_PRODUCTS
  const find = (args: Record<string, unknown>) =>
    products.find((p) => p.handle === (args.handle ?? args.productHandle) || p.id === (args.id ?? args.productId)) ?? null
  const withNodes = (c: (typeof COLLECTIONS)[number]) => ({ ...c, products: { nodes: c.products, pageInfo: { hasNextPage: false } } })
  const list = (items: FakeProduct[], first: unknown) => ({
    nodes: items.slice(0, Number(first ?? 250)),
    pageInfo: { hasNextPage: items.length > Number(first ?? 250) },
  })

  const out: Record<string, unknown> = {}
  const errors: unknown[] = []
  for (const { alias, name, args } of rootFields(request.query, request.variables ?? {})) {
    if (name === 'shop') out[alias] = SHOP
    else if (name === 'product') out[alias] = find(args)
    else if (name === 'products' || name === 'search') out[alias] = list(matching(products, args.query), args.first)
    else if (name === 'nodes') out[alias] = (args.ids as string[]).map((id) => products.find((p) => p.id === id) ?? null)
    else if (name === 'collections') out[alias] = { nodes: COLLECTIONS.map(withNodes), pageInfo: { hasNextPage: false } }
    else if (name === 'collection') {
      const hit = COLLECTIONS.find((c) => c.handle === args.handle)
      out[alias] = hit ? withNodes(hit) : null
    } else if (name === 'productRecommendations') {
      const set = args.intent === 'COMPLEMENTARY' ? (data.complementary ?? [leash, collar]) : (data.related ?? [bowl, toy])
      out[alias] = find(args) ? set : null
    } else errors.push({ message: `Field '${name}' doesn't exist on type 'QueryRoot'` })
  }

  const selects = (field: string) => (data.deny ?? []).some((f) => f === field) && new RegExp(`\\b${field}\\b`).test(request.query)
  const denied = (field: string, path: Array<string | number>) =>
    errors.push({ message: `Access denied for ${field} field.`, path, extensions: { code: 'ACCESS_DENIED' } })

  // `tags` is left out unless asked for, so a query without it can't get it by accident.
  const asksForTags = /\btags\b/.test(request.query)
  let result: any = JSON.parse(JSON.stringify(out, (key, value) => (key === 'tags' && !asksForTags ? undefined : value)))
  if (selects('quantityAvailable')) {
    result = JSON.parse(JSON.stringify(result), (key, value) => (key === 'quantityAvailable' ? null : value))
    denied('quantityAvailable', [Object.keys(out)[0], 'quantityAvailable'])
  }
  if (selects('tags')) {
    for (const { alias, name } of rootFields(request.query, request.variables ?? {})) {
      const value = out[alias] as any
      if (name === 'product' && value) {
        denied('tags', [alias, 'tags'])
        if (result) result[alias] = null
      } else if (name === 'productRecommendations' && value?.length) {
        denied('tags', [alias, 0, 'tags'])
        if (result) result[alias] = null
      } else if (name === 'nodes') {
        value.forEach((node: unknown, i: number) => {
          if (!node) return
          denied('tags', [alias, i, 'tags'])
          if (result) result[alias][i] = null
        })
      } else if (name === 'collection' && value?.products.length) {
        denied('tags', [alias, 'products', 'nodes', 0, 'tags'])
        if (result) result[alias] = null
      } else if ((name === 'products' || name === 'search') && value.nodes.length) {
        denied('tags', [alias, 'nodes', 0, 'tags'])
        result = null
      }
    }
  }
  return errors.length ? { data: result, errors } : { data: result }
}

// ---- a recording fetch ----

export interface SeenRequest {
  url: URL
  method: string
  headers: Headers
  body: string
  redirect: RequestRedirect | undefined
}

export const GRAPHQL_PATH = '/api/2026-10/graphql.json'

export const json = (value: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' }, ...init })

/**
 * A store whose Storefront API works. `other` answers every other path (default 404).
 * Every request is recorded in `seen`.
 */
export function fakeShop(data: FakeStoreData = {}, other: (url: URL, init?: RequestInit) => Response | undefined = () => undefined) {
  const seen: SeenRequest[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const body = typeof init?.body === 'string' ? init.body : ''
    seen.push({ url, method: init?.method ?? 'GET', headers: new Headers(init?.headers), body, redirect: init?.redirect })
    if (url.pathname === GRAPHQL_PATH) return json(answerStorefront(JSON.parse(body), data))
    return other(url, init) ?? new Response('Not found', { status: 404 })
  }) as typeof fetch
  return {
    fetch: fetchImpl,
    seen,
    paths: () => seen.map((r) => r.url.pathname),
    graphql: () => seen.filter((r) => r.url.pathname === GRAPHQL_PATH),
  }
}
