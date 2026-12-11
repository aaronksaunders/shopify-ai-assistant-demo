// The app's AG-UI messages as AI SDK messages. The caller is untrusted, so they are parsed with zod,
// and anything dropped or replaced is logged.
import type { ModelMessage, ToolCallPart, ToolResultPart } from 'ai'
import { z } from 'zod'
import type { ChatParams } from '../../../app/src/server/chat-handler'

/** A string, or a list of text parts. */
const text = z
  .union([z.string(), z.array(z.object({ text: z.string().optional(), content: z.string().optional() }))])
  .nullish()
  .transform((content) => {
    if (typeof content === 'string') return content
    return (content ?? []).map((part) => part.text ?? part.content ?? '').join('')
  })

/** A tool call in an assistant message. */
const toolCall = z.object({ id: z.string(), function: z.object({ name: z.string(), arguments: z.string() }) })
/** The messages the model is given. */
const message = z.discriminatedUnion('role', [
  z.object({ role: z.literal('user'), content: text }),
  z.object({ role: z.literal('assistant'), content: text, toolCalls: z.array(toolCall).optional() }),
  z.object({ role: z.literal('tool'), content: text, toolCallId: z.string() }),
])
/** Roles the app may send that the model is not given. */
const skipped = z.object({ role: z.enum(['reasoning', 'activity']) })

/** A tool call's arguments: a JSON object. */
const toolArguments = z.record(z.string(), z.unknown())

/** What the app may answer for each client tool: its result, or the error it ran into. */
const appError = z.object({ error: z.string() })
const clientResults: Record<string, z.ZodType | undefined> = {
  add_to_cart: z.union([z.object({ added: z.boolean(), cartItemCount: z.number() }), appError]),
  checkout: z.union([z.object({ opened: z.boolean(), reason: z.string().optional() }), appError]),
}

/** Where problems are reported. */
type Log = Pick<Console, 'warn'>

/** The parsed value, or undefined if `json` is not valid JSON. The caller reports that. */
function parseJson(json: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(json) }
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
}

/** A tool call's arguments from the history. Invalid ones are logged and replaced with `{}`. */
function parseArguments(toolName: string, json: string, log: Log): Record<string, unknown> {
  const parsed = toolArguments.safeParse(parseJson(json || '{}')?.value)
  if (parsed.success) return parsed.data
  log.warn(`[chat] The arguments of a ${toolName} call in the history are not a JSON object; sending none.`)
  return {}
}

/** A tool result as the model gets it. A client tool's result must have the shape the guide gives. */
function checkResult(toolName: string, content: string, log: Log): string {
  const expected = clientResults[toolName]
  if (!expected || expected.safeParse(parseJson(content)?.value).success) return content
  log.warn(`[chat] The app sent an invalid result for ${toolName}.`)
  return '{"error":"The app sent an invalid result for this call."}'
}

/**
 * Converts the history, which has already been through `prepareMessages`. Every tool call is
 * followed by its result, as the model requires: a call that never got one (the shopper typed
 * before the app answered) gets a placeholder, and a result without a call is dropped.
 * @throws ZodError if a message is not in the shape the guide gives.
 */
export function toModelMessages(messages: ChatParams['messages'], log: Log): ModelMessage[] {
  const history = messages.flatMap((m) => (skipped.safeParse(m).success ? [] : [message.parse(m)]))

  const results = new Map<string, string>()
  for (const m of history) {
    if (m.role === 'tool' && !results.has(m.toolCallId)) results.set(m.toolCallId, m.content)
  }

  const out: ModelMessage[] = []
  const called = new Set<string>()
  for (const m of history) {
    if (m.role === 'user') out.push({ role: 'user', content: m.content })
    if (m.role !== 'assistant') continue

    const calls: ToolCallPart[] = (m.toolCalls ?? []).map((call) => ({
      type: 'tool-call',
      toolCallId: call.id,
      toolName: call.function.name,
      input: parseArguments(call.function.name, call.function.arguments, log),
    }))
    if (!m.content && calls.length === 0) continue
    out.push({ role: 'assistant', content: [...(m.content ? [{ type: 'text' as const, text: m.content }] : []), ...calls] })
    if (calls.length === 0) continue
    out.push({
      role: 'tool',
      content: calls.map(({ toolCallId, toolName }): ToolResultPart => {
        called.add(toolCallId)
        const content = results.get(toolCallId)
        if (content === undefined) log.warn(`[chat] There is no result for a ${toolName} call; sending a placeholder.`)
        const value =
          content === undefined ? '{"error":"No result was received for this call."}' : checkResult(toolName, content, log)
        return { type: 'tool-result', toolCallId, toolName, output: { type: 'text', value } }
      }),
    })
  }
  for (const id of results.keys()) {
    if (!called.has(id)) log.warn(`[chat] Dropped a tool result with no matching call: ${id.slice(0, 80)}`)
  }
  return out
}
