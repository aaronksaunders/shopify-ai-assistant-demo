// Server function the page loader calls during SSR, so branding is in the first paint.
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { allowedStore } from './store-allowlist'
import { getStoreConfig, type StoreConfig } from './store'
import { publicMessage } from './chat-handler'

/** Input accepted by `loadStore`: a store domain or URL (max 253 chars, the DNS limit). */
const loadStoreInput = z.object({ store: z.string().min(1).max(253) })

/**
 * Server function the `/` loader calls. Returns the store's config, or an `error` message
 * (instead of throwing) when the store or its store file can't be loaded.
 */
export const loadStore = createServerFn({ method: 'GET' })
  .validator(loadStoreInput)
  .handler(async ({ data }): Promise<{ config: StoreConfig } | { error: string }> => {
    try {
      return { config: await getStoreConfig(allowedStore(data.store)) }
    } catch (err) {
      console.warn('[store] load failed:', err)
      return { error: `Couldn't load that store. Is it a Shopify store? (${publicMessage(err)})` }
    }
  })
