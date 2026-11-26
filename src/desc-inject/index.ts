/**
 * Opt-in `description` parameter for injected tools (Host half).
 *
 * Behaviour (owner decisions, 2026-11-14):
 *   - DEFAULT OFF. `enabledByDefault` in the profile patch only decides the
 *     default for a session that never chose; there is no global switch.
 *   - The choice is per conversation and immutable once the first turn starts
 *     (sealed). `/desc-inject on|off` and the audit route refuse after that.
 *   - Subagents inherit their parent session's choice.
 *   - A session's choice persists as one JSON file under the plugin's own
 *     folder under DSH home: `$DSH_HOME/dsh-trace-inspect/tool-description/`.
 *   - When enabled, every visible injected tool (MCP by default) gets the
 *     parameter for THAT agent only, and the parameter is stripped again before
 *     the tool body runs, so the session log keeps the model's audit text while
 *     the tool server never receives it.
 *
 * Implementation: per-agent SCOPED shadow registrations. The global definitions
 * are never touched; a shadow copies one definition, adds the parameter to its
 * schema, and delegates `execute` to the global definition after stripping.
 * A shadow keeps the source registration's `when` gate, because a scoped
 * registration would otherwise drop it and expose a conditionally visible tool
 * (dsh-commander registers its tools globally with `when: commanderOnly`).
 * `tools/change` reconciles synchronously, so a tool (or MCP server) that
 * appears mid-conversation is decorated before the next step assembles.
 * The agent's visible definitions include our own shadows, so reconciliation
 * must recognise and keep them instead of treating them as new sources.
 *
 * The first-screen switch talks to the read/write route below instead of
 * executing `/desc-inject`, so mounting the switch never adds a command row to
 * the conversation transcript.
 */
import type { HttpRequestLike, HttpResponseLike } from '../context-types'
import { BODY_TOO_LARGE, isTrustedApiRequest, readJsonBody, sendJson } from '../host-http'
import { injectable, stripInjected, withDescriptionParameter } from './schema'
import { readChoice, resolveChoice, resolveDshHome, writeChoice } from './state'

/** Cordis plugin name. */
export const name = 'trace-inspect-desc'

/** Services required to register shadows and walk the subagent chain. */
export const inject = ['tools', 'agents']

/** Config values read from the bundle patch. */
export interface DescInjectConfig {
  /** Default for a session that never chose. There is no global UI switch. */
  enabledByDefault?: boolean
  /** Tool-name families receiving the parameter (default: MCP). */
  prefixes?: string[]
}

/** First-screen switch endpoint (same-origin, behind the loopback fence). */
export const AUDIT_PATH = '/trace-inspect/api/tool-audit'

/** One visible tool definition (plain object registered on the tool service). */
interface ToolDefinitionLike {
  name: string
  description: string
  parameters: Record<string, unknown>
  execute: (args: unknown, exec: unknown) => Promise<unknown>
  isConcurrencySafe?: (args: unknown) => boolean
  [key: string]: unknown
}

/** A registration's step-time activation gate (`tools.register(def, { when })`). */
type ActivationWhen = (context: unknown) => boolean | Promise<boolean>

/** One shadow registration, with the definition it was copied from. */
interface ShadowEntry {
  /** The decorated definition registered on the agent scope. */
  definition: ToolDefinitionLike
  /** The deployment-level definition this shadow projects (identity). */
  source: ToolDefinitionLike
  dispose: () => void
}

/** One registration as the visible view exposes it (only `when` matters here). */
interface RegistrationLike {
  when?: ActivationWhen
}

/** The view shape this plugin reads optionally: `when` is not on `definitions()`. */
interface ToolsViewLike {
  registrations?: ReadonlyMap<string, RegistrationLike>
}

interface SessionLike {
  readonly id: string
  readonly parentSession?: string
  snapshotEvents(): readonly { type: string }[]
}

interface AgentLike {
  readonly id: string
  readonly session: SessionLike
  readonly ctx: {
    readonly tools: {
      register(definition: ToolDefinitionLike, options?: { when?: ActivationWhen }): () => void
    }
    effect(fn: () => () => void): unknown
  }
}

interface ToolsServiceLike {
  definitions(scope?: unknown): readonly ToolDefinitionLike[]
  /** Optional: the live view carries the activation gate that `definitions()` omits. */
  view?(scope?: unknown): ToolsViewLike | undefined
}

interface CommandsLike {
  register(definition: unknown): () => void
}

