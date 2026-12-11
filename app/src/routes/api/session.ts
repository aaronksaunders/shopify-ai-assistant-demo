import 'dotenv/config'
import { createFileRoute } from '@tanstack/react-router'
import { getRequestIP } from '@tanstack/react-start/server'
import { getAuth } from '../../server/auth'
import { clientIpFrom } from '../../server/client-ip'

function handle({ request }: { request: Request }) {
  // Whether a forwarded address is believed is decided by clientIpFrom (TRUST_PROXY).
  const clientIp = clientIpFrom({ socketAddress: getRequestIP(), headers: request.headers, env: process.env })
  return getAuth().session(request, { clientIp })
}

/** `POST /api/session`: a short-lived token for `/api/chat`. `OPTIONS` answers the CORS preflight. */
export const Route = createFileRoute('/api/session')({
  server: { handlers: { POST: handle, OPTIONS: handle } },
})
