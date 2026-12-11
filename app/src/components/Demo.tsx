import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { createChatClientOptions, fetchServerSentEvents, useChat, type UIMessage } from '@tanstack/ai-react'
import { clientTools } from '@tanstack/ai-client'
import {
  addToCartDef,
  addToCartInput,
  type AddToCartArgs,
  browseCategoryOutput,
  comparisonOutput,
  suggestBundleOutput,
  searchProductsOutput,
  variantCard,
  type BrowseCategoryOutput,
  type BundleLine,
  type SuggestBundleOutput,
  type ProductSummary,
  type VariantCard,
} from '../shared/tools'
import type { StoreConfig } from '../server/store'
import { ComparisonTable } from './ComparisonTable'
import { RichText } from './RichText'
import { stripRepeatedProducts } from '../shared/repeated-text'
import { AutoOptionsCard, OptionsCard, OptionsContext, asOptionsCard, useAddItem, useQuickAdd } from './OptionsCard'
import { BundleCard, type BundleCartApi } from './BundleCard'
import { sessionFetch } from './session-token'
import { loadStarter } from '../server/starter.functions'
import type { Starter } from '../server/starter'
import { skeletonKind, stepText, type SkeletonKind } from '../shared/activity'

/** One line in the demo cart drawer. */
interface CartItem {
  variantId: number
  title: string
  price: string
  quantity: number
  image?: string | null
  /** The product's handle when the card that added it knew it (picker, bundle, product cards). */
  handle?: string
}

/** What a card passes to the cart: the tool's arguments plus, when known, the product handle. */
type CartAdd = AddToCartArgs & { handle?: string }

/** Home page with no store selected: a form that opens `/?store=...`; shows `error` if the last store failed to load. */
export function Landing({ error }: { error?: string }) {
  const [value, setValue] = useState('')
  const navigate = useNavigate()
  return (
    <div className="landing">
      <h1>Storefront Assistant Demo</h1>
      <p>Paste any Shopify store's domain to spin up an AI shopping assistant on its real catalog.</p>
      {error && <p className="landing-error">{error}</p>}
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (value.trim()) navigate({ to: '/', search: { store: value.trim() } })
        }}
      >
        <input autoFocus placeholder="e.g. pawpine.example.com" value={value} onChange={(e) => setValue(e.target.value)} />
        <button type="submit">Open demo</button>
      </form>
    </div>
  )
}

