// The variant picker / quick-buy card shown for the `show_options` tool.
// The model only chooses the product; options, photos, prices and stock come from the store's data.
import { createContext, useContext, useEffect, useState } from 'react'
import { optionsCard, type AddToCartArgs, type OptionsCard as OptionsCardData } from '../shared/tools'
import { findVariant, optionState, selectValue } from '../shared/options'
import { loadOptionsCard } from '../server/options.functions'

/** What the card needs from the page: the store, its currency, and the cart's add function. */
export interface OptionsContextValue {
  store: string
  currency: string
  /** Adds to the demo cart (the same state the `add_to_cart` tool updates). */
  addItem: (item: AddToCartArgs & { handle?: string }) => { added: boolean; cartItemCount: number }
}

/** Provided by `StoreDemo`. */
export const OptionsContext = createContext<OptionsContextValue | null>(null)

/** Narrows a `show_options` tool output to a card payload, or undefined if it isn't one. */
export function asOptionsCard(output: unknown): OptionsCardData | undefined {
  const parsed = optionsCard.safeParse(output)
  return parsed.success ? parsed.data : undefined
}

/** Formats a price string in the store's currency; returns it unchanged if it isn't numeric. */
function money(amount: string, currency: string) {
  const n = Number(amount)
  return Number.isNaN(n) ? amount : new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(n)
}

/** Resizes a Shopify CDN image URL. */
const sized = (url: string, width: number) => `${url}${url.includes('?') ? '&' : '?'}width=${width}`

/**
 * One product with its options as buttons, the photo and price of the selected variant,
 * sold-out combinations disabled, sibling products as a Color/Style choice, and Add to cart.
 */
export function OptionsCard({ initial }: { initial: OptionsCardData }) {
  const ctx = useContext(OptionsContext)
  const [card, setCard] = useState(initial)
  const [selected, setSelected] = useState(initial.selected)
  const [loading, setLoading] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [justAdded, setJustAdded] = useState(false)
  if (!ctx) return null

  const variant = findVariant(card, selected)
  const photo = variant?.image ?? card.image
  const price = variant?.price ?? card.variants[0]?.price ?? ''

  const switchTo = async (handle: string) => {
    if (handle === card.handle || loading) return
    setLoading(handle)
    setError(null)
    try {
      const res = await loadOptionsCard({ data: { store: ctx.store, handle } })
      if ('error' in res) throw new Error(res.error)
      setCard(res.card)
      setSelected(res.card.selected)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setLoading(null)
    }
  }

  const add = () => {
    if (!variant || !variant.available) return
    const name = variant.options.length ? `${card.title} - ${variant.options.join(' / ')}` : card.title
    ctx.addItem({ variantId: variant.id, quantity: 1, title: name, price: variant.price, image: photo, handle: card.handle })
    setJustAdded(true)
    setTimeout(() => setJustAdded(false), 1500)
  }

  return (
    <div className="options-card" data-handle={card.handle}>
      <div className="opt-photo">{photo && <img className="opt-img" src={sized(photo, 480)} alt={card.title} />}</div>
      <div className="opt-body">
        <a className="opt-title" href={card.url} target="_blank" rel="noreferrer">
          {card.title}
        </a>
        <div className="opt-price">
          <span className="opt-price-now">{money(price, ctx.currency)}</span>
          {variant?.compareAtPrice && <s>{money(variant.compareAtPrice, ctx.currency)}</s>}
        </div>

        {card.siblings && (
          <fieldset className="opt-group" disabled={loading !== null}>
            <legend>{card.siblings.label}</legend>
            <div className="opt-values">
              {card.siblings.items.map((s) => (
                <button
                  key={s.handle}
                  type="button"
                  className={`opt-btn ${s.image ? 'swatch' : ''} ${s.handle === card.handle ? 'on' : ''} ${s.available ? '' : 'soldout'}`}
                  aria-pressed={s.handle === card.handle}
                  title={s.label}
                  onClick={() => void switchTo(s.handle)}
                >
                  {s.image ? <img src={sized(s.image, 80)} alt={s.label} /> : s.label}
                </button>
              ))}
            </div>
            <div className="opt-selected">{card.siblings.items.find((s) => s.handle === card.handle)?.label}</div>
          </fieldset>
        )}

        {card.options.map((opt, i) => (
          <fieldset className="opt-group" key={opt.name}>
            <legend>
              {opt.name}: <strong>{selected[i]}</strong>
            </legend>
            <div className="opt-values">
              {opt.values.map((v) => {
                const state = optionState(card, selected, i, v.value)
                return (
                  <button
                    key={v.value}
                    type="button"
                    className={`opt-btn ${v.swatch ? 'swatch' : ''} ${selected[i] === v.value ? 'on' : ''} ${state === 'soldout' ? 'soldout' : ''}`}
                    aria-pressed={selected[i] === v.value}
                    disabled={state === 'soldout'}
                    title={state === 'soldout' ? `${v.value} (sold out)` : v.value}
                    onClick={() => setSelected(selectValue(card, selected, i, v.value))}
                  >
                    {v.swatch ? <img src={sized(v.swatch, 80)} alt={v.value} /> : v.value}
                  </button>
                )
              })}
            </div>
          </fieldset>
        ))}

        <div className="opt-stock">
          {!variant ? 'Not available in this combination' : !variant.available ? 'Sold out' : variant.lowStock ? `Only ${variant.lowStock} left` : 'In stock'}
        </div>
        {error && <div className="opt-error">{error}</div>}
        <button type="button" className="opt-add" disabled={!variant?.available} onClick={add}>
          {justAdded ? 'Added ✓' : variant && !variant.available ? 'Sold out' : 'Add to cart'}
        </button>
      </div>
    </div>
  )
}

