// npm run test:unit
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { BodyTooLargeError, RateLimiter, TtlCache, readTextCapped } from './limits'

/** A stream that yields `chunks` of `size` bytes each, and records whether it was cancelled. */
function byteStream(chunks: number, size: number) {
  let sent = 0
  const state = { cancelled: false }
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent++ >= chunks) return controller.close()
      controller.enqueue(new TextEncoder().encode('x'.repeat(size)))
    },
    cancel() {
      state.cancelled = true
    },
  })
  return { stream, state }
}

describe('readTextCapped', () => {
  it('reads a body under the cap, including multi-byte characters split across chunks', async () => {
    const bytes = new TextEncoder().encode('héllo 🐶')
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (const b of bytes) c.enqueue(new Uint8Array([b]))
        c.close()
      },
    })
    assert.equal(await readTextCapped(stream, 1024), 'héllo 🐶')
  })
  it('stops and cancels as soon as the cap is passed', async () => {
    const { stream, state } = byteStream(1_000, 1024)
    await assert.rejects(readTextCapped(stream, 10 * 1024), BodyTooLargeError)
    assert.equal(state.cancelled, true)
  })
  it('treats a null body as empty', async () => {
    assert.equal(await readTextCapped(null, 10), '')
  })
})

describe('RateLimiter', () => {
  it('allows `limit` requests per window, then reports seconds to wait, then resets', () => {
    const rl = new RateLimiter(2, 60_000)
    assert.equal(rl.take('a', 0), 0)
    assert.equal(rl.take('a', 1_000), 0)
    assert.equal(rl.take('a', 2_000), 58)
    assert.equal(rl.take('b', 2_000), 0, 'other callers are counted separately')
    assert.equal(rl.take('a', 60_000), 0, 'a new window starts fresh')
  })
  it('never holds more than maxKeys, evicting the oldest window when nothing has expired', () => {
    const rl = new RateLimiter(1, 60_000, 3)
    for (const key of ['a', 'b', 'c', 'd']) assert.equal(rl.take(key, 0), 0)
    assert.equal(rl.size, 3)
    assert.ok(rl.take('b', 1) > 0, 'newer keys are still limited')
    assert.ok(rl.take('d', 1) > 0)
    assert.equal(rl.take('a', 1), 0, 'the oldest was forgotten')
    assert.equal(rl.size, 3)
  })
  it('drops expired windows before evicting live ones', () => {
    const rl = new RateLimiter(1, 60_000, 3)
    rl.take('a', 0)
    rl.take('b', 50_000)
    rl.take('c', 50_000)
    rl.take('d', 60_000)
    assert.equal(rl.size, 3)
    assert.ok(rl.take('b', 60_000) > 0)
    assert.ok(rl.take('c', 60_000) > 0)
  })
  it('treats a renewed window as the newest', () => {
    const rl = new RateLimiter(1, 60_000, 2)
    rl.take('a', 0)
    rl.take('b', 1_000)
    rl.take('a', 60_000)
    rl.take('c', 60_500)
    assert.ok(rl.take('a', 60_500) > 0, 'b was older, so b was evicted')
  })
  it('is bounded by default', () => {
    const rl = new RateLimiter(1, 60_000)
    for (let i = 0; i < 10_500; i++) rl.take(`k${i}`, 0)
    assert.equal(rl.size, 10_000)
  })
  it('rejects a maxKeys that is not a positive integer', () => {
    for (const maxKeys of [0, -1, 1.5, Number.NaN]) assert.throws(() => new RateLimiter(1, 60_000, maxKeys), String(maxKeys))
  })
})

describe('TtlCache', () => {
  it('expires entries after the TTL', () => {
    const c = new TtlCache<number>(10, 1_000)
    c.set('a', 1, 0)
    assert.equal(c.get('a', 999), 1)
    assert.equal(c.get('a', 1_000), undefined)
  })
  it('evicts the oldest entry when full', () => {
    const c = new TtlCache<number>(2, 60_000)
    c.set('a', 1, 0)
    c.set('b', 2, 0)
    c.set('c', 3, 0)
    assert.equal(c.size, 2)
    assert.equal(c.get('a', 0), undefined)
    assert.equal(c.get('c', 0), 3)
  })
})