/** The branded chat page for one store: thread, suggestion chips, composer and cart drawer. */
export function StoreDemo({ config }: { config: StoreConfig }) {
  const store = config.domain
  const [cart, setCart] = useState<CartItem[]>([])
  const [cartOpen, setCartOpen] = useState(false)
  const [input, setInput] = useState('')
  // Mirrors `cart` so the add_to_cart tool can compute the next cart synchronously.
  const cartRef = useRef<CartItem[]>([])
  const endRef = useRef<HTMLDivElement>(null)
  // The page is server-rendered; input typed before React takes over is lost.
  // `ready` disables the composer until then, and tests wait for data-ready.
  const [ready, setReady] = useState(false)
  useEffect(() => setReady(true), [])

  // Shared by the add_to_cart tool and the options card's own button.
  const addItem = useCallback((raw: CartAdd) => {
    const item = { ...raw, quantity: raw.quantity ?? 1 }
    // Compute the new cart from the ref, not inside a setState updater: React may run an
    // updater now or later, so a count read from it could include this item twice.
    const prev = cartRef.current
    const next = prev.some((p) => p.variantId === item.variantId)
      ? prev.map((p) => (p.variantId === item.variantId ? { ...p, quantity: p.quantity + item.quantity } : p))
      : [...prev, { ...item }]
    cartRef.current = next
    setCart(next)
    setCartOpen(true)
    return { added: true, cartItemCount: next.reduce((n, p) => n + p.quantity, 0) }
  }, [])

  // The add_to_cart tool runs here in the browser, so the drawer updates instantly.
  const chatOptions = useMemo(() => {
    const addToCart = addToCartDef.client((raw) => addItem(raw))
    return createChatClientOptions({
      connection: fetchServerSentEvents('/api/chat', { fetchClient: sessionFetch }),
      threadId: `demo-${store}-${Date.now()}`,
      tools: clientTools(addToCart),
      forwardedProps: { store },
    })
  }, [store, addItem])

  // Adds bundle lines straight to the cart, without going through the model.
  const addBundleItems = (lines: BundleLine[]) => {
    for (const l of lines) {
      const title = l.variantTitle ? `${l.title} - ${l.variantTitle}` : l.title
      addItem({ variantId: l.variantId, title, price: l.price, quantity: 1, image: l.image, handle: l.handle })
    }
  }
  const bundleCart: BundleCartApi = {
    inCart: new Set(cart.map((i) => i.variantId)),
    productsInCart: new Set(cart.flatMap((i) => (i.handle ? [i.handle] : []))),
    addItems: addBundleItems,
  }

  const { messages, sendMessage, isLoading, error, stop } = useChat(chatOptions)

  // The welcome shelf loads after first paint, so the branded page shows at once.
  // undefined = loading, null = unavailable (the greeting alone still works).
  const [starter, setStarter] = useState<Starter | null | undefined>(undefined)
  useEffect(() => {
    let live = true
    loadStarter({ data: { store } })
      .then((res) => live && setStarter('starter' in res ? res.starter : null))
      .catch(() => live && setStarter(null))
    return () => {
      live = false
    }
  }, [store])
  // Chips built from the catalog replace the generic defaults, never a store file's own.
  const suggestions = config.autoSuggestions && starter?.suggestions.length ? starter.suggestions : config.suggestions
  // Messages after the shopper's latest question belong to the reply still being written.
  const lastUser = messages.findLastIndex((m) => m.role === 'user')

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])

  const send = (text: string) => {
    if (!text.trim() || isLoading) return
    sendMessage(text.trim())
    setInput('')
  }
  const itemCount = cart.reduce((n, p) => n + p.quantity, 0)
  const checkoutUrl = `https://${config.domain}/cart/${cart.map((i) => `${i.variantId}:${i.quantity}`).join(',')}`

  return (
    <div
      className="shell"
      data-ready={ready}
      style={{ '--brand': config.brandColor, '--brand-text': config.brandText } as React.CSSProperties}
    >
      <header>
        <div className="brand">
          {!config.logoUrl ? (
            <div className="monogram">{config.name[0]}</div>
          ) : config.logoIsIcon ? (
            <img className="brand-icon" src={config.logoUrl} alt="" />
          ) : (
            <img className="brand-logo" src={config.logoUrl} alt={config.name} />
          )}
          <div>
            {/* A wordmark logo already shows the name; keep it for screen readers only. */}
            <strong className={config.logoUrl && !config.logoIsIcon ? 'sr-only' : undefined}>{config.name}</strong>
            <span>{config.assistantName}</span>
          </div>
        </div>
        <button className="cart-btn" onClick={() => setCartOpen((o) => !o)}>
          Cart{itemCount > 0 && <span className="badge">{itemCount}</span>}
        </button>
      </header>

      <main>
        <OptionsContext.Provider value={{ store, currency: config.currency, addItem }}>
        <div className="thread">
          <div className="msg assistant">
            <RichText text={config.greeting} />
          </div>
          {/* Like the chips, the welcome shelf belongs to the empty chat and leaves once it starts. */}
          {messages.length === 0 && <Welcome domain={config.domain} starter={starter} currency={config.currency} />}
          {messages.map((m, i) => {
            const autoPicker = !replyHasCard(messages, i)
            return (
              <Message
                key={m.id}
                message={m}
                currency={config.currency}
                hideSearchCards={replyShowsVariant(messages, i)}
                autoPicker={autoPicker}
                pickerHandles={replyPickerHandles(messages, i, autoPicker)}
                shownTitles={replyShownTitles(messages, i, autoPicker)}
                bundleCart={bundleCart}
                live={isLoading && i > lastUser}
              />
            )
          })}
          {isLoading && !isStreamingText(messages.at(-1)) && (
            <div className="msg assistant typing" role="status">
              <span className="dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              Thinking…
            </div>
          )}
          {error && <div className="msg error">Something went wrong: {error.message}</div>}
          <div ref={endRef} />
        </div>
        </OptionsContext.Provider>

        {messages.length === 0 && (
          <div className="suggestions">
            {suggestions.map((s) => (
              <button key={s} onClick={() => send(s)}>
                {s}
              </button>
            ))}
          </div>
        )}

        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault()
            send(input)
          }}
        >
          <input
            value={input}
            disabled={!ready}
            onChange={(e) => setInput(e.target.value)}
            placeholder={`Ask ${config.name} anything…`}
          />
          {isLoading ? (
            <button type="button" onClick={stop}>
              Stop
            </button>
          ) : (
            <button type="submit" disabled={!input.trim()}>
              Send
            </button>
          )}
        </form>
        <footer>AI demo built on {config.domain}'s live catalog</footer>
      </main>

      {cartOpen && (
        <aside className="cart">
          <div className="cart-head">
            <strong>Your cart</strong>
            <button onClick={() => setCartOpen(false)}>×</button>
          </div>
          {cart.length === 0 ? (
            <p className="muted">Ask the assistant to add something.</p>
          ) : (
            <>
              {cart.map((i) => (
                <div className="cart-item" key={i.variantId}>
                  {i.image && <img src={i.image} alt="" />}
                  <div>
                    <div>{i.title}</div>
                    <div className="muted">
                      {i.quantity} × {money(i.price, config.currency)}
                    </div>
                  </div>
                </div>
              ))}
              <a className="checkout" href={checkoutUrl} target="_blank" rel="noreferrer">
                Check out on {config.name}
              </a>
            </>
          )}
        </aside>
      )}
    </div>
  )
}

