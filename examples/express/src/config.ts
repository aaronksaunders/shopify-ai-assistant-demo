// The settings this server reads itself, validated at startup. The ones app/'s code reads (session,
// origins, rate limits, store access) are validated there.
import { z } from 'zod'
import type { Env } from '../../../app/src/server/auth'

/** An empty value counts as unset, as in .env.example. */
const setting = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (typeof value === 'string' && !value.trim() ? undefined : value), schema)

const schema = z.object({
  PORT: setting(z.coerce.number().int().min(1).max(65535).default(3000)),
  MODEL: setting(z.string().trim().default('claude-sonnet-5-5')),
  MAX_OUTPUT_TOKENS: setting(z.coerce.number().int().positive().default(2000)),
  ANTHROPIC_API_KEY: setting(z.string().trim().optional()),
})

/**
 * The port, model, output limit and API key from `env`, with defaults applied.
 * @throws Error naming the setting that is invalid.
 */
export function readConfig(env: Env) {
  const parsed = schema.safeParse(env)
  if (!parsed.success) throw new Error(`Invalid settings:\n${z.prettifyError(parsed.error)}`)
  const { PORT, MODEL, MAX_OUTPUT_TOKENS, ANTHROPIC_API_KEY } = parsed.data
  return { port: PORT, model: MODEL, maxOutputTokens: MAX_OUTPUT_TOKENS, anthropicApiKey: ANTHROPIC_API_KEY }
}
