// npm run test:unit
// The routes and the page are thin adapters that need the TanStack Start runtime, so these read
// their source: they check only that each one is connected to the tested pieces.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'

const source = (path: string) => readFile(new URL(`../${path}`, import.meta.url), 'utf8')

/** Every API route: the shared gate, both methods, and the caller's address from clientIpFrom. */
function assertRouteBasics(code: string) {
  assert.match(code, /\bgetAuth\(\)/)
  assert.doesNotMatch(code, /\bcreate(Auth|ChatGuard|SessionTokens)\(|new RateLimiter/)
  assert.match(code, /\bPOST\b/)
  assert.match(code, /\bOPTIONS\b/)
  assert.match(code, /\bclientIpFrom\(/)
  assert.match(code, /socketAddress/)
  // X-Forwarded-For is clientIpFrom's job: h3's own reading takes the entry the caller controls.
  assert.doesNotMatch(code, /xForwardedFor/)
}

describe('auth wiring', () => {
  it('/api/chat goes through createChatHandler and the shared gate', async () => {
    const code = await source('routes/api/chat.ts')
    assert.match(code, /\bcreateChatHandler\(/)
    assertRouteBasics(code)
  })

  it('/api/session serves the shared session endpoint', async () => {
    const code = await source('routes/api/session.ts')
    assert.match(code, /createFileRoute\('\/api\/session'\)/)
    assert.match(code, /\.session\(/)
    assertRouteBasics(code)
  })

  for (const [path, handler] of [
    ['store', 'store'],
    ['starter', 'starter'],
    ['options-card', 'optionsCard'],
  ]) {
    it(`/api/${path} serves its UI handler behind the shared UI gate`, async () => {
      const code = await source(`routes/api/${path}.ts`)
      assert.match(code, new RegExp(`createFileRoute\\('/api/${path}'\\)`))
      assert.match(code, /\bcreateUiHandler\(/)
      assert.match(code, /\bgetAuth\(\)\.uiGuard\b/)
      assert.match(code, /\buiLoaders\b/)
      assert.match(code, new RegExp(`\\)\\.${handler}\\(request,`))
      assertRouteBasics(code)
    })
  }

  it('the page sends chat requests through sessionFetch', async () => {
    const code = await source('components/Demo.tsx')
    assert.match(code, /fetchServerSentEvents\('\/api\/chat',[^)]*sessionFetch/)
  })
})
