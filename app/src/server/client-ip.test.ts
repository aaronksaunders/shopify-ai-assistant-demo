// npm run test:unit
// Which address the per-IP rate limit is keyed on. A caller must not be able to choose it.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { clientIpFrom } from './client-ip'

const SOCKET = '198.51.100.9'

function ip(forwarded: string | null, env: Record<string, string> = {}, socketAddress: string | undefined = SOCKET) {
  const headers = new Headers()
  if (forwarded !== null) headers.set('x-forwarded-for', forwarded)
  return clientIpFrom({ socketAddress, headers, env })
}

const PROXY = { TRUST_PROXY: 'true' }
const direct = (socketAddress: string) => clientIpFrom({ socketAddress, headers: new Headers(), env: {} })

describe('clientIpFrom: no trusted proxy', () => {
  it('uses the socket address and ignores X-Forwarded-For', () => {
    assert.equal(ip('203.0.113.7'), SOCKET)
    for (const TRUST_PROXY of ['', 'false', '1', 'TRUE']) {
      assert.equal(ip('203.0.113.7', { TRUST_PROXY, TRUST_PROXY_HOPS: '1' }), SOCKET, TRUST_PROXY)
    }
  })
  it("returns 'unknown' without a usable socket address", () => {
    assert.equal(clientIpFrom({ socketAddress: undefined, headers: new Headers(), env: {} }), 'unknown')
    for (const bad of ['', 'localhost', '999.1.1.1', '203.0.113.7:443']) assert.equal(direct(bad), 'unknown', bad)
  })
})

describe('clientIpFrom: behind a proxy', () => {
  it('takes the rightmost entry by default, never one the caller prepended', () => {
    assert.equal(ip('203.0.113.7', PROXY), '203.0.113.7')
    assert.equal(ip('1.1.1.1, 2.2.2.2, 203.0.113.7', PROXY), '203.0.113.7')
    assert.equal(ip('1.1.1.1, 203.0.113.7', { ...PROXY, TRUST_PROXY_HOPS: '' }), '203.0.113.7')
  })
  it('counts TRUST_PROXY_HOPS entries from the right', () => {
    assert.equal(ip('1.1.1.1, 203.0.113.7, 10.0.0.1', { ...PROXY, TRUST_PROXY_HOPS: '2' }), '203.0.113.7')
    assert.equal(ip('1.1.1.1, 203.0.113.7, 10.0.0.2, 10.0.0.1', { ...PROXY, TRUST_PROXY_HOPS: '3' }), '203.0.113.7')
  })
  it('falls back to the socket address when the header is missing or shorter than the hop count', () => {
    assert.equal(ip(null, PROXY), SOCKET)
    assert.equal(ip('203.0.113.7', { ...PROXY, TRUST_PROXY_HOPS: '2' }), SOCKET)
  })
  it('does not trust the header when TRUST_PROXY_HOPS is not a positive integer', () => {
    for (const TRUST_PROXY_HOPS of ['0', '-1', '1.5', 'two']) {
      assert.equal(ip('1.1.1.1, 203.0.113.7', { ...PROXY, TRUST_PROXY_HOPS }), SOCKET, TRUST_PROXY_HOPS)
    }
  })
  it("returns 'unknown' when the chosen entry is not an IP address", () => {
    for (const bad of ['garbage', '203.0.113.7, garbage', '203.0.113.7,', '203.0.113.7:443', '[2001:db8::1]']) {
      assert.equal(ip(bad, PROXY), 'unknown', bad)
    }
  })
})

describe('clientIpFrom: normalisation', () => {
  it('maps IPv4-mapped IPv6 to IPv4, however it is written', () => {
    for (const a of ['::ffff:203.0.113.7', '::FFFF:203.0.113.7', '::ffff:cb00:7107', '0:0:0:0:0:ffff:203.0.113.7']) {
      assert.equal(direct(a), '203.0.113.7', a)
      assert.equal(ip(a, PROXY), '203.0.113.7', a)
    }
  })
  it('reduces IPv6 to its /64, so one host cannot rotate through addresses', () => {
    for (const a of [
      '2001:db8:1:2::1',
      '2001:db8:1:2:ffff:ffff:ffff:ffff',
      '2001:0DB8:0001:0002:0000:0000:0000:0003',
    ]) {
      assert.equal(direct(a), '2001:db8:1:2::/64', a)
      assert.equal(ip(a, PROXY), '2001:db8:1:2::/64', a)
    }
    assert.equal(direct('2001:db8:1:3::1'), '2001:db8:1:3::/64')
    assert.equal(direct('2001:db8::1'), '2001:db8:0:0::/64')
    assert.equal(direct('::1'), '0:0:0:0::/64')
    assert.equal(direct('fe80::1%en0'), 'fe80:0:0:0::/64')
  })
})
