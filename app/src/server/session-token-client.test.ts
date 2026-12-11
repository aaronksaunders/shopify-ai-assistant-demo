// npm run test:unit
// The browser side of the session flow (src/components/session-token.ts). Lives here because the
// unit test script only globs src/server and src/shared. Offline: fetch and the clock are fakes.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createSessionClient } from '../components/session-token'

interface Sent {
  url: string
  method: string
  authorization: string | null
  contentType: string | null
  body: unknown
}

/** A fake server: /api/session hands out t1, t2, ...; chat answers with the statuses queued in `chat`. */
function setup({ chat = [] as number[], session = [] as number[], expiresInSeconds = 600 } = {}) {
  const clock = { t: 1_800_000_000_000 }
  const sent: Sent[] = []
  let issued = 0
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input)
    const headers = new Headers(init?.headers)
    sent.push({ url, method: init?.method ?? 'GET', authorization: headers.get('authorization'), contentType: headers.get('content-type'), body: init?.body })
    if (url === '/api/session') {
      const status = session.shift() ?? 200
      if (status !== 200) return new Response('no', { status })
      return Response.json({ token: `t${++issued}`, expiresInSeconds })
    }
    return new Response('reply', { status: chat.shift() ?? 200 })
  }
  const client = createSessionClient({ fetch: fakeFetch, now: () => clock.t })
  const send = () => client.fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"n":1}' })
  const chats = () => sent.filter((s) => s.url === '/api/chat')
  const sessions = () => sent.filter((s) => s.url === '/api/session')
  return { clock, client, send, chats, sessions }
}

describe('session client', () => {
  it('POSTs for a token once and puts it on the request, keeping the other headers and body', async () => {
    const s = setup()
    assert.equal((await s.send()).status, 200)
    await s.send()
    assert.deepEqual(s.sessions().map((r) => r.method), ['POST'])
    assert.deepEqual(s.chats()[0], { url: '/api/chat', method: 'POST', authorization: 'Bearer t1', contentType: 'application/json', body: '{"n":1}' })
    assert.equal(s.chats()[1].authorization, 'Bearer t1')
  })

  it('gets a new token 60 s before the old one expires', async () => {
    const s = setup({ expiresInSeconds: 600 })
    assert.equal(await s.client.getToken(), 't1')
    s.clock.t += 539_000
    assert.equal(await s.client.getToken(), 't1')
    s.clock.t += 2_000
    assert.equal(await s.client.getToken(), 't2')
  })

  it('shares one session request between concurrent callers', async () => {
    const s = setup()
    assert.deepEqual(await Promise.all([s.client.getToken(), s.client.getToken()]), ['t1', 't1'])
    assert.equal(s.sessions().length, 1)
  })

  it('retries once with a fresh token after a 401, resending the same body', async () => {
    const s = setup({ chat: [401, 200] })
    assert.equal((await s.send()).status, 200)
    assert.deepEqual(s.chats().map((r) => [r.authorization, r.body]), [['Bearer t1', '{"n":1}'], ['Bearer t2', '{"n":1}']])
    await s.send()
    assert.equal(s.chats()[2].authorization, 'Bearer t2')
  })

  it('gives up after one retry and returns the 401', async () => {
    const s = setup({ chat: [401, 401, 401] })
    assert.equal((await s.send()).status, 401)
    assert.equal(s.chats().length, 2)
    assert.equal(s.sessions().length, 2)
  })

  it('does not retry other statuses', async () => {
    for (const status of [403, 500]) {
      const s = setup({ chat: [status] })
      assert.equal((await s.send()).status, status)
      assert.equal(s.chats().length, 1)
    }
  })

  it('throws without sending the chat request when no token can be had, and tries again next time', async () => {
    const s = setup({ session: [429] })
    await assert.rejects(s.send(), (err: Error) => !/Not implemented/.test(err.message))
    assert.equal(s.chats().length, 0)
    assert.equal((await s.send()).status, 200)
  })
})
