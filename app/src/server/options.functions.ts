// Server function the picker card calls when the shopper switches to a sibling product.
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { optionsCard, type OptionsCard } from '../shared/tools'
import { publicMessage } from './chat-handler'
import { getOptionsCard } from './options'
import { allowedStore } from './store-allowlist'
import { selectMerch } from './sources'

/** Input accepted by `loadOptionsCard`. */
const loadInput = z.object({ store: z.string().min(1).max(253), handle: z.string().min(1).max(255) })

/**
 * Loads the picker card for another product of the same store (a sibling the shopper picked).
 * Returns an `error` message instead of throwing so the card can show it.
 */
export const loadOptionsCard = createServerFn({ method: 'POST' })
  .validator(loadInput)
  .handler(async ({ data }): Promise<{ card: OptionsCard } | { error: string }> => {
    try {
      const card = await getOptionsCard(selectMerch(allowedStore(data.store)), data.handle)
      return { card: optionsCard.parse(card) }
    } catch (err) {
      return { error: publicMessage(err) }
    }
  })
