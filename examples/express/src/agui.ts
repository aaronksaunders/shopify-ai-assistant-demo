// The AI SDK's stream as the AG-UI events the app expects (BUILD-YOUR-OWN-SERVER.md, section 5).
import { randomUUID } from 'node:crypto'
import type { TextStreamPart, ToolSet } from 'ai'

const MODEL_FAILED = 'The assistant could not answer. Please try again.'
const CUT_OFF = 'The reply was too long and was cut off. Please try asking for less at once.'

/** One AG-UI event. */
type Event = { type: string; [field: string]: unknown }
/** Where problems are reported. */
type Log = Pick<Console, 'warn' | 'error'>

/**
 * One run as AG-UI events, from RUN_STARTED to RUN_FINISHED or RUN_ERROR. Failures are logged with
 * their details; the shopper gets a general message.
 */
async function* toEvents(
  parts: AsyncIterable<TextStreamPart<ToolSet>>,
  ids: { threadId: string; runId: string },
  { log, maxSteps }: { log: Log; maxSteps: number },
): AsyncGenerator<Event> {
  const failed = (error: unknown) => log.error('[chat] failed:', error)
  let steps = 0
  yield { type: 'RUN_STARTED', ...ids }
  let messageId = ''
  /** Tool calls whose arguments are still arriving. */
  const open = new Set<string>()
  try {
    for await (const part of parts) {
      switch (part.type) {
        case 'text-start':
          // The provider's ids repeat between model calls; the app needs unique ones.
          messageId = randomUUID()
          yield { type: 'TEXT_MESSAGE_START', messageId, role: 'assistant' }
          break
        case 'text-delta':
          if (part.text) yield { type: 'TEXT_MESSAGE_CONTENT', messageId, delta: part.text }
          break
        case 'text-end':
          yield { type: 'TEXT_MESSAGE_END', messageId }
          break
        case 'tool-input-start':
          open.add(part.id)
          yield { type: 'TOOL_CALL_START', toolCallId: part.id, toolCallName: part.toolName }
          break
        case 'tool-input-delta':
          yield { type: 'TOOL_CALL_ARGS', toolCallId: part.id, delta: part.delta }
          break
        case 'tool-input-end':
          open.delete(part.id)
          yield { type: 'TOOL_CALL_END', toolCallId: part.id }
          break
        // Client tools never get here: they have no result on the server.
        case 'tool-result':
          yield result(part.toolCallId, part.output)
          break
        case 'tool-error':
          failed(part.error)
          yield result(part.toolCallId, { error: 'The tool failed.' })
          break
        case 'error':
          failed(part.error)
          yield { type: 'RUN_ERROR', message: MODEL_FAILED }
          return
        case 'abort':
          log.warn('[chat] The run was aborted before it finished.')
          return
        case 'finish-step':
          steps++
          break
        case 'finish':
          if (part.finishReason === 'length') log.warn('[chat] The reply hit the output token limit (MAX_OUTPUT_TOKENS).')
          if (part.finishReason === 'tool-calls' && steps >= maxSteps) {
            log.warn(`[chat] The run stopped at the model call limit (${maxSteps}).`)
          }
          break
      }
    }
  } catch (error) {
    failed(error)
    yield { type: 'RUN_ERROR', message: MODEL_FAILED }
    return
  }
  // Half a tool call must not look like a finished run: the app would try to run it.
  yield open.size > 0 ? { type: 'RUN_ERROR', message: CUT_OFF } : { type: 'RUN_FINISHED', ...ids }
}

/** The event carrying a server tool's result. */
const result = (toolCallId: string, output: unknown): Event => ({
  type: 'TOOL_CALL_RESULT',
  messageId: randomUUID(),
  toolCallId,
  content: JSON.stringify(output),
})

/**
 * A server-sent-events response for one run.
 * Takes the AI SDK's stream, the run's ids, and where to log and the model call limit.
 */
export function eventStreamResponse(...args: Parameters<typeof toEvents>): Response {
  const events = toEvents(...args)
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await events.next()
      if (done) controller.close()
      else controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`))
    },
    async cancel() {
      await events.return(undefined)
    },
  })
  return new Response(body, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } })
}
