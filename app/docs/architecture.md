# Architecture: Storefront Assistant Demo

Technical reference for developers evaluating or extending the demo. For setup and commands, see the [README](../README.md).

Versions this document was written against (from `package.json` and `node_modules`): `@tanstack/ai` 1.8.0, `@tanstack/ai-react` 1.1.1, `@tanstack/ai-client` 1.2.1, `@tanstack/ai-anthropic` 1.2.1, `@tanstack/ai-ollama` 1.1.1, TanStack Start 1.169.x, Nitro 3 (release candidate).

## 1. Overview, goals and constraints

The app turns a Shopify store's domain into a working AI shopping assistant: `/?store=your-store.myshopify.com`. The assistant searches the live catalog, shows product and variant cards, answers policy questions, and adds items to a demo cart.

| Constraint | How the design meets it |
|---|---|
| Only a domain is needed | By default, catalog data comes from the store's public endpoints: its UCP catalog (`/api/ucp/mcp`) for the product tools, and its storefront JSON (`/meta.json`, `/search/suggest.json`, `/products.json`, `/products/{handle}.js`, `/collections.json`) for merchandising and as the fallback (section 4.3). Branding is read from the store's homepage ([`branding.ts`](../src/server/branding.ts)); `stores/{domain}.json` overrides it. |
| Read-only, no store tokens needed | No Admin API token is used. A Storefront API token is optional, for one store, and server-only (section 4.3). The cart is a client-side drawer; checkout is a link to `https://{store}/cart/{variantId}:{qty}`. |
| Cheap development, polished demos | `PROVIDER=ollama` runs a local model (default `qwen3:14b`); `PROVIDER=anthropic` runs Claude (default `claude-sonnet-5-5`). One env var, one switch in [`src/server/model.ts`](../src/server/model.ts). |
| Honest answers | Tools return real data, the system prompt forbids invented numbers, and an e2e suite fact-checks the output (sections 7 and 10). |
| One deployable | A single TanStack Start app serves the page, the server function, and the chat API, built through Nitro. |

Non-goals: user accounts (the chat has a session-token gate, not a login), persistence, multi-tenant isolation, or real cart and checkout state.

## 2. System architecture

```mermaid
flowchart LR
  subgraph Browser
    UI["React UI<br/>Demo.tsx, RichText.tsx"]
    UC["useChat + clientTools<br/>(add_to_cart runs here)"]
  end
  subgraph Start["TanStack Start app (Nitro server)"]
    SSR["SSR + route loader<br/>routes/index.tsx"]
    SF["Server function loadStore<br/>store.functions.ts"]
    API["Server route POST /api/chat<br/>routes/api/chat.ts"]
    TOOLS["Server tools<br/>server-tools.ts + sources.ts"]
    MODEL["getAdapter()<br/>model.ts"]
    CFG["getStoreConfig()<br/>store.ts + store-overrides.ts"]
  end
  LLM[("Claude (Anthropic API)<br/>or Ollama (local)")]
  JSON[("Shopify public JSON<br/>meta, products, collections")]
  UCP[("Shopify UCP endpoint<br/>https://store/api/ucp/mcp")]
  SFAPI[("Shopify Storefront API<br/>only with a token")]

  UI --> SSR
  SSR --> SF --> CFG --> JSON
  UC -- "POST AG-UI body, SSE reply" --> API
  API --> CFG
  API --> MODEL --> LLM
  API --> TOOLS
  TOOLS -- "product tools, ask_business" --> UCP
  TOOLS -- "merchandising, catalog fallback" --> JSON
  TOOLS -- "same, for the store with a token" --> SFAPI
  CFG -.-> SFAPI
```

| Component | Boundary and responsibility |
|---|---|
| Browser | Renders chat, cards, cart drawer. Owns the cart state and runs the `add_to_cart` client tool. Never talks to Shopify or the model directly. |
| Start SSR + server function | The `/` route loader calls `loadStore` so the first HTML is already branded. The server function runs only on the server. |
| `/api/chat` server route | The only model-facing endpoint. Validates the store, binds tools to that store, runs `chat()`, streams SSE. |
| Model provider | Claude or Ollama behind one adapter object. Chosen per request by env vars. |
| Shopify public JSON | Store metadata, categories, the picker, bundles, the welcome shelf, and the catalog fallback. Read-only, unauthenticated. |
| Shopify Storefront API | For the one store with a token, replaces the public JSON for store info, merchandising and the catalog fallback ([`storefront.ts`](../src/server/storefront.ts)). |
| Shopify UCP endpoint | The store's catalog tools ([`ucp-catalog.ts`](../src/server/ucp-catalog.ts)) and `ask_business`, each one JSON-RPC request ([`ucp.ts`](../src/server/ucp.ts)). |

