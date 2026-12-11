// Loaded before every test file. Keeps the tests offline and away from .env files.
import { registerHooks } from 'node:module'

// app/src/server/storefront.ts imports `dotenv/config`, which would read a .env file.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'dotenv/config') return { url: 'data:text/javascript,', shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

// Only the server under test, on this machine, may be called.
const realFetch = globalThis.fetch
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.hostname !== '127.0.0.1') throw new Error(`A test tried to reach the network: ${url.origin}`)
  return realFetch(input, init)
}
