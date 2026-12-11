// Server-only: POST /api/store, /api/starter and /api/options-card, for clients that can't call
// the page's server functions (the mobile app). Each does what its server function does
// (store.functions.ts, starter.functions.ts, options.functions.ts), behind the session token and
// CORS allowlist, with a rate limit of its own (see `uiGuard` in auth.ts). None calls the model.
//
// Request: a JSON body of at most 2 KB. `{ store }`, plus `handle` for options-card.
// Response: refusals by the gate are plain text with their status (see chat-guard.ts). Past the
// gate it is always 200 JSON with `Cache-Control: no-store`: `{ config }`, `{ starter }` or
// `{ card }`, else `{ error }` with a message that is safe to show.
import { z } from 'zod'
import { optionsCard, type OptionsCard } from '../shared/tools'
import type { ChatGuard } from './chat-guard'
import { publicMessage } from './chat-handler'
import { BodyTooLargeError, readTextCapped } from './limits'
import { getOptionsCard } from './options'
import { DEFAULTS } from './store-overrides'
import { selectMerch, selectSources } from './sources'
import { getStarter, type Starter } from './starter'
import { getStoreConfig, type StoreConfig } from './store'
import { allowedStore } from './store-allowlist'

/** Largest request body accepted, in bytes. A domain and a product handle are far smaller. */
const MAX_BODY_BYTES = 2 * 1024

const TOO_LARGE = 'The request is too large.'
const INVALID = 'The request is not valid.'

// The same limits as the server functions' inputs.
const storeInput = z.object({ store: z.string().min(1).max(253) })
const optionsCardInput = storeInput.extend({ handle: z.string().min(1).max(255) })

/** Where each endpoint's data comes from; injected so tests need no store. */
export interface UiLoaders {
  /** The config of the store the visitor named. May throw; see publicMessage. */
  loadStore: (store: string) => Promise<StoreConfig>
  /** The welcome shelf and starter chips of a store. */
  loadStarter: (store: string) => Promise<Starter>
  /** The picker card for one product of a store. */
  loadOptionsCard: (store: string, handle: string) => Promise<OptionsCard>
}

/** The loaders the routes use: the same calls the three server functions make. */
export const uiLoaders: UiLoaders = {
  loadStore: async (store) => getStoreConfig(allowedStore(store)),
  async loadStarter(store) {
    const domain = allowedStore(store)
    const config = await getStoreConfig(domain)
    return getStarter(selectSources(config).merch, domain, config.currency)
  },
  loadOptionsCard: async (store, handle) => getOptionsCard(selectMerch(allowedStore(store)), handle),
}

/** What `/api/store` tells a client about a store: how to brand the chat, and nothing else. */
export type PublicStoreConfig = Pick<
  StoreConfig,
  'domain' | 'name' | 'assistantName' | 'greeting' | 'logoUrl' | 'logoIsIcon' | 'brandText' | 'currency' | 'suggestions' | 'autoSuggestions'
> & {
  /** Null when neither the store nor its store file set a colour, so the client keeps its own. */
  brandColor: string | null
}

/**
 * The public part of a store's config. Fields are named one by one: a config also holds the
 * store file's private notes and the store description, and may gain more that must not be sent.
 */
export function publicStoreConfig(config: StoreConfig): PublicStoreConfig {
  return {
    domain: config.domain,
    name: config.name,
    assistantName: config.assistantName,
    greeting: config.greeting,
    logoUrl: config.logoUrl,
    logoIsIcon: config.logoIsIcon,
    brandColor: config.brandColor === DEFAULTS.brandColor ? null : config.brandColor,
    brandText: config.brandText,
    currency: config.currency,
    suggestions: config.suggestions,
    autoSuggestions: config.autoSuggestions,
  }
}

type UiEndpoint = (request: Request, context: { clientIp: string }) => Promise<Response>

const reply = (body: object) => Response.json(body, { headers: { 'cache-control': 'no-store' } })

/**
 * One endpoint: the gate, then the capped body checked against `input`, then `load`.
 * Nothing past the gate runs for a refused request.
 */
function endpoint<T>(guard: ChatGuard, name: string, input: z.ZodType<T>, load: (data: T) => Promise<object>): UiEndpoint {
  return (request, context) =>
    guard(request, context, async () => {
      try {
        // The read is capped whatever Content-Length says, or if there is none.
        const parsed = input.safeParse(JSON.parse(await readTextCapped(request.body, MAX_BODY_BYTES)))
        if (!parsed.success) return reply({ error: INVALID })
        return reply(await load(parsed.data))
      } catch (err) {
        if (err instanceof BodyTooLargeError) return reply({ error: TOO_LARGE })
        if (err instanceof SyntaxError) return reply({ error: INVALID })
        // The visitor gets a trimmed message; the whole error stays in the server log.
        console.warn(`[${name}] request failed:`, err)
        return reply({ error: publicMessage(err) })
      }
    })
}

/** Builds the three handlers (POST and OPTIONS). */
export function createUiHandler({ guard, loadStore, loadStarter, loadOptionsCard }: UiLoaders & { guard: ChatGuard }) {
  return {
    store: endpoint(guard, 'store', storeInput, async ({ store }) => ({ config: publicStoreConfig(await loadStore(store)) })),
    starter: endpoint(guard, 'starter', storeInput, async ({ store }) => ({ starter: await loadStarter(store) })),
    optionsCard: endpoint(guard, 'options-card', optionsCardInput, async ({ store, handle }) => ({
      card: optionsCard.parse(await loadOptionsCard(store, handle)),
    })),
  }
}
