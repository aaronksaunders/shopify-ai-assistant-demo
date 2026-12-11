# Build your own server

`capacitor-shopify-assistant` is the app side of an AI shopping assistant. It needs a server that
holds the model key and answers the chat. You can write that server in **any language or framework**:
the contract is a few HTTP endpoints and a stream of server-sent events. This page is the whole
contract.

A **reference server** is available:
[shopify-ai-assistant-demo](https://github.com/aaronksaunders/shopify-ai-assistant-demo). It happens
to use TanStack Start and TanStack AI. Run it, read it or copy from it; nothing in the app requires it.
For something smaller, [`examples/express`](https://github.com/aaronksaunders/shopify-ai-assistant-demo/tree/main/examples/express) does the core of this contract with
Express and the Vercel AI SDK.

1. [The endpoints](#1-the-endpoints)
2. [CORS](#2-cors)
3. [Auth and the session endpoint](#3-auth-and-the-session-endpoint)
4. [The chat request](#4-the-chat-request)
5. [The chat response](#5-the-chat-response)
6. [Client tools and the tool loop](#6-client-tools-and-the-tool-loop)
7. [Server tools](#7-server-tools)
8. [Store, starter and options card](#8-store-starter-and-options-card)
9. [Errors](#9-errors)
10. [Limits](#10-limits)
11. [Checklist](#11-checklist)

## 1. The endpoints

All are `POST`.

| Endpoint | Path | Required |
| --- | --- | --- |
| Session | any; the app is given its URL | yes, unless the app supplies tokens another way |
| Chat | any; the app is given its URL | yes |
| Store branding | `/api/store`, on the chat endpoint's origin | no |
| Welcome shelf | `/api/starter`, same | no |
| Option picker | `/api/options-card`, same | no |

The app is pointed at them like this:

```ts
createAssistant({
  endpoint: 'https://your-server.example/api/chat',
  getSessionToken: createSessionTokenSource({ url: 'https://your-server.example/api/session' }),
  forwardedProps: { store: 'your-store.myshopify.com' },
  // plugin, storefront, storage
});
```

The cart and checkout do **not** go through your server: the app talks to Shopify's Storefront API
itself.

## 2. CORS

A Capacitor app calls you from a WebView, so these are cross-origin requests. Allow:

| Origin | Who |
| --- | --- |
| `capacitor://localhost` | iOS |
| `https://localhost` | Android |
| your own web origin | only if you also serve a web page |

Answer the `OPTIONS` preflight on every endpoint with status 204 and:

```
Access-Control-Allow-Origin: <the request's origin, if allowed>
Access-Control-Allow-Methods: POST, OPTIONS
Access-Control-Allow-Headers: authorization, content-type, x-run-id, last-event-id
Vary: Origin
```

Put `Access-Control-Allow-Origin` on every response, errors included, or the app only sees a network
failure. The app sends no cookies, so `Access-Control-Allow-Credentials` is not needed.

## 3. Auth and the session endpoint

Every chat request costs you model tokens, so do not leave the chat open to anyone.

**Request:** `POST`, no body, no custom headers.

**Response:** 200 with JSON:

```json
{ "token": "any-non-empty-string", "expiresInSeconds": 900 }
```

`expiresInSeconds` must be a positive number. Send `Cache-Control: no-store`. The app keeps the token
in memory and asks for a new one 60 seconds before it expires. Any non-2xx status means "no token".

The token is opaque to the app, which sends it as `Authorization: Bearer <token>` to the other four
endpoints. When one answers **401**, the app fetches a new token and retries once.

The reference server signs `{ "sub": "<random uuid>", "exp": <unix seconds> }` with HMAC-SHA256, valid
15 minutes. That limits casual abuse but **is not a login**: a script can send an allowed `Origin` and
get a token too. Keep rate limits and a spend limit with your model provider. If your app has
signed-in users, issue tokens for them instead by passing your own
`getSessionToken: ({ refresh }) => Promise<string>`.

## 4. The chat request

`POST` with `Authorization: Bearer <token>` and a JSON body in the
[AG-UI](https://docs.ag-ui.com) `RunAgentInput` shape:

```json
{
  "threadId": "assistant-1760000000000",
  "runId": "run-1760000000001-abc123",
  "messages": [{ "id": "msg-1", "role": "user", "content": "Add the medium one" }],
  "tools": [{ "name": "add_to_cart", "description": "…", "parameters": { "type": "object" } }],
  "state": {},
  "context": [],
  "forwardedProps": {
    "store": "your-store.myshopify.com",
    "clientTools": ["add_to_cart", "checkout"]
  }
}
```

- `messages` is the **whole conversation** each time; you do not need to store anything. Roles are
  `user` (`content` is a string or an array of parts), `assistant` (`content` and/or
  `toolCalls: [{ id, type: "function", function: { name, arguments } }]`, `arguments` being a JSON
  string) and `tool` (`{ id, toolCallId, content }`, `content` usually a JSON string). Messages may
  carry a `metadata` object, which you can ignore. This is close to the OpenAI chat format.
- `forwardedProps` is whatever the app gave `createAssistant` (for example `store`) plus
  `clientTools`, the tools this app can run. Offer the model `checkout` only if it is listed.
- A follow-up after a client tool may also carry `parentRunId` and `resume` (section 6).

Treat all of it as untrusted: drop `system` and `developer` messages, and write your own system prompt.

## 5. The chat response

Status 200, `Content-Type: text/event-stream`. Each event is one line `data: <JSON>` followed by a
blank line. Events, in order:

| `type` | Fields | When |
| --- | --- | --- |
| `RUN_STARTED` | `threadId`, `runId` (echo the request's) | first |
| `TEXT_MESSAGE_START` | `messageId`, `role: "assistant"` | a piece of text begins |
| `TEXT_MESSAGE_CONTENT` | `messageId`, `delta` | repeated: the next characters (Markdown) |
| `TEXT_MESSAGE_END` | `messageId` | the text ends |
| `TOOL_CALL_START` | `toolCallId`, `toolCallName` | the model calls a tool |
| `TOOL_CALL_ARGS` | `toolCallId`, `delta` | the arguments, a JSON string, in one or more pieces |
| `TOOL_CALL_END` | `toolCallId` | the arguments are complete |
| `TOOL_CALL_RESULT` | `messageId`, `toolCallId`, `content` (JSON string) | **server tools only**: the result you computed |
| `RUN_FINISHED` | `threadId`, `runId` | last |
| `RUN_ERROR` | `message` | instead of `RUN_FINISHED`; `message` is shown to the shopper |

A reply with one server tool call:

```
data: {"type":"RUN_STARTED","threadId":"t","runId":"r1"}

data: {"type":"TOOL_CALL_START","toolCallId":"c1","toolCallName":"search_products"}

data: {"type":"TOOL_CALL_ARGS","toolCallId":"c1","delta":"{\"query\":\"harness\"}"}

data: {"type":"TOOL_CALL_END","toolCallId":"c1"}

data: {"type":"TOOL_CALL_RESULT","messageId":"m1","toolCallId":"c1","content":"{\"products\":[]}"}

data: {"type":"TEXT_MESSAGE_START","messageId":"m2","role":"assistant"}

data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"m2","delta":"I couldn't find one."}

data: {"type":"TEXT_MESSAGE_END","messageId":"m2"}

data: {"type":"RUN_FINISHED","threadId":"t","runId":"r1"}

```

You run server tools yourself, inside this one response: call the model, run the tool, give the model
the result, and repeat until it answers in text. Cap the number of rounds (the reference server uses 8).

## 6. Client tools and the tool loop

Two tools run **on the phone**, because the cart and checkout live there. You declare them to the model
but never execute them.

| Tool | Input | Output (sent back by the app) |
| --- | --- | --- |
| `add_to_cart` | `{ variantId: number, quantity?: integer ≥ 1 (default 1), title: string, price: string, image?: string \| null }` | `{ added: boolean, cartItemCount: number }` |
| `checkout` | `{}` | `{ opened: boolean, reason?: "empty_cart" \| "already_open" \| "busy" \| "failed" }` |

Descriptions to give the model:

- `add_to_cart`: "Add a specific variant to the shopper's cart. Only use a variant id returned by
  get_product_details, and only when the shopper asks to add or buy something."
- `checkout`: "Open Shopify's secure checkout for everything in the shopper's cart. Only call it when
  the shopper asks to check out or pay. opened: true means the checkout screen is showing, NOT that an
  order was placed; the shopper still has to pay. reason explains opened: false."

`variantId` is the numeric Shopify id, not a `gid://` string.

### Writing the loop yourself

1. The model calls a client tool. Send `TOOL_CALL_START`, `TOOL_CALL_ARGS`, `TOOL_CALL_END`, **no**
   `TOOL_CALL_RESULT`, then `RUN_FINISHED`, and end the response. Do not add an `outcome` field to
   `RUN_FINISHED`.
2. The app runs the tool and sends a **new chat request** with the same `threadId`, a new `runId`, and
   the conversation ending in the result:
   `{ "role": "tool", "id": "tool-c1", "toolCallId": "c1", "content": "{\"added\":true,\"cartItemCount\":1}" }`
3. Give those messages to the model and stream its answer as usual.

### With TanStack AI on the server

TanStack AI ends the first run with an *interrupt* (`RUN_FINISHED` with
`outcome: { type: "interrupt", … }`), and the follow-up request carries `parentRunId` and
`resume: [{ interruptId, status: "resolved", payload }]`. You **must** pass `runId`, `parentRunId` and
`resume` into `chat()`. Without them the loop stalls after the client tool, with no error.

```ts
import { chat, chatParamsFromRequestBody, maxIterations, toServerSentEventsResponse } from '@tanstack/ai';
import { addToCartDef, checkoutDef } from 'capacitor-shopify-assistant';

export async function handle(request: Request) {
  // Check the origin, the bearer token and your rate limits first.
  const params = await chatParamsFromRequestBody(await request.json());
  const stream = chat({
    adapter: yourModelAdapter,
    messages: params.messages,
    threadId: params.threadId,
    runId: params.runId,
    parentRunId: params.parentRunId,
    ...(params.resume ? { resume: params.resume } : {}),
    agentLoopStrategy: maxIterations(8),
    // Definitions without an implementation are run by the app. Add your server tools too.
    tools: [addToCartDef, checkoutDef, ...yourServerTools],
  });
  return toServerSentEventsResponse(stream);
}
```

### With the Vercel AI SDK on the server

The AI SDK's own stream format is not AG-UI, so translate its stream into the events in section 5. A
tool declared without `execute` is a client tool: the SDK stops there, which gives you step 1 above.

```ts
const result = streamText({
  model: yourModel,
  instructions: yourSystemPrompt,
  messages: toModelMessages(body.messages), // AG-UI messages to AI SDK messages
  tools: {
    add_to_cart: tool({ description, inputSchema }), // no execute: the app runs it
    search_products: tool({ description, inputSchema, execute }),
  },
  maxOutputTokens: 2000,
  stopWhen: isStepCount(8),
});
// Write result.stream out as AG-UI events.
```

Every tool call in the history needs a result before you send it to the model, so add a placeholder for
one the app never answered. Working versions of both translations:
[`agui.ts`](https://github.com/aaronksaunders/shopify-ai-assistant-demo/blob/main/examples/express/src/agui.ts) and
[`messages.ts`](https://github.com/aaronksaunders/shopify-ai-assistant-demo/blob/main/examples/express/src/messages.ts).

## 7. Server tools

All optional: the app draws a card for each one it recognizes by **name** and **output shape**, and
ignores output that does not match. Without any, you have a text chat that can still add to the cart if
the model knows variant ids, so in practice implement at least `search_products` and
`get_product_details`. Prices are decimal strings without a currency (`"49.0"`). Ids are numbers.

| Tool | Input | Output | The app shows |
| --- | --- | --- | --- |
| `search_products` | `{ query: string, limit?: 1–10 }` | `{ products: ProductSummary[] }` | product cards |
| `get_product_details` | `{ productId, handle, selected?: SelectedOption[] (≤3) }` | `ProductDetails` | an option picker (needs `/api/options-card`) |
| `show_variant` | `{ productId, handle, selected: SelectedOption[] (1–3) }` | `ProductSummary & { variantId: number, variantTitle: string }` | one card |
| `show_options` | `{ handle: string, option?: string }` | `OptionsCard` | the option picker |
| `list_categories` | `{}` | `{ categories: { name, handle, productCount: number \| null }[] }` | a status line |
| `browse_category` | `{ handle: string, limit?: 1–12 }` | `{ name, handle, products: ProductSummary[] }` | heading and cards |
| `compare_products` | `{ products: { productId, handle }[] (2–4), recommended?: handle, bestFor?: { [handle]: string } }` | `Comparison` | a table |
| `suggest_bundle` | `{ handle: string, variantId?: number }` | `{ main: BundleLine \| null, items: BundleLine[], source: "recommendations" \| "category" \| "none" }` | "complete the order" |
| `ask_business` | `{ query: string }` (policies, FAQs) | `{ answer: string, links: { title, url }[] }` | a status line |

```ts
type SelectedOption = { name: string; value: string }; // { name: "Color", value: "Oxford" }

type ProductSummary = {
  productId: number; // positive integer
  title: string; handle: string; price: string; compareAtPrice: string | null;
  available: boolean; image: string | null; url: string; productType: string; tags: string[]; snippet: string;
};

type ProductDetails = {
  productId: number; title: string; handle: string; url: string; description: string;
  options: { name: string; values: string[] }[];
  variants: { id: number; title: string; price: string; available: boolean }[];
  variantsComplete: boolean; // false when `variants` is only part of them
  note: string | null;       // tells the model how to list the rest
  image: string | null;
};

type OptionsCard = {
  productId: number; title: string; handle: string; url: string; productType: string; image: string | null;
  options: { name: string; values: { value: string; swatch: string | null }[] }[];
  variants: {
    id: number; options: string[]; // one value per option, same order
    price: string; compareAtPrice: string | null; available: boolean; image: string | null;
    lowStock: number | null;
  }[];
  selected: string[]; // preselected value of each option
  siblings: {
    label: string;
    items: { productId: number; handle: string; label: string; image: string | null; available: boolean }[];
  } | null;
};

type Comparison = {
  products: {
    productId: number; handle: string; title: string; url: string; image: string | null;
    price: string; priceVaries: boolean; compareAtPrice: string | null; available: boolean;
  }[];
  rows: { key: string; label: string; cells: { values: string[]; tone?: 'good' | 'warn' | 'bad' }[] }[]; // cells[i] is for products[i]
  recommended: string | null;
  bestFor: Record<string, string>;
};

type BundleLine = {
  productId: number; title: string; handle: string; variantId: number; variantTitle: string;
  price: string; compareAtPrice: string | null; available: boolean; image: string | null; url: string;
};
```

The package exports zod schemas for the outputs the app draws (`searchProductsOutput`, `optionsCard`,
`comparisonOutput` and so on), and `contracts/client-tools.json` in its source holds the client tools as
JSON Schema.

Build prices, ids and images from the store's data in code, never from the model's text.

## 8. Store, starter and options card

`POST`, JSON in and out, same bearer token, on the chat endpoint's origin at these exact paths. Answer
200 with the value, or 200 with `{ "error": "message" }`.

| Path | Request | Response | Without it |
| --- | --- | --- | --- |
| `/api/store` | `{ "store": "…" }` | `{ "config": StoreBranding }` | no store name, logo, color, greeting or suggested questions from the server; the app shows its `fallback` prop |
| `/api/starter` | `{ "store": "…" }` | `{ "starter": Starter }` | no welcome shelf of products, catalog counts or catalog-based suggestions before the first message |
| `/api/options-card` | `{ "store": "…", "handle": "…" }` | `{ "card": OptionsCard }` | no option picker from a product card or from `get_product_details`, so shoppers cannot choose a size or color on a card and add it (asking in chat still works, and `show_options` carries its own card) |

```ts
type StoreBranding = {
  domain: string; name: string; assistantName: string; greeting: string;
  logoUrl?: string; logoIsIcon: boolean; // true: a square icon, show the name beside it
  brandColor: string | null; brandText: string; // text color readable on brandColor
  currency: string; // ISO 4217
  suggestions: string[]; autoSuggestions: boolean; // true: the starter's suggestions may replace them
};

type Starter = {
  label: string; // "Best sellers"
  products: ProductSummary[];
  productCount: number; productCountCapped: boolean; categoryCount: number;
  suggestions: string[];
};
```

All fields are required except `logoUrl`.

## 9. Errors

The chat client **discards the body of a non-2xx response**. To show the shopper a message, answer 200
with a stream containing `RUN_ERROR`:

```
data: {"type":"RUN_ERROR","message":"You've reached today's chat limit. Please try again tomorrow."}

```

What the reference server does:

| Situation | Chat | Session | Store, starter, options card |
| --- | --- | --- | --- |
| Origin not allowed | 403, text | 403, text | 403, text |
| Missing or expired token | **401**, text, `WWW-Authenticate: Bearer` | n/a | **401** |
| Rate limit | 200, `RUN_ERROR`, `Retry-After` | 429, text | 429, text |
| Daily cap | 200, `RUN_ERROR` | 503 only when the chat is turned off | n/a |
| Server not configured | 503, text | 503, text | 503, text |
| Bad input, unknown store, too long | 200, `RUN_ERROR` | n/a | 200, `{ "error" }` |

Never put file paths, IP addresses or keys in a message.

## 10. Limits

None are part of the protocol. These are the reference server's defaults, a sensible starting point.

| Limit | Value |
| --- | --- |
| Chat request body | 200 KB |
| Messages in a request | 40 |
| One shopper message | 4,000 characters |
| One other message, or `resume` | 100,000 characters |
| History sent to the model | 60,000 characters, oldest turns dropped |
| Output per model call | 2,000 tokens |
| Model calls per chat request | 8 |
| Store, starter, options-card body | 2 KB |
| Token lifetime | 15 minutes |
| Session requests | 10 a minute per IP |
| Chat requests | 20 a minute per IP and per session; 50 a day each; 1,000 a day in total |
| Other endpoints | 60 a minute per IP and per session |

Also decide **which stores** your server serves: `forwardedProps.store` comes from the caller. If you
fetch from it, allow only your own store, or guard against requests to private addresses.

## 11. Checklist

- [ ] CORS allows `capacitor://localhost` and `https://localhost`, on preflights and on errors.
- [ ] Session endpoint returns `token` and `expiresInSeconds`.
- [ ] Chat answers 401 to a bad token and otherwise streams `RUN_STARTED` … `RUN_FINISHED`.
- [ ] "Add it to my cart" adds the item **and the assistant then replies**. If it stops after the tool, see section 6.
- [ ] `checkout` is offered only when `forwardedProps.clientTools` lists it.
- [ ] Errors reach the shopper as `RUN_ERROR`.
- [ ] Rate limits and a model spend limit are in place.
