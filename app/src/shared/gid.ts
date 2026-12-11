// Shopify global ids (GIDs). Everywhere else in the app product and variant ids are plain
// numbers; GIDs exist only where a source (UCP, Storefront) needs them.

/** Shopify resource kinds used in GIDs here. */
export type GidKind = 'Product' | 'ProductVariant' | 'Collection'

/**
 * `gid://shopify/{kind}/{id}`.
 * @throws Error if `id` is not a positive safe integer.
 */
export function toGid(kind: GidKind, id: number): string {
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`Not a valid Shopify ${kind} id: ${id}`)
  return `gid://shopify/${kind}/${id}`
}

/**
 * The numeric id in a GID of that kind.
 * @throws Error on another kind, or a tail that isn't a positive safe integer.
 */
export function fromGid(kind: GidKind, gid: string): number {
  const prefix = `gid://shopify/${kind}/`
  const tail = gid.startsWith(prefix) ? gid.slice(prefix.length) : ''
  const id = /^\d+$/.test(tail) ? Number(tail) : 0
  // The safe-integer check matters: a larger number would silently round to another id.
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`Not a ${kind} gid: ${JSON.stringify(gid)}`)
  return id
}