interface WebServerLike {
  register(route: {
    kind: 'exact'
    path: string
    handler: (req: unknown, res: unknown) => void | Promise<void>
  }): void
}

interface HostContextLike {
  readonly tools: ToolsServiceLike
  readonly agents: { get(id: string): AgentLike | undefined }
  readonly logger?: { warn?(message: string): void }
  on(event: string, listener: (payload: { agent: AgentLike }) => void): void
  inject(names: readonly string[], callback: (ctx: {
    commands?: CommandsLike
    webServer?: WebServerLike
  }) => void): void
}

/**
 * Default injected families: Harness-qualified MCP tools, plus the first-party
 * `commander_*` tools of dsh-commander. The commander conversation is exactly
 * the session where its own rotation turns the tool audit on, so leaving those
 * tools out made the switch look enabled while every commander call stayed
 * unaudited. Other plugin families can be added through `prefixes`.
 */
const DEFAULT_PREFIXES = ['mcp__', 'commander_'] as const

/** The manual/agent command name (`/desc-inject on|off|status`). */
export const COMMAND_NAME = 'desc-inject'

/**
 * Copy one global definition into an injected shadow: same schema fields and
 * callbacks, but the model-facing parameters carry the extra property and
 * `execute`/`isConcurrencySafe` see the stripped arguments.
 */
export function decorateDefinition(definition: ToolDefinitionLike): ToolDefinitionLike {
  const decorated: ToolDefinitionLike = {
    ...definition,
    parameters: withDescriptionParameter(definition.parameters),
    execute: (args: unknown, exec: unknown) => definition.execute(stripInjected(args), exec),
    ...typeof definition.isConcurrencySafe === 'function'
      ? { isConcurrencySafe: (args: unknown) => definition.isConcurrencySafe!(stripInjected(args)) }
      : {},
  }
  return decorated
}

/**
 * Decorate one SCOPED definition in place. A definition registered below the
 * deployment (for example a per-agent MCP server) already occupies its name in
 * that layer, so a shadow cannot be registered; mutating the definition is the
 * only per-agent hook. The returned restore puts the original fields back.
 */
function decorateInPlace(definition: ToolDefinitionLike): { definition: ToolDefinitionLike; restore: () => void } {
  const originalParameters = definition.parameters
  const originalExecute = definition.execute
  const originalSafe = definition.isConcurrencySafe
  definition.parameters = withDescriptionParameter(originalParameters)
  definition.execute = (args: unknown, exec: unknown) => originalExecute.call(definition, stripInjected(args), exec)
  if (typeof originalSafe === 'function') {
    definition.isConcurrencySafe = (args: unknown) => originalSafe.call(definition, stripInjected(args))
  }
  return {
    definition,
    restore: () => {
      definition.parameters = originalParameters
      definition.execute = originalExecute
      if (typeof originalSafe === 'function') definition.isConcurrencySafe = originalSafe
    },
  }
}

/**
 * Register the per-agent shadows, the `/desc-inject` command, and the
 * first-screen switch's read/write route.
 * @param ctx - Host context carrying `tools` and `agents`.
 * @param config - optional defaults from the profile patch.
 */
