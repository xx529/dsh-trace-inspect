/**
 * desc-inject-rc3.spec.ts — the Host sub-plugin against the DSH 0.3.0-rc.3
 * tool-registry shape: `definitions()/view()/register(..., { when })` are gone;
 * visibility comes from `ctx.tools.getAll(agent)` / per-Agent included
 * registries (AgentToolRegistry) and `tools.restrict()`. The layer tables are
 * the only way to see through the plugin's own scoped shadows, so shadows must
 * follow the built-in visibility (never leak a withdrawn/restricted tool) and
 * must be created with a single-argument `register(definition)`.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { apply } from '../src/desc-inject/index'
import { MARKER, PARAM_NAME } from '../src/desc-inject/schema'
import { readChoice } from '../src/desc-inject/state'

interface Definition {
  name: string
  description: string
  parameters: Record<string, unknown>
  execute(args: unknown): Promise<unknown>
  received?: unknown
}

interface ShadowRegistration {
  definition: Definition
  /** The second `register` argument, if any. DSH 0.3.0 has no such argument. */
  options?: unknown
}

function definition(name: string, parameters?: Record<string, unknown>): Definition {
  const value: Definition = {
    name,
    description: `${name} description`,
    parameters: parameters ?? { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    execute: async (args: unknown) => {
      value.received = args
      return args
    },
  }
  return value
}

/** One AgentToolRegistry-like included registry whose visible set is per Agent. */
interface ConditionalRegistry {
  definitions: Definition[]
  added: Map<object, Set<string>>
  set(agent: object, names: readonly string[]): void
  getAll(scope?: object): readonly Definition[]
  get(name: string, scope?: object): Definition | undefined
}

function makeConditionalRegistry(initial: Definition[]): ConditionalRegistry {
  const added = new Map<object, Set<string>>()
  const registry: ConditionalRegistry = {
    definitions: [...initial],
    added,
    set(agentValue, names) {
      added.set(agentValue, new Set(names))
    },
    // An AgentToolRegistry lists every registered tool in the unscoped view,
    // and only the names added for that Agent in a scoped view.
    getAll(scope?: object) {
      return scope === undefined
        ? [...registry.definitions]
        : registry.definitions.filter(value => added.get(scope)?.has(value.name) === true)
    },
    get(name, scope) {
      return registry.getAll(scope).find(value => value.name === name)
    },
  }
  return registry
}

interface Layer {
  tools: {
    has(name: string): boolean
    get(name: string): Definition | undefined
    entries(): Iterable<[string, Definition]>
  }
  includes: { values(): Iterable<ConditionalRegistry> }
  restrictions: { values(): Iterable<{ allow?: Set<string>; deny?: Set<string> }> }
}

interface FakeAgent {
  id: string
  session: { id: string; parentSession?: string; snapshotEvents(): readonly { type: string }[] }
  ctx: {
    tools: { register(value: Definition, ...rest: unknown[]): () => void }
    effect(fn: () => () => void): () => void
  }
  shadowEntries: ShadowRegistration[]
  readonly shadows: Definition[]
  layer: Layer
}

function makeLayer(): Layer {
  const entries = new Map<string, Definition>()
  const includes: ConditionalRegistry[] = []
  const restrictions: Array<{ allow?: Set<string>; deny?: Set<string> }> = []
  return {
    tools: {
      has: name => entries.has(name),
      get: name => entries.get(name),
      entries: () => entries.entries(),
    },
    includes: { values: () => includes.values() },
    restrictions: { values: () => restrictions.values() },
    // Test seams (not part of the Host layer shape).
    ...{
      _entries: entries,
      _includes: includes,
      _restrictions: restrictions,
    },
  } as Layer
}

function agent(id: string, options: { parent?: string; events?: string[] } = {}): FakeAgent {
  const shadowEntries: ShadowRegistration[] = []
  const layer = makeLayer()
  const value: FakeAgent = {
    id,
    session: {
      id,
      ...options.parent === undefined ? {} : { parentSession: options.parent },
      snapshotEvents: () => (options.events ?? []).map(type => ({ type })),
    },
    shadowEntries,
    get shadows() {
      return shadowEntries.map(entry => entry.definition)
    },
    layer,
    ctx: {
      tools: {
        register(definition, ...rest) {
          const entry: ShadowRegistration = {
            definition,
            ...rest.length === 0 ? {} : { options: rest[0] },
          }
          entriesOf(layer).set(definition.name, definition)
          shadowEntries.push(entry)
          return () => {
            const index = shadowEntries.indexOf(entry)
            if (index >= 0) shadowEntries.splice(index, 1)
            if (entriesOf(layer).get(definition.name) === definition) entriesOf(layer).delete(definition.name)
          }
        },
      },
      effect(fn) { return fn() },
    },
  }
  return value
}

/** Test-only access to a layer's backing tables. */
function entriesOf(layer: Layer): Map<string, Definition> {
  return (layer as unknown as { _entries: Map<string, Definition> })._entries
}
function includesOf(layer: Layer): ConditionalRegistry[] {
  return (layer as unknown as { _includes: ConditionalRegistry[] })._includes
}
function restrictionsOf(layer: Layer): Array<{ allow?: Set<string>; deny?: Set<string> }> {
  return (layer as unknown as { _restrictions: Array<{ allow?: Set<string>; deny?: Set<string> }> })._restrictions
}

function layerAdmits(layer: Layer, name: string): boolean {
  for (const restriction of restrictionsOf(layer)) {
    if (restriction.allow !== undefined && !restriction.allow.has(name)) return false
    if (restriction.deny !== undefined && restriction.deny.has(name)) return false
  }
  return true
}

function candidatesOf(layer: Layer, scope: object | undefined): Map<string, Definition> {
  const candidates = new Map<string, Definition>()
  for (const [name, value] of layer.tools.entries()) candidates.set(name, value)
  for (const source of includesOf(layer)) {
    for (const value of source.getAll(scope)) candidates.set(value.name, value)
  }
  return candidates
}

interface Harness {
  service: {
    getAll(scope?: object): readonly Definition[]
    get(name: string, scope?: object): Definition | undefined
    layers: {
      global: Layer
      readonly scoped: ReadonlyMap<object, Layer>
      peek(scope: object | undefined): Layer | undefined
      chainLayers(scope: object | undefined): Layer[]
    }
  }
  create(agentValue: FakeAgent): void
  changeTools(next: Definition[]): void
  sessionEvent(session: { id: string }): void
  run(agentValue: FakeAgent, input: string): { kind: string; text: string }
  addScoped(agentValue: FakeAgent, value: Definition): void
  restrict(agentValue: FakeAgent, restriction: { allow?: string[]; deny?: string[] }): void
  unshiftRestrictions(agentValue: FakeAgent): void
  globalInclude(source: ConditionalRegistry): void
  visible(agentValue: FakeAgent): readonly Definition[]
  readChoice(sessionId: string): { enabled: boolean } | undefined
}

function harness(config: { enabledByDefault?: boolean } = {}): Harness {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const agents = new Map<string, FakeAgent>()
  const globalLayer = makeLayer()
  const globalDefinitions = entriesOf(globalLayer)
  const scoped = new Map<object, Layer>()
  let command: { handler: (input: { agent: FakeAgent; rawInput: string }) => { kind: string; text: string } } | undefined

  const layerFor = (scope: object): Layer => {
    let layer = scoped.get(scope)
    if (layer === undefined) {
      layer = (scope as FakeAgent).layer
      scoped.set(scope, layer)
    }
    return layer
  }

  const visibleMap = (scope?: object): Map<string, Definition> => {
    const inherited = candidatesOf(globalLayer, scope)
    const chain = scope === undefined ? [] : [layerFor(scope)]
    for (const layer of chain) {
      if (scope === undefined || layer === scoped.get(scope)) continue
      for (const [name, value] of candidatesOf(layer, scope)) inherited.set(name, value)
    }
    const visible = new Map<string, Definition>()
    for (const [name, value] of inherited) {
      if (chain.every(layer => layerAdmits(layer, name))) visible.set(name, value)
    }
    if (scope !== undefined) {
      const own = layerFor(scope)
      for (const [name, value] of candidatesOf(own, scope)) visible.set(name, value)
    }
    return visible
  }

  const service = {
    getAll(scope?: object): readonly Definition[] {
      return [...visibleMap(scope).values()]
    },
    get(name: string, scope?: object): Definition | undefined {
      return visibleMap(scope).get(name)
    },
    layers: {
      global: globalLayer,
      get scoped() {
        return scoped as ReadonlyMap<object, Layer>
      },
      peek(scope: object | undefined) {
        return scope === undefined ? undefined : scoped.get(scope) ?? (scope as FakeAgent).layer
      },
      chainLayers(scope: object | undefined) {
        return scope === undefined ? [] : [layerFor(scope)]
      },
    },
  }

  const ctx = {
    tools: service,
    logger: { warn: () => {} },
    on(event: string, listener: (...args: unknown[]) => void) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
    },
    inject(names: readonly string[], callback: (scope: {
      agents?: { get: (id: string) => FakeAgent | undefined }
      commands?: { register: (value: never) => void }
    }) => void) {
      const scope: Parameters<typeof callback>[0] = {}
      if (names.includes('agents')) scope.agents = { get: id => agents.get(id) }
      if (names.includes('commands')) {
        scope.commands = {
          register(value: never) {
            command = value as never
            return () => {}
          },
        }
      }
      callback(scope)
    },
  }

  apply(ctx as never, config)

  return {
    service,
    create(agentValue) {
      agents.set(agentValue.id, agentValue)
      scoped.set(agentValue, agentValue.layer)
      for (const listener of listeners.get('agent/created') ?? []) listener({ agent: agentValue })
    },
    changeTools(next) {
      globalDefinitions.clear()
      for (const value of next) globalDefinitions.set(value.name, value)
      for (const listener of listeners.get('tools/change') ?? []) listener()
    },
    sessionEvent(session) {
      for (const listener of listeners.get('session/event') ?? []) listener(session, { type: 'test' })
    },
    run(agentValue, input) {
      if (command === undefined) throw new Error('command was not registered')
      return command.handler({ agent: agentValue, rawInput: input })
    },
    addScoped(agentValue, value) {
      entriesOf(agentValue.layer).set(value.name, value)
      for (const listener of listeners.get('tools/change') ?? []) listener()
    },
    restrict(agentValue, restriction) {
      restrictionsOf(agentValue.layer).push({
        ...restriction.allow === undefined ? {} : { allow: new Set(restriction.allow) },
        ...restriction.deny === undefined ? {} : { deny: new Set(restriction.deny) },
      })
    },
    unshiftRestrictions(agentValue) {
      restrictionsOf(agentValue.layer).length = 0
    },
    globalInclude(source) {
      includesOf(globalLayer).push(source)
      for (const listener of listeners.get('tools/change') ?? []) listener()
    },
    visible(agentValue) {
      return service.getAll(agentValue)
    },
    readChoice(sessionId) {
      return readChoice(sessionId, home)
    },
  }
}