Code boundaries: [`src/shared/tools.ts`](../src/shared/tools.ts) is imported by both browser and server (contracts only, no secrets). Everything under [`src/server/`](../src/server) is server-only.

## 3. Request lifecycle

### 3.1 Page load

1. **`validateSearch`** in [`src/routes/index.tsx`](../src/routes/index.tsx) coerces `?store=` to `{ store?: string }`.
2. **`loaderDeps`** returns `{ store }`, so changing the store re-runs the loader.
3. **`loader`** calls `loadStore({ data: { store } })` when a store is present, else returns `null` (renders `Landing`).
4. **Server function** [`loadStore`](../src/server/store.functions.ts) (`createServerFn({ method: 'GET' })`) runs `normaliseDomain`, then `getStoreConfig`, and returns `{ config }` or `{ error }` instead of throwing.
5. **`getStoreConfig`** ([`store.ts`](../src/server/store.ts)) fetches `/meta.json` (cached in a module-level `Map`, no TTL), then merges `{...storeInfo, ...DEFAULTS, ...overrides}`. Store override JSON is read from disk on every call.
6. **SSR** renders `StoreDemo` with the config, including the brand color and suggestion chips. `head()` sets the title from loader data.
7. **Hydration.** Input typed before React takes over would be lost, so the composer is disabled until an effect runs:

```tsx
const [ready, setReady] = useState(false)
useEffect(() => setReady(true), [])
// ...
<div className="shell" data-ready={ready} ...>
```

Playwright waits for `.shell[data-ready="true"]` before typing ([`e2e/helpers.ts`](../e2e/helpers.ts)). `StoreDemo` is keyed by domain, so a new store gets a fresh chat and cart.

### 3.2 A chat turn

```mermaid
sequenceDiagram
  participant B as Browser (useChat)
  participant R as /api/chat
  participant S as Shopify (JSON + UCP)
  participant M as Model
  B->>R: POST AG-UI RunAgentInput (messages, threadId, forwardedProps.store)
  R->>R: guard (origin, session token, limits), checkProviderReady(), parse body, getStoreConfig
  R->>M: chat() with bound tools + system prompt
  loop agent loop, up to 8 iterations
    M-->>R: text and/or tool calls
    alt server tool
      R->>S: UCP call, or storefront JSON
      S-->>R: JSON
      R-->>B: SSE tool-call + tool-result events
    else add_to_cart (client tool)
      R-->>B: SSE tool-call, loop pauses
      B->>B: addToCartDef.client() updates cart state
      B->>R: new POST with the tool result in messages
    end
  end
  R-->>B: SSE text events, RUN_FINISHED
```

Step by step, in [`src/routes/api/chat.ts`](../src/routes/api/chat.ts) and [`src/server/chat-handler.ts`](../src/server/chat-handler.ts):

1. **Client.** `useChat` posts an AG-UI `RunAgentInput` via `fetchServerSentEvents('/api/chat')`, with a session token from `/api/session` as a Bearer header ([`session-token.ts`](../src/components/session-token.ts)). The store domain rides along in `forwardedProps`:

   ```ts
   createChatClientOptions({
     connection: fetchServerSentEvents('/api/chat'),
     threadId: `demo-${store}-${Date.now()}`,
     tools: clientTools(addToCart),
     forwardedProps: { store },
   })
   ```