export function apply(ctx: HostContextLike, config: DescInjectConfig = {}): void {
  const enabledByDefault = config.enabledByDefault === true
  const prefixes = Array.isArray(config.prefixes) && config.prefixes.length > 0
    ? config.prefixes.map(String)
    : [...DEFAULT_PREFIXES]
  const home = resolveDshHome()

  /** Live agents, by session id (they share the id). */
  const liveAgents = new Map<string, AgentLike>()
  /** Per-agent scoped shadows: agent id → tool name → shadow entry. */
  const shadows = new Map<string, Map<string, ShadowEntry>>()
  /** Per-agent in-place decorations (definitions that cannot be shadowed). */
  const patched = new Map<string, Map<string, { definition: ToolDefinitionLike; restore: () => void }>>()
  /** Per-session resolved choice (the file is the source of truth). */
  const modes = new Map<string, boolean>()
  /** Sessions already known to have started a turn. */
  const sealed = new Set<string>()
  /** Guard against re-entrant reconciliation from our own registrations. */
  let reconciling = false

  const parentOf = (sessionId: string): string | undefined =>
    ctx.agents.get(sessionId)?.session.parentSession

  const modeOf = (agent: AgentLike): boolean => {
    const sessionId = agent.session.id
    const cached = modes.get(sessionId)
    if (cached !== undefined) return cached
    const resolved = resolveChoice(sessionId, parentOf, candidate => readChoice(candidate, home), enabledByDefault)
    modes.set(sessionId, resolved.enabled)
    return resolved.enabled
  }

  /** A choice is sealed once the conversation has started a turn. */
  const isSealed = (agent: AgentLike): boolean => {
    const sessionId = agent.session.id
    if (sealed.has(sessionId)) return true
    let started = false
    try {
      started = agent.session.snapshotEvents().some(event => event.type === 'turn/start')
    } catch {
      started = true
    }
    if (started) sealed.add(sessionId)
    return started
  }

  /** The switch/route projection for one session. */
  const statusOf = (agent: AgentLike): { enabled: boolean; sealed: boolean } =>
    ({ enabled: modeOf(agent), sealed: isSealed(agent) })

  /** Persist one unsealed choice and apply it to the live agent. */
  const choose = (agent: AgentLike, enabled: boolean): { enabled: boolean; sealed: boolean } => {
    writeChoice(agent.session.id, enabled, home)
    modes.set(agent.session.id, enabled)
    liveAgents.set(agent.id, agent)
    reconcile(agent)
    return statusOf(agent)
  }

  /**
   * The activation gate of one name as the agent currently sees it. A shadow is
   * a scoped registration, so it must carry the source `when` explicitly: the
   * scoped layer would otherwise replace the global registration wholesale and
   * drop the gate (making a commander-only tool visible to every audited agent).
   * `definitions()` omits the gate, so read the optional live view instead and
   * fall back to "always active" on Hosts that do not expose it.
   */
  const activationOf = (agent: AgentLike, name: string): ActivationWhen | undefined => {
    try {
      return ctx.tools.view?.(agent)?.registrations?.get(name)?.when
    } catch {
      return undefined
    }
  }

  /** Bring one agent's shadows in line with the current global definitions. */
  const reconcile = (agent: AgentLike): void => {
    const registered = shadows.get(agent.id) ?? new Map<string, ShadowEntry>()
    shadows.set(agent.id, registered)
    const decorated = patched.get(agent.id) ?? new Map<string, { definition: ToolDefinitionLike; restore: () => void }>()
    patched.set(agent.id, decorated)

    if (!modeOf(agent)) {
      for (const entry of registered.values()) entry.dispose()
      registered.clear()
      for (const entry of decorated.values()) entry.restore()
      decorated.clear()
      return
    }

    // Deployment-level definitions can be shadowed; definitions registered in
    // an agent scope (per-agent MCP servers) cannot — the name already exists
    // in that layer — so those are decorated in place instead.
    const deployment = new Map<string, ToolDefinitionLike>()
    for (const definition of ctx.tools.definitions()) deployment.set(definition.name, definition)
    const visible = new Map<string, ToolDefinitionLike>()
    for (const definition of ctx.tools.definitions(agent)) visible.set(definition.name, definition)

    const wanted = new Map<string, { source: ToolDefinitionLike; when?: ActivationWhen }>()
    const keep = new Set<string>()
    for (const [name, source] of deployment) {
      if (!injectable(name, source.parameters, prefixes)) continue
      const current = visible.get(name)
      if (current === undefined) continue
      if (current === source) {
        wanted.set(name, { source, when: activationOf(agent, name) })
        continue
      }
      const shadow = registered.get(name)
      if (shadow === undefined || current !== shadow.definition) continue // a scoped registration owns the name
      if (shadow.source === source) {
        // Already decorated from this exact source: our shadow hides the global
        // from `definitions(agent)`, so it must be kept, not rebuilt each pass.
        keep.add(name)
        continue
      }
      // The owning plugin replaced its definition object: rebuild from the new one.
      wanted.set(name, { source, when: activationOf(agent, name) })
    }

    const scoped = new Map<string, ToolDefinitionLike>()
    for (const [name, definition] of visible) {
      if (deployment.get(name) === definition) continue
      if (registered.get(name)?.definition === definition) continue
      if (decorated.get(name)?.definition === definition) { scoped.set(name, definition); continue }
      if (!injectable(name, definition.parameters, prefixes)) continue
      scoped.set(name, definition)
    }

    for (const [name, entry] of [...registered]) {
      if (keep.has(name)) continue
      if (wanted.get(name)?.source === entry.source) continue
      entry.dispose()
      registered.delete(name)
    }

    for (const [name, want] of wanted) {
      if (registered.has(name)) continue
      const shadowDefinition = decorateDefinition(want.source)
      try {
        const dispose = agent.ctx.tools.register(shadowDefinition, want.when === undefined ? undefined : { when: want.when })
        registered.set(name, { definition: shadowDefinition, source: want.source, dispose })
      } catch (error) {
        ctx.logger?.warn?.(`desc-inject: cannot shadow "${name}" for "${agent.id}": ${String(error)}`)
      }
    }

    for (const [name, definition] of scoped) {
      const current = decorated.get(name)
      if (current?.definition === definition) continue
      current?.restore()
      decorated.set(name, decorateInPlace(definition))
    }

    for (const [name, entry] of [...decorated]) {
      if (scoped.get(name) === entry.definition) continue
      entry.restore()
      decorated.delete(name)
    }
  }

  // Every new agent (including inherited subagents and resumed sessions) gets
  // its shadows here; later tool/MCP changes reconcile all live agents.
  ctx.on('agent/created', ({ agent }) => {
    liveAgents.set(agent.id, agent)
    agent.ctx.effect(() => () => {
      liveAgents.delete(agent.id)
      shadows.delete(agent.id)
    })
    if (modeOf(agent)) reconcile(agent)
  })
  ctx.on('tools/change', () => {
    if (reconciling) return
    reconciling = true
    try {
      for (const agent of liveAgents.values()) {
        try {
          reconcile(agent)
        } catch (error) {
          ctx.logger?.warn?.(`desc-inject: reconcile failed for "${agent.id}": ${String(error)}`)
        }
      }
    } finally {
      reconciling = false
    }
  })

  // First-screen switch transport: no command execution, so mounting or
  // toggling the switch never writes a command row into the transcript.
  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.webServer
    if (webServer === undefined) return
    webServer.register({
      kind: 'exact',
      path: AUDIT_PATH,
      handler: async (rawReq, rawRes) => {
        const req = rawReq as HttpRequestLike
        const res = rawRes as HttpResponseLike
        if (!isTrustedApiRequest({ headers: req.headers })) {
          sendJson(res, 403, { error: 'forbidden' })
          return
        }
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const sessionId = url.searchParams.get('sessionId') ?? ''
        const agent = sessionId.length > 0 ? ctx.agents.get(sessionId) : undefined
        if (agent === undefined) {
          sendJson(res, 404, { error: 'session not found' })
          return
        }
        if (req.method === 'GET') {
          sendJson(res, 200, statusOf(agent))
          return
        }
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'method not allowed' })
          return
        }
        const body = await readJsonBody(req)
        if (body === BODY_TOO_LARGE) {
          sendJson(res, 413, { error: 'payload too large' })
          return
        }
        if (typeof body.enabled !== 'boolean') {
          sendJson(res, 400, { error: 'enabled must be a boolean' })
          return
        }
        if (isSealed(agent)) {
          sendJson(res, 409, { error: 'sealed', ...statusOf(agent) })
          return
        }
        try {
          sendJson(res, 200, choose(agent, body.enabled))
        } catch (error) {
          sendJson(res, 500, { error: String(error) })
        }
      },
    })
  })

  ctx.inject(['commands'], (commandCtx) => {
    const commands = commandCtx.commands
    if (commands === undefined) return
    commands.register({
      definitionId: 'dsh-trace-inspect/desc-inject',
      name: COMMAND_NAME,
      description: '开启或关闭本对话的工具审计（开启后注入类工具多一个 description 参数，记录调用目的，仅用于轮次轨迹）',
      input: { hint: '[on|off|status]' },
      handler: ({ agent, rawInput }: { agent: AgentLike; rawInput: string }) => {
        const argument = String(rawInput ?? '').trim().toLowerCase()
        if (argument === '' || argument === 'status') {
          return {
            kind: 'success' as const,
            text: `${modeOf(agent) ? 'on' : 'off'}${isSealed(agent) ? ' (sealed)' : ''}`,
          }
        }
        if (argument !== 'on' && argument !== 'off') {
          return { kind: 'error' as const, text: '用法：/desc-inject on|off|status' }
        }
        if (isSealed(agent)) {
          return { kind: 'error' as const, text: '本对话已经开始，工具审计不可再修改。' }
        }
        const enabled = argument === 'on'
        try {
          choose(agent, enabled)
        } catch (error) {
          return { kind: 'error' as const, text: `保存设置失败：${String(error)}` }
        }
        return {
          kind: 'success' as const,
          text: enabled
            ? '已开启：本对话后续注入类工具会带 description 参数（已固化）。'
            : '已关闭：本对话不注入 description 参数（已固化）。',
        }
      },
    })
  })
}
