/**
 * Structured host context / wire types for dsh-trace-inspect.
 * Deliberately structural: the plugin never value-imports DSH internals,
 * so it stays compatible across DSH releases (rc and alpha alike).
 */

/** One session event as read from `sessionQuery.readSession(id).events`. */
export interface SessionEventLike {
  type: string
  seq: number
  time?: number
  data?: Record<string, unknown> | null
}

/** One Host WebServer route auth policy (DSH 0.3; older hosts ignore it). */
export type WebAuthPolicy = 'anonymous' | 'required' | 'deny'

/** Request header shapes an auth selector may receive (Node or Fetch `Headers`). */
export type WebRequestHeaders = HttpHeadersLike | Headers | Readonly<Record<string, string | readonly string[] | undefined>>

/** The request facts a WebServer auth selector sees. */
export interface WebAuthRequestLike {
  headers: WebRequestHeaders
  method?: string
  url?: URL
  transport?: 'http' | 'upgrade'
}

/** Fixed route policy or a synchronous selector (DSH 0.3 `WebAuthenticationRule`). */
export type WebAuthenticationRule = WebAuthPolicy | ((request: WebAuthRequestLike) => WebAuthPolicy)

/** The host `webServer` face we consume. */
export interface WebServerLike {
  register(route: {
    kind: 'exact'
    path: string
    handler: (req: unknown, res: unknown) => void | Promise<void>
    /** DSH 0.3 auth policy: omitted means `required`; DSH 0.2 ignores the field. */
    auth?: WebAuthenticationRule
  }): void
}

/** The host `sessionQuery` face (dsh-session-query) we consume. */
export interface SessionQueryLike {
  readSession(sessionId: string): Promise<{ events: SessionEventLike[] }>
  listEvents(sessionId: string): Promise<Array<{ seq: number }>>
}

/**
 * The host `sessions` face (dsh-session SessionStore) we consume. Live
 * sessions expose their append-only event log either as the frozen `events`
 * snapshot (DSH 0.1.x) or through `snapshotEvents()` (DSH 0.2.0 renamed the
 * property into a method; the returned array is frozen and identity-stable
 * between appends). Both reads are O(1) amortized and require no deep copy.
 */
export interface SessionsServiceLike {
  get(sessionId: string): unknown
}

/** A live session's read-only face: the frozen event log snapshot. */
export interface LiveSessionLike {
  /** DSH 0.1.x live sessions carried the log as a frozen array property. */
  readonly events?: ReadonlyArray<SessionEventLike>
  /** DSH 0.2.0+ exposes the same frozen snapshot through this method. */
  snapshotEvents?: () => ReadonlyArray<SessionEventLike>
}

/** Minimal host context seen by `apply(ctx)`. */
export interface HostCtx {
  webServer: WebServerLike
  sessionQuery: SessionQueryLike
  /** Live session store (host core); optional so test contexts stay simple. */
  sessions?: SessionsServiceLike
  effect<T>(fn: () => T): T
  logger?: { warn(message: string, ...args: unknown[]): void }
}

/** Node http.IncomingMessage-like headers subset the fence reads. */
export interface HttpHeadersLike {
  host?: string
  origin?: string
  'sec-fetch-site'?: string
}

/** Node http request facade the route handler receives. */
export interface HttpRequestLike {
  method?: string
  headers: HttpHeadersLike
  url?: string
  [Symbol.asyncIterator](): AsyncIterableIterator<Buffer | string>
}

/** Node http server response facade the route handler writes to. */
export interface HttpResponseLike {
  writeHead(status: number, headers: Record<string, string>): void
  end(body?: string | Buffer): void
}

/** The wire body of POST /trace-inspect/api/events. */
export interface TrailEventsRequest {
  sessionId?: unknown
  afterSeq?: unknown
  /**
   * v0.12.0 backwards axis: `'before'` serves a turn-aligned segment ending
   * before `beforeSeq` (the newest segment when it is absent) instead of the
   * forward `afterSeq` page.
   */
  direction?: unknown
  beforeSeq?: unknown
  /** Segment size in turns for a `'before'` request (host clamps 1..200). */
  maxTurns?: unknown
}

/** The wire response of POST /trace-inspect/api/events. */
export interface TrailEventsResponse {
  events: SessionEventLike[]
  /** More pages remain; the client re-pulls with the last delivered seq. */
  hasMore: boolean
  /** Backwards pages: an earlier prompt-anchored segment still exists. */
  hasOlder?: boolean
}