/**
 * Loads and shows the picker for `handle` by itself. Used when the model looked a product up
 * with `get_product_details` but answered in text instead of calling `show_options` (small local
 * models often do), so the shopper still gets the buttons instead of a list of sizes.
 * Renders nothing until loaded, on error, or for a product with no real options.
 */
export function AutoOptionsCard({ handle, always = false }: { handle: string; always?: boolean }) {
  const ctx = useContext(OptionsContext)
  const [card, setCard] = useState<OptionsCardData | null>(null)
  const store = ctx?.store
  useEffect(() => {
    if (!store) return
    let live = true
    loadOptionsCard({ data: { store, handle } })
      .then((res) => {
        if (live && 'card' in res) setCard(res.card)
      })
      .catch(() => {}) // The text answer still stands; the card is a bonus.
    return () => {
      live = false
    }
  }, [store, handle])
  // Shown automatically, a card with nothing to choose adds noise; opened by the shopper, it's what they asked for.
  if (!card || (!always && card.options.length === 0 && !card.siblings)) return null
  return <OptionsCard initial={card} />
}

/** Result of a quick add: added straight to the cart, or the product needs a choice first. */
export type QuickAddResult = 'added' | 'choose' | 'soldout' | 'error'

/**
 * Add-to-cart for a product card. A product with a single variant goes straight into the cart;
 * one with options returns 'choose' so the caller can open its picker.
 */
export function useQuickAdd() {
  const ctx = useContext(OptionsContext)
  return async (handle: string): Promise<QuickAddResult> => {
    if (!ctx) return 'error'
    try {
      const res = await loadOptionsCard({ data: { store: ctx.store, handle } })
      if ('error' in res) return 'error'
      const { card } = res
      if (card.variants.length !== 1) return card.variants.some((v) => v.available) ? 'choose' : 'soldout'
      const v = card.variants[0]
      if (!v.available) return 'soldout'
      ctx.addItem({ variantId: v.id, quantity: 1, title: card.title, price: v.price, image: v.image ?? card.image, handle: card.handle })
      return 'added'
    } catch {
      return 'error'
    }
  }
}

/** The page's cart add function, for cards that already know the exact variant. */
export function useAddItem() {
  return useContext(OptionsContext)?.addItem
}
