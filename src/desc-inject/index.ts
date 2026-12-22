/**
 * Opt-in `description` parameter for injected tools (Host half).
 *
 * Behaviour (owner decisions, 2026-11-14):
 *   - DEFAULT OFF. `enabledByDefault` in the profile patch only decides the
 *     default for a session that never chose; there is no global switch.
 *   - The choice is per conversation and immutable once the first turn starts
 *     (sealed). `/desc-inject on|off` and the audit route refuse after that.
 *   - Subagents inherit their parent session's choice.
 *   - Only an enabled session persists: one versioned JSON file under the
 *     shared storages root, `$DSH_HOME/storages/dsh-trace-inspect/`.
 *     Disabling removes the record, so missing means the default/off state.
 *     Pre-v1 files under `$DSH_HOME/dsh-trace-inspect/` are migrated once on
 *     activation (enabled only, after a backup).
 *   - When enabled, every visible PLUGIN-REGISTERED tool gets the parameter for
 *     THAT agent only, and the parameter is stripped again before the tool body
 *     runs, so the session log keeps the model's audit text while the tool
 *     server never receives it. Host / Agent-preset native tools are never
 *     decorated; registration provenance decides, not tool-name families.
 *
 * Implementation: per-agent SCOPED shadow registrations. The global definitions
 * are never touched; a shadow copies one definition, adds the parameter to its
 * schema, and delegates `execute` to the global definition after stripping.
 *
 * Two Host lines are supported:
 *   - DSH <= 0.2.x: a shadow keeps the source registration's `when` gate,
 *     because a scoped registration would otherwise drop it and expose a
 *     conditionally visible tool (dsh-commander registers its tools globally
 *     with `when: commanderOnly`).
 *   - DSH 0.3.0+: `when` and `definitions()/view()` are gone. Conditional
 *     tools are contributed per Agent by an AgentToolRegistry or removed by
 *     `tools.restrict()`, so the live layer tables are read directly to see
 *     what each Agent would see without our shadows. A shadow is only created
 *     while the built-in registration is visible to that Agent, and it is
 *     disposed when the source disappears or is restricted away. Visibility
 *     can change without `tools/change` (an AgentToolRegistry is updated with
 *     `set(agent, names)`), so live agents also reconcile on `session/event`.
 *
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
import { maintainState, readChoice, resolveChoice, resolveDshHome, stateDirectory, writeChoice } from './state'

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
    get?(name: string): unknown
    entries?(): Iterable<[string, unknown]>
  }
  /** DSH 0.3.0+: registries included in this scope (for example AgentToolRegistry). */
  readonly includes?: {
    values?(): Iterable<ToolIncludeSourceLike>
  }
  /** DSH 0.2/0.3: compiled `allow`/`deny` restrictions of this scope. */
  readonly restrictions?: {
    values?(): Iterable<ToolRestrictionLike>
  }
}

/** One included registry's read face (DSH 0.3.0+). */
interface ToolIncludeSourceLike {
  get?(name: string, scope?: unknown): ToolDefinitionLike | undefined
  getAll?(scope?: unknown): readonly ToolDefinitionLike[]
}

/** One compiled restriction table (DSH 0.2/0.3). */
interface ToolRestrictionLike {
  allow?: unknown
  deny?: unknown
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
  /**
   * DSH 0.3.0+ root-registry reads. `getAll(agent)` lists the entries the
   * Agent's selected root offers; `get(name, agent)` resolves one entry.
   * `definitions()`/`schemas()`/`view()`/`resolve()`/`executable()` were
   * removed in 0.3.0.
   */
  get?(name: string, scope?: unknown): ToolDefinitionLike | undefined
  getAll?(scope?: unknown): readonly ToolDefinitionLike[]
  /** DSH <= 0.2.x visible-definition read. */
  definitions?(scope?: unknown): readonly ToolDefinitionLike[]
  /** DSH <= 0.2.x live view carrying the `when` gate `definitions()` omits. */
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
  readonly logger?: { info?(message: string): void; warn?(message: string): void }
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

/** One visible registration as the layer tables present it. */
interface VisibleEntry {
  definition: ToolDefinitionLike
  when?: ActivationWhen
  layer: ToolLayerKind
}

/** One layer table entry: DSH 0.3 stores a definition, DSH 0.2 stores `{ definition, when }`. */
function registrationOf(value: unknown): { definition: ToolDefinitionLike; when?: ActivationWhen } | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const nested = record.definition
  if (nested !== null && typeof nested === 'object'
    && typeof (nested as { name?: unknown }).name === 'string'
    && typeof (nested as { execute?: unknown }).execute === 'function') {
    return {
      definition: nested as ToolDefinitionLike,
      ...typeof record.when === 'function' ? { when: record.when as ActivationWhen } : {},
    }
  }
  if (typeof record.name === 'string' && typeof record.execute === 'function') {
    return {
      definition: value as ToolDefinitionLike,
      ...typeof record.when === 'function' ? { when: record.when as ActivationWhen } : {},
    }
  }
  return undefined
}

