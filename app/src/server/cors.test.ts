// npm run test:unit
// Exact-match CORS allowlist for /api/chat, including preflight.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { fetchServerSentEvents } from '@tanstack/ai-client'
import { CAPACITOR_ORIGINS, createCors } from './cors'

const WEB = 'https://demo.example'
const ALLOWED = [...CAPACITOR_ORIGINS, WEB]

function preflightReq(origin: string | null, method = 'OPTIONS') {
  const headers = new Headers({ 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization, content-type' })
  if (origin !== null) headers.set('origin', origin)
  return new Request('https://demo.example/api/chat', { method, headers })
}

describe('CAPACITOR_ORIGINS', () => {
  it('lists the iOS and Android WebView origins', () => {
    assert.deepEqual([...CAPACITOR_ORIGINS].sort(), ['capacitor://localhost', 'https://localhost'])
  })
})

describe('createCors: configuration', () => {
  it('refuses wildcards and entries that are not bare origins', () => {
    assert.doesNotThrow(() => createCors({ allowedOrigins: ['https://localhost'] }))
    for (const bad of ['*', '', 'https://*.example', 'https://localhost/', 'https://localhost/path', 'localhost', 'https://']) {
      assert.throws(() => createCors({ allowedOrigins: [bad] }), bad)
    }
  })
  it('accepts the Capacitor origins and a web origin with a port', () => {
    assert.doesNotThrow(() => createCors({ allowedOrigins: [...CAPACITOR_ORIGINS, 'http://localhost:3000'] }))
  })
})

describe('createCors: isAllowed', () => {
  const make = () => createCors({ allowedOrigins: ALLOWED })
  it('allows exact matches', () => {
    const cors = make()
    for (const o of ALLOWED) assert.equal(cors.isAllowed(o), true, o)
  })
  it('rejects near misses, other schemes, ports, case changes, suffixes and the "null" origin', () => {
    const cors = make()
    const near = [
      'https://localhost:443',
      'https://localhost:8100',
      'http://localhost',
      'capacitor://localhost/',
      'CAPACITOR://localhost',
      'https://LOCALHOST',
      'https://localhost.evil.example',
      'https://evil-localhost',
      'capacitor://localhost.evil.example',
      'https://demo.example.evil.example',
      'https://sub.demo.example',
      'ionic://localhost',
      'null',
      '',
    ]
    for (const o of near) assert.equal(cors.isAllowed(o), false, o)
  })
  it('treats a missing Origin header as not allowed', () => {
    const cors = make()
    assert.equal(cors.isAllowed(null), false)
  })
})

describe('createCors: responseHeaders', () => {
  const make = () => createCors({ allowedOrigins: ALLOWED })
  it('echoes an allowed origin, varies on Origin, and never allows credentials', () => {
    const cors = make()
    const h = cors.responseHeaders('capacitor://localhost')
    assert.equal(h.get('access-control-allow-origin'), 'capacitor://localhost')
    assert.match(h.get('vary') ?? '', /origin/i)
    assert.equal(h.get('access-control-allow-credentials'), null)
  })
  it('exposes Retry-After and WWW-Authenticate to allowed origins only', () => {
    const cors = make()
    assert.equal(cors.responseHeaders(WEB).get('access-control-expose-headers'), 'Retry-After, WWW-Authenticate')
    for (const o of ['https://evil.example', null]) {
      assert.equal(cors.responseHeaders(o).get('access-control-expose-headers'), null, String(o))
    }
  })
  it('sends no Allow-Origin for a disallowed or missing origin, but still varies on Origin', () => {
    const cors = make()
    for (const o of ['https://evil.example', null]) {
      const h = cors.responseHeaders(o)
      assert.equal(h.get('access-control-allow-origin'), null, String(o))
      assert.match(h.get('vary') ?? '', /origin/i)
    }
  })
})

describe('createCors: preflight', () => {
  const make = () => createCors({ allowedOrigins: ALLOWED, maxAgeSeconds: 300 })
  it('answers an allowed preflight with 204 and the allowed method and headers', () => {
    const cors = make()
    const res = cors.preflight(preflightReq('https://localhost'))
    assert.ok(res)
    assert.equal(res.status, 204)
    assert.equal(res.headers.get('access-control-allow-origin'), 'https://localhost')
    const methods = (res.headers.get('access-control-allow-methods') ?? '').toUpperCase()
    assert.match(methods, /\bPOST\b/)
    const allowHeaders = (res.headers.get('access-control-allow-headers') ?? '').toLowerCase()
    assert.match(allowHeaders, /\bauthorization\b/)
    assert.match(allowHeaders, /\bcontent-type\b/)
    assert.equal(res.headers.get('access-control-max-age'), '300')
    assert.equal(res.headers.get('access-control-allow-credentials'), null)
  })
  const allowedHeaders = (origin: string) =>
    (make().preflight(preflightReq(origin))?.headers.get('access-control-allow-headers') ?? '')
      .toLowerCase()
      .split(',')
      .map((h) => h.trim())
      .sort()

  it('allows exactly the request headers the chat client sends, with no wildcard', () => {
    for (const o of CAPACITOR_ORIGINS) {
      assert.deepEqual(allowedHeaders(o), ['authorization', 'content-type', 'last-event-id', 'x-run-id'], o)
    }
  })
  it('allows every header @tanstack/ai-client puts on a chat request', async () => {
    const sent: string[] = []
    const connection = fetchServerSentEvents('https://demo.example/api/chat', {
      headers: { authorization: 'Bearer t' },
      fetchClient: async (_url, init) => {
        sent.push(...new Headers(init?.headers).keys())
        return new Response('data: {"type":"RUN_FINISHED","threadId":"t1","runId":"r1","timestamp":0}\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        })
      },
    })
    assert.ok('connect' in connection)
    for await (const _chunk of connection.connect([], undefined, undefined, { threadId: 't1', runId: 'r1' })) void _chunk
    assert.ok(sent.includes('x-run-id'), `the client sends x-run-id: ${sent}`)
    const allowed = allowedHeaders('capacitor://localhost')
    assert.deepEqual(sent.filter((h) => !allowed.includes(h)), [], 'headers the preflight would block')
  })
  it('refuses a preflight from a disallowed or missing origin with 403 and no Allow-Origin', () => {
    const cors = make()
    for (const o of ['https://evil.example', 'https://localhost:8100', null]) {
      const res = cors.preflight(preflightReq(o))
      assert.ok(res, String(o))
      assert.equal(res.status, 403, String(o))
      assert.equal(res.headers.get('access-control-allow-origin'), null, String(o))
    }
  })
  it('returns null for non-OPTIONS requests', () => {
    const cors = make()
    assert.equal(cors.preflight(preflightReq('https://localhost', 'POST')), null)
    assert.equal(cors.preflight(preflightReq('https://localhost', 'GET')), null)
  })
})