2. **Gate and readiness.** The guard runs first: allowed origin, per-IP and per-session rate limits (20 requests a minute), session token and a daily cap. A bad origin gets 403 and a bad token 401; a rate limit or the daily cap is sent as a 200 event stream holding one `RUN_ERROR` event, because the TanStack chat client discards the body of non-2xx responses and would show only "HTTP error! status: 429". Then `checkProviderReady()` reports a missing key or Ollama model the same way.
3. **Parse.** The body is read with a 200 KB cap, then `chatParamsFromRequestBody` validates it against the AG-UI schema, and conversations over 40 messages are refused. The handler then reads `params.forwardedProps.store`, runs `normaliseDomain` and `getStoreConfig`. Any failure becomes a `RUN_ERROR` with the reason. The TanStack AI skill notes that `forwardedProps` is client-controlled and must be allowlisted; this route reads exactly two fields, `store` and `clientTools` (reduced to known tool names by `parseClientTools`), and never spreads it into `chat()`.
4. **Bind tools per request.** `buildServerTools(selectSources(config), config.domain, clientTools)` creates the server tools with `.server()` as closures over this store's data sources and `ctx.abortSignal`, so a tool call can only reach the store this request was validated for.
5. **Policies.** `ask_business` is a server tool like the others: it calls `askBusiness(domain, query)`, which posts to `https://{domain}/api/ucp/mcp` with an 8 s timeout, tied to the run's abort signal. Nothing is connected up front. For a store without UCP, a policy question fails and the model says it couldn't look it up.
6. **Run.** `chat({ adapter, messages, threadId, abortController, agentLoopStrategy: maxIterations(8), tools, systemPrompts })` returns an async iterable of AG-UI events. `toServerSentEventsResponse(stream, { abortController })` turns it into the HTTP response; aborting the browser request aborts the run.
7. **Loop.** Each iteration is one model call. Tool calls run, results are appended, and the model is called again, until it answers in text or 8 iterations pass.
8. **Client tool round trip.** `addToCartDef` is passed to `chat()` without an implementation. When the model calls it, the server emits the call and the client (which registered `.client()` via `clientTools`) executes it, then sends the result back in a follow-up request. The client's result is `{ added: true, cartItemCount }`, computed from a ref that mirrors the cart rather than inside a React state updater, so the count is exact.
## 4. Tools

All contracts are in [`src/shared/tools.ts`](../src/shared/tools.ts). Server tools are bound in [`server-tools.ts`](../src/server/server-tools.ts); the web client binds `add_to_cart` in [`Demo.tsx`](../src/components/Demo.tsx); `checkout` is implemented only by the native app's client package.

| Tool | Runs | Data source and output | Why it exists |
|---|---|---|---|
| `search_products` | Server | Catalog: UCP `search_catalog`. Returns `{ products: ProductSummary[] }`. | Discovery. Output renders directly as cards, so the model's text can stay short. |
| `get_product_details` | Server | Catalog: UCP `get_product`. Returns every option, the variants matching `selected` (id, title, price, availability), `variantsComplete` with a `note` when the list is partial, description and image. | Grounding for sizing and cart. The prompt requires it before recommending a size, and it supplies real variant ids. |
| `show_variant` | Server | Catalog: UCP `get_product`. Takes `selected` option values and returns one `VariantCard` with the variant's own photo and `?variant=` URL. Throws, listing the real values, if nothing matches. | Search cards show the default color only. This makes "show me pink" show the real Bubblegum variant. |
| `compare_products` | Server | Catalog: UCP `lookup_catalog`. Returns the table data for 2-4 products. | The table is built in code; the model only supplies its pick and "best for" lines. |
| `show_options` | Server | Merchandising: the full product plus search for siblings. | The interactive picker needs the full variant list and stock counts. |
| `suggest_bundle` | Server | Merchandising: recommendations, topped up with products of the same type. | "What goes with this". |
| `list_categories`, `browse_category` | Server | Merchandising: the store's collections. | Broad questions. |
| `ask_business` | Server, via UCP | The store's `https://{domain}/api/ucp/mcp` tool of the same name. Returns `{ answer, links }`. | Returns, shipping, contact answers from the store's own words. |
| `add_to_cart` | Browser | Local React state. Returns `{ added, cartItemCount }`. | Demonstrates a client tool: the UI changes instantly with no server state. Checkout is a link, never an order. |
| `checkout` | Native app | Opens Shopify's checkout for the cart. Returns `{ opened, reason? }`; `opened` is not an order. Declared only when `forwardedProps.clientTools` lists it. | Lets the `capacitor-shopify-assistant` client finish a purchase. The web demo doesn't implement it. |

Product tools take `productId` and `handle` together, copied from one card: UCP looks products up by id, the storefront JSON by handle, and the server rejects a pair that doesn't belong to the same product.

### 4.1 The isomorphic tool pattern

A tool is defined once with `toolDefinition({ name, description, inputSchema, outputSchema })`, then given an implementation where it runs:

```ts
// shared: contract only
export const showVariantDef = toolDefinition({ name: 'show_variant', /* ... */ outputSchema: variantCard })

// server (server-tools.ts): closure over this store's sources
const showVariantTool = showVariantDef.server(async ({ productId, handle, selected }, ctx) => {
  const product = await catalog.getProduct({ productId, handle }, selected, ctx?.abortSignal)
  assertSameProduct({ productId, handle }, product)
  return toVariantCard(product, pickVariant(product, selected))
})

// browser (Demo.tsx): implementation handed to useChat
const addToCart = addToCartDef.client((raw) => { /* setCart(...) */ return { added: true, cartItemCount: ... } })
// tools: clientTools(addToCart)
```

