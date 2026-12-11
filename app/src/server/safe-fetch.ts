// Server-only: outbound requests to store domains that a visitor typed in.
//
// The store domain comes from the URL (?store=...), so every request it drives must only
// ever reach the public internet. Two layers:
//   1. Every connection's DNS answer is checked at connect time (guardedLookup), so a name
//      that resolves to a private/loopback/link-local address is refused, including a name
//      that changes its answer between a check and the request.
//   2. Redirects are followed by hand (at most MAX_REDIRECTS), and every hop must be https
//      to a valid public domain name. Raw IP addresses are never followed.
import dns from 'node:dns'
import net from 'node:net'
import { Agent, fetch as undiciFetch } from 'undici'

const MAX_REDIRECTS = 5

const blocked = new net.BlockList()
for (const [addr, prefix] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
] as const) {
  blocked.addSubnet(addr, prefix, 'ipv4')
}
for (const [addr, prefix] of [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['64:ff9b::', 96], // NAT64, can embed private IPv4
  ['100::', 64], // discard
  ['2001:db8::', 32], // documentation
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
] as const) {
  blocked.addSubnet(addr, prefix, 'ipv6')
}

/** True only for addresses on the public internet. */
export function isPublicAddress(ip: string): boolean {
  const family = net.isIP(ip)
  if (family === 0) return false
  if (family === 6) {
    const mapped = ip.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
    if (mapped) return isPublicAddress(mapped[1])
    return !blocked.check(ip, 'ipv6')
  }
  return !blocked.check(ip, 'ipv4')
}

/** Callback shape of `dns.lookup`. */
type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void

/** Resolves every address for a hostname (injectable in tests). */
type ResolveAll = (hostname: string, cb: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void) => void
/** Default resolver: the system's `dns.lookup` with `all: true`. */
const systemResolve: ResolveAll = (hostname, cb) => dns.lookup(hostname, { all: true }, cb)

/**
 * dns.lookup replacement used for every connection: refuses names with any non-public answer.
 * `resolveAll` is injectable so tests can simulate DNS answers.
 */
export function makeGuardedLookup(resolveAll: ResolveAll = systemResolve) {
  return (hostname: string, options: dns.LookupOptions, callback: LookupCallback) => {
    resolveAll(hostname, (err, addresses) => {
      if (err) return callback(err, '')
      const bad = addresses.find((a) => !isPublicAddress(a.address))
      if (addresses.length === 0 || bad) {
        const e = new Error(`Refusing to connect to ${hostname}: it resolves to a non-public address.`) as NodeJS.ErrnoException
        e.code = 'EBLOCKED'
        return callback(e, '')
      }
      if (options.all) return callback(null, addresses)
      callback(null, addresses[0].address, addresses[0].family)
    })
  }
}

/** Shared undici dispatcher whose every connection goes through the guarded DNS lookup. */
// `as never`: undici's connect.lookup type is narrower than node's dns.lookup signature, though it is called the same way.
const agent = new Agent({ connect: { lookup: makeGuardedLookup() as never } })

const VALID_HOST = /^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/

/**
 * Rejects URLs a store-driven request must never follow.
 * @throws Error for non-https, credentialed, non-443 or non-public-looking hosts.
 */
function assertAllowedUrl(url: URL) {
  if (url.protocol !== 'https:') throw new Error(`Refusing non-https URL: ${url.protocol}//${url.hostname}`)
  if (url.username || url.password) throw new Error('Refusing URL with credentials')
  if (url.port && url.port !== '443') throw new Error(`Refusing non-standard port: ${url.port}`)
  const host = url.hostname.toLowerCase()
  if (!VALID_HOST.test(host) || host.endsWith('.local') || host.endsWith('.internal') || host === 'localhost') {
    throw new Error(`Refusing host: ${host}`)
  }
}

/** Performs a single request without following redirects. */
type OneHop = (url: URL, init: RequestInit) => Promise<Response>

/** Real hop: undici fetch through the guarded agent, with redirects left to `createSafeFetch`. */
const guardedHop: OneHop = (url, init) =>
  // `as never` on the init: undici's RequestInit type differs from the DOM one (it adds `dispatcher`).
  // `as unknown as`: undici's Response is the same at runtime but a different TS type from the DOM Response.
  undiciFetch(url, { ...(init as object), redirect: 'manual', dispatcher: agent } as never) as unknown as Promise<Response>

/**
 * Builds a fetch() for store-driven URLs. `hop` makes one request without following
 * redirects; it's injectable so tests can simulate redirect chains.
 */
export function createSafeFetch(hop: OneHop = guardedHop): typeof fetch {
  return async (input, init) => {
    let url = new URL(input instanceof Request ? input.url : String(input))
    let reqInit: RequestInit = init ?? {}
    if (input instanceof Request && !init) {
      reqInit = { method: input.method, headers: input.headers, body: input.body, signal: input.signal, duplex: 'half' } as RequestInit
    }
    // Honour the caller's redirect mode. A caller asks for 'manual' to apply its own rule
    // (for example same-origin only); following redirects here anyway would bypass that rule.
    const mode = reqInit.redirect ?? (input instanceof Request && !init ? input.redirect : 'follow')
    for (let hopCount = 0; hopCount <= MAX_REDIRECTS; hopCount++) {
      assertAllowedUrl(url)
      const res = await hop(url, reqInit)
      const location = res.headers.get('location')
      if (res.status >= 300 && res.status < 400 && location) {
        if (mode === 'manual') return res
        if (mode === 'error') {
          await res.body?.cancel().catch(() => {})
          throw new Error(`Redirect refused (redirect: 'error'): ${res.status} from ${url.hostname}`)
        }
        await res.body?.cancel().catch(() => {})
        url = new URL(location, url)
        // 301/302/303 turn the request into a plain GET, as fetch does.
        if (res.status !== 307 && res.status !== 308) reqInit = { ...reqInit, method: 'GET', body: undefined }
        continue
      }
      return res
    }
    throw new Error(`Too many redirects (more than ${MAX_REDIRECTS})`)
  }
}

/** fetch() for store-driven URLs. Same call shape as global fetch, so either can be injected. */
export const safeFetch = createSafeFetch()