/** Narrows a tool output to a variant card, or undefined if it isn't one. */
function asVariantCard(output: unknown): VariantCard | undefined {
  const parsed = variantCard.safeParse(output)
  return parsed.success ? parsed.data : undefined
}

/** Narrows a tool output to a list of product cards, or undefined if it isn't one. */
function asProducts(output: unknown): ProductSummary[] | undefined {
  const parsed = searchProductsOutput.safeParse(output)
  return parsed.success ? parsed.data.products : undefined
}

/** Narrows a `browse_category` output, or undefined if it isn't one. */
function asCategory(output: unknown): BrowseCategoryOutput | undefined {
  const parsed = browseCategoryOutput.safeParse(output)
  return parsed.success ? parsed.data : undefined
}

/** Narrows a `suggest_bundle` output, or undefined if it isn't one. */
function asBundle(output: unknown): SuggestBundleOutput | undefined {
  const parsed = suggestBundleOutput.safeParse(output)
  return parsed.success ? parsed.data : undefined
}

/** Reads the item title from (possibly partial) `add_to_cart` arguments. */
function cartItemTitle(input: unknown): string | undefined {
  const parsed = addToCartInput.pick({ title: true }).safeParse(input)
  return parsed.success ? parsed.data.title : undefined
}

/** True once the assistant's reply text has started streaming; until then we show "Thinking…". */
function isStreamingText(message?: UIMessage) {
  const last = message?.parts.at(-1)
  return message?.role === 'assistant' && last?.type === 'text' && last.content.trim().length > 0
}

/**
 * One reply can span several assistant messages (one per tool round). If any of them shows a
 * specific color/option, the reply's search cards (default color only) would contradict it.
 */
function replyShowsVariant(messages: ReadonlyArray<UIMessage>, index: number) {
  for (let j = index; j < messages.length && messages[j].role !== 'user'; j++) {
    if (messages[j].parts.some((p) => p.type === 'tool-call' && p.name === 'show_variant')) return true
  }
  return false
}

