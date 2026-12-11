// npm run test:live
// Opt-in: these use the real network, so they are not part of test:unit. They check safeFetch
// against public names that resolve to loopback (localtest.me, nip.io), a public redirect service
// and a real store. The first two skip when the network can't reach them.
import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import { describe, it } from 'node:test'
import { safeFetch } from '../safe-fetch'

async function resolves(host: string) {
  try {
    await dns.lookup(host)
    return true
  } catch {
    return false
  }
}

describe('safeFetch (live network)', () => {
  it('refuses a public name that resolves to loopback', async (t) => {
    if (!(await resolves('localtest.me'))) return t.skip('localtest.me does not resolve here')
    await assert.rejects(safeFetch('https://localtest.me/'), (err: Error) => {
      const text = `${err.message} ${(err as { cause?: Error }).cause?.message ?? ''}`
      return /non-public address/.test(text)
    })
  })

  it('refuses a redirect that leads to an internal address', async (t) => {
    let res: Response
    try {
      res = await fetch('https://httpbin.org/status/200', { signal: AbortSignal.timeout(5000) })
    } catch {
      return t.skip('httpbin.org not reachable')
    }
    if (!res.ok) return t.skip('httpbin.org not healthy')
    const probe = await fetch('https://httpbin.org/redirect-to?url=https%3A%2F%2Fexample.com%2F', { redirect: 'manual' })
    if (probe.status < 300 || probe.status >= 400) return t.skip('httpbin.org redirects are blocked here')
    if (!(await resolves('127.0.0.1.nip.io'))) return t.skip('127.0.0.1.nip.io does not resolve here')
    const target = encodeURIComponent('https://127.0.0.1.nip.io/')
    await assert.rejects(safeFetch(`https://httpbin.org/redirect-to?url=${target}`), (err: Error) => {
      const text = `${err.message} ${(err as { cause?: Error }).cause?.message ?? ''}`
      return /non-public address|Refusing/.test(text)
    })
    const toHttp = encodeURIComponent('http://169.254.169.254/latest/meta-data')
    await assert.rejects(safeFetch(`https://httpbin.org/redirect-to?url=${toHttp}`), /Refusing non-https/)
  })

  it('still reaches a real public host', async () => {
    const res = await safeFetch('https://example.com/')
    assert.equal(res.ok, true)
  })
})
