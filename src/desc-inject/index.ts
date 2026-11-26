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
 *   - When enabled, every visible PLUGIN-REGISTERED tool gets the parameter for
 *     THAT agent only, and the parameter is stripped again before the tool body
 *     runs, so the session log keeps the model's audit text while the tool
 *     server never receives it. Host / Agent-preset native tools are never
 *     decorated; registration provenance decides, not tool-name families.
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
import { type ToolLayerKind, shouldInject } from './policy'
import { type ToolOrigin, captureRegistrationStack, classifyRegistrationStack, combineOrigins } from './provenance'
import { stripInjected, withDescriptionParameter } from './schema'
import { readChoice, resolveChoice, resolveDshHome, writeChoice } from './state'

/** Cordis plugin name. */
export const name = 'trace-inspect-desc'

/**
 * Services required to register shadows. `agents` is resolved lazily: waiting
 * for it at activation would let plugins that only need `tools` register tools
 * before this plugin installs its `tools/change` listener, making their
 * provenance unobservable.
 */
export const inject = ['tools']

/** Config values read from the bundle patch. */
export interface DescInjectConfig {
  /** Default for a session that never chose. There is no global UI switch. */
  enabledByDefault?: boolean
  /**
   * Extra tool-name families to audit even when their registration looks Host
   * native (explicit include override). Empty by default.
   */
  prefixes?: string[]
  /**
   * Tool-name families never audited even when their registration is a plugin
   * (explicit exclude override; wins over `prefixes`). Empty by default.
   */
  excludePrefixes?: string[]
  /**
   * How to treat a tool whose registration provenance could not be observed
   * (registered before this plugin loaded, or a Host without layers). Default
   * `native`: a Host native tool is never decorated by mistake; set `plugin`
   * to audit such tools too.
   */
  unknownOrigin?: 'native' | 'plugin'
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

/** One registry layer's borrowed registration table (see `tools.layers`). */
interface ToolLayerLike {
  readonly tools?: {
    has?(name: string): boolean
    entries?(): Iterable<[string, unknown]>
  }
}

/**
 * The live registry layers. The Host does not expose a provenance field, but
 * the layers do tell which scope a registration lives in: deployment (profile
 * bundles), an ancestor group (Agent preset) or the agent's own layer. Read
 * defensively: an older Host may not expose `layers` at all.
 */
interface ToolsLayersLike {
  readonly global?: ToolLayerLike
  readonly scoped?: ReadonlyMap<unknown, ToolLayerLike>
  peek?(scope: unknown): ToolLayerLike | undefined
  chainLayers?(scope: unknown): ToolLayerLike[]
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
  /** Optional: layer tables separate native preset tools from plugin tools. */
  layers?: ToolsLayersLike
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
  /** Resolved lazily through `ctx.inject(['agents'])`; absent until then. */
  readonly agents?: { get(id: string): AgentLike | undefined }
  readonly logger?: { warn?(message: string): void }
  /** This plugin's own Cordis fiber, used to ignore its own service accesses. */
  readonly fiber?: { readonly name?: string }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cordis events are heterogeneously typed.
  on(event: string, listener: (...args: any[]) => unknown): void
  inject(names: readonly string[], callback: (ctx: {
    agents?: { get(id: string): AgentLike | undefined }
    commands?: CommandsLike
    webServer?: WebServerLike
  }) => void): void
}

/** The last `ctx.tools` access seen through Cordis's `internal/get` signal. */
interface ToolsAccess {
  fiber?: string
  stack?: string
}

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
  const includePrefixes = Array.isArray(config.prefixes) ? config.prefixes.map(String) : []
  const excludePrefixes = Array.isArray(config.excludePrefixes) ? config.excludePrefixes.map(String) : []
  const unknownOrigin = config.unknownOrigin === 'plugin' ? 'plugin' : 'native'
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
  /** Depth of our own shadow registrations/disposals (ignored by provenance). */
  let selfRegistration = 0
  /** Registration provenance observed since this plugin loaded, by tool name. */
  const origins = new Map<string, ToolOrigin>()
  /** Registered names across every layer as of the previous change. */
  let knownNames = new Set<string>()
  /** Last non-own `ctx.tools` access (created by Cordis before any wrapper). */
  let lastAccess: ToolsAccess | undefined
  /** This plugin's own fiber name, so its service accesses are ignored. */
  const selfFiber: string | undefined = ctx.fiber?.name

