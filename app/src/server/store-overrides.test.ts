// npm run test:unit
// Checks the store override file: valid files load, bad ones fail loudly and name the file,
// and a missing file means "no override". Uses temp directories, no network.
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { loadStoreOverrides, parseStoreOverrides } from './store-overrides'

const valid = {
  assistantName: 'Guide',
  brandColor: '#1f6f5c',
  logoUrl: 'https://example.com/logo.png',
  greeting: 'Hi',
  suggestions: ['One', 'Two'],
  notes: 'Be nice',
}

/** Creates a temp stores directory holding `files` (name -> text). */
async function dirWith(files: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), 'stores-'))
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text)
  return dir
}

describe('parseStoreOverrides', () => {
  it('accepts a full valid file and an empty object', () => {
    assert.deepEqual(parseStoreOverrides('x.json', JSON.stringify(valid)), valid)
    assert.deepEqual(parseStoreOverrides('x.json', '{}'), {})
  })
  it('rejects a bad brand color, naming the file and field', () => {
    for (const brandColor of ['green', '1f6f5c', '#12345']) {
      assert.throws(() => parseStoreOverrides('bad.json', JSON.stringify({ brandColor })), /bad\.json.*brandColor/)
    }
  })
  it('rejects bad suggestions and a non-https logo', () => {
    assert.throws(() => parseStoreOverrides('x.json', JSON.stringify({ suggestions: [] })), /suggestions/)
    assert.throws(() => parseStoreOverrides('x.json', JSON.stringify({ suggestions: ['a', ''] })), /suggestions/)
    assert.throws(() => parseStoreOverrides('x.json', JSON.stringify({ suggestions: Array(7).fill('q') })), /suggestions/)
    assert.throws(() => parseStoreOverrides('x.json', JSON.stringify({ logoUrl: 'http://example.com/a.png' })), /logoUrl/)
  })
  it('rejects invalid JSON, naming the file', () => {
    assert.throws(() => parseStoreOverrides('broken.json', '{ nope'), /Invalid JSON in broken\.json/)
  })
})

describe('loadStoreOverrides', () => {
  it('returns {} when no file exists', async () => {
    const dir = await dirWith({})
    assert.deepEqual(await loadStoreOverrides('nothing.example.com', dir), {})
  })
  it('loads a valid file, falling back from www. to the bare domain', async () => {
    const dir = await dirWith({ 'shop.example.com.json': JSON.stringify(valid) })
    assert.deepEqual(await loadStoreOverrides('www.shop.example.com', dir), valid)
  })
  it('throws, naming the file, on invalid JSON or a schema error', async () => {
    const dir = await dirWith({ 'a.example.com.json': '{ nope', 'b.example.com.json': '{"brandColor":"red"}' })
    await assert.rejects(loadStoreOverrides('a.example.com', dir), /a\.example\.com\.json/)
    await assert.rejects(loadStoreOverrides('b.example.com', dir), /b\.example\.com\.json.*brandColor/)
  })
})
