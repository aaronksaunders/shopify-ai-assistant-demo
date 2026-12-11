import { anthropicText } from '@tanstack/ai-anthropic'
import { createOllamaChat } from '@tanstack/ai-ollama'

// Server-only: picks the chat adapter from env.
//   PROVIDER=anthropic (default) | ollama
//   MODEL    defaults to claude-sonnet-5-5 or qwen3:14b, depending on the provider
//   OLLAMA_HOST defaults to http://localhost:11434
//   MAX_OUTPUT_TOKENS most tokens one model call may write, default 2000

/** Chat backends the demo can run against. */
export type Provider = 'anthropic' | 'ollama'

/**
 * Reads the provider from `PROVIDER` (default `anthropic`).
 * @throws Error if the value isn't a known provider.
 */
export function getProvider(env: Env = process.env): Provider {
  const p = (env.PROVIDER || 'anthropic').trim().toLowerCase()
  if (p !== 'anthropic' && p !== 'ollama') {
    throw new Error(`Unknown PROVIDER "${p}". Use "anthropic" or "ollama".`)
  }
  return p
}

type Env = Readonly<Record<string, string | undefined>>

/**
 * Most tokens one model call may write, including any thinking. A chat request makes at most 8
 * calls (one per tool round), each with this ceiling. Replies here are a sentence or two plus tool
 * arguments (the largest, a four-product comparison, is a few hundred tokens), so 2000 leaves room.
 */
const DEFAULT_MAX_OUTPUT_TOKENS = 2000

/** @throws Error if MAX_OUTPUT_TOKENS is set to anything but a positive integer. */
function maxOutputTokens(env: Env): number {
  const raw = env.MAX_OUTPUT_TOKENS?.trim()
  if (!raw) return DEFAULT_MAX_OUTPUT_TOKENS
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) throw new Error('MAX_OUTPUT_TOKENS must be a positive integer')
  return value
}

/**
 * The provider options for one model call: the output cap, in the provider's own field.
 * @throws Error if `PROVIDER` or `MAX_OUTPUT_TOKENS` is invalid.
 */
export function getModelOptions(env: Env = process.env) {
  const max = maxOutputTokens(env)
  return getProvider(env) === 'ollama' ? { options: { num_predict: max } } : { max_tokens: max }
}

/** Base URL of the Ollama server. */
export const ollamaHost = () => process.env.OLLAMA_HOST || 'http://localhost:11434'
/** Ollama model name from `MODEL`. */
const ollamaModel = () => process.env.MODEL || 'qwen3:14b'

/** Returns a user-facing error message if the chosen provider isn't ready, else undefined. */
export async function checkProviderReady(): Promise<string | undefined> {
  let provider: Provider
  try {
    provider = getProvider()
    maxOutputTokens(process.env)
  } catch (err) {
    return (err as Error).message
  }
  if (provider === 'anthropic') {
    return process.env.ANTHROPIC_API_KEY
      ? undefined
      : 'The demo server has no ANTHROPIC_API_KEY. Add it to .env and restart, or set PROVIDER=ollama.'
  }
  const host = ollamaHost()
  const model = ollamaModel()
  let names: string[]
  try {
    const res = await fetch(`${host}/api/tags`, { signal: AbortSignal.timeout(2000) })
    if (!res.ok) throw new Error(String(res.status))
    const data = (await res.json()) as { models?: Array<{ name: string }> }
    names = (data.models ?? []).map((m) => m.name)
  } catch (err) {
    console.warn(`[model] Ollama check failed at ${host}:`, err)
    return `Ollama isn't running at ${host}. Start it with \`ollama serve\`.`
  }
  const wanted = model.includes(':') ? model : `${model}:latest`
  if (!names.includes(wanted)) {
    return `Ollama doesn't have the model "${model}". Run \`ollama pull ${model}\`, or set MODEL to one of: ${names.join(', ') || '(none pulled yet)'}.`
  }
  return undefined
}

/**
 * Builds the chat adapter for the configured provider and model.
 * @throws Error if `PROVIDER` is unknown.
 */
export function getAdapter() {
  if (getProvider() === 'ollama') {
    return createOllamaChat(ollamaModel(), { host: ollamaHost() })
  }
  return anthropicText((process.env.MODEL || 'claude-sonnet-5-5') as Parameters<typeof anthropicText>[0])
}