  /** The `agents` service once Cordis provides it (see the `inject` note). */
  let agents: { get(id: string): AgentLike | undefined } | undefined
  ctx.inject(['agents'], (agentCtx) => {
    agents = agentCtx.agents
  })

  const parentOf = (sessionId: string): string | undefined =>
    agents?.get(sessionId)?.session.parentSession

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

  /** The live layer tables, when this Host exposes them. */
  const registryLayers = (): ToolsLayersLike | undefined => {
    try {
      return ctx.tools.layers
    } catch {
      return undefined
    }
  }

  /**
   * Every registered name across the deployment and scoped layers. Layer
   * tables are restriction-independent, so the snapshot does not shrink when
   * a preset or capability policy denies a tool.
   */
  const registeredNames = (): Set<string> => {
    const names = new Set<string>()
    const layers = registryLayers()
    if (layers !== undefined) {
      for (const [name] of layers.global?.tools?.entries?.() ?? []) names.add(name)
      let scoped: Iterable<ToolLayerLike> = []
      try {
        scoped = layers.scoped?.values?.() ?? []
      } catch {
        scoped = []
      }
      for (const layer of scoped) for (const [name] of layer?.tools?.entries?.() ?? []) names.add(name)
      return names
    }
    // Older Host without layer tables: visible definitions only.
    for (const definition of ctx.tools.definitions()) names.add(definition.name)
    for (const agent of liveAgents.values()) {
      for (const definition of ctx.tools.definitions(agent)) names.add(definition.name)
    }
    return names
  }

  /** Which registry layer a visible name came from for this agent. */
  const layerOf = (
    agent: AgentLike,
    name: string,
    deployment: ReadonlyMap<string, ToolDefinitionLike>,
  ): ToolLayerKind => {
    const layers = registryLayers()
    if (layers === undefined) return deployment.has(name) ? 'deployment' : 'scoped'
    try {
      const own = layers.peek?.(agent)
      if (own?.tools?.has?.(name) === true) return 'agent'
      const chain = layers.chainLayers?.(agent) ?? []
      for (let index = chain.length - 1; index >= 0; index -= 1) {
        const layer = chain[index]
        if (layer === own) continue
        if (layer?.tools?.has?.(name) === true) return 'scoped'
      }
      if (layers.global?.tools?.has?.(name) === true) return 'deployment'
    } catch {
      /* layer introspection is best-effort */
    }
    return deployment.has(name) ? 'deployment' : 'scoped'
  }

  /** The audit policy for one visible registration. */
  const allowed = (
    agent: AgentLike,
    name: string,
    parameters: unknown,
    deployment: ReadonlyMap<string, ToolDefinitionLike>,
  ): boolean => shouldInject({
    name,
    parameters,
    origin: origins.get(name),
    layer: layerOf(agent, name, deployment),
    includePrefixes,
    excludePrefixes,
    unknownOrigin,
  })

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

  /** Register one shadow without letting its own change pollute provenance. */
  const registerShadow = (
    agent: AgentLike,
    definition: ToolDefinitionLike,
    when: ActivationWhen | undefined,
  ): (() => void) => {
    selfRegistration += 1
    try {
      return agent.ctx.tools.register(definition, when === undefined ? undefined : { when })
    } finally {
      selfRegistration -= 1
    }
  }

  /** Dispose one shadow without letting its own change pollute provenance. */
  const disposeShadow = (entry: ShadowEntry): void => {
    selfRegistration += 1
    try {
      entry.dispose()
    } finally {
      selfRegistration -= 1
    }
  }

