# Shopify assistant reference server

This is a **reference server** for [capacitor-shopify-assistant](https://www.npmjs.com/package/capacitor-shopify-assistant), the AI shopping assistant package for Capacitor apps. Run it as it is, copy from it, or ignore it: **you can build your own server in any language or framework**, following [Build your own server](BUILD-YOUR-OWN-SERVER.md). [TanStack Start](https://tanstack.com/start) and [TanStack AI](https://tanstack.com/ai) are just how this one does it.

There are two to start from. This page is about the one in `app/`, unless it says otherwise.

| Server | Built with | What you get |
| --- | --- | --- |
| [`app/`](app) | TanStack Start and TanStack AI | Everything below, a web page, Claude or Ollama |
| [`examples/express/`](examples/express) | Express and the Vercel AI SDK, in TypeScript | A smaller one to read and copy: chat, product search, add to cart and checkout. Claude only. Reuses code from `app/`, so it needs the whole repository |

It also serves a web page: give it a Shopify store's domain and chat with an assistant running on that store's catalog. It uses Claude, or a free local model through Ollama.

- [Run it](#run-it)
- [Check that it works](#check-that-it-works)
- [Point the mobile app at it](#point-the-mobile-app-at-it)
- [Deploy it](#deploy-it)
- [All settings](#all-settings)

## Run it

You need:

- **Node.js 24** (`node -v`), with npm.
- **A model:** an Anthropic API key, or [Ollama](https://ollama.com) on your computer.
- **A Shopify store.** A public store needs only its domain. A development store, which is password protected, also needs a Storefront API token.

### 1. Install

```bash
git clone https://github.com/aaronksaunders/shopify-ai-assistant-demo.git
cd shopify-ai-assistant-demo/app
npm install
cp .env.example .env
```

`.env` is git-ignored. Never commit it.

### 2. Choose a model

**Claude:** create a key at [console.anthropic.com](https://console.anthropic.com) (API keys; the account needs billing set up), then in `.env`:

```bash
PROVIDER=anthropic
ANTHROPIC_API_KEY=your key
```

**Or Ollama (free, local):** install it from [ollama.com](https://ollama.com), then

```bash
ollama pull qwen3:14b    # several GB
ollama serve             # not needed if the Ollama app is running
```

and in `.env`:

```bash
PROVIDER=ollama
```

Another model that supports tool calling works too: set `MODEL`. Local models are weaker than Claude at choosing tools.

### 3. Connect a store

For a **public store** there is nothing to configure.

For a **development or password-protected store**, create a Storefront API token:

1. In Shopify admin, install the [Headless channel](https://apps.shopify.com/headless) and create a storefront.
2. Publish your products to that channel.
3. In the storefront's **Storefront API** settings, allow reading product listings (`unauthenticated_read_product_listings`). Optional: `unauthenticated_read_product_inventory` for "only 3 left", and `unauthenticated_read_product_tags`. The mobile app also needs permission to read and write checkouts.
4. Copy the **public** access token. Your store domain is the `*.myshopify.com` one under Settings, Domains.

```bash
SHOPIFY_STORE_DOMAIN=your-store.myshopify.com
SHOPIFY_STOREFRONT_PUBLIC_TOKEN=your public token
```

The token is used only when the requested store is exactly that domain. Anyone who can reach your server can then read that store's catalog, password or not. Policy answers come from the store's own endpoint and may not be available on a protected store. More in [app/README.md](app/README.md#password-protected-stores-storefront-api).

Check the store (no model key needed):

```bash
npm run check -- your-store.myshopify.com "shirt"
```

### 4. Start

```bash
npm run dev
```

Open `http://localhost:5173/?store=your-store.myshopify.com`. In development no other settings are needed.

## Check that it works

With `npm run dev` running, in another terminal:

```bash
curl -s -X POST http://localhost:5173/api/session -H 'Origin: capacitor://localhost'
```

It answers `{"token":"…","expiresInSeconds":900}`. Then send a chat message with that token:

```bash
TOKEN=$(curl -s -X POST http://localhost:5173/api/session -H 'Origin: capacitor://localhost' | node -pe 'JSON.parse(require("fs").readFileSync(0)).token')

curl -N -X POST http://localhost:5173/api/chat \
  -H 'Origin: capacitor://localhost' -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"threadId":"t1","runId":"r1","state":{},"tools":[],"context":[],"messages":[{"id":"m1","role":"user","content":"What do you sell?"}],"forwardedProps":{"store":"your-store.myshopify.com"}}'
```

You should see `data:` lines ending in `RUN_FINISHED`. A `RUN_ERROR` line says what is wrong, such as a missing API key, Ollama not running, or a store that cannot be read.

## Point the mobile app at it

The demo app is in `demo-app/` of [capacitor-shopify-checkout-kit-public](https://github.com/aaronksaunders/capacitor-shopify-checkout-kit-public); its README covers building it. It needs the same store domain and a public Storefront API token. Add the server's two URLs to `demo-app/.env.local`, then run `npm run sync` and build again.

**iOS simulator.** It reaches your computer at `localhost`. Keep `npm run dev` running:

```bash
VITE_ASSISTANT_ENDPOINT=http://localhost:5173/api/chat
VITE_ASSISTANT_SESSION_URL=http://localhost:5173/api/session
```

**Android emulator or a physical phone.** Use an `https` address: plain `http` is blocked, and on a phone `localhost` is the phone itself. Start a tunnel to port 3000 with any tunnel tool, for example:

```bash
cloudflared tunnel --url http://localhost:3000      # prints an https address
```

Then, in `app/`, run the production server with that address:

```bash
npm run build
SESSION_SECRET="$(openssl rand -base64 32)" PUBLIC_ORIGIN=https://your-tunnel-address TRUST_PROXY=true npm start
```

and in the app:

```bash
VITE_ASSISTANT_ENDPOINT=https://your-tunnel-address/api/chat
VITE_ASSISTANT_SESSION_URL=https://your-tunnel-address/api/session
```

A tunnel makes your server public while it runs. Set `STORE_ALLOWLIST` and a spend limit with your model provider.

## Deploy it

```bash
cd app
npm run build
npm start          # Node server on port 3000 (set PORT to change it)
```

Run it from `app/`, so it finds `.env` and `stores/`, and set these (in `.env` or your host's settings):

| Setting | Value |
| --- | --- |
| `SESSION_SECRET` | Required. A fixed random value of at least 32 bytes: `openssl rand -base64 32`. |
| `PUBLIC_ORIGIN` | Required. The server's own address, such as `https://assistant.example.com`. |
| `TRUST_PROXY=true` | If a proxy or load balancer is in front (most hosts). Otherwise all visitors share one rate limit. `TRUST_PROXY_HOPS` if there is more than one. Only if the server can't be reached except through the proxy. |
| `STORE_ALLOWLIST` | Recommended: only your app's store. |

The session token limits casual abuse but is not a login. Set a spend limit with your model provider.

## All settings

All go in `app/.env`; [app/.env.example](app/.env.example) lists each with a comment.

| Setting | Required | Default | What it is |
| --- | --- | --- | --- |
| `PROVIDER` | no | `anthropic` | `anthropic` or `ollama` |
| `ANTHROPIC_API_KEY` | with `anthropic` | | Your key |
| `MODEL` | no | `claude-sonnet-5-5` or `qwen3:14b` | Model name |
| `OLLAMA_HOST` | no | `http://localhost:11434` | Where Ollama runs |
| `MAX_OUTPUT_TOKENS` | no | `2000` | Per model call |
| `SHOPIFY_STORE_DOMAIN` | for a protected store | | The one store the token is for |
| `SHOPIFY_STOREFRONT_PUBLIC_TOKEN` | for a protected store | | Storefront API public token |
| `SHOPIFY_STOREFRONT_PRIVATE_TOKEN` | no | | Used instead of the public one if set |
| `STORE_ALLOWLIST` | no | any store | Comma list of the stores served |
| `CATALOG_SOURCE` | no | UCP with fallback | `scraped` uses only the public storefront JSON |
| `UCP_AGENT_PROFILE_URL` | no | Shopify's sample | Your agent profile |
| `SESSION_SECRET` | in production | random in `npm run dev` | Signs session tokens |
| `PUBLIC_ORIGIN` | in production | | The server's own address |
| `ALLOWED_ORIGINS` | no | | More allowed origins. The Capacitor app origins are always allowed |
| `TRUST_PROXY`, `TRUST_PROXY_HOPS` | no | off, `1` | Behind a proxy |
| `CHAT_REQUESTS_PER_MINUTE` | no | `20` | Per IP and per session |
| `DAILY_REQUEST_CAP` | no | `1000` | Chats a day in total; `0` turns the chat off |
| `CHAT_REQUESTS_PER_DAY_PER_IP`, `CHAT_REQUESTS_PER_DAY_PER_SESSION` | no | `50` | One visitor's share |
| `CHAT_MAX_HISTORY_CHARS` | no | `60000` | History sent to the model |
| `UI_REQUESTS_PER_MINUTE` | no | `60` | For `/api/store`, `/api/starter`, `/api/options-card` |

## What the shopper sees

| In the chat | What it does |
|---|---|
| **Product cards** | Real search results with photo, price, sale price and stock. Tap a card to open its picker in the chat; **Add to cart** on every card. |
| **Variant picker** | Options as buttons or color swatches, the photo following the choice, price, stock and Add to cart. Groups stores that make each color a separate product (Featherstep, HueBloom). Appears automatically when the model looks a product up but answers in text. |
| **Comparison table** | 2–4 products side by side (price, options, stock), with the assistant's pick highlighted. |
| **Complete-the-order bundle** | Shopify's own recommendations as checkboxes with a running total and **Add all**, matching color where possible. |
| **Categories** | The store's collections, called "categories" for shoppers. |
| **Policies and FAQs** | Returns, shipping and contact answers from the store's own `ask_business` tool (Shopify's UCP endpoint), never invented. |
| **Cart drawer** | Holds everything added and hands off to the store's real checkout. |
| **Store branding** | Logo and brand colour read from the store's own homepage, so a store with no store file still looks like itself. |
| **Welcome shelf** | Before the first message: "Read 250+ products · 192 categories", then the store's best sellers (or sale items) as cards, and starter chips built from its catalog. No model call. |
| **Activity steps** | While the model works, each tool call shows what it's doing with its real input ("Opening that category: cat toys…") over a placeholder in the shape of the card that's coming. |

**Design rule:** the model only decides *when* to show something and *for which product*. Every price, option, photo and variant ID comes from the store's data in code, never from the model's text.

## How it works

```
Browser (React, useChat)  ──SSE──▶  /api/chat (TanStack Start server route)
   │ renders tool results             │ session token check, then chat() + typed tools, bound to one store
   │ as cards, cart in browser        ├─▶ https://{store}/api/ucp/mcp (search, details, variants, comparisons; policies and FAQs)
   └ add_to_cart = client tool        └─▶ https://{store}/products, /search, /collections, /recommendations (public JSON:
                                           categories, picker, bundles, welcome shelf, and the catalog fallback)
```

- **Any Shopify store:** only public endpoints are used. Product search, details, variant cards and comparisons use the store's UCP catalog; if a store has none, or is rate limiting it, they fall back to its public storefront JSON (`CATALOG_SOURCE=scraped` skips UCP altogether). Categories, the picker, bundles and the welcome shelf always use the storefront JSON, so headless stores (a custom front end in front of Shopify) that don't expose it won't work. `npm run check` tells you.
- **Safe by default:** every store request goes through an SSRF-guarded fetch (public addresses only, redirects re-checked, size caps and timeouts). The chat needs a session token from an allowed origin, and is rate-limited, size-capped and held to a daily cap.

Design notes are in [app/docs/architecture.md](app/docs/architecture.md); scripts, tests and the code layout are in [app/README.md](app/README.md).

## Status

- **Working:** all components above. The full e2e suite (10 tests) passed on `qwen3:14b` against a live Shopify store.
- **Local model caveats:** qwen3 sometimes invents sizing numbers or skips a tool. The page compensates where it can (automatic picker, removing repeated text), and the tests catch the rest.
- **Tested with Claude** (`claude-sonnet-5-5`, 2026-12-10): driven from the Capacitor sample app on an iOS simulator against a Shopify development store, product search, adding to the cart by chat, opening checkout (no order placed in that run), a comparison table and a bundle card all worked, and the bundle total Claude quoted matched the card. A return-policy question sent to the server was answered from the store's data, which has no return policy, and Claude said so. On a physical iPhone 15 Pro Max, a chat reply, in-app product links, native checkout, placing an order and clearing the cart afterwards also worked.
- **Tested from the mobile app** on iOS and Android: the chat features on an iOS simulator and an Android emulator (API 33), and on a physical Samsung Galaxy Z Fold5 search, a product link and back, cart quantity, checkout, placing an order and fold/unfold. The models used in mobile testing were Claude (`claude-sonnet-5-5`) and `qwen3:14b` on Ollama. Apple Pay and Google Pay are not implemented.
- **Not tested on Claude:** the Playwright e2e suite and the web page.
- **Before hosting publicly:** set `SESSION_SECRET` and `PUBLIC_ORIGIN` (see [app/README.md](app/README.md#who-can-use-the-chat)) and a spend limit with your model provider. The session token limits casual abuse but is not a login; add a shared secret or signed links if you need one. With a Storefront API token configured, every visitor can read that store's catalog, even if the store is password-protected; prefer a public token ([details](app/README.md#password-protected-stores-storefront-api)).

## License

[MIT](LICENSE)