/** The product handle from a `get_product_details` result, or undefined while it is still running. */
function lookupHandle(output: unknown): string | undefined {
  if (typeof output !== 'object' || output === null || !('handle' in output)) return undefined
  return typeof output.handle === 'string' ? output.handle : undefined
}

/** The output of a tool call: on the call part itself, or in a matching tool-result part of the reply. */
function toolOutput(reply: ReadonlyArray<UIMessage>, part: Extract<UIMessage['parts'][number], { type: 'tool-call' }>): unknown {
  if (part.output != null) return part.output
  for (const m of reply) {
    for (const r of m.parts) {
      if (r.type === 'tool-result' && r.toolCallId === part.id) {
        try {
          return typeof r.content === 'string' ? JSON.parse(r.content) : r.content
        } catch {
          return undefined
        }
      }
    }
  }
  return undefined
}

/**
 * Handles of the products the reply starting at `index` shows in a picker: from `show_options`,
 * and from product lookups when the automatic picker is on. Their search cards would repeat them.
 */
function replyPickerHandles(messages: ReadonlyArray<UIMessage>, index: number, autoPicker: boolean): Set<string> {
  let start = index
  while (start > 0 && messages[start - 1].role !== 'user') start--
  let end = index
  while (end + 1 < messages.length && messages[end + 1].role !== 'user') end++
  const reply = messages.slice(start, end + 1)
  const handles = new Set<string>()
  for (const m of reply) {
    for (const p of m.parts) {
      if (p.type === 'tool-call' && p.name === 'show_options') {
        const handle = lookupHandle(toolOutput(reply, p))
        if (handle) handles.add(handle)
      }
    }
    // Same rule as `Message`: only a message's last lookup gets the automatic picker.
    const last = autoPicker ? m.parts.findLast((p) => p.type === 'tool-call' && p.name === 'get_product_details') : undefined
    if (last?.type === 'tool-call') {
      const handle = lookupHandle(toolOutput(reply, last))
      if (handle) handles.add(handle)
    }
  }
  return handles
}

/** Tools whose results appear as product cards. */
const CARD_TOOLS = new Set(['search_products', 'browse_category', 'show_variant', 'show_options', 'compare_products', 'suggest_bundle'])

/** Every `title` string in a tool output, a few levels deep (product cards, bundle lines, table columns). */
function collectTitles(value: unknown, out: string[], depth = 0) {
  if (depth > 3 || typeof value !== 'object' || value === null) return
  if (Array.isArray(value)) {
    for (const v of value) collectTitles(v, out, depth + 1)
    return
  }
  for (const [k, v] of Object.entries(value)) {
    if (k === 'title' && typeof v === 'string') out.push(v)
    else collectTitles(v, out, depth + 1)
  }
}

/**
 * Titles of the products the reply starting at `index` shows as cards, so its text can leave
 * out lists that only repeat them. Includes the automatic picker's product when it is shown.
 */
function replyShownTitles(messages: ReadonlyArray<UIMessage>, index: number, autoPicker: boolean): string[] {
  let start = index
  while (start > 0 && messages[start - 1].role !== 'user') start--
  let end = index
  while (end + 1 < messages.length && messages[end + 1].role !== 'user') end++
  const reply = messages.slice(start, end + 1)
  const titles: string[] = []
  for (const m of reply) {
    for (const p of m.parts) {
      if (p.type === 'tool-call' && CARD_TOOLS.has(p.name)) collectTitles(toolOutput(reply, p), titles)
    }
    const last = autoPicker ? m.parts.findLast((p) => p.type === 'tool-call' && p.name === 'get_product_details') : undefined
    if (last?.type === 'tool-call') {
      const out = toolOutput(reply, last)
      if (typeof out === 'object' && out !== null && 'title' in out && typeof out.title === 'string') titles.push(out.title)
    }
  }
  return titles
}

