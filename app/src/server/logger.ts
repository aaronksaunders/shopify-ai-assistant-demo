// Server-only: the logger passed to chat() as `debug`.
import { ConsoleLogger, type DebugConfig } from '@tanstack/ai'

/** True for the error a run gets when the visitor stops it, reloads or closes the tab. */
function isAbort(meta: Record<string, unknown> | undefined): boolean {
  const err = meta?.error
  return err instanceof Error && err.name === 'AbortError'
}

const consoleLogger = new ConsoleLogger()

/**
 * TanStack AI's default (errors only), minus the expected AbortError logged as
 * "chatStream fatal" whenever a visitor stops a reply or reloads mid-answer.
 * Every other error is still printed.
 */
export const chatDebug: DebugConfig = {
  // Unspecified categories default to on in a DebugConfig, so list them all.
  errors: true,
  provider: false,
  output: false,
  middleware: false,
  tools: false,
  agentLoop: false,
  config: false,
  request: false,
  sandbox: false,
  logger: {
    debug: (message, meta) => consoleLogger.debug(message, meta),
    info: (message, meta) => consoleLogger.info(message, meta),
    warn: (message, meta) => consoleLogger.warn(message, meta),
    error: (message, meta) => {
      if (!isAbort(meta)) consoleLogger.error(message, meta)
    },
  },
}