let home: string
let previousHome: string | undefined

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'desc-inject-rc3-'))
  previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
})

afterEach(() => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
})

describe('desc-inject on DSH 0.3.0-rc.3 registry reads', () => {
  it('registers a shadow with one argument (no removed `{ when }` option)', async () => {
    const plugin = harness({ enabledByDefault: true })
    const probe = definition('acme_widget_create')
    plugin.changeTools([probe])
    const session = agent('rc3-shadow')
    plugin.create(session)

    expect(session.shadowEntries).toHaveLength(1)
    expect(session.shadowEntries[0]?.options).toBeUndefined()
    const shadow = session.shadowEntries[0]?.definition
    expect(shadow?.parameters.properties).toHaveProperty(PARAM_NAME)
    await shadow?.execute({ text: 'hello', [PARAM_NAME]: 'why' })
    expect(probe.received).toEqual({ text: 'hello' })
  })

  it('follows an AgentToolRegistry tool per Agent and withdraws the shadow when it is removed', () => {
    const plugin = harness({ enabledByDefault: true })
    const commanderTool = definition('commander_task_create')
    const conditional = makeConditionalRegistry([commanderTool])
    plugin.globalInclude(conditional)
    const commander = agent('session-commander')
    const worker = agent('session-worker')
    plugin.create(commander)
    plugin.create(worker)
    conditional.set(commander, ['commander_task_create'])
    conditional.set(worker, [])

    // Before the provider adds the tool, neither Agent has it (nothing to shadow).
    expect(commander.shadows).toHaveLength(0)
    expect(worker.shadows).toHaveLength(0)

    plugin.sessionEvent(commander.session)
    expect(commander.shadows.map(value => value.name)).toEqual(['commander_task_create'])
    expect(worker.shadows).toHaveLength(0)
    expect(plugin.visible(worker).map(value => value.name)).not.toContain('commander_task_create')

    // Withdrawn by the provider: the shadow must be disposed or the audit
    // would re-expose a tool the Host hid from this Agent.
    conditional.set(commander, [])
    plugin.sessionEvent(commander.session)
    expect(commander.shadows).toHaveLength(0)
    expect(plugin.visible(commander).map(value => value.name)).not.toContain('commander_task_create')
    expect(plugin.visible(worker).map(value => value.name)).not.toContain('commander_task_create')

    conditional.set(commander, ['commander_task_create'])
    plugin.sessionEvent(commander.session)
    expect(commander.shadows.map(value => value.name)).toEqual(['commander_task_create'])
    expect((commander.shadows[0]?.parameters.properties as Record<string, unknown>)).toHaveProperty(PARAM_NAME)
  })

  it('does not bypass tools.restrict(): a denied inherited tool loses its shadow', () => {
    const plugin = harness({ enabledByDefault: true })
    plugin.changeTools([definition('acme_widget_create')])
    const session = agent('session-restricted')
    plugin.create(session)
    expect(session.shadows.map(value => value.name)).toEqual(['acme_widget_create'])

    plugin.restrict(session, { deny: ['acme_widget_create'] })
    plugin.sessionEvent(session.session)
    expect(session.shadows).toHaveLength(0)
    expect(plugin.visible(session).map(value => value.name)).not.toContain('acme_widget_create')

    plugin.unshiftRestrictions(session)
    plugin.sessionEvent(session.session)
    expect(session.shadows.map(value => value.name)).toEqual(['acme_widget_create'])
  })

  it('decorates an Agent-own-layer definition in place and does not shadow it', async () => {
    const plugin = harness({ enabledByDefault: true })
    const scoped = definition('mcp__order-center__purchase_requisition_start')
    const session = agent('session-scoped')
    plugin.create(session)
    plugin.addScoped(session, scoped)

    expect(session.shadows).toHaveLength(0)
    expect(scoped.parameters.properties).toHaveProperty(PARAM_NAME)
    await scoped.execute({ text: 'hello', [PARAM_NAME]: 'why' })
    expect(scoped.received).toEqual({ text: 'hello' })
  })

  it('rebuilds a shadow when the owning plugin replaces its definition', () => {
    const plugin = harness({ enabledByDefault: true })
    const first = definition('acme_widget_create')
    plugin.changeTools([first])
    const session = agent('session-replace')
    plugin.create(session)
    expect(session.shadows).toHaveLength(1)
    expect(session.shadowEntries[0]?.definition).not.toBe(first)

    const second = definition('acme_widget_create')
    plugin.changeTools([second])
    expect(session.shadows).toHaveLength(1)
    const shadow = session.shadowEntries[0]?.definition
    expect(shadow).not.toBe(first)
    expect(shadow?.parameters.properties).toHaveProperty(PARAM_NAME)
  })

  it('does not call the removed definitions()/view()/schemas() faces', () => {
    const plugin = harness({ enabledByDefault: true })
    const service = plugin.service as unknown as Record<string, unknown>
    expect(service.definitions).toBeUndefined()
    expect(service.view).toBeUndefined()
    expect(service.schemas).toBeUndefined()
    expect(typeof service.getAll).toBe('function')
    expect(typeof service.get).toBe('function')

    plugin.changeTools([definition('acme_widget_create')])
    const session = agent('session-read-face')
    plugin.create(session)
    expect(session.shadows).toHaveLength(1)
    expect(plugin.run(session, 'status')).toEqual({ kind: 'success', text: 'on' })
    expect(plugin.readChoice('session-read-face')).toBeUndefined()
  })

  it('keeps the injected marker and strips the audit parameter from the source body', async () => {
    const plugin = harness({ enabledByDefault: true })
    const probe = definition('mcp__probe__probe')
    plugin.changeTools([probe])
    const session = agent('session-marker')
    plugin.create(session)
    const schema = session.shadows[0]?.parameters as { properties: Record<string, { description?: string }> }
    expect(schema.properties[PARAM_NAME]?.description).toBe(MARKER)
    await session.shadows[0]?.execute({ text: 'payload', [PARAM_NAME]: 'audit text' })
    expect(probe.received).toEqual({ text: 'payload' })
  })
})
