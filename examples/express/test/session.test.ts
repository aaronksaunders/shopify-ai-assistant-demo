import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ORIGIN, scripted, startServer } from './helpers'

describe('POST /api/session', () => {
  it('returns a token that is not cached', async (t) => {
    const { session } = await startServer(t)
    const res = await session()
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const body = (await res.json()) as { token: string; expiresInSeconds: number }
    assert.ok(body.token)
    assert.equal(body.expiresInSeconds, 900)
  })

  it('refuses an origin that is not allowed', async (t) => {
    const { url } = await startServer(t)
    const res = await fetch(`${url}/api/session`, { method: 'POST', headers: { origin: 'https://evil.example' } })
    assert.equal(res.status, 403)
    assert.equal(res.headers.get('access-control-allow-origin'), null)
  })

  it('is rate limited per address', async (t) => {
    const { session } = await startServer(t)
    for (let i = 0; i < 10; i++) assert.equal((await session()).status, 200)
    const res = await session()
    assert.equal(res.status, 429)
    assert.ok(res.headers.get('retry-after'))
  })

  it('ignores X-Forwarded-For unless a proxy is trusted', async (t) => {
    const { url } = await startServer(t)
    const from = (ip: string) =>
      fetch(`${url}/api/session`, { method: 'POST', headers: { origin: ORIGIN, 'x-forwarded-for': ip } })
    for (let i = 0; i < 10; i++) await from(`203.0.113.${i}`)
    assert.equal((await from('203.0.113.99')).status, 429)
  })
})

describe('CORS for Capacitor', () => {
  for (const path of ['/api/session', '/api/chat']) {
    for (const origin of ['capacitor://localhost', 'https://localhost']) {
      it(`answers the preflight of ${path} from ${origin}`, async (t) => {
        const { url } = await startServer(t)
        const res = await fetch(`${url}${path}`, { method: 'OPTIONS', headers: { origin } })
        assert.equal(res.status, 204)
        assert.equal(res.headers.get('access-control-allow-origin'), origin)
        assert.equal(res.headers.get('access-control-allow-methods'), 'POST, OPTIONS')
        assert.equal(res.headers.get('access-control-allow-headers'), 'authorization, content-type, x-run-id, last-event-id')
        assert.match(res.headers.get('vary') ?? '', /Origin/)
      })
    }
  }

  it('keeps the CORS header on a 401, and never calls the model', async (t) => {
    const model = scripted()
    const { url } = await startServer(t, { model })
    const res = await fetch(`${url}/api/chat`, { method: 'POST', headers: { origin: ORIGIN }, body: '{}' })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get('www-authenticate'), 'Bearer')
    assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN)
    assert.equal(model.doStreamCalls.length, 0)
  })
})
