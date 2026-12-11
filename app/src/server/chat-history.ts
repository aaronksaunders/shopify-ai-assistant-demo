// Server-only: what of the client's message history is passed to the model. The history is
// whatever the caller sent, so nothing in it is trusted:
//   - `system` and `developer` messages are removed: the only instructions are the server's.
//   - A shopper message keeps its text only (a linked image or PDF costs tokens that the body cap
//     never sees) and is at most MAX_USER_CHARS long. The newest one is refused if longer; an
//     earlier one is cut, so a refused message doesn't end the chat.
//   - Every other message is at most MAX_MESSAGE_CHARS long.
//   - Together they fit a budget (CHAT_MAX_HISTORY_CHARS), since the model reads all of it again on
//     every tool iteration. The oldest turns are dropped whole (a turn is a shopper message and
//     everything up to the next), so a tool call stays with its result. The history is refused only
//     if the newest turn alone is over.
import type { ChatParams } from './chat-handler'

/** Longest message a shopper may send, in characters. */
export const MAX_USER_CHARS = 4000
/** Longest assistant or tool message, in characters of JSON. A product with many variants is large. */
export const MAX_MESSAGE_CHARS = 100_000
/** Default budget for the whole history, in characters of JSON. Room for several large tool results. */
export const DEFAULT_HISTORY_CHARS = 60_000

/** CHAT_MAX_HISTORY_CHARS, or the default if unset. @throws if it isn't a positive integer. */
export function historyCharBudget(env: Readonly<Record<string, string | undefined>>): number {
  const value = env.CHAT_MAX_HISTORY_CHARS?.trim()
  if (!value) return DEFAULT_HISTORY_CHARS
  const chars = Number(value)
  if (!Number.isInteger(chars) || chars <= 0) throw new Error('CHAT_MAX_HISTORY_CHARS must be a positive integer')
  return chars
}

export const CONVERSATION_TOO_LONG = 'This conversation is too long. Please start a new chat.'
const MESSAGE_TOO_LONG = `That message is too long. Please keep it under ${MAX_USER_CHARS.toLocaleString('en-US')} characters.`
const NOTHING_TO_ANSWER = 'There is no message to answer.'
const TEXT_ONLY = 'Please send your message as text.'

type Message = ChatParams['messages'][number]
// The wire messages are a union of shapes; only these fields are looked at.
type Loose = { role: string; content?: unknown; metadata?: { tanstack?: Record<string, unknown> } }
type TextPart = { type: 'text'; text?: string; content?: string }

const roleOf = (message: Message) => (message as Loose).role

/**
 * The messages to give the model (see the top of this file), at most `maxChars` of them.
 * @throws Error with a message for the shopper if the history can't be used.
 */
export function prepareMessages(messages: ChatParams['messages'], maxChars = DEFAULT_HISTORY_CHARS): ChatParams['messages'] {
  const kept = messages.filter((m) => roleOf(m) !== 'system' && roleOf(m) !== 'developer').map(withoutAttachments)
  const newest = kept.findLastIndex((m) => roleOf(m) === 'user')
  if (newest < 0) throw new Error(NOTHING_TO_ANSWER)

  let cut = false
  const out = kept.map((message, i) => {
    if (roleOf(message) !== 'user') {
      if (JSON.stringify(message).length > MAX_MESSAGE_CHARS) throw new Error(CONVERSATION_TOO_LONG)
      return message
    }
    const text = textOf(message)
    if (text.length <= MAX_USER_CHARS) return message
    if (i === newest) throw new Error(MESSAGE_TOO_LONG)
    cut = true
    return { ...message, content: text.slice(0, MAX_USER_CHARS) } as Message
  })
  const start = firstTurnThatFits(out, maxChars)
  return cut || start > 0 ? withoutReasoning(out.slice(start)) : out
}

/**
 * Where to start the history so that it is at most `maxChars`: 0, or the shopper message that
 * begins the oldest turn that still fits.
 * @throws Error if the newest turn alone is over.
 */
function firstTurnThatFits(messages: ChatParams['messages'], maxChars: number): number {
  let remaining = messages.reduce((total, m) => total + JSON.stringify(m).length, 0)
  if (remaining <= maxChars) return 0
  for (let i = 0; i < messages.length; i++) {
    if (roleOf(messages[i]) === 'user' && remaining <= maxChars) return i
    remaining -= JSON.stringify(messages[i]).length
  }
  throw new Error(CONVERSATION_TOO_LONG)
}

/** A shopper message's text. */
function textOf(message: Message): string {
  const { content } = message as Loose
  if (typeof content === 'string') return content
  return (content as TextPart[]).map((part) => part.text ?? part.content ?? '').join('')
}

/** The message without anything that is not text. */
function withoutAttachments(message: Message): Message {
  const { role, content, metadata } = message as Loose
  // The chat library lets this metadata field replace a tool result's content, attachments included.
  if (role === 'tool' && metadata?.tanstack?.toolResult !== undefined) {
    const { toolResult: _dropped, ...tanstack } = metadata.tanstack
    return { ...message, metadata: { ...metadata, tanstack } } as Message
  }
  if (role !== 'user' || !Array.isArray(content)) return message
  const text = content.filter((part: { type?: unknown } | null) => part?.type === 'text')
  if (text.length === 0) throw new Error(TEXT_ONLY)
  return { ...message, content: text } as Message
}

/**
 * Drops the model's earlier reasoning. Each reasoning block is signed against the conversation
 * before it, so once that has been changed the provider may reject the request.
 */
function withoutReasoning(messages: ChatParams['messages']): ChatParams['messages'] {
  return messages
    .filter((m) => roleOf(m) !== 'reasoning')
    .map((m) => {
      if (roleOf(m) !== 'assistant') return m
      const { thinking: _thinking, blockOrder: _order, ...rest } = m as Message & { thinking?: unknown; blockOrder?: unknown }
      return rest as Message
    })
}