/** Tools whose result already gives the shopper a card or completes the action. */
const VISUAL_TOOLS = new Set(['show_options', 'show_variant', 'add_to_cart', 'compare_products', 'suggest_bundle'])

/**
 * True when the reply starting at `index` already shows a card (or added to the cart), so a
 * product lookup in it doesn't need an automatic picker.
 */
function replyHasCard(messages: ReadonlyArray<UIMessage>, index: number) {
  let start = index
  while (start > 0 && messages[start - 1].role !== 'user') start--
  for (let j = start; j < messages.length && messages[j].role !== 'user'; j++) {
    if (messages[j].parts.some((p) => p.type === 'tool-call' && VISUAL_TOOLS.has(p.name))) return true
  }
  return false
}

/** Renders one chat message: text bubbles, product cards for tool results, and tool status chips. */
function Message({
  message,
  currency,
  hideSearchCards,
  autoPicker,
  pickerHandles,
  shownTitles,
  bundleCart,
  live,
}: {
  message: UIMessage
  currency: string
  hideSearchCards: boolean
  /** Show a picker for this message's last product lookup (the reply has no card of its own). */
  autoPicker: boolean
  /** Products this reply shows in a picker; their search cards are left out. */
  pickerHandles: ReadonlySet<string>
  /** Products the reply shows as cards; text that only lists them again is left out. */
  shownTitles: string[]
  bundleCart: BundleCartApi
  /** This message is part of the reply still being written, so unfinished tools are still running. */
  live: boolean
}) {
  // The last get_product_details call in this message gets the automatic picker.
  const lastLookup = autoPicker
    ? message.parts.findLast((p) => p.type === 'tool-call' && p.name === 'get_product_details')
    : undefined
  // Server tool results arrive as tool-result parts; index them by call id.
  const results = new Map<string, unknown>()
  // Calls with any result, including errors and plain text, so their step stops spinning.
  const settled = new Set<string>()
  for (const p of message.parts) {
    if (p.type === 'tool-result') {
      settled.add(p.toolCallId)
      try {
        results.set(p.toolCallId, typeof p.content === 'string' ? JSON.parse(p.content) : p.content)
      } catch {
        // Tool results are JSON, including a failed call's {error: message}. Anything that
        // doesn't parse has no card to render, so the chip still shows and we skip the result.
      }
    }
  }

  return (
    <>
      {message.parts.map((part, i) => {
        if (part.type === 'text' && part.content.trim()) {
          // Assistant text drops lists that only repeat the product cards in this reply.
          const text = message.role === 'assistant' ? stripRepeatedProducts(part.content, shownTitles) : part.content
          if (!text.trim()) return null
          return (
            <div key={i} className={`msg ${message.role}`}>
              <RichText text={text} />
            </div>
          )
        }
        if (part.type === 'tool-call') {
          const output: unknown = part.output ?? results.get(part.id)
          const variant = part.name === 'show_variant' ? asVariantCard(output) : undefined
          const options = part.name === 'show_options' ? asOptionsCard(output) : undefined
          if (options) return <OptionsCard key={part.id} initial={options} />
          if (part === lastLookup) {
            const handle = lookupHandle(output)
            if (handle) {
              return (
                <Fragment key={part.id}>
                  <ToolChip name={part.name} input={part.input} done />
                  <AutoOptionsCard handle={handle} />
                </Fragment>
              )
            }
          }
          if (variant) {
            return <ProductGrid key={part.id} products={[variant]} currency={currency} />
          }
          // A specific color/option card supersedes this message's search cards,
          // which show the default color and would contradict it.
          if (part.name === 'search_products' && hideSearchCards) return null
          const comparison = part.name === 'compare_products' ? comparisonOutput.safeParse(output) : undefined
          if (comparison?.success) return <ComparisonTable key={part.id} data={comparison.data} currency={currency} />
          if (part.name === 'suggest_bundle') {
            const bundle = asBundle(output)
            // BundleCard renders nothing when there are no related items; until the result arrives, the chip shows.
            if (bundle) return <BundleCard key={part.id} bundle={bundle} currency={currency} cart={bundleCart} />
          }
          const category = part.name === 'browse_category' ? asCategory(output) : undefined
          if (category) {
            return (
              <div key={part.id} className="category-result" data-category={category.handle}>
                <div className="chip done">
                  <span className="chip-icon" aria-hidden="true">✓</span> Showing {category.name}
                </div>
                <ProductGrid products={category.products} currency={currency} />
              </div>
            )
          }
          const products = part.name === 'search_products' ? asProducts(output) : undefined
          if (products) {
            // Leave out products the reply already shows in a picker, so nothing appears twice.
            const rest = products.filter((p) => !pickerHandles.has(p.handle))
            if (rest.length === 0 && products.length > 0) return null
            return <ProductGrid key={part.id} products={rest} currency={currency} />
          }
          const done = part.state === 'complete' || output != null || settled.has(part.id)
          // A card tool still running gets a placeholder of the card's shape, so the reply visibly builds.
          const skeleton = !done && live ? skeletonKind(part.name) : null
          if (skeleton) {
            return (
              <Fragment key={part.id}>
                <ToolChip name={part.name} input={part.input} done={false} running />
                <Skeleton kind={skeleton} />
              </Fragment>
            )
          }
          return <ToolChip key={part.id} name={part.name} input={part.input} done={done} running={live} />
        }
        return null
      })}
    </>
  )
}