  /** Bring one agent's shadows in line with the current global definitions. */
  const reconcile = (agent: AgentLike): void => {
    const registered = shadows.get(agent.id) ?? new Map<string, ShadowEntry>()
    shadows.set(agent.id, registered)
    const decorated = patched.get(agent.id) ?? new Map<string, { definition: ToolDefinitionLike; restore: () => void }>()
    patched.set(agent.id, decorated)

    if (!modeOf(agent)) {
      for (const entry of registered.values()) disposeShadow(entry)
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
      if (!allowed(agent, name, source.parameters, deployment)) continue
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
      // Already decorated in place: keep it. Its parameters now carry the
      // injected property, so the schema test would reject it as a new source.
      if (decorated.get(name)?.definition === definition) { scoped.set(name, definition); continue }
      if (!allowed(agent, name, definition.parameters, deployment)) continue
      scoped.set(name, definition)
    }

    for (const [name, entry] of [...registered]) {
      if (keep.has(name)) continue
      if (wanted.get(name)?.source === entry.source) continue
      disposeShadow(entry)
      registered.delete(name)
    }

    for (const [name, want] of wanted) {
      if (registered.has(name)) continue
      const shadowDefinition = decorateDefinition(want.source)
      try {
        const dispose = registerShadow(agent, shadowDefinition, want.when)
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

  // Cordis creates the `internal/get` error inside the proxy get trap, *before*
  // the caller invokes `register`. Its first application frame is therefore the
  // real registering plugin, even when another plugin wraps `tools.register`
  // (dsh-context does) and its wrapper frame would mask the caller later.
  try {
    ctx.on('internal/get', (accessCtx: unknown, property: string, error: unknown, next: () => unknown) => {
      const result = next()
      if (property !== 'tools') return result
      const name = (accessCtx as { fiber?: { name?: string } } | undefined)?.fiber?.name
      if (name === undefined || name === selfFiber) return result
      lastAccess = {
        ...name === undefined ? {} : { fiber: name },
        ...error instanceof Error ? { stack: error.stack } : {},
      }
      return result
    })
  } catch {
    // Older Host without the internal/get signal: the registration stack remains.
  }

  // Every new agent (including inherited subagents and resumed sessions) gets
  // its shadows here; later tool/MCP changes reconcile all live agents.
  ctx.on('agent/created', ({ agent }) => {
    liveAgents.set(agent.id, agent)
    agent.ctx.effect(() => () => {
      liveAgents.delete(agent.id)
      shadows.delete(agent.id)
      patched.delete(agent.id)
    })
    if (modeOf(agent)) reconcile(agent)
  })
  ctx.on('tools/change', () => {
    // Provenance must be read at the top: the registration stack is only
    // complete inside this synchronous change notification. Prefer the
    // `internal/get` access stack (wrapper-free); fall back to the registration
    // stack when the caller cached its `tools` reference earlier.
    const accessStack = lastAccess?.stack
    lastAccess = undefined
    const stack = selfRegistration === 0 ? captureRegistrationStack() : undefined
    const current = registeredNames()
    if (selfRegistration === 0) {
      const added = [...current].filter(name => !knownNames.has(name))
      if (added.length > 0) {
        const access = classifyRegistrationStack(accessStack)
        const registration = stack === undefined ? { kind: 'unknown' as const } : classifyRegistrationStack(stack)
        const origin = combineOrigins(access, registration)
        for (const name of added) origins.set(name, origin)
      }
    }
    for (const name of [...origins.keys()]) if (!current.has(name)) origins.delete(name)
    knownNames = current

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

  /** Names already registered before this plugin loaded have no provenance. */
  knownNames = registeredNames()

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
        const agent = sessionId.length > 0 ? agents?.get(sessionId) : undefined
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
      description: '开启或关闭本对话的工具审计（开启后插件注册的工具多一个 description 参数，记录调用目的；宿主/preset 原生工具不受影响）',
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
            ? '已开启：本对话后续插件注册的工具会带 description 参数（已固化）。'
            : '已关闭：本对话不注入 description 参数（已固化）。',
        }
      },
    })
  })
}
