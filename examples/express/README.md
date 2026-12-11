# Express + Vercel AI SDK server

A second reference server for [capacitor-shopify-assistant](https://www.npmjs.com/package/capacitor-shopify-assistant),
in TypeScript with [Express](https://expressjs.com) and the [Vercel AI SDK](https://ai-sdk.dev). It follows
[Build your own server](../../BUILD-YOUR-OWN-SERVER.md). It is smaller than the one in [`app/`](../../app)
and uses Claude only.

| Included | Not included |
| --- | --- |
| `POST /api/session` | `/api/store`, `/api/starter`, `/api/options-card` |
| `POST /api/chat` (AG-UI events over SSE) | Categories, comparisons, bundles, option picker |
| Client tools `add_to_cart` and `checkout` | Policy questions (`ask_business`) |
| `search_products`, and `get_product_details` for the variant ids `add_to_cart` needs | Ollama |
| CORS for Capacitor, output token limit, rate limits | A web page |

Without the optional endpoints the app shows its `fallback` branding, no welcome shelf and no option
picker. Shoppers can still choose a size by asking in the chat.

## Run it

You need Node.js 24 and an Anthropic API key.

> **Clone the whole repository.** This folder does not run on its own: it reuses code from
> [`app/`](../../app) (session tokens, rate limits, Shopify product lookup), so both folders must be
> present and installed. To use it in your own project, copy the files it imports from `app/src` too.

Install both:

```bash
cd examples/express
npm install
npm ci --prefix ../../app
cp -n .env.example .env     # then set ANTHROPIC_API_KEY
npm run dev
```

Check it, replacing the store with yours:

```bash
TOKEN=$(curl -s -X POST http://localhost:3000/api/session -H 'Origin: capacitor://localhost' | node -pe 'JSON.parse(require("fs").readFileSync(0)).token')

curl -N -X POST http://localhost:3000/api/chat \
  -H 'Origin: capacitor://localhost' -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"threadId":"t1","runId":"r1","state":{},"tools":[],"context":[],"messages":[{"id":"m1","role":"user","content":"Show me what you sell"}],"forwardedProps":{"store":"your-store.myshopify.com"}}'
```

You should see `data:` lines ending in `RUN_FINISHED`. A `RUN_ERROR` line says what went wrong.

For a development or password-protected store, also set `SHOPIFY_STORE_DOMAIN` and
`SHOPIFY_STOREFRONT_PUBLIC_TOKEN` in `.env`
([how to get a token](../../README.md#3-connect-a-store)).

If a product shows up in search but its details can't be loaded, check that it is published to the
sales channel your token belongs to.

## Point the app at it

```ts
createAssistant({
  endpoint: 'http://localhost:3000/api/chat',
  getSessionToken: createSessionTokenSource({ url: 'http://localhost:3000/api/session' }),
  forwardedProps: { store: 'your-store.myshopify.com' },
  // plugin, storefront, storage
});
```

Which address to use:

| Where the app runs | Address of your server |
| --- | --- |
| iOS simulator | `http://localhost:3000` |
| iPhone on the same Wi-Fi | `http://<your computer's IP>:3000` (on a Mac: `ipconfig getifaddr en0`) |
| Android, or anywhere else | an `https` address: a deployed server or a tunnel |

For a tunnel while developing:

```bash
cloudflared tunnel --url http://localhost:3000      # prints an https address
```

A tunnel makes your server public while it runs, so set `STORE_ALLOWLIST` and a spend limit with
Anthropic.

## Production

Set `SESSION_SECRET` (and ideally `STORE_ALLOWLIST`), then `npm start`. All settings are in
[.env.example](.env.example). The session token limits casual abuse but is not a login, and the rate
limits are per process, so set a spend limit with Anthropic.

## Code

| File | What it does |
| --- | --- |
| `src/app.ts` | Routes, Express to web `Request`/`Response`, the model call |
| `src/config.ts` | Settings, validated with zod at startup |
| `src/agui.ts` | AI SDK stream to AG-UI events |
| `src/messages.ts` | AG-UI messages to AI SDK messages, validated with zod |
| `src/tools.ts` | The tools |
| `src/prompt.ts` | The system prompt |

An invalid setting stops the server at startup with its name. Problems during a chat are logged, and
the shopper gets a `RUN_ERROR` when there is no reply to give.

Reused from `app/src`: session tokens, CORS, rate limits, request and history limits, the store
allowlist, product sources and the tool schemas. Store files are read from `stores/` in the folder you
start the server in.

## Tests

```bash
npm test
npm run typecheck
```

The tests use a scripted model and an in-memory catalog: no API key, no network, no `.env`.
