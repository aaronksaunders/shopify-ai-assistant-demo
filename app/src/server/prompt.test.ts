// npm run test:unit
// The system prompt's checkout rules.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { systemPrompt } from './prompt'
import type { StoreConfig } from './store'

const CONFIG = {
  domain: 'shop.example.com',
  name: 'Shop',
  description: 'Things',
  currency: 'USD',
  assistantName: 'Helper',
  notes: 'Closed on Sundays.',
} as StoreConfig

describe('systemPrompt: checkout', () => {
  it('says nothing about checkout unless the client has it', () => {
    assert.doesNotMatch(systemPrompt(CONFIG), /checkout|check out/i)
    assert.equal(systemPrompt(CONFIG, {}), systemPrompt(CONFIG))
    assert.equal(systemPrompt(CONFIG, { checkout: false }), systemPrompt(CONFIG))
  })

  it('says to call checkout only when the shopper asks to check out or pay', () => {
    assert.match(systemPrompt(CONFIG, { checkout: true }), /call checkout only if they asked to check out or pay/i)
  })

  it('says an open checkout is not an order', () => {
    const prompt = systemPrompt(CONFIG, { checkout: true })
    assert.match(prompt, /checkout opening is not an order/i)
    assert.match(prompt, /never say an order was placed, paid or confirmed/i)
    assert.match(prompt, /secure checkout is open/i)
  })

  it('says to explain opened: false in plain words', () => {
    assert.match(systemPrompt(CONFIG, { checkout: true }), /opened: false.*plain words/i)
  })

  it('only adds lines, and keeps the store notes last', () => {
    const without = systemPrompt(CONFIG).split('\n')
    const withRules = systemPrompt(CONFIG, { checkout: true })
    const lines = withRules.split('\n')
    for (const line of without) assert.ok(lines.includes(line), `kept: ${line}`)
    assert.ok(lines.length > without.length, 'adds a rule')
    assert.ok(withRules.endsWith('Store notes from the owner:\nClosed on Sundays.'))
  })
})