Input and output types are inferred from the zod schemas on both sides, so a change to `addToCartDef` is a compile error in the handler. The server passes the bare `addToCartDef` into `chat({ tools })`; the model sees its schema, but the call is delegated to the client.

### 4.2 The policy tool (UCP `ask_business`)

[`src/server/ucp.ts`](../src/server/ucp.ts) sends one JSON-RPC `tools/call` through `safeFetch`; there is no client object, session or handshake to manage:

```json
{ "jsonrpc": "2.0", "id": 1, "method": "tools/call",
  "params": { "name": "ask_business",
    "arguments": { "meta": { "ucp-agent": { "profile": "https://..." } }, "ask": { "query": "What is your return policy?" } } } }
```

Every UCP call names an agent profile, a public JSON document the store fetches to see what the caller supports. It is `UCP_AGENT_PROFILE_URL`, or Shopify's sample profile when unset. This app's own profile is [`public/ucp/agent-profile.json`](../public/ucp/agent-profile.json) (catalog and ask only, no cart or checkout).

The reply's payload is read from `structuredContent`, or the JSON text in `content[0]`. The answer is `answer.plain` and `links` sit beside it; errors arrive as `ucp.status: "error"` with a top-level `messages` array, or as a JSON-RPC `error`. The store controls all of it, so the body read is capped at 512 KB and the answer at 4,000 characters, and at most 10 `http(s)` links are kept (titles cut to 200 characters, URLs over 2,000 dropped).

Stores rate limit this endpoint. Answers are cached in memory for 15 minutes per store, agent profile and question (ignoring case and spacing), and identical questions asked at the same time share one request. After a 429 with `Retry-After`, calls to that store that aren't cached fail at once, without a request, until that time passes.

### 4.3 Data sources and fallback

Tools don't fetch anything themselves. [`selectSources`](../src/server/sources.ts) gives each store two:

| Source | Used by | Implementations |
|---|---|---|
| `CatalogSource` | `search_products`, `get_product_details`, `show_variant`, `compare_products` | UCP ([`ucp-catalog.ts`](../src/server/ucp-catalog.ts)), with the storefront JSON ([`catalog-scraped.ts`](../src/server/catalog-scraped.ts)) or the Storefront API ([`storefront.ts`](../src/server/storefront.ts)) as fallback |
| `MerchSource` | `list_categories`, `browse_category`, `show_options`, `suggest_bundle`, the welcome shelf | Storefront JSON, or the Storefront API for the store with a token |

All map into one `CatalogProduct` type ([`catalog.ts`](../src/server/catalog.ts)), and every card is built from it.

**Storefront API.** When `SHOPIFY_STOREFRONT_PRIVATE_TOKEN` or `SHOPIFY_STOREFRONT_PUBLIC_TOKEN` is set and the requested store is exactly `SHOPIFY_STORE_DOMAIN`, the Storefront API takes the place of the storefront JSON everywhere: store name and currency (`shop`), merchandising, and the fallback behind UCP. For `get_product_details` and `show_variant` the order is reversed: the Storefront API is asked first, because it lists every variant (UCP only some), and UCP is the fallback if it fails. It lists all variants whatever is selected, up to 100; beyond that, those matching the selection. "Storefront JSON" in the table below then means the Storefront API. The store is chosen by the visitor, so the token goes only in a header of a POST to `https://{domain}/api/2026-10/graphql.json`, redirects are not followed, and it is kept out of errors, logs, tool results and the page. A token without the inventory or tags scope works; those fields are empty (`tags` is non-null in the schema, so a refused query is sent once more without it). Best sellers are the API's `BEST_SELLING` order, categories have no product count, and bundles use complementary, then related, then same-type products.

**Password-protected stores.** Their public pages redirect to `/password`, which is reported as "this store is password-protected" (and a redirected UCP call counts as no UCP). The Storefront API is not behind the password, so such a store needs a token. Branding is then read from the password page.

When the fallback applies:

