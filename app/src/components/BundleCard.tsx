import { useState } from 'react'
import type { BundleLine, SuggestBundleOutput } from '../shared/tools'

/** What the card needs from the page to put items in the demo cart. */
export interface BundleCartApi {
  /** Variant ids already in the cart. */
  inCart: ReadonlySet<number>
  /** Handles of products in the cart in any variant (lines added by cards that knew the product). */
  productsInCart: ReadonlySet<string>
  /** Adds one of each line to the cart (the page's own cart, not a model call). */
  addItems: (lines: BundleLine[]) => void
}

/** Formats a price string in the store's currency; returns it unchanged if it isn't numeric. */
function money(amount: number | string, currency: string) {
  const n = Number(amount)
  if (Number.isNaN(n)) return String(amount)
  return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(n)
}

/**
 * "Complete the order" card: the main item plus related items, each with a checkbox, a running
 * total and one "Add all to cart" button. Renders nothing when there are no related items.
 * Sold-out items start unchecked and can't be checked.
 */
export function BundleCard({ bundle, currency, cart }: { bundle: SuggestBundleOutput; currency: string; cart: BundleCartApi }) {
  const lines = bundle.main ? [bundle.main, ...bundle.items] : bundle.items
  const [off, setOff] = useState<ReadonlySet<number>>(() => new Set(lines.filter((l) => !l.available).map((l) => l.variantId)))
  const [added, setAdded] = useState(false)
  if (!bundle.main || bundle.items.length === 0) return null

  const chosen = lines.filter((l) => !off.has(l.variantId))
  // Items already in the cart count toward the order total but aren't added a second time.
  // The main item counts as owned if the shopper already has it in another colour or size:
  // the model often asks for the bundle without saying which variant they picked.
  const owns = (l: BundleLine, i: number) => cart.inCart.has(l.variantId) || (i === 0 && cart.productsInCart.has(l.handle))
  const toAdd = chosen.filter((l) => !owns(l, lines.indexOf(l)))
  const total = chosen.reduce((sum, l) => sum + Number(l.price), 0)
  const toggle = (id: number) =>
    setOff((prev) => {
      const next = new Set(prev)
      if (!next.delete(id)) next.add(id)
      return next
    })

  return (
    <section className="bundle" aria-label="Complete the order" data-bundle-source={bundle.source}>
      <h3>{bundle.source === 'recommendations' ? 'Complete the order' : 'You might also like'}</h3>
      <ul>
        {lines.map((l, i) => {
          const owned = owns(l, i)
          return (
            <li key={l.variantId} className={off.has(l.variantId) ? 'off' : ''}>
              <label>
                <input
                  type="checkbox"
                  checked={!off.has(l.variantId)}
                  disabled={!l.available || added}
                  onChange={() => toggle(l.variantId)}
                  data-variant-id={l.variantId}
                />
                {l.image ? (
                  <img src={`${l.image}${l.image.includes('?') ? '&' : '?'}width=160`} alt="" loading="lazy" />
                ) : (
                  <span className="b-noimg" />
                )}
                <span className="b-text">
                  <span className="b-title">{l.title}</span>
                  {/* When the shopper owns it in another variant, this line's variant isn't theirs, so hide it. */}
                  {l.variantTitle && !(i === 0 && owned && !cart.inCart.has(l.variantId)) && <span className="b-variant">{l.variantTitle}</span>}
                  {i === 0 && <span className="b-tag">{owned ? 'In your cart' : 'This item'}</span>}
                  {!l.available && <span className="b-tag soldout">Sold out</span>}
                </span>
                <span className="b-price">
                  {money(l.price, currency)}
                  {l.compareAtPrice && Number(l.compareAtPrice) > Number(l.price) && <s>{money(l.compareAtPrice, currency)}</s>}
                </span>
              </label>
            </li>
          )
        })}
      </ul>
      <div className="b-foot">
        <div className="b-total">
          <span>
            Total · {chosen.length} {chosen.length === 1 ? 'item' : 'items'}
          </span>
          <strong data-testid="bundle-total">{money(total, currency)}</strong>
        </div>
        <button
          type="button"
          className="b-add"
          disabled={added || toAdd.length === 0}
          onClick={() => {
            cart.addItems(toAdd)
            setAdded(true)
          }}
        >
          {added ? 'Added to cart ✓' : 'Add all to cart'}
        </button>
      </div>
    </section>
  )
}
