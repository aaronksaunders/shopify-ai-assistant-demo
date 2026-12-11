// The Express app. Auth, CORS, rate limits, request limits and store access are app/'s own code;
// what is new here is the model call (AI SDK) and its translation to AG-UI events.
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { createAnthropic } from '@ai-sdk/anthropic'
import { isStepCount, streamText, type LanguageModel } from 'ai'
import express, {
  type ErrorRequestHandler,
  type Request as ExpressRequest,
  type Response as ExpressResponse,
} from 'express'
import { createAuth, type Env } from '../../../app/src/server/auth'
import { createChatHandler, type ChatHandlerDeps } from '../../../app/src/server/chat-handler'
import { historyCharBudget } from '../../../app/src/server/chat-history'
import { clientIpFrom } from '../../../app/src/server/client-ip'
import { selectSources, type StoreSources } from '../../../app/src/server/sources'
import { getStoreConfig, type StoreConfig } from '../../../app/src/server/store'
import { allowedStore } from '../../../app/src/server/store-allowlist'
import { parseClientTools } from '../../../app/src/shared/tools'
import { eventStreamResponse } from './agui'
import { readConfig } from './config'
import { toModelMessages } from './messages'
import { systemPrompt } from './prompt'
import { buildTools } from './tools'

/** Most model calls in one chat request. */
const MAX_STEPS = 8

/** What `createApp` is built from. Only `env` is required; the rest can be replaced, as the tests do. */
export interface AppDeps {
  /** Settings, normally process.env. */
  env: Env
  /** The model to use. Default: Anthropic, from ANTHROPIC_API_KEY and MODEL. */
  model?: LanguageModel
  /** The config of an allowed store. Default: read from the store itself. */
  loadStore?: (domain: string) => Promise<StoreConfig>
  /** Where a store's products come from. Default: app/'s sources. */
  sources?: (config: StoreConfig) => StoreSources
  /** Where problems are reported. Default: console. */
  log?: Pick<Console, 'warn' | 'error'>
}

/**
 * The server: `POST /api/session` and `POST /api/chat`, each with its CORS preflight.
 * @throws if a setting in `env` is invalid.
 */
export function createApp({ env, model, loadStore, sources, log = console }: AppDeps) {
  const auth = createAuth(env, { log })
  // Read once, so a bad value stops the server at startup.
  const settings = readConfig(env)
  const chosenModel =
    model ??
    (settings.anthropicApiKey ? createAnthropic({ apiKey: settings.anthropicApiKey })(settings.model) : undefined)

  const startChat: ChatHandlerDeps['startChat'] = ({ params, config, signal }) => {
    const ids = { threadId: params.threadId, runId: params.runId }
    const options = { log, maxSteps: MAX_STEPS }
    try {
      // checkProviderReady has already answered the shopper if there is no model.
      if (!chosenModel) throw new Error('No model is configured')
      const clientTools = parseClientTools(params.forwardedProps?.clientTools)
      const result = streamText({
        model: chosenModel,
        instructions: systemPrompt(config, { checkout: clientTools.has('checkout') }),
        messages: toModelMessages(params.messages, log),
        tools: buildTools((sources ?? ((c) => selectSources(c, { ...env })))(config), clientTools, log),
        maxOutputTokens: settings.maxOutputTokens,
        stopWhen: isStepCount(MAX_STEPS),
        abortSignal: signal,
        // Not silent: the error also arrives in the stream, where it is logged and sent as RUN_ERROR.
        onError: () => {},
      })
      return eventStreamResponse(result.stream, ids, options)
    } catch (error) {
      // Logged and sent as RUN_ERROR, like a failure during the run.
      return eventStreamResponse(failedRun(error), ids, options)
    }
  }

  const chat = createChatHandler({
    guard: auth.guard,
    checkProviderReady: async () =>
      chosenModel ? undefined : 'The server has no ANTHROPIC_API_KEY. Add it to .env and restart.',
    loadStore: async (store) => {
      const domain = allowedStore(store, env)
      return loadStore ? loadStore(domain) : getStoreConfig(domain, { env: { ...env } })
    },
    startChat,
    maxHistoryChars: historyCharBudget(env),
  })

  const app = express()
  app.disable('x-powered-by')
  // No body parser: the handlers read the body themselves, with a size cap.
  const route = (path: string, handle: (request: Request, context: { clientIp: string }) => Promise<Response>) => {
    const listener = async (req: ExpressRequest, res: ExpressResponse) => {
      const request = toWebRequest(req, res)
      const clientIp = clientIpFrom({ socketAddress: req.socket.remoteAddress, headers: request.headers, env })
      await send(await handle(request, { clientIp }), res, log)
    }
    app.options(path, listener)
    app.post(path, listener)
  }
  route('/api/session', auth.session)
  route('/api/chat', chat)
  const onUnexpected: ErrorRequestHandler = (error, req, res, next) => {
    log.error(`[server] ${req.method} ${req.path} failed:`, error)
    if (res.headersSent) return next(error)
    res.status(500).type('text/plain').send('Something went wrong on the server.')
  }
  app.use(onUnexpected)
  return app
}

/** A run that fails as soon as it is read. */
async function* failedRun(error: unknown): AsyncGenerator<never> {
  throw error
}

/** The Express request as a web Request, aborted if the caller goes away before the reply is sent. */
function toWebRequest(req: ExpressRequest, res: ExpressResponse): Request {
  const abort = new AbortController()
  res.once('close', () => {
    if (!res.writableFinished) abort.abort()
  })
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined && !name.startsWith(':')) headers.set(name, Array.isArray(value) ? value.join(', ') : value)
  }
  const hasBody = req.method === 'POST'
  // The host is a placeholder: nothing may trust the caller's Host header.
  return new Request(new URL(req.path, 'http://localhost'), {
    method: req.method,
    headers,
    signal: abort.signal,
    ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream, duplex: 'half' } : {}),
  } as RequestInit)
}

/** Writes a web Response to Express, streaming its body. */
async function send(response: Response, res: ExpressResponse, log: Pick<Console, 'warn' | 'error'>) {
  res.status(response.status)
  response.headers.forEach((value, name) => res.setHeader(name, value))
  if (!response.body) return void res.end()
  res.flushHeaders()
  try {
    await pipeline(Readable.fromWeb(response.body as NodeReadableStream), res)
  } catch (error) {
    // The caller going away is expected; anything else is a fault.
    if ((error as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE') log.warn('[server] The caller disconnected.')
    else log.error('[server] Sending the response failed:', error)
  }
}
