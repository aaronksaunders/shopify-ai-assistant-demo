// Server-only: which stores this server will serve.
//
// STORE_ALLOWLIST is a comma list of store domains. Unset (the default), any store can be named,
// which is what the web demo is for. A production server for one app should list that app's
// store: otherwise anyone who gets a session token can spend your model budget chatting about
// any store. SHOPIFY_STORE_DOMAIN does not restrict anything by itself, because a server with a
// Storefront token for one store may still demo others.
import { normaliseDomain } from './shopify'

const NOT_AVAILABLE = 'This store is not available on this server.'
const BAD_LIST = 'The server is misconfigured: STORE_ALLOWLIST must be a comma list of store domains.'

/**
 * The normalised domain of the store the visitor named.
 * @throws Error if it isn't a valid domain, isn't on STORE_ALLOWLIST, or the list is invalid (a
 *   mistake in it must not open the server to every store).
 */
export function allowedStore(input: string, env: Readonly<Record<string, string | undefined>> = process.env): string {
  const domain = normaliseDomain(input)
  const list = env.STORE_ALLOWLIST?.trim()
  if (!list) return domain
  let allowed: string[]
  try {
    allowed = list.split(',').map((entry) => entry.trim()).filter(Boolean).map(normaliseDomain)
  } catch {
    throw new Error(BAD_LIST)
  }
  if (allowed.length === 0) throw new Error(BAD_LIST)
  if (!allowed.includes(domain)) throw new Error(NOT_AVAILABLE)
  return domain
}