/**
 * One step of the assistant's work: what a tool call is doing, with its real input ("Searching
 * the catalog for “harness”…"). Spins while `running`; a step left unfinished by a stopped
 * reply shows a plain dot.
 */
function ToolChip({ name, input, done, running = false }: { name: string; input?: unknown; done: boolean; running?: boolean }) {
  const state = done ? 'done' : running ? 'running' : ''
  return (
    <div className={`chip ${state}`} data-tool={name}>
      <span className="chip-icon" aria-hidden="true">
        {done ? '✓' : running ? '' : '•'}
      </span>{' '}
      {stepText(name, input, done)}
    </div>
  )
}

/** Shimmering placeholder in the shape of the card a running tool will show. */
function Skeleton({ kind, count = 3 }: { kind: SkeletonKind; count?: number }) {
  if (kind === 'card') {
    return (
      <div className="skeleton skeleton-card" aria-hidden="true">
        <i className="sk-img" />
        <div className="sk-lines">
          <i className="sk-line" />
          <i className="sk-line short" />
          <i className="sk-line" />
          <i className="sk-btn" />
        </div>
      </div>
    )
  }
  return (
    <div className="skeleton products" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="sk-tile">
          <i className="sk-img" />
          <i className="sk-line" />
          <i className="sk-line short" />
        </div>
      ))}
    </div>
  )
}

/**
 * The empty chat's opening: a line that says what was read from the store, then a shelf of its
 * real products (best sellers, else sale items, else a mix). Built in code, so it appears in a
 * second or two with no model call. While the catalog loads, the line spins over a placeholder shelf.
 */
function Welcome({ domain, starter, currency }: { domain: string; starter: Starter | null | undefined; currency: string }) {
  if (starter === null || (starter && starter.products.length === 0)) return null
  if (starter === undefined) {
    return (
      <section className="welcome loading" aria-busy="true" aria-label="Loading the store's products">
        <div className="reveal chip running">
          <span className="chip-icon" aria-hidden="true" /> Reading {domain}’s catalog…
        </div>
        <Skeleton kind="grid" count={4} />
      </section>
    )
  }
  const products = `${starter.productCount}${starter.productCountCapped ? '+' : ''} products`
  const categories = starter.categoryCount > 0 ? ` · ${starter.categoryCount} categories` : ''
  return (
    <section className="welcome" data-testid="welcome-shelf" aria-label={starter.label}>
      <div className="reveal chip done">
        <span className="chip-icon" aria-hidden="true">✓</span> Read {products}
        {categories} from {domain}
      </div>
      <h2 className="shelf-title">{starter.label}</h2>
      <ProductGrid products={starter.products} currency={currency} layout="row" />
    </section>
  )
}

