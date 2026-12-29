/**
 * DSH 0.3.0-rc.5 WebServer admission, reduced to what route tests need.
 *
 * `src/host/webserver` resolves `route.auth ?? 'required'`; the standard
 * `client-connection` listener answers a trusted `anonymous` policy with
 * `allow`, authenticates `required` (no cookie here → refused 401), and a
 * fixed `deny` is answered 403 before any listener runs. An undeclared route
 * is therefore `required` and a credential-less loopback call is rejected
 * before the handler — the 401 this suite reproduces.
 */
import type { WebAuthenticationRule, WebRequestHeaders } from '../src/context-types'

export interface GateRoute {
  auth?: WebAuthenticationRule
}

export interface GateDenial {
  status: number
  body: string
}

export function dsh030Admission(
  route: GateRoute,
  request: { headers: WebRequestHeaders },
  authenticated = false,
): GateDenial | undefined {
  const auth = route.auth
  const policy = typeof auth === 'function' ? auth({ headers: request.headers }) : auth ?? 'required'
  if (policy === 'deny') return { status: 403, body: 'forbidden' }
  if (policy === 'required' && !authenticated) return { status: 401, body: 'unauthorized' }
  return undefined
}
