// Server-only: the body of `/api/chat` as a plain function, with the auth gate in front and
// everything that costs money or leaves the process injected, so tests can prove that a refused
// request never reaches it.
//
// Order: guard (preflight, origin, rate limits, token, daily limits; see chat-guard.ts) ->
// provider check -> body cap, JSON, message cap, history (chat-history.ts), store -> count the
// chat against the daily limits -> `startChat`.
import { chatParamsFromRequestBody, toServerSentEventsResponse, type StreamChunk } from '@tanstack/ai'
import type { ChatGuard, Rejection } from './chat-guard'
import { CONVERSATION_TOO_LONG, DEFAULT_HISTORY_CHARS, MAX_MESSAGE_CHARS, prepareMessages } from './chat-history'
import { BodyTooLargeError, readTextCapped } from './limits'
import type { StoreConfig } from './store'

/** Largest request body accepted, in bytes. A long demo chat is well under 100 KB. */
const MAX_BODY_BYTES = 200 * 1024
/** Most messages accepted in one conversation. */
const MAX_MESSAGES = 40
/** Longest message publicMessage returns, in characters. */
const MAX_PUBLIC_MESSAGE = 200

const TOO_LONG = 'This conversation is too long for the demo. Reload the page to start a new chat.'
const GENERIC_ERROR = 'Something went wrong on the server. Please try again.'
const NETWORK_ERROR = "The server couldn't reach the store. Please try again."

/** The parsed body of one chat request. */
export type ChatParams = Awaited<ReturnType<typeof chatParamsFromRequestBody>>

export interface ChatHandlerDeps {
  /** The gate (see auth.ts). Nothing else here runs unless it lets the request through. */
  guard: ChatGuard
  /** A shopper-facing message if the model provider isn't ready, else null or undefined. */
  checkProviderReady: () => Promise<string | null | undefined>
  /** The config for the store named in `forwardedProps.store`. May throw; see publicMessage. */
  loadStore: (store: string) => Promise<StoreConfig>
  /** Starts the model; the only place a model call can happen. `signal` aborts with the request. */
  startChat: (args: { params: ChatParams; config: StoreConfig; subject: string; clientIp: string; signal: AbortSignal }) => Response
  /** Budget for the history and resume payload together, in characters (see chat-history.ts). */
  maxHistoryChars?: number
}

export type ChatHandler = (request: Request, context: { clientIp: string }) => Promise<Response>

/**
 * A 200 server-sent-events response whose only event is a RUN_ERROR carrying `message`.
 * The chat client drops the body of non-2xx responses and shows only "HTTP error! status: ...",
 * so errors go inside the stream, where the UI shows the message itself.
 */
function errorResponse(message: string, headers?: Headers): Response {
  async function* fail(): AsyncGenerator<StreamChunk> {
    throw new Error(message)
  }
  return toServerSentEventsResponse(fail(), { headers })
}

/** The body as chat params. @throws with a message for the visitor if it is too big or invalid. */
async function readParams(request: Request, maxHistoryChars: number): Promise<ChatParams> {
  const declared = Number(request.headers.get('content-length') ?? 0)
  if (declared > MAX_BODY_BYTES) throw new BodyTooLargeError(MAX_BODY_BYTES)
  // Capped read as well: a chunked body has no content-length to check.
  const body: unknown = JSON.parse(await readTextCapped(request.body, MAX_BODY_BYTES))
  const params = await chatParamsFromRequestBody(body)
  if (params.messages.length > MAX_MESSAGES) throw new Error(TOO_LONG)
  // A client tool's result can also arrive here.
  const resumeChars = params.resume ? JSON.stringify(params.resume).length : 0
  if (resumeChars > MAX_MESSAGE_CHARS) throw new Error(CONVERSATION_TOO_LONG)
  return { ...params, messages: prepareMessages(params.messages, maxHistoryChars - resumeChars) }
}

/**
 * Builds the `/api/chat` handler (POST and OPTIONS). Failures after the gate (provider not ready,
 * body too large or not JSON, too many messages, bad store) are a 200 event stream with one
 * RUN_ERROR event, which is what the chat UI can show.
 */
export function createChatHandler(deps: ChatHandlerDeps): ChatHandler {
  const { guard, checkProviderReady, loadStore, startChat, maxHistoryChars = DEFAULT_HISTORY_CHARS } = deps
  return (request, { clientIp }) =>
    guard(request, { clientIp }, async (subject, countChat) => {
      const notReady = await checkProviderReady()
      if (notReady) return errorResponse(notReady)

      let params: ChatParams
      let config: StoreConfig
      try {
        params = await readParams(request, maxHistoryChars)
        const store = params.forwardedProps?.store
        if (typeof store !== 'string' || !store.trim()) throw new Error('Missing "store" in forwardedProps')
        // Bad domains and invalid store files both land here.
        config = await loadStore(store)
      } catch (err) {
        if (err instanceof BodyTooLargeError) return errorResponse(TOO_LONG)
        if (err instanceof SyntaxError) return errorResponse('The request body is not valid JSON.')
        // The visitor gets a trimmed message; the whole error stays in the server log.
        console.warn('[chat] request failed:', err)
        return errorResponse(publicMessage(err))
      }

      // Counted against the daily limits only now that the request is going to the model.
      return countChat() ?? startChat({ params, config, subject, clientIp, signal: request.signal })
    })
}

/**
 * How the guard's rejections go out. 401 and 403 keep their status, with the message as plain text
 * (the web client retries once on 401). 429 and 503 become a 200 event stream with one RUN_ERROR,
 * so the shopper sees the message, plus `Retry-After`. Both keep the rejection's CORS headers.
 */
export function renderChatRejection({ status, message, retryAfterSeconds, headers }: Rejection): Response {
  const out = new Headers(headers)
  if (retryAfterSeconds !== undefined) out.set('retry-after', String(retryAfterSeconds))
  if (status === 429 || status === 503) return errorResponse(message, out)
  out.set('content-type', 'text/plain; charset=utf-8')
  if (status === 401) out.set('www-authenticate', 'Bearer')
  return new Response(message, { status, headers: out })
}

/** An absolute file path (POSIX with at least two segments, Windows, or a file: URL). URLs don't match. */
const FILE_PATH = /(^|[\s("'`=:[])\/[^\s/:]+\/[^\s]|\b[A-Za-z]:\\|\bfile:\/\//
/** Node error codes, IPv4 addresses and the bare message of a failed fetch. */
const NETWORK_DETAIL = /fetch failed|\bE(CONN[A-Z]+|NOTFOUND|AI_AGAIN|TIMEDOUT|HOSTUNREACH|NETUNREACH)\b|\b\d{1,3}(\.\d{1,3}){3}\b/

/**
 * The part of an error that is safe to show any visitor: one short line without server file paths
 * or network internals (code-review finding 10). Messages that are already safe pass through.
 */
export function publicMessage(err: unknown): string {
  if (!(err instanceof Error)) return GENERIC_ERROR
  const message = err.message.replace(/\s+/g, ' ').trim()
  if (!message || FILE_PATH.test(message)) return GENERIC_ERROR
  if (NETWORK_DETAIL.test(message)) return NETWORK_ERROR
  return message.length > MAX_PUBLIC_MESSAGE ? `${message.slice(0, MAX_PUBLIC_MESSAGE - 3)}...` : message
}