| UCP failure | What happens |
|---|---|
| No UCP: HTTP 404, JSON-RPC `-32601` (method not found) or unknown tool | The call is answered from the storefront JSON, and the store skips UCP for 5 minutes |
| Any other `unavailable`: other HTTP, JSON-RPC or tool errors, network failure, a price not in the store's currency | That call is answered from the storefront JSON; the next one tries UCP again |
| `rate_limited`: HTTP 429 | Answered from the storefront JSON until `Retry-After` passes (60 s if it doesn't say; `ask_business` pauses too). Nothing is retried |
| `not_found`, `timeout`, `cancelled`, `bad_response` | Reported to the model; no fallback |

A product that UCP simply doesn't return (a `not_found`, or one missing from a lookup) is not looked up on the storefront JSON, even if it is there. A product in a search or lookup that can't be read is left out and logged; a search where none can be read is `bad_response`.

Each fallback is logged with the store and the underlying error. `CATALOG_SOURCE=scraped` makes the product tools use the storefront JSON only; merchandising still uses the Storefront API when there is a token. UCP results are cached in memory for 5 minutes, and identical requests made at the same time share one.

Search sends no availability filter. On `search_catalog`, `filters: {available: false}` narrows the results to products with something sold out (checked on test-store-sample: the query "snowboard" gave 10 products without it and 2 with it). Without it, a sold-out product can still be listed, and unlike the storefront search it isn't moved to the end.

A card's compare-at price is the list price of a listed variant that has the card's price; if none is listed, no sale is shown. Search and category cards from the Storefront API show one only when every variant has the same price and compare-at price. The picker card holds at most 100 variants, because all of it goes into the model's context.

UCP returns only some variants (up to 10 per search hit, 1 per looked-up product). So a product is called sold out only when its whole variant list is known and none is available; otherwise its card stays buyable (the picker loads every variant and shows the real stock) and the comparison reads "Check options". UCP also has no product type or stock count, so the comparison has no "Type" row on that path.

`npx tsx scripts/check-catalog.ts {domain}` makes a few real UCP catalog calls, with no fallback, to check a store.

## 5. Provider abstraction

[`src/server/model.ts`](../src/server/model.ts) has two exported functions and one switch.

| Env var | Default | Effect |
|---|---|---|
| `PROVIDER` | `anthropic` | `anthropic` or `ollama`; anything else makes `checkProviderReady()` return an error string. |
| `ANTHROPIC_API_KEY` | none | Required for Anthropic. |
| `MODEL` | `claude-sonnet-5-5` or `qwen3:14b` | Provider-specific default. |
| `OLLAMA_HOST` | `http://localhost:11434` | Ollama only. |

```ts
export function getAdapter() {
  if (getProvider() === 'ollama') {
    return createOllamaChat(ollamaModel(), { host: ollamaHost() })
  }
  return anthropicText((process.env.MODEL || 'claude-sonnet-5-5') as Parameters<typeof anthropicText>[0])
}
```

- `checkProviderReady()` runs on every chat request. For Ollama it calls `GET {host}/api/tags` with a 2 s timeout, then checks that the model name is pulled (adding `:latest` when no tag is given). Failures become actionable messages in the chat.
- The `MODEL` cast bypasses TanStack AI's per-model type narrowing for the Anthropic adapter, because the model id is dynamic.
- Behavior differs by provider. Local models are weaker at tool choice and sizing discipline (section 7.4); judge quality on Claude.

## 6. Rendering

`useChat` returns `UIMessage[]`, each with `parts`. [`Demo.tsx`](../src/components/Demo.tsx) renders by part type:

| Part | Rendering |
|---|---|
| `text` | A chat bubble through `RichText`. Empty text is skipped. |
| `tool-call` | Depends on `part.name` (below). The tool output is `part.output` or, if absent, a `tool-result` found by `toolCallId`. |
| `tool-result` | Not rendered directly. `Message` indexes results by `toolCallId` (JSON-parsed when a string) so a call can find its output. |

Tool-call rendering:

- `show_variant` with an output containing `variantId` becomes a one-card `ProductGrid`.
- `search_products` with `output.products` becomes a `ProductGrid` (image with `?width=300`, price, struck-through compare-at price, "Sold out" label).
- Everything else becomes a `ToolChip` (for example "Checked store policies"), labelled from `CHIP_LABELS`.

**Reply-level guard.** One user-visible reply can span several assistant messages, one per tool round. Search cards show the default color, which would contradict a `show_variant` card for pink. `replyShowsVariant` scans from the current message to the next user message, and if any `show_variant` call exists, `search_products` cards are suppressed for that reply:

```tsx
function replyShowsVariant(messages: ReadonlyArray<UIMessage>, index: number) {
  for (let j = index; j < messages.length && messages[j].role !== 'user'; j++) {
    if (messages[j].parts.some((p) => p.type === 'tool-call' && p.name === 'show_variant')) return true
  }
  return false
}
```

This is a rendering rule, not a model instruction, so it holds even when a weak model ignores the prompt. The "Thinking..." indicator shows while loading until the last part is non-empty assistant text.

**`RichText`** ([`RichText.tsx`](../src/components/RichText.tsx)) is a deliberately small markdown renderer: paragraphs, bullet and numbered lists, `**bold**`, and `[links](https://...)`. It builds React nodes and never uses `innerHTML`; only `http(s)` link targets match, so model output cannot inject script or `javascript:` URLs.

## 7. Grounding and safety

### 7.1 System prompt rules

`systemPrompt(config)` in [`prompt.ts`](../src/server/prompt.ts) sets the persona and these rules (paraphrased): keep text short because cards carry the detail; call `get_product_details` before recommending a size; never state weights, measurements or fit numbers unless they appear word for word in tool results; answer policies only from `ask_business`, one question per call, saying so when the store doesn't specify something and sharing a returned link when useful; map colors to the store's real names and say so; copy `productId` and `handle` from the same card; check an unlisted variant with `selected` before calling it sold out; show a requested color immediately with `show_variant` and never claim a color unless it returned that variant; call `add_to_cart` only when asked, with a real variant id; when the client has `checkout`, call it only when asked to check out or pay and never claim an order was placed; stay on the store's products. Owner `notes` are appended.

### 7.2 Domain validation

`normaliseDomain` turns user input into a store domain before any outbound request. It lowercases the input, extracts the hostname from URLs, and requires a dotted public-looking name, rejecting `localhost` and `.local`. The UCP URL is derived from the same validated domain. This demo is meant to run locally; before hosting it publicly, review outbound-request validation as part of a normal security pass.

### 7.3 Read-only access

Every server-side request to a store is a `GET` to a public storefront endpoint, or a read-only UCP call: a catalog search or lookup, or an `ask_business` question (`npm run check` also lists the endpoint's tools). No credentials are sent, none exist in the repo, and checkout opens the store's own cart page in a new tab.

### 7.4 Known issues

- **Sizing on local models.** With no size chart in the product data, `qwen3:14b` sometimes slips in rough weight ranges despite the prompt. Verify sizing answers against product data.
- **Sold-out size picks.** When the shopper gives no size, the prompt asks the model to "pick an in-stock one", but it may choose a sold-out size unless it reads `available` from `get_product_details` carefully. Cards show a "Sold out" label, but nothing enforces the choice in code.

### 7.5 E2E fact-checking

Prompts reduce hallucination; tests measure it. [`e2e/helpers.ts`](../e2e/helpers.ts) fetches ground truth directly from the store (`productData`, `policyText`), extracts numeric claims from the answer with `numericClaims` (weights like `20-50 lbs`; policy terms like `$400` and `30 days`), and `unsupported()` returns any number that does not appear in the source text. Tests also assert that every named size exists in the variants and every card URL resolves.

## 8. TanStack AI vs Vercel AI SDK

**Method and caveats.** Sources: TanStack's own [comparison page](https://tanstack.com/ai/latest/docs/comparison/vercel-ai-sdk) (written by the TanStack project, so treat its framing as advocacy), the TanStack AI skills and READMEs shipped in `node_modules/@tanstack/`, and the Vercel AI SDK docs at ai-sdk.dev (pages listed below). The comparison page states versions as Vercel AI SDK `ai@7.x` and TanStack AI 1.0. I did not run any Vercel AI SDK code. Where a row rests only on TanStack's claim, it is marked *(TanStack's claim)*.

| Area | TanStack AI (1.8 here) | Vercel AI SDK | Notes |
|---|---|---|---|
| Core call | `chat({ adapter, messages, ... })` returns an async iterable of events | `streamText({ model, ... })`, `generateText` | TanStack maps `generateText` to `chat({ stream: false })` *(TanStack's claim)*. |
| System prompt | `systemPrompts: [...]` | `system` | |
| Tool definition | `toolDefinition({ inputSchema, outputSchema }).server(fn)` or `.client(fn)` | `tool({ description, inputSchema, execute })` | Vercel's docs: `execute` is optional; omitting it forwards the call to the client. |
| Client-side tools | `.client()` + `clientTools()` in `useChat`; same typed contract both sides | No `execute` on the server; handle in `onToolCall`, reply with `addToolOutput`, resubmit with `sendAutomaticallyWhen` | Both work. TanStack gives one shared typed definition; Vercel's client tools are typed via the tools object. |
| Approvals | `needsApproval` in the definition, interrupts | `toolApproval` option on `streamText` and `addToolApprovalResponse`; docs call the older `needsApproval` deprecated | Both support human approval. Not used in this project. |
| Loop control | `agentLoopStrategy: maxIterations(8)` | `stopWhen` with `isStepCount(n)` (page uses this name; TanStack's page says `stepCountIs`) | Name differs between sources: unverified which is current. |
| Wire protocol | AG-UI events over SSE; request is AG-UI `RunAgentInput` | Own UI Message Stream over SSE, `x-vercel-ai-ui-message-stream: v1`, stream ends with `data: [DONE]` | AG-UI has an open spec and other clients. Vercel's protocol is documented for custom backends. |
| Message model | `UIMessage.parts` (text, tool-call, tool-result, thinking) | `UIMessage.parts` (text, `tool-<name>`, reasoning, `data-*`, ...) with tool states such as `input-available`, `output-available` | Similar shape; different part names. |
| Frameworks | React, Solid, Vue, Svelte, Preact, Angular and others *(TanStack's claim)* | React, Vue, Svelte, Angular; Solid community *(TanStack's claim)*. Intro page: React, Next.js, Vue, Svelte, Node.js | Overlap is large. Verify your framework on both sites. |
| MCP client (not used here) | `@tanstack/ai-mcp`: `createMCPClient`, `tools([defs])` typed binding, pooling, generated types, `toolFilter`, `needsApproval` | `@ai-sdk/mcp`: `createMCPClient`, `tools()` or `tools({ schemas })` with zod input and optional output schemas; close in `onEnd` | Both are first-class. |
| Providers | Adapters: Anthropic, OpenAI, Gemini, Ollama, OpenRouter and more | Large first-party provider list (TanStack's page says about 38) plus community; AI Gateway | Vercel's breadth and gateway are an advantage. |
| Type inference | Per-model option types; tool I/O inferred from definition | Per provider; `TypedToolCall` helpers | Per-model narrowing is TanStack's headline claim; not tested here. |
| Middleware | Named hooks (`onConfig`, `onChunk`, `onBeforeToolCall`, `onFinish`, `onAbort`, `onError`) | `wrapLanguageModel()` and callbacks | Not used in this project. |
| Structured output, media, realtime | In core family of packages | Present, some marked experimental by TanStack's page | Not used here. |
| Maturity and ecosystem | v1 line, newer | Longer track record, large ecosystem, templates, AI Elements, Vercel platform integration | Vercel's SDK is the safer default for existing apps and for teams wanting the most examples and community answers. |
| Docs | Docs plus agent skills shipped in the npm packages | Extensive docs site with `llms.txt` | Both good. |

**Where each is stronger.** TanStack AI: one tool contract shared by server and browser, an open wire protocol, and tight integration with TanStack Start and Router. Vercel AI SDK: maturity, ecosystem size, provider breadth, gateway, and the deepest set of examples and UI components. TanStack's own page recommends staying on Vercel if you already depend on its stream protocol or `@ai-sdk/react`.

### What this would look like in the Vercel AI SDK

An unverified sketch of the mapping. I did not run it, and some names (`convertToModelMessages`, `DefaultChatTransport`, `toUIMessageStreamResponse`) come from memory or from TanStack's page rather than a doc page I fetched.

```ts
// app/api/chat route (server)
import { streamText, tool, isStepCount, convertToModelMessages } from 'ai'

export async function POST(req: Request) {
  const { messages, store } = await req.json()          // store sent via transport body
  const domain = normaliseDomain(store)

  const result = streamText({
    model: 'anthropic/claude-sonnet-5.5',               // or a provider instance
    system: systemPrompt(config),
    messages: await convertToModelMessages(messages),
    stopWhen: isStepCount(8),                           // maxIterations(8)
    tools: {
      search_products: tool({ inputSchema, execute: ({ query, limit }) => searchProducts(domain, query, limit ?? 6) }),
      // get_product_details, show_variant: same shape
      add_to_cart: tool({ inputSchema: addToCartInput }),   // no execute: runs on the client
      ask_business: tool({ inputSchema: policyInput, execute: ({ query }) => askBusiness(domain, query) }),
    },
  })
  return result.toUIMessageStreamResponse()
}
```

```tsx
// client
const { messages, sendMessage, addToolOutput } = useChat({
  sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithToolCalls,
  async onToolCall({ toolCall }) {
    if (toolCall.dynamic) return
    if (toolCall.toolName === 'add_to_cart') {
      const added = addToCartLocally(toolCall.input)       // setCart(...)
      addToolOutput({ tool: 'add_to_cart', toolCallId: toolCall.toolCallId, output: { added: true, cartItemCount: added } })
    }
  },
})
// render parts of type 'tool-search_products' / 'tool-show_variant' with part.state === 'output-available'
```

Differences you would feel in this project: the tool contract would live in two places (server `tool()` plus client `onToolCall` branching) unless you extract shared zod schemas by hand; how the store domain is forwarded (TanStack: `forwardedProps`; Vercel: a transport-level body option, unverified); and the reply-level card guard would work the same, keyed on `tool-show_variant` part types instead of `tool-call` plus `name`.

Sources: https://tanstack.com/ai/latest/docs/comparison/vercel-ai-sdk, https://ai-sdk.dev/docs/introduction, https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-tool-usage, https://ai-sdk.dev/docs/ai-sdk-core/mcp-tools, https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol, https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling, and `node_modules/@tanstack/ai/skills/ai-core/*`.

## 9. Extending it

**Add a tool.**
1. Define the contract in `src/shared/tools.ts` with `toolDefinition()` and zod schemas. Write a precise `description`; the model reads it.
2. Server tool: call `.server(fn)` in `buildServerTools` (`src/server/server-tools.ts`) and add it to the returned array. Get data through `CatalogSource` or `MerchSource`, adding a method to both implementations if needed, and pass `ctx?.abortSignal`.
3. Client tool: call `.client(fn)` in `Demo.tsx`, add it to `clientTools(...)`, and pass the bare definition to `chat({ tools })`.
4. Add a card or `CHIP_LABELS` entry in `Demo.tsx`, and a rule in the system prompt if the tool needs usage constraints.
5. Add an e2e test that checks output against the store's data.

**Add a provider.** Add a branch in `getAdapter()` (and `checkProviderReady()` if it needs a key or a local daemon check) using another adapter package such as `@tanstack/ai-openai`, `@tanstack/ai-gemini`, or `@tanstack/ai-openrouter`. The model must support tool calling.

**Another store or niche.** Copy `stores/example.com.json` to `stores/{domain}.json` and set `assistantName`, `brandColor`, `greeting`, `suggestions`, and `notes`. Without a file, the logo and colour come from the store's homepage and the starter chips from its catalog ([`starter.ts`](../src/server/starter.ts)); the system prompt's sizing and pet wording still needs changing for a different niche. Run `npm run check -- {domain} "query"` first; stores that block public JSON will not work.

**Deploy.** `npm run build && npm start` runs the Nitro Node server (`.output/server/index.mjs`). Other Nitro presets (Vercel, Netlify, Cloudflare) are selected through Nitro configuration; see the TanStack Start hosting docs. Two repo-specific notes: `loadStoreOverrides` reads `stores/*.json` from `process.cwd()` at runtime, which does not exist on most serverless targets (bundle the files or move them into code), and the store cache is in-memory per instance. Before hosting it publicly, do a standard security review and add usage limits, since every chat request spends model tokens.

## 10. Testing

| Command | What it does |
|---|---|
| `npm run typecheck` | `tsc` over the project. |
| `npm run check -- store.com "query"` | [`scripts/check-store.ts`](../scripts/check-store.ts): prints store info, search results, product detail, the UCP endpoint's tools, and one `ask_business` answer. No API key. Run before a demo. |
| `npm run test:e2e` | Playwright ([`playwright.config.ts`](../playwright.config.ts)): starts or reuses `npm run dev`, drives installed Chrome, one worker, 180 s per test, against the live store and the model in `.env`. |
| `npm run test:e2e:report` | Opens the HTML report with a screenshot per test. |

| Test ([`e2e/demo-flows.spec.ts`](../e2e/demo-flows.spec.ts)) | Asserts |
|---|---|
| 1. Product search | Cards appear; every card URL is on the store's `/products/` path and its `.js` endpoint returns OK; the answer has explanatory text. |
| 2. Sizing | "Checked product details" chip is shown; every size named exists in the variants; weights stated are in the product data, ignoring the shopper's own "45". |
| 3. Return policy | "Checked store policies" chip is shown; the answer states at least one `$` amount or day count; each appears in the store's written refund policy or in `ask_business` answers fetched straight from the store. |
| 4. Add to cart | Badge shows 1; checkout link is `https://{store}/cart/{id}:1`; the id belongs to the Oxford / M variant. |
| 5. Color request | Exactly one variant card, labelled Bubblegum, whose link has a real `?variant=` id and whose image src contains "Bubblegum"; no default-color search cards; the reply mentions Bubblegum. |

Limits: tests run against a live store and a non-deterministic model, so they can flake or fail when the store changes (tests 2, 4 and 5 assume a "Cushioned Dog Harness" with Oxford and Bubblegum variants; override the store with `E2E_STORE`). Number matching is a substring-free token check, so it catches invented figures but not wrong claims that reuse a real number. Use `npx playwright test -g sizing --repeat-each=5` to measure reliability.
