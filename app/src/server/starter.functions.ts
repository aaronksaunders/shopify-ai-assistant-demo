// Server function the page calls after it loads, to fill the welcome shelf without delaying first paint.
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { publicMessage } from './chat-handler'
import { allowedStore } from './store-allowlist'
import { selectSources } from './sources'
import { getStoreConfig } from './store'
import { getStarter, type Starter } from './starter'

/** Input accepted by `loadStarter`: a store domain (max 253 chars, the DNS limit). */
const loadInput = z.object({ store: z.string().min(1).max(253) })

/**
 * Loads the welcome shelf, catalog counts and starter chips for a store. Returns an `error`
 * message instead of throwing; the page then just shows the greeting.
 */
export const loadStarter = createServerFn({ method: 'POST' })
  .validator(loadInput)
  .handler(async ({ data }): Promise<{ starter: Starter } | { error: string }> => {
    try {
      const domain = allowedStore(data.store)
      const config = await getStoreConfig(domain)
      return { starter: await getStarter(selectSources(config).merch, domain, config.currency) }
    } catch (err) {
      return { error: publicMessage(err) }
    }
  })
