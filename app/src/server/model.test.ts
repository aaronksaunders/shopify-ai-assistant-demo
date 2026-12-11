// npm run test:unit
// The ceiling on how much one model call may write, for both providers. Offline.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { checkProviderReady, getModelOptions } from './model'

describe('getModelOptions', () => {
  it('caps a reply at 2000 tokens unless told otherwise', () => {
    assert.deepEqual(getModelOptions({}), { max_tokens: 2000 })
    assert.deepEqual(getModelOptions({ MAX_OUTPUT_TOKENS: ' ' }), { max_tokens: 2000 })
    assert.deepEqual(getModelOptions({ PROVIDER: 'ollama' }), { options: { num_predict: 2000 } })
  })

  it('takes the cap from MAX_OUTPUT_TOKENS', () => {
    assert.deepEqual(getModelOptions({ MAX_OUTPUT_TOKENS: '4000' }), { max_tokens: 4000 })
    assert.deepEqual(getModelOptions({ PROVIDER: 'ollama', MAX_OUTPUT_TOKENS: '500' }), { options: { num_predict: 500 } })
  })

  it('refuses a value that would remove the cap', () => {
    for (const MAX_OUTPUT_TOKENS of ['0', '-1', '1.5', 'lots', 'Infinity']) {
      assert.throws(() => getModelOptions({ MAX_OUTPUT_TOKENS }), /MAX_OUTPUT_TOKENS/, MAX_OUTPUT_TOKENS)
    }
  })

  it('is reported by the provider check, so the chat says what is wrong', async () => {
    const before = process.env.MAX_OUTPUT_TOKENS
    process.env.MAX_OUTPUT_TOKENS = 'lots'
    try {
      assert.match((await checkProviderReady()) ?? '', /MAX_OUTPUT_TOKENS/)
    } finally {
      if (before === undefined) delete process.env.MAX_OUTPUT_TOKENS
      else process.env.MAX_OUTPUT_TOKENS = before
    }
  })
})