/** Whether a compiled restriction set contains a tool name. */
function restrictionHas(set: unknown, name: string): boolean {
  if (set === null || set === undefined) return false
  if (typeof (set as { has?: unknown }).has === 'function') {
    return (set as { has(value: string): boolean }).has(name)
  }
  return Array.isArray(set) && set.includes(name)
}

/** Whether one layer's `allow`/`deny` restrictions admit an inherited name. */
function layerAdmits(layer: ToolLayerLike | undefined, name: string): boolean {
  let restrictions: Iterable<ToolRestrictionLike>
  try {
    restrictions = layer?.restrictions?.values?.() ?? []
  } catch {
    return true
  }
  for (const restriction of restrictions) {
    if (restriction === null || typeof restriction !== 'object') continue
    if (restriction.allow !== undefined && !restrictionHas(restriction.allow, name)) return false
    if (restriction.deny !== undefined && restrictionHas(restriction.deny, name)) return false
  }
  return true
}

/**
 * Collect one layer's own registrations and included-registry entries for a
 * viewing scope. Includes read per-scope, so an AgentToolRegistry only yields
 * the tools added for this Agent. Every call is best-effort: malformed/absent
 * tables on another Host line must not break the audit.
 */
function collectLayerEntries(
  layer: ToolLayerLike | undefined,
  scope: unknown,
  out: Map<string, { definition: ToolDefinitionLike; when?: ActivationWhen }>,
): void {
  if (layer === undefined) return
  try {
    for (const [name, value] of layer.tools?.entries?.() ?? []) {
      const registration = registrationOf(value)
      if (registration !== undefined) out.set(name, registration)
    }
  } catch {
    /* layer introspection is best-effort */
  }
  try {
    for (const source of layer.includes?.values?.() ?? []) {
      let definitions: readonly ToolDefinitionLike[] | undefined
      try {
        definitions = source.getAll?.(scope)
      } catch {
        continue
      }
      if (!Array.isArray(definitions)) continue
      for (const definition of definitions) {
        if (definition !== null && typeof definition === 'object' && typeof definition.name === 'string') {
          out.set(definition.name, { definition })
        }
      }
    }
  } catch {
    /* includes are a DSH 0.3.0+ table */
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

  // One-time move from the pre-v1 per-session files (which stored off choices
  // too) to the shared `storages` root. Failures are logged and leave the old
  // directory in place; `readChoice` still falls back to it until the retry.
  try {
    const state = maintainState(home)
    if (state.migrated > 0 || state.droppedDisabled > 0 || state.droppedInvalid > 0 || state.cleaned > 0) {
      ctx.logger?.info?.(
        `desc-inject: tool-description state at ${stateDirectory(home)}`
        + ` (migrated ${state.migrated}, already present ${state.alreadyPresent},`
        + ` dropped disabled ${state.droppedDisabled}, dropped invalid ${state.droppedInvalid},`
        + ` cleaned ${state.cleaned}, backup ${state.backupDir ?? 'none'})`,
      )
    }
  } catch (error) {
    ctx.logger?.warn?.(`desc-inject: tool-description state migration failed; legacy files left in place: ${String(error)}`)
  }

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

  /** Whether this Host exposes the DSH 0.3.0+ root-registry reads. */
  const hasRegistryRead = typeof ctx.tools.getAll === 'function' && typeof ctx.tools.get === 'function'

  /**
   * Every registered name across the deployment and scoped layers. Layer
   * tables are restriction-independent, so the snapshot does not shrink when
   * a preset or capability policy denies a tool. On DSH 0.3.0+ included
   * registries are included too, and the public root reads cover hosts whose
   * layer tables are not enumerable.
   */
  const registeredNames = (): Set<string> => {
    const names = new Set<string>()
    const layers = registryLayers()
    const addLayerNames = (layer: ToolLayerLike | undefined): void => {
      if (layer === undefined) return
      try {
        for (const [name] of layer.tools?.entries?.() ?? []) names.add(name)
      } catch {
        /* layer introspection is best-effort */
      }
      try {
        for (const source of layer.includes?.values?.() ?? []) {
          let definitions: readonly ToolDefinitionLike[] | undefined
          try {
            definitions = source.getAll?.()
          } catch {
            continue
          }
          if (!Array.isArray(definitions)) continue
          for (const definition of definitions) {
            if (definition !== null && typeof definition === 'object' && typeof definition.name === 'string') {
              names.add(definition.name)
            }
          }
        }
      } catch {
        /* includes are a DSH 0.3.0+ table */
      }
    }
    if (layers !== undefined) {
      addLayerNames(layers.global)
      let scoped: Iterable<ToolLayerLike> = []
      try {
        scoped = layers.scoped?.values?.() ?? []
      } catch {
        scoped = []
      }
      for (const layer of scoped) addLayerNames(layer)
      for (const agent of liveAgents.values()) {
        try {
          for (const layer of layers.chainLayers?.(agent) ?? []) addLayerNames(layer)
        } catch {
          /* layer introspection is best-effort */
        }
      }
    }
    if (hasRegistryRead) {
      try {
        for (const definition of ctx.tools.getAll?.() ?? []) names.add(definition.name)
      } catch {
        /* no root registry selected yet */
      }
      for (const agent of liveAgents.values()) {
        try {
          for (const definition of ctx.tools.getAll?.(agent) ?? []) names.add(definition.name)
        } catch {
          /* no root registry selected yet */
        }
      }
    } else if (typeof ctx.tools.definitions === 'function') {
      try {
        for (const definition of ctx.tools.definitions()) names.add(definition.name)
      } catch {
        /* absent/remote scoped read */
      }
      for (const agent of liveAgents.values()) {
        try {
          for (const definition of ctx.tools.definitions?.(agent) ?? []) names.add(definition.name)
        } catch {
          /* absent/remote scoped read */
        }
      }
    }
    return names
  }

  /** The audit policy for one visible registration in its actual layer. */
  const allowed = (name: string, parameters: unknown, layer: ToolLayerKind): boolean => shouldInject({
    name,
    parameters,
    origin: origins.get(name),
    layer,
    includePrefixes,
    excludePrefixes,
    unknownOrigin,
  })

  /**
   * What each Agent would see WITHOUT our shadows, including the `when` gate
   * on Hosts that still have it (DSH <= 0.2.x). On DSH 0.3.0+ the layer tables
   * are the only way to see through our own scoped shadows: the root registry
   * returns the shadow itself, and `when` is gone — conditional tools are
   * filtered per Agent by included registries (AgentToolRegistry) and by
   * `tools.restrict()`. Those filters are applied here exactly as the Host's
   * own scoped view does (inherited contributors, then scope restrictions,
   * then the Agent's own layer).
   */
  const readVisible = (agent: AgentLike): Map<string, VisibleEntry> => {
    const visible = new Map<string, VisibleEntry>()
    const ownShadows = shadows.get(agent.id)
    const isOwnShadow = (definition: ToolDefinitionLike): boolean => {
      if (ownShadows === undefined) return false
      for (const entry of ownShadows.values()) if (entry.definition === definition) return true
      return false
    }
    const layers = registryLayers()
    if (layers !== undefined) {
      const inherited = new Map<string, VisibleEntry>()
      const addLayer = (layer: ToolLayerLike | undefined, kind: ToolLayerKind): void => {
        const entries = new Map<string, { definition: ToolDefinitionLike; when?: ActivationWhen }>()
        collectLayerEntries(layer, agent, entries)
        for (const [name, entry] of entries) {
          inherited.set(name, {
            definition: entry.definition,
            ...entry.when === undefined ? {} : { when: entry.when },
            layer: kind,
          })
        }
      }
      addLayer(layers.global, 'deployment')
      let chain: ToolLayerLike[] = []
      try {
        chain = layers.chainLayers?.(agent) ?? []
      } catch {
        chain = []
      }
      let own: ToolLayerLike | undefined
      try {
        own = layers.peek?.(agent)
      } catch {
        own = undefined
      }
      for (const layer of chain) {
        if (layer === own) continue
        addLayer(layer, 'scoped')
      }
      for (const [name] of [...inherited]) {
        if (!chain.every(layer => layerAdmits(layer, name))) inherited.delete(name)
      }
      for (const [name, entry] of inherited) visible.set(name, entry)
      const ownEntries = new Map<string, { definition: ToolDefinitionLike; when?: ActivationWhen }>()
      collectLayerEntries(own, agent, ownEntries)
      for (const [name, entry] of ownEntries) {
        // Our scoped shadow is not a source: leave the inherited registration
        // visible so reconciliation can keep/rebuild/dispose the shadow from
        // the real source (or discover that the source is now hidden).
        if (isOwnShadow(entry.definition)) continue
        visible.set(name, {
          definition: entry.definition,
          ...entry.when === undefined ? {} : { when: entry.when },
          layer: 'agent',
        })
      }
      if (!hasRegistryRead) {
        // DSH 0.2.x layer entries carry `when`; the optional view is a fallback.
        for (const [name, entry] of visible) {
          if (entry.when !== undefined) continue
          try {
            const when = ctx.tools.view?.(agent)?.registrations?.get(name)?.when
            if (when !== undefined) entry.when = when
          } catch {
            /* optional view */
          }
        }
      }
      return visible
    }

    // A Host without layer tables: fall back to its public read face.
    const deployment = new Map<string, ToolDefinitionLike>()
    if (hasRegistryRead) {
      try {
        for (const definition of ctx.tools.getAll?.() ?? []) deployment.set(definition.name, definition)
      } catch {
        /* no root registry selected yet */
      }
      let definitions: readonly ToolDefinitionLike[] = []
      try {
        definitions = ctx.tools.getAll?.(agent) ?? []
      } catch {
        return visible
      }
      for (const definition of definitions) {
        const shadow = ownShadows?.get(definition.name)
        if (shadow !== undefined && shadow.definition === definition) {
          const source = deployment.get(definition.name) ?? shadow.source
          visible.set(definition.name, {
            definition: source,
            layer: deployment.get(definition.name) === source ? 'deployment' : 'scoped',
          })
          continue
        }
        visible.set(definition.name, {
          definition,
          layer: deployment.get(definition.name) === definition ? 'deployment' : 'scoped',
        })
      }
      return visible
    }
    const view = (() => {
      try {
        return ctx.tools.view?.(agent)
      } catch {
        return undefined
      }
    })()
    if (typeof ctx.tools.definitions === 'function') {
      try {
        for (const definition of ctx.tools.definitions()) deployment.set(definition.name, definition)
      } catch {
        /* absent/remote scoped read */
      }
    }
    let definitions: readonly ToolDefinitionLike[] = []
    try {
      definitions = ctx.tools.definitions?.(agent) ?? []
    } catch {
      return visible
    }
    for (const definition of definitions) {
      const when = (() => {
        try {
          return view?.registrations?.get(definition.name)?.when
        } catch {
          return undefined
        }
      })()
      const shadow = ownShadows?.get(definition.name)
      if (shadow !== undefined && shadow.definition === definition) {
        const source = deployment.get(definition.name) ?? shadow.source
        visible.set(definition.name, {
          definition: source,
          ...when === undefined ? {} : { when },
          layer: deployment.get(definition.name) === source ? 'deployment' : 'scoped',
        })
        continue
      }
      visible.set(definition.name, {
        definition,
        ...when === undefined ? {} : { when },
        layer: deployment.get(definition.name) === definition ? 'deployment' : 'scoped',
      })
    }
    return visible
  }

  /** Register one shadow without letting its own change pollute provenance. */
  const registerShadow = (
    agent: AgentLike,
    definition: ToolDefinitionLike,
    when: ActivationWhen | undefined,
  ): (() => void) => {
    selfRegistration += 1
    try {
      // DSH 0.3.0 removed the second `{ when }` argument: keep the call
      // single-argument there so no removed option is passed.
      return when === undefined
        ? agent.ctx.tools.register(definition)
        : agent.ctx.tools.register(definition, { when })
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

  /** Bring one agent's shadows in line with what that agent can actually see. */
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

    const visible = readVisible(agent)
    const wantedShadows = new Map<string, { source: ToolDefinitionLike; when?: ActivationWhen }>()
    const wantedDecorated = new Set<string>()
    for (const [name, entry] of visible) {
      const source = entry.definition
      const existingDecorated = decorated.get(name)
      if (existingDecorated !== undefined && existingDecorated.definition === source) {
        // Already decorated in place: keep it. Its parameters now carry the
        // injected property, so the schema test would reject it as a new source.
        wantedDecorated.add(name)
        continue
      }
      if (entry.layer === 'agent') {
        // A definition registered in the Agent's own layer already occupies
        // the name there, so a shadow cannot be registered; decorate in place.
        if (!allowed(name, source.parameters, 'agent')) continue
        wantedDecorated.add(name)
        continue
      }
      if (!allowed(name, source.parameters, entry.layer)) continue
      wantedShadows.set(name, {
        source,
        ...entry.when === undefined ? {} : { when: entry.when },
      })
    }

    // Remove stale shadows (source hidden, restricted away, removed, or replaced).
    for (const [name, entry] of [...registered]) {
      const want = wantedShadows.get(name)
      if (want !== undefined && want.source === entry.source) continue
      disposeShadow(entry)
      registered.delete(name)
    }
    // Restore stale in-place decorations.
    for (const [name, entry] of [...decorated]) {
      if (wantedDecorated.has(name) && visible.get(name)?.definition === entry.definition) continue
      entry.restore()
      decorated.delete(name)
    }
    // Register new shadows.
    for (const [name, want] of wantedShadows) {
      if (registered.has(name)) continue
      const shadowDefinition = decorateDefinition(want.source)
      try {
        const dispose = registerShadow(agent, shadowDefinition, want.when)
        registered.set(name, { definition: shadowDefinition, source: want.source, dispose })
      } catch (error) {
        ctx.logger?.warn?.(`desc-inject: cannot shadow "${name}" for "${agent.id}": ${String(error)}`)
        // Host without layer introspection: the name may already live in the
        // Agent's own layer, so fall back to decorating it in place.
        if (!decorated.has(name)) decorated.set(name, decorateInPlace(want.source))
      }
    }
    // Apply new in-place decorations.
    for (const name of wantedDecorated) {
      if (decorated.has(name)) continue
      const source = visible.get(name)?.definition
      if (source === undefined) continue
      decorated.set(name, decorateInPlace(source))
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

  // DSH 0.3.0+ conditional tool providers update an AgentToolRegistry with
  // `set(agent, names)` without emitting `tools/change`; durable session
  // events are their common trigger (preset selection, plan mode, state
  // changes). Sync the affected live Agent so a newly visible tool gets
  // decorated and a withdrawn one is no longer exposed by our shadow.
  if (hasRegistryRead) {
    ctx.on('session/event', (session: SessionLike | undefined) => {
      if (session === null || session === undefined) return
      let agent: AgentLike | undefined
      for (const candidate of liveAgents.values()) {
        if (candidate.session === session || candidate.session.id === session.id) {
          agent = candidate
          break
        }
      }
      if (agent === undefined || reconciling) return
      reconciling = true
      try {
        if (modeOf(agent)) reconcile(agent)
      } catch (error) {
        ctx.logger?.warn?.(`desc-inject: reconcile failed for "${agent.id}": ${String(error)}`)
      } finally {
        reconciling = false
      }
    })
  }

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
