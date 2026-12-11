import 'dotenv/config'
import { createFileRoute } from '@tanstack/react-router'
import { getRequestIP } from '@tanstack/react-start/server'
import { getAuth } from '../../server/auth'
import { clientIpFrom } from '../../server/client-ip'
import { createUiHandler, uiLoaders } from '../../server/ui-endpoints'

function handle({ request }: { request: Request }) {
  // Whether a forwarded address is believed is decided by clientIpFrom (TRUST_PROXY).
  const clientIp = clientIpFrom({ socketAddress: getRequestIP(), headers: request.headers, env: process.env })
  return createUiHandler({ guard: getAuth().uiGuard, ...uiLoaders }).optionsCard(request, { clientIp })
}

/** `POST /api/options-card`: the variant picker card for one product (see ui-endpoints.ts). `OPTIONS` answers the CORS preflight. */
export const Route = createFileRoute('/api/options-card')({
  server: { handlers: { POST: handle, OPTIONS: handle } },
})
