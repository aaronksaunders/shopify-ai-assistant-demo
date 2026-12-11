# Storefront Assistant reference server

A reference server for [capacitor-shopify-assistant](https://www.npmjs.com/package/capacitor-shopify-assistant), with a web page for trying it. To write your own in any stack, see
[Build your own server](../BUILD-YOUR-OWN-SERVER.md). Built with
[TanStack Start](https://tanstack.com/start) and [TanStack AI](https://tanstack.com/ai) v1, with Claude or a local Ollama model.

Prefer Express and the Vercel AI SDK? A smaller server built on this one's code is in [`examples/express`](../examples/express).

```
http://localhost:5173/?store=your-store.myshopify.com
```

The assistant searches the store's real catalog, shows product cards, recommends sizes from the
product's actual options, answers return and shipping questions from the store's own policies, and
adds items to a cart whose checkout button opens the store's real cart.

## Setup

```bash
npm install
cp .env.example .env     # then add your ANTHROPIC_API_KEY (or set PROVIDER=ollama)
npm run dev              # http://localhost:5173
```

## Try it on your store

1. **Check the store:** `npm run check -- your-store.myshopify.com "shirt"` confirms search, product
   details and the store's UCP endpoint (including one `ask_business` question) work. No API key is needed for this step.
   `npx tsx scripts/check-catalog.ts your-store.myshopify.com "shirt"` checks the UCP catalog itself.
2. **Brand it (optional):** copy `stores/example.com.json` to `stores/your-store.myshopify.com.json`
   and set the assistant name, brand color, greeting, suggested questions and tone notes.
3. **Open** `http://localhost:5173/?store=your-store.myshopify.com`.

With no store file, the server uses the store's name and its default questions.

## How it works

| Tool | Runs | Data source |
|---|---|---|
| `search_products` | Server | UCP `search_catalog` (fallback: `/search/suggest.json`, then `/products.json`) |
| `get_product_details` | Server | UCP `get_product`: every option, and the variants matching the selection (fallback: `/products/{handle}.js`) |
| `show_variant` | Server | UCP `get_product`: one color/option as a card with its own photo (same fallback) |
| `compare_products` | Server | UCP `lookup_catalog`: 2-4 products side by side (fallback: one `.js` per product) |
| `show_options` | Server | `/products/{handle}.js` plus search for sibling products: the variant picker |
| `suggest_bundle` | Server | `/recommendations/products.json`, topped up from `/products.json` |
| `list_categories` | Server | `/collections.json`: shopper-facing categories (Shopify calls them collections), skipping empty and internal ones |
| `browse_category` | Server | `/collections/{handle}/products.json`: one category's products as cards |
| `ask_business` | Server, via UCP | The store's own UCP endpoint, `https://{store}/api/ucp/mcp`: policy and FAQ answers |
| `add_to_cart` | **Browser** (client tool) | Demo cart drawer; checkout links to `/cart/{variant}:{qty}` |
| `checkout` | **Native app** (client tool) | The app opens Shopify's checkout. Offered only to clients that ask; the web demo doesn't |

A client says which client tools it can run in `forwardedProps.clientTools`, such as
`["add_to_cart", "checkout"]`. `add_to_cart` is always offered; `checkout`, and the prompt rules
for it, only when listed.

UCP is `https://{store}/api/ucp/mcp`. The four product tools fall back to the public storefront
JSON when the store has no UCP (HTTP 404, unknown method or tool), after which that store isn't
asked again for 5 minutes; when it answers 429, until its `Retry-After` passes (60 seconds if it
doesn't say); and, for that call only, after any other error, if it can't be reached, or if it
prices in a currency other than the store's. A timeout or an unreadable reply is reported, not
retried on the other source. A product that UCP doesn't return is not looked up on the storefront
endpoints either. Each fallback is logged as `[catalog] ...`. `CATALOG_SOURCE=scraped` skips UCP for these
four tools (`ask_business` still uses it). The other tools and the welcome shelf use the
storefront JSON, or the Storefront API for a store you have a token for (below).

UCP lists only some of a product's variants, so a card reads "Sold out" only when every variant is
known to be; the comparison table says "Check options" when it can't tell.

- `src/shared/tools.ts`: tool contracts (`toolDefinition` + zod), shared by server and browser.
- `src/routes/api/chat.ts`: Start server route. `chat()` with the adapter from `src/server/model.ts`, streamed over SSE.
- `src/routes/api/session.ts`: issues session tokens. `src/server/auth.ts` builds the gate both routes share, `src/server/chat-handler.ts` is the chat request handling behind it, and `src/components/session-token.ts` is the browser side.
- `src/routes/index.tsx`: the page. Its loader calls the `loadStore` server function, so branding is server-rendered.
- `src/server/store.functions.ts`: the `loadStore` server function.
- `src/server/sources.ts`: picks each store's data sources and does the fallback.
- `src/server/catalog.ts`: the normalized product every card is built from. `ucp-catalog.ts` and `catalog-scraped.ts` map into it.
- `src/server/server-tools.ts`, `src/server/prompt.ts`: binds the tools to the sources; the system prompt.
- `src/server/shopify.ts`: read-only public storefront endpoints, with domain validation.
- `src/server/ucp.ts`: the UCP client and `ask_business`. `public/ucp/agent-profile.json` is this app's UCP agent profile.
- `src/server/store-overrides.ts`: per-store overrides from `stores/*.json`.
- `src/components/Demo.tsx`: `useChat`, product cards, tool status chips and cart drawer.

All store access is read-only. It uses public endpoints, plus the Storefront API for a store you
configure a token for. No store login or Admin API token is used.

## Password-protected stores (Storefront API)

A password-protected store, such as a development store, redirects its public JSON to `/password`,
so without a token it either doesn't load or says it is password-protected. A Storefront API token
for the store gets around that. Create one in the Shopify admin (the Headless channel, or a custom
app with Storefront API access) and add to `.env`:

```bash
SHOPIFY_STORE_DOMAIN=your-store.myshopify.com
SHOPIFY_STOREFRONT_PUBLIC_TOKEN=...      # preferred; SHOPIFY_STOREFRONT_PRIVATE_TOKEN also works, and wins if both are set
```

**With a token configured, every visitor of a deployed demo can read that store's catalog, even if
the store is password-protected.** The app has no login of its own, so only configure a store whose
catalog may be seen by anyone who can reach the demo. Prefer a public token: it is made for
shopper-facing access.

Then open `http://localhost:5173/?store=your-store.myshopify.com`. The value of `?store=` must be
exactly the configured domain; for a custom domain, configure and open that one.

For that one store, the Storefront API provides the store's name and currency, categories, the
variant picker, bundles and the welcome shelf, and it replaces the storefront JSON as the fallback
behind UCP. Product details and variant cards read the Storefront API first (UCP if it fails),
because UCP lists only some of a product's variants; search still uses UCP. Every other store works as before. The token stays on the server and is sent only to
that domain. The low-stock count needs the `unauthenticated_read_product_inventory` scope, and
product tags need `unauthenticated_read_product_tags`; without them everything else still works.

## Tests

```bash
npm run test:unit   # offline: no store, no model, no network
npm run test:live   # opt-in: checks the outbound request guard against real public hosts
```

## End-to-end tests

Automated tests drive the real app in your installed Chrome against a live store and the model
in `.env`, then fact-check each answer against the store's own data:

```bash
npm run test:e2e              # runs the 6 demo flows (about 3 minutes on qwen3:14b)
npm run test:e2e:report       # opens the HTML report with a screenshot per test
```

| Test | Passes when |
|---|---|
| 1. Product search | Product cards appear and every card links to a product that really exists |
| 2. Sizing | Calls product details, names only sizes that exist, states no weights missing from the product data |
| 3. Return policy | Calls the policy tool, and every dollar amount and day count appears in the store's policy text |
| 4. Add to cart | Badge shows 1, and the checkout link uses the real variant ID for Oxford / M |
| 5. Color request | "Pink" shows the real Bubblegum variant card, with its own photo and link, and no default-color cards |
| 6. Category question | "Show me the cat stuff" opens a cat category, and every card shown is really in that collection |

Models vary between runs, so repeat a flaky test to see how reliable it is:
`npx playwright test -g sizing --repeat-each=5`. Set `E2E_STORE` to the store to test against (tests 2 and 4 assume a product called "Cushioned Dog Harness").

## Tested models

- **Claude, `claude-sonnet-5-5`** (2026-12-10): the chat server was driven from the Capacitor sample app
  on an iOS simulator against a Shopify development store. Product search, adding to the cart by chat,
  opening checkout (no order placed in that run), a comparison table and a bundle card worked, and the bundle total
  in Claude's reply matched the card. A return-policy question, sent straight to `/api/chat`, got an
  honest "the store doesn't say" for a store with no return policy. On a physical iPhone 15 Pro Max, a
  chat reply, in-app product links, native checkout, placing an order and clearing the cart afterwards
  also worked.
- **Ollama, `qwen3:14b`**: used for the end-to-end tests above, and tested with the Capacitor sample app.

The Capacitor sample app has been tested on iOS and Android: the chat features on an iOS simulator and
an Android emulator (API 33), and on a physical Samsung Galaxy Z Fold5 search, a product link and back,
cart quantity, checkout and folding and unfolding. Placing an order on Android has been tested too.
Apple Pay and Google Pay are not implemented.

The Playwright tests and the web page have not been run on Claude, and no other Claude model has been
tried.

## Config

| Env var | Default | Notes |
|---|---|---|
| `PROVIDER` | `anthropic` | `anthropic` or `ollama` |
| `ANTHROPIC_API_KEY` | (none) | Required when `PROVIDER=anthropic` |
| `MODEL` | `claude-sonnet-5-5` / `qwen3:14b` | Default depends on the provider. Use `claude-haiku-5-5` for cheaper, faster demos |
| `OLLAMA_HOST` | `http://localhost:11434` | Only used when `PROVIDER=ollama` |
| `MAX_OUTPUT_TOKENS` | `2000` | Most tokens one model call may write, thinking included; a chat request makes at most 8 calls |
| `STORE_ALLOWLIST` | any store | Comma list of the only stores this server will serve. Set it in production if the server only backs your app |
| `CATALOG_SOURCE` | (UCP with fallback) | `scraped` makes the product tools use only the public storefront JSON |
| `SHOPIFY_STORE_DOMAIN` | (none) | The one store the Storefront token below is for |
| `SHOPIFY_STOREFRONT_PRIVATE_TOKEN`, `SHOPIFY_STOREFRONT_PUBLIC_TOKEN` | (none) | Storefront API token, server-only; the private one wins. See [Password-protected stores](#password-protected-stores-storefront-api) |
| `UCP_AGENT_PROFILE_URL` | Shopify's sample profile | https URL of the agent profile sent with every UCP call. Host `public/ucp/agent-profile.json` publicly and set this to its URL |
| `SESSION_SECRET` | random per start in `npm run dev` | Signs session tokens. **Required in production**, at least 32 bytes (`openssl rand -base64 32`) |
| `PUBLIC_ORIGIN` | (none) | The web page's own origin, such as `https://demo.example`. **Required in production** |
| `ALLOWED_ORIGINS` | (none) | Further allowed origins, comma separated |
| `CHAT_REQUESTS_PER_MINUTE` | `20` | Per IP address and per session |
| `DAILY_REQUEST_CAP` | `1000` | Chats a day, all visitors, per process; `0` turns the chat off |
| `CHAT_REQUESTS_PER_DAY_PER_IP`, `CHAT_REQUESTS_PER_DAY_PER_SESSION` | `50`, `50` | One visitor's share of the day; IPv6 is counted per /48 |
| `CHAT_MAX_HISTORY_CHARS` | `60000` | Most chat history sent to the model; the oldest turns are dropped to fit |
| `UI_REQUESTS_PER_MINUTE` | `60` | Per IP address and per session, for `/api/store`, `/api/starter` and `/api/options-card`; not counted in the chat limits |
| `TRUST_PROXY`, `TRUST_PROXY_HOPS` | off, `1` | Behind your own proxy, rate limit by the forwarded address (see `.env.example`) |

The adapter is chosen in `src/server/model.ts`. To add another provider, add a branch there with any
other TanStack AI adapter (OpenAI, Gemini, OpenRouter and others).

## Who can use the chat

`/api/chat` only answers requests that carry a session token. The page gets one from
`POST /api/session` and renews it by itself. Both endpoints refuse browser origins that aren't
allowed: `PUBLIC_ORIGIN`, `ALLOWED_ORIGINS`, the Capacitor app origins and, in `npm run dev`,
`http://localhost` on ports 5173, 5199 and 3000.

Of the message history a client sends, `system` and `developer` messages are removed, a shopper
message keeps only its text and may be at most 4,000 characters, the whole history is trimmed to
`CHAT_MAX_HISTORY_CHARS`, and each model reply is capped by `MAX_OUTPUT_TOKENS`.

This limits casual abuse; it is not a login. A script can send an allowed `Origin` header and get
a token too, so the rate limits and the daily limits are what bound its use. A chat counts toward
the daily limits only when it reaches the model. A determined caller with enough addresses can
still use up the daily cap and turn the chat off for everyone for the rest of the day. The real
backstop on cost is a spend limit with your model provider.

The mobile app also uses `POST /api/store` (`{ store }`, the store's name and branding),
`POST /api/starter` (`{ store }`, the welcome shelf) and `POST /api/options-card`
(`{ store, handle }`, a product's variant picker). They need the same token and allowed origins,
never call the model and have their own rate limit.

## Free local development with Ollama

Use a local model while building.

```bash
# install from https://ollama.com, then:
ollama pull qwen3:14b
ollama serve             # skip if the Ollama app is already running
echo "PROVIDER=ollama" >> .env
npm run dev
```

If Ollama isn't running, the chat shows "Ollama isn't running at http://localhost:11434". Local
models are weaker at picking tools and sizing advice than Claude, so judge quality on Claude.
Any pulled model that supports tool calling works: set `MODEL`.

## Production

```bash
npm run build
SESSION_SECRET="$(openssl rand -base64 32)" PUBLIC_ORIGIN=http://localhost:3000 npm start   # Node server via Nitro (.output/server/index.mjs)
```

On a real host, set `SESSION_SECRET` to a fixed value and `PUBLIC_ORIGIN` to the site's address.
Without them the chat is refused.

### Deploy checklist

- `SESSION_SECRET`: a fixed random value, at least 32 bytes.
- `PUBLIC_ORIGIN`: the site's address.
- `TRUST_PROXY=true` if the server is behind a proxy or load balancer (most hosts), and
  `TRUST_PROXY_HOPS` if there is more than one. Without it every visitor appears to come from the
  proxy's address, so they all share one per-IP rate limit and one daily quota of 50 chats. Set it
  only if the server can't be reached except through the proxy, or callers can fake their address.
- `STORE_ALLOWLIST`: the app's store, unless this server is meant to demo any store.
- A spend limit with your model provider. The limits here are held in memory, per process, and
  reset on every deploy.

Nitro can also target Vercel, Netlify, Cloudflare and others. See the TanStack Start hosting docs.

## Limits

- Stores that disable public JSON endpoints, sit behind a bot wall or are password-protected won't
  load without a Storefront API token.
- Policy answers depend on the store having filled in its Shopify policies and FAQ.
- The cart is a demo drawer. Checkout hands off to the store's real cart page.
