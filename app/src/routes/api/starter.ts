import 'dotenv/config'
import { createFileRoute } from '@tanstack/react-router'
import { getRequestIP } from '@tanstack/react-start/server'
import { getAuth } from '../../server/auth'
import { clientIpFrom } from '../../server/client-ip'
import { createUiHandler, uiLoaders } from '../../server/ui-endpoints'

function handle({ request }: { request: Request }) {
  // Whether a forwarded address is believed is decided by clientIpFrom (TRUST_PROXY).
  const clientIp = clientIpFrom({ socketAddress: getRequestIP(), headers: request.headers, env: process.env })
  return createUiHandler({ guard: getAuth().uiGuard, ...uiLoaders }).starter(request, { clientIp })
}

/** `POST /api/starter`: the welcome shelf and starter chips (see ui-endpoints.ts). `OPTIONS` answers the CORS preflight. */
export const Route = createFileRoute('/api/starter')({
  server: { handlers: { POST: handle, OPTIONS: handle } },
})