/** One product card's state while its Add button works. */
type AddState = 'idle' | 'busy' | 'added' | 'soldout' | 'error'

/**
 * Product cards. Tapping a card opens its picker right here in the chat (cmd/ctrl-click still
 * opens the store page). "Add to cart" adds a single-variant product straight away and opens
 * the picker when there is a size or colour to choose.
 */
function ProductGrid({
  products,
  currency,
  layout = 'grid',
}: {
  products: Array<ProductSummary & { variantTitle?: string; variantId?: number }>
  currency: string
  /** 'row' scrolls sideways in one line (the welcome shelf); 'grid' wraps. */
  layout?: 'grid' | 'row'
}) {
  const [open, setOpen] = useState<string | null>(null)
  const [states, setStates] = useState<Record<string, AddState>>({})
  const quickAdd = useQuickAdd()
  const addItem = useAddItem()
  const pickerRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (open) pickerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }, [open])
  if (products.length === 0) return <div className="chip done">No matching products found</div>

  const setState = (handle: string, state: AddState) => setStates((s) => ({ ...s, [handle]: state }))
  const add = async (p: (typeof products)[number]) => {
    // A variant card already knows its exact variant.
    if (p.variantId && addItem) {
      addItem({ variantId: p.variantId, quantity: 1, title: `${p.title} - ${p.variantTitle ?? ''}`, price: p.price, image: p.image, handle: p.handle })
      setState(p.handle, 'added')
      return
    }
    setState(p.handle, 'busy')
    const result = await quickAdd(p.handle)
    if (result === 'choose') {
      setState(p.handle, 'idle')
      setOpen(p.handle)
    } else setState(p.handle, result)
  }
  const label: Record<AddState, string> = {
    idle: 'Add to cart',
    busy: 'Adding…',
    added: 'Added ✓',
    soldout: 'Sold out',
    error: 'Try again',
  }

  return (
    <div className="product-grid">
      <div className={layout === 'row' ? 'products row' : 'products'}>
        {products.map((p) => {
          const state = states[p.handle] ?? 'idle'
          return (
            <div key={p.handle} className={`product-card${open === p.handle ? ' open' : ''}`}>
              <a
                className="product"
                href={p.url}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return
                  e.preventDefault()
                  setOpen((o) => (o === p.handle ? null : p.handle))
                }}
              >
                {p.image && <img src={`${p.image}${p.image.includes('?') ? '&' : '?'}width=300`} alt="" loading="lazy" />}
                <div className="p-title">{p.title}</div>
                {p.variantTitle && <div className="p-variant">{p.variantTitle}</div>}
                <div className="p-price">
                  {money(p.price, currency)}
                  {p.compareAtPrice && Number(p.compareAtPrice) > Number(p.price) && <s>{money(p.compareAtPrice, currency)}</s>}
                </div>
                {!p.available && <div className="muted">Sold out</div>}
              </a>
              <div className="p-actions">
                <button
                  type="button"
                  className={`p-add ${state}`}
                  disabled={!p.available || state === 'busy' || state === 'soldout'}
                  onClick={() => void add(p)}
                >
                  {p.available ? label[state] : 'Sold out'}
                </button>
                <a className="p-store" href={p.url} target="_blank" rel="noreferrer" aria-label={`View ${p.title} on the store`}>
                  ↗
                </a>
              </div>
            </div>
          )
        })}
      </div>
      {open && (
        <div ref={pickerRef} className="inline-picker">
          <AutoOptionsCard key={open} handle={open} always />
        </div>
      )}
    </div>
  )
}

/** Formats a price string in the store's currency; returns it unchanged if it isn't numeric. */
function money(amount: string, currency: string) {
  const n = Number(amount)
  if (Number.isNaN(n)) return amount
  return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(n)
}
