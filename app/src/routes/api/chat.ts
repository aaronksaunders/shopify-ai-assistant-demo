import 'dotenv/config'
import { createFileRoute } from '@tanstack/react-router'
import { getRequestIP } from '@tanstack/react-start/server'
import { chat, maxIterations, toServerSentEventsResponse } from '@tanstack/ai'
import { getAuth } from '../../server/auth'
import { createChatHandler, type ChatHandlerDeps } from '../../server/chat-handler'
import { historyCharBudget } from '../../server/chat-history'
import { clientIpFrom } from '../../server/client-ip'
import { checkProviderReady, getAdapter, getModelOptions } from '../../server/model'
import { allowedStore } from '../../server/store-allowlist'
import { getStoreConfig } from '../../server/store'
import { systemPrompt } from '../../server/prompt'
import { buildServerTools } from '../../server/server-tools'
import { selectSources } from '../../server/sources'
import { chatDebug } from '../../server/logger'
import { parseClientTools } from '../../shared/tools'

/** Binds the tools to the store and streams the model's reply as server-sent events. */
const startChat: ChatHandlerDeps['startChat'] = ({ params, config, signal }) => {
  // Server tools, bound to this request's store, plus the client tools this caller says it has.
  const clientTools = parseClientTools(params.forwardedProps?.clientTools)
  const tools = buildServerTools(selectSources(config), config.domain, clientTools)

  // Stop the model and its tools when the visitor goes away.
  const abortController = new AbortController()
  if (signal.aborted) abortController.abort()
  else signal.addEventListener('abort', () => abortController.abort(), { once: true })
  const stream = chat({
    adapter: getAdapter(),
    // Caps what each model call may write.
    modelOptions: getModelOptions(),
    messages: params.messages,
    threadId: params.threadId,
    // A client tool's result arrives as the resumption of the run that asked for it.
    runId: params.runId,
    parentRunId: params.parentRunId,
    ...(params.resume ? { resume: params.resume } : {}),
    abortController,
    debug: chatDebug,
    agentLoopStrategy: maxIterations(8),
    tools,
    systemPrompts: [systemPrompt(config, { checkout: clientTools.has('checkout') })],
  })
  return toServerSentEventsResponse(stream, { abortController })
}

/** Runs one request through the gate and the handler (see chat-handler.ts). */
function handle({ request }: { request: Request }) {
  const handler = createChatHandler({
    guard: getAuth().guard,
    checkProviderReady,
    loadStore: async (store) => getStoreConfig(allowedStore(store)),
    startChat,
    maxHistoryChars: historyCharBudget(process.env),
  })
  // Whether a forwarded address is believed is decided by clientIpFrom (TRUST_PROXY).
  const clientIp = clientIpFrom({ socketAddress: getRequestIP(), headers: request.headers, env: process.env })
  return handler(request, { clientIp })
}

/**
 * `POST /api/chat`: needs a session token from `/api/session`, validates the store, and streams
 * the model's reply. `OPTIONS` answers the CORS preflight.
 */
export const Route = createFileRoute('/api/chat')({
  server: { handlers: { POST: handle, OPTIONS: handle } },
})
