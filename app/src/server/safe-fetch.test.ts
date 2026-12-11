// npm run test:unit
// Checks that store-driven requests can't be pointed at internal addresses. Offline: DNS answers
// and redirects are simulated. The same checks against real public names are in
// live/safe-fetch.live.test.ts (npm run test:live).
import assert from 'node:assert/strict'
import dns from 'node:dns'
import { describe, it, mock } from 'node:test'
import { createSafeFetch, isPublicAddress, makeGuardedLookup, safeFetch } from './safe-fetch'

describe('isPublicAddress', () => {
  it('rejects internal IPv4 ranges', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.5', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1']) {
      assert.equal(isPublicAddress(ip), false, ip)
    }
  })
  it('rejects internal IPv6 ranges, including IPv4-mapped', () => {
    for (const ip of ['::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '64:ff9b::a00:1']) {
      assert.equal(isPublicAddress(ip), false, ip)
    }
  })
  it('accepts public addresses', () => {
    for (const ip of ['23.227.38.65', '8.8.8.8', '2606:4700::6810:84e5', '::ffff:8.8.8.8']) {
      assert.equal(isPublicAddress(ip), true, ip)
    }
  })
})

describe('connection-time DNS check (simulated answers)', () => {
  const lookupWith = (addresses: Array<{ address: string; family: number }>) =>
    new Promise<{ err: NodeJS.ErrnoException | null; address: unknown }>((resolve) => {
      const lookup = makeGuardedLookup((_host, cb) => cb(null, addresses))
      lookup('store.example.com', {}, (err, address) => resolve({ err, address }))
    })

  it('refuses a name that resolves to loopback or cloud metadata', async () => {
    for (const ip of ['127.0.0.1', '169.254.169.254', '10.0.0.5', '::1']) {
      const { err } = await lookupWith([{ address: ip, family: ip.includes(':') ? 6 : 4 }])
      assert.equal(err?.code, 'EBLOCKED', ip)
    }
  })
  it('refuses a name with any internal answer mixed in', async () => {
    const { err } = await lookupWith([{ address: '23.227.38.65', family: 4 }, { address: '192.168.0.10', family: 4 }])
    assert.equal(err?.code, 'EBLOCKED')
  })
  it('allows a name with only public answers', async () => {
    const { err, address } = await lookupWith([{ address: '23.227.38.65', family: 4 }])
    assert.equal(err, null)
    assert.equal(address, '23.227.38.65')
  })
})

describe('redirect handling (simulated responses)', () => {
  const redirect = (to: string, status = 302) => new Response(null, { status, headers: { location: to } })

  it('stops a redirect to an internal IP, http, or localhost before requesting it', async () => {
    for (const to of ['https://127.0.0.1/', 'http://169.254.169.254/latest/meta-data', 'https://localhost/', 'https://[::1]/']) {
      const requested: string[] = []
      const f = createSafeFetch(async (url) => {
        requested.push(url.href)
        return requested.length === 1 ? redirect(to) : new Response('reached')
      })
      await assert.rejects(f('https://store.example.com/meta.json'), /Refusing/, to)
      assert.deepEqual(requested, ['https://store.example.com/meta.json'], `${to} must never be requested`)
    }
  })
  it('stops a redirect to a public-looking name that resolves to an internal address', async () => {
    // The URL check can't tell; the connection-time DNS check does. The fake hop runs the same
    // lookup a real connection would, over made-up answers.
    const answers: Record<string, string> = { 'store.example.com': '23.227.38.65', 'internal.example.com': '127.0.0.1', 'meta.example.com': '169.254.169.254' }
    const lookup = makeGuardedLookup((host, cb) => cb(null, [{ address: answers[host], family: 4 }]))
    for (const target of ['internal.example.com', 'meta.example.com']) {
      const reached: string[] = []
      const f = createSafeFetch(async (url) => {
        await new Promise<void>((resolve, reject) => lookup(url.hostname, {}, (err) => (err ? reject(err) : resolve())))
        reached.push(url.hostname)
        return redirect(`https://${target}/`)
      })
      await assert.rejects(f('https://store.example.com/'), /non-public address/, target)
      assert.deepEqual(reached, ['store.example.com'], `${target} must never be connected to`)
    }
  })
  it('follows redirects between public names, and resolves relative locations', async () => {
    const requested: string[] = []
    const f = createSafeFetch(async (url) => {
      requested.push(url.href)
      if (requested.length === 1) return redirect('https://www.store.example.com/meta.json', 301)
      if (requested.length === 2) return redirect('/meta.json?v=2', 302)
      return new Response('{}')
    })
    const res = await f('https://store.example.com/meta.json')
    assert.equal(res.status, 200)
    assert.deepEqual(requested, [
      'https://store.example.com/meta.json',
      'https://www.store.example.com/meta.json',
      'https://www.store.example.com/meta.json?v=2',
    ])
  })
  it('gives up after too many redirects', async () => {
    const f = createSafeFetch(async (url) => redirect(`https://store.example.com/r${url.pathname.length}`))
    await assert.rejects(f('https://store.example.com/'), /Too many redirects/)
  })
  it("returns the 3xx untouched for redirect: 'manual', as the MCP SDK expects", async () => {
    const requested: string[] = []
    const f = createSafeFetch(async (url) => {
      requested.push(url.href)
      return redirect('https://other-host.example.com/collect', 307)
    })
    const res = await f('https://store.example.com/api/mcp', { method: 'POST', body: '{}', redirect: 'manual' })
    assert.equal(res.status, 307)
    assert.deepEqual(requested, ['https://store.example.com/api/mcp'], 'the redirect target must not be requested')
  })
  it("throws on a redirect for redirect: 'error'", async () => {
    const f = createSafeFetch(async () => redirect('https://www.store.example.com/'))
    await assert.rejects(f('https://store.example.com/', { redirect: 'error' }), /Redirect refused/)
  })
})

describe('safeFetch (the real one, refused before anything leaves)', () => {
  it('rejects URLs that are not https on a public domain name', async () => {
    for (const url of [
      'http://pawpine.example.com/meta.json',
      'https://127.0.0.1/',
      'https://[::1]/',
      'https://169.254.169.254/latest/meta-data',
      'https://localhost/',
      'https://printer.local/',
      'https://pawpine.example.com:8443/',
      'https://user:pass@pawpine.example.com/',
    ]) {
      await assert.rejects(safeFetch(url), /Refusing/, url)
    }
  })

  it('checks the DNS answer of every connection', async () => {
    mock.method(dns, 'lookup', (_host: string, _options: unknown, done: (err: null, addresses: dns.LookupAddress[]) => void) =>
      done(null, [{ address: '127.0.0.1', family: 4 }]),
    )
    try {
      await assert.rejects(safeFetch('https://rebound.example.com/'), (err: Error) =>
        /non-public address/.test(`${err.message} ${(err as { cause?: Error }).cause?.message ?? ''}`),
      )
    } finally {
      mock.restoreAll()
    }
  })
})
