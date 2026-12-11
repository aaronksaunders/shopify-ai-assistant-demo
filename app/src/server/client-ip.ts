// Server-only: the address a request is rate limited under.
//
// By default that is the socket's peer address, which the caller can't fake. Behind a proxy
// (TRUST_PROXY=true) it is taken from X-Forwarded-For instead. Each proxy appends the address it
// received the request from, so only the rightmost entries were written by proxies you control;
// everything to their left is whatever the caller sent. The client is therefore the entry
// TRUST_PROXY_HOPS (default 1, the number of proxies in front of the server) from the right.

import { isIP } from 'node:net'

export interface ClientIpInput {
  /** The connection's peer address, if the runtime exposes it. */
  socketAddress: string | null | undefined
  /** The request headers. */
  headers: Headers
  /** TRUST_PROXY and TRUST_PROXY_HOPS, normally process.env. */
  env: Readonly<Record<string, string | undefined>>
}

/**
 * The rate-limit key for the caller: an IPv4 address, an IPv6 /64 prefix such as
 * `2001:db8:1:2::/64` (one host usually holds a whole /64), or `'unknown'` if the address
 * isn't a valid IP.
 *
 * The socket address is used when the proxy isn't trusted, when X-Forwarded-For has fewer
 * entries than TRUST_PROXY_HOPS, or when TRUST_PROXY_HOPS isn't a positive integer.
 */
export function clientIpFrom({ socketAddress, headers, env }: ClientIpInput): string {
  return normaliseIp(forwardedAddress(headers, env) ?? socketAddress ?? '')
}

/**
 * The key the daily quota is counted under: an IPv6 /64 from clientIpFrom is widened to its /48,
 * since one subscriber or server is often given that much. Anything else is returned as is.
 */
export function dailyQuotaKey(clientIp: string): string {
  return clientIp.endsWith('::/64') ? `${clientIp.split(':').slice(0, 3).join(':')}::/48` : clientIp
}

/** The X-Forwarded-For entry written by the outermost trusted proxy, if there is one. */
function forwardedAddress(headers: Headers, env: ClientIpInput['env']): string | undefined {
  if (env.TRUST_PROXY !== 'true') return undefined
  const hops = Number(env.TRUST_PROXY_HOPS || 1)
  if (!Number.isInteger(hops) || hops < 1) return undefined
  const entries = headers.get('x-forwarded-for')?.split(',') ?? []
  return entries[entries.length - hops]?.trim()
}

function normaliseIp(address: string): string {
  const version = isIP(address)
  if (version === 4) return address
  if (version !== 6) return 'unknown'

  const groups = ipv6Groups(address)
  // ::ffff:a.b.c.d is an IPv4 caller on a dual-stack socket.
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.')
  }
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(':')}::/64`
}

/** The eight 16-bit groups of a valid IPv6 address. A zone id (`%en0`) is dropped. */
function ipv6Groups(address: string): number[] {
  // The URL parser canonicalises: lowercase hex, no embedded dotted quad, at most one "::".
  const canonical = new URL(`http://[${address.split('%')[0]}]`).hostname.slice(1, -1)
  const [head, tail] = canonical.split('::').map((part) => (part ? part.split(':').map((g) => parseInt(g, 16)) : []))
  if (!tail) return head
  return [...head, ...Array<number>(8 - head.length - tail.length).fill(0), ...tail]
}
