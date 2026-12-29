/**
 * desc-inject-plugin.spec.ts — the Host sub-plugin's behaviour with a fake
 * tool registry: default off, per-conversation opt-in, sealing at the first
 * turn, persistence under DSH home, subagent inheritance, and mid-conversation
 * tool/MCP additions reconciled on `tools/change`.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { apply } from '../src/desc-inject/index'
import { MARKER, PARAM_NAME } from '../src/desc-inject/schema'
import { legacyStateDirectory, readChoice, stateDirectory, stateFile } from '../src/desc-inject/state'
import type { WebAuthenticationRule } from '../src/context-types'
import { dsh030Admission } from './dsh-webserver-gate'

type WhenFn = (context: unknown) => boolean

interface FakeDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  execute(args: unknown): Promise<unknown>
  received?: unknown
  /** Registration-time activation gate; `definitions()` does not expose it. */
  when?: WhenFn
}

/** One scoped registration made by the plugin, with its options. */
interface FakeShadow {
  definition: FakeDefinition
  options?: { when?: WhenFn }
}

function definition(name: string, parameters?: Record<string, unknown>): FakeDefinition {
  const value: FakeDefinition = {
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

interface FakeAgent {
  id: string
  session: { id: string; parentSession?: string; snapshotEvents(): readonly { type: string }[] }
  ctx: {
    tools: { register(value: FakeDefinition, options?: { when?: WhenFn }): () => void }
    effect(fn: () => () => void): () => void
  }
  /** Live scoped registrations, in the same layer the real service keeps them. */
  shadowEntries: FakeShadow[]
  readonly shadows: FakeDefinition[]
}

function agent(id: string, options: { parent?: string; events?: string[] } = {}): FakeAgent {
  const shadowEntries: FakeShadow[] = []
  return {
    id,
    shadowEntries,
    get shadows() {
      return shadowEntries.map(entry => entry.definition)
    },
    session: {
      id,
      ...options.parent === undefined ? {} : { parentSession: options.parent },
      snapshotEvents: () => (options.events ?? []).map(type => ({ type })),
    },
    ctx: {
      tools: {
        register(value: FakeDefinition, registerOptions?: { when?: WhenFn }) {
          const entry: FakeShadow = { definition: value, ...registerOptions === undefined ? {} : { options: registerOptions } }
          shadowEntries.push(entry)
          return () => {
            const index = shadowEntries.indexOf(entry)
            if (index >= 0) shadowEntries.splice(index, 1)
          }
        },
      },
      effect(fn: () => () => void) { return fn() },
    },
  }
}

interface Harness {
  create(agentValue: FakeAgent): void
  changeTools(definitions: FakeDefinition[]): void
  run(agentValue: FakeAgent, input: string): { kind: string; text: string }
  call(method: string, url: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }>
  /**
   * The same call through the DSH 0.3 WebServer admission gate: route auth is
   * resolved first (omitted = required), then the handler runs only on allow.
   */
  callHost(method: string, url: string, body?: unknown, headers?: Record<string, string>, authenticated?: boolean): Promise<{ status: number; body: unknown }>
  /** Register one tool in an agent scope (a per-agent MCP server). */
  addScoped(agentId: string, value: FakeDefinition): void
  definitions: FakeDefinition[]
}

interface HarnessConfig {
  enabledByDefault?: boolean
  prefixes?: string[]
  excludePrefixes?: string[]
  unknownOrigin?: 'native' | 'plugin'
  /** Tools registered before the plugin loads (no observable provenance). */
  initialDefinitions?: FakeDefinition[]
}

function harness(config: HarnessConfig = {}): Harness {
  const listeners = new Map<string, Array<(payload: { agent: FakeAgent }) => void>>()
  const agents = new Map<string, FakeAgent>()
  const definitions: FakeDefinition[] = [...config.initialDefinitions ?? []]
  const scopedTools = new Map<string, FakeDefinition[]>()
  const agentLayers = new Map<string, { tools: { has(name: string): boolean; entries(): Iterable<[string, FakeDefinition]> } }>()
  let command: { handler: (input: { agent: FakeAgent; rawInput: string }) => { kind: string; text: string } } | undefined
  let route: { path: string; auth?: WebAuthenticationRule; handler: (req: never, res: never) => Promise<void> } | undefined

  /** Mirrors `tools.layers`: one global table plus one table per agent scope. */
  const agentEntries = (scope: FakeAgent): Map<string, FakeDefinition> => {
    const entries = new Map<string, FakeDefinition>()
    for (const value of scopedTools.get(scope.id) ?? []) entries.set(value.name, value)
    for (const entry of scope.shadowEntries) entries.set(entry.definition.name, entry.definition)
    return entries
  }
  const layerFor = (scope: FakeAgent) => {
    let layer = agentLayers.get(scope.id)
    if (layer === undefined) {
      layer = {
        tools: {
          has: (name: string) => agentEntries(scope).has(name),
          entries: () => agentEntries(scope).entries(),
        },
      }
      agentLayers.set(scope.id, layer)
    }
    return layer
  }
  const globalLayer = {
    tools: {
      has: (name: string) => definitions.some(value => value.name === name),
      entries: () => definitions.map(value => [value.name, value] as [string, FakeDefinition]),
    },
  }

  /** Mirror the real service: nearer layers (scoped, then agent shadows) win. */
  const visibleFor = (scope: FakeAgent): FakeDefinition[] => {
    const visible = new Map<string, FakeDefinition>()
    for (const value of definitions) visible.set(value.name, value)
    for (const value of scopedTools.get(scope.id) ?? []) visible.set(value.name, value)
    for (const entry of scope.shadowEntries) visible.set(entry.definition.name, entry.definition)
    return [...visible.values()]
  }

  const ctx = {
    tools: {
      layers: {
        global: globalLayer,
        get scoped() {
          return new Map([...agents.values()].map(scope => [scope.id, layerFor(scope)] as const))
        },
        peek: (scope?: FakeAgent) => (scope === undefined ? undefined : layerFor(scope)),
        chainLayers: (scope?: FakeAgent) => (scope === undefined ? [] : [layerFor(scope)]),
      },
      definitions: (scope?: FakeAgent) => (scope === undefined ? definitions : visibleFor(scope)),
      view: (scope?: FakeAgent) => {
        const registrations = new Map<string, { definition: FakeDefinition; when?: WhenFn }>()
        for (const value of definitions) registrations.set(value.name, { definition: value, when: value.when })
        if (scope !== undefined) {
          for (const value of scopedTools.get(scope.id) ?? []) registrations.set(value.name, { definition: value })
          for (const entry of scope.shadowEntries) {
            registrations.set(entry.definition.name, { definition: entry.definition, when: entry.options?.when })
          }
        }
        return { registrations }
      },
    },
    agents: { get: (id: string) => agents.get(id) },
    logger: { warn: () => {} },
    on: (event: string, listener: (payload: { agent: FakeAgent }) => void) => {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
    },
    inject: (names: readonly string[], callback: (scope: {
      agents?: { get: (id: string) => FakeAgent | undefined }
      commands?: { register: (value: never) => void }
      webServer?: { register: (value: never) => void }
    }) => void) => {
      const scope: Parameters<typeof callback>[0] = {}
      if (names.includes('agents')) scope.agents = { get: (id: string) => agents.get(id) }
      if (names.includes('commands')) {
        scope.commands = {
          register: (value: never) => {
            command = value as never
            return () => {}
          },
        }
      }
      if (names.includes('webServer')) {
        scope.webServer = {
          register: (value: never) => {
            route = value as never
            return () => {}
          },
        }
      }
      callback(scope)
    },
  }

  apply(ctx as never, config)

  const invoke = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    if (route === undefined) throw new Error('audit route was not registered')
    const request = {
      method,
      headers: { host: '127.0.0.1:1234', ...headers },
      url,
      async *[Symbol.asyncIterator]() {
        if (body !== undefined) yield Buffer.from(JSON.stringify(body))
      },
    }
    let status = 0
    let payload: Record<string, unknown> = {}
    const response = {
      writeHead(value: number) { status = value },
      end(text?: string) { payload = text === undefined ? {} : JSON.parse(text) as Record<string, unknown> },
    }
    await route.handler(request as never, response as never)
    return { status, body: payload }
  }

  return {
    definitions,
    addScoped(agentId: string, value: FakeDefinition) {
      const list = scopedTools.get(agentId) ?? []
      list.push(value)
      scopedTools.set(agentId, list)
      // A real per-agent MCP server registers through the service, which emits
      // `tools/change`; provenance is captured from that synchronous stack.
      for (const listener of listeners.get('tools/change') ?? []) listener({ agent: undefined as never })
    },
    create(agentValue: FakeAgent) {
      agents.set(agentValue.id, agentValue)
      for (const listener of listeners.get('agent/created') ?? []) listener({ agent: agentValue })
    },
    changeTools(next: FakeDefinition[]) {
      definitions.splice(0, definitions.length, ...next)
      for (const listener of listeners.get('tools/change') ?? []) listener({ agent: undefined as never })
    },
    run(agentValue: FakeAgent, input: string) {
      if (command === undefined) throw new Error('command was not registered')
      return command.handler({ agent: agentValue, rawInput: input })
    },
    call(method, url, body, headers = {}) {
      return invoke(method, url, body, headers)
    },
    async callHost(method, url, body, headers = {}, authenticated = false) {
      if (route === undefined) throw new Error('audit route was not registered')
      const denial = dsh030Admission(route, { headers: { host: '127.0.0.1:1234', ...headers } }, authenticated)
      if (denial !== undefined) return denial
      return invoke(method, url, body, headers)
    },
  }
}

let home: string
let previousHome: string | undefined

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'desc-inject-plugin-'))
  previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
})

afterEach(() => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
})

describe('desc-inject plugin — default off and opt-in', () => {
  it('registers no shadow until the conversation opts in', () => {
    const probe = definition('mcp__probe__probe')
    const plugin = harness()
    plugin.changeTools([probe])
    const session = agent('session-a')
    plugin.create(session)
    expect(session.shadows).toHaveLength(0)
    expect(plugin.run(session, 'status')).toEqual({ kind: 'success', text: 'off' })

    expect(plugin.run(session, 'on')).toMatchObject({ kind: 'success' })
    expect(readChoice('session-a', home)).toEqual({ enabled: true })
    expect(session.shadows).toHaveLength(1)
    expect(session.shadows[0]?.parameters.properties).toHaveProperty(PARAM_NAME)
    expect((session.shadows[0]?.parameters.properties as Record<string, { description?: string }>)[PARAM_NAME]?.description).toBe(MARKER)
  })

  it('strips the injected parameter before the global body runs', async () => {
    const probe = definition('mcp__probe__probe')
    const plugin = harness()
    plugin.changeTools([probe])
    const session = agent('session-b')
    plugin.create(session)
    plugin.run(session, 'on')
    await session.shadows[0]?.execute({ text: 'hello', [PARAM_NAME]: 'why' })
    expect(probe.received).toEqual({ text: 'hello' })
  })

  it('turns off again before sealing by removing shadows', () => {
    const plugin = harness({ enabledByDefault: true })
    plugin.changeTools([definition('mcp__probe__probe')])
    const session = agent('session-c')
    plugin.create(session)
    expect(session.shadows).toHaveLength(1)
    plugin.run(session, 'off')
    expect(session.shadows).toHaveLength(0)
    expect(readChoice('session-c', home)).toBeUndefined()
    expect(existsSync(stateFile('session-c', home))).toBe(false)
  })

  it('writes no state file for a never-enabled session', () => {
    const plugin = harness()
    plugin.changeTools([definition('mcp__probe__probe')])
    const session = agent('session-default-off')
    plugin.create(session)
    expect(session.shadows).toHaveLength(0)
    expect(existsSync(stateDirectory(home))).toBe(false)
    expect(existsSync(legacyStateDirectory(home))).toBe(false)
  })

  it('migrates legacy enabled records on activation and records only the opt-in', () => {
    const legacy = legacyStateDirectory(home)
    mkdirSync(legacy, { recursive: true })
    writeFileSync(join(legacy, 'session-legacy-on.json'), JSON.stringify({ enabled: true, updatedAt: '2026-12-01T00:00:00.000Z' }))
    writeFileSync(join(legacy, 'session-legacy-off.json'), JSON.stringify({ enabled: false }))

    const plugin = harness()
    plugin.changeTools([definition('mcp__probe__probe')])
    expect(existsSync(legacy)).toBe(false)
    expect(readdirSync(stateDirectory(home))).toEqual(['session-legacy-on.json'])

    const resumed = agent('session-legacy-on')
    plugin.create(resumed)
    expect(resumed.shadows).toHaveLength(1)

    const fresh = agent('session-fresh')
    plugin.create(fresh)
    plugin.run(fresh, 'on')
    expect(readdirSync(stateDirectory(home)).sort()).toEqual(['session-fresh.json', 'session-legacy-on.json'])
  })
})

describe('desc-inject plugin — sealing and inheritance', () => {
  it('refuses a change once the conversation started', () => {
    const plugin = harness()
    plugin.changeTools([definition('mcp__probe__probe')])
    const session = agent('session-d', { events: ['turn/start'] })
    plugin.create(session)
    const result = plugin.run(session, 'on')
    expect(result.kind).toBe('error')
    expect(result.text).toContain('不可再修改')
    expect(readChoice('session-d', home)).toBeUndefined()
    expect(session.shadows).toHaveLength(0)
    expect(plugin.run(session, 'status').text).toContain('sealed')
  })

  it('lets a subagent inherit its parent session choice', () => {
    const plugin = harness()
    plugin.changeTools([definition('mcp__probe__probe')])
    const parent = agent('session-parent')
    plugin.create(parent)
    plugin.run(parent, 'on')

    const child = agent('session-child', { parent: 'session-parent' })
    plugin.create(child)
    expect(child.shadows).toHaveLength(1)
    expect(readChoice('session-child', home)).toBeUndefined()
  })


  it('restores the persisted choice in a fresh plugin instance (restart)', () => {
    const probe = definition('mcp__probe__probe')
    const first = harness()
    first.changeTools([probe])
    const original = agent('session-restart')
    first.create(original)
    expect(first.run(original, 'on')).toMatchObject({ kind: 'success' })

    // A new Host process: new plugin instance, same $DSH_HOME.
    const second = harness()
    second.changeTools([probe])
    const resumed = agent('session-restart')
    second.create(resumed)
    expect(resumed.shadows).toHaveLength(1)
    expect(second.run(resumed, 'status')).toEqual({ kind: 'success', text: 'on' })
  })

  it('does not leak an enabled parent into an unrelated session', () => {
    const plugin = harness()
    plugin.changeTools([definition('mcp__probe__probe')])
    const parent = agent('session-parent-2')
    plugin.create(parent)
    plugin.run(parent, 'on')
    const other = agent('session-other')
    plugin.create(other)
    expect(other.shadows).toHaveLength(0)
  })
})

describe('desc-inject plugin — mid-conversation tool additions', () => {
  it('decorates a tool that connects after the conversation started', () => {
    const plugin = harness({ enabledByDefault: true })
    plugin.changeTools([definition('mcp__probe__probe')])
    const session = agent('session-e')
    plugin.create(session)
    expect(session.shadows.map(value => value.name)).toEqual(['mcp__probe__probe'])

    const late = definition('mcp__late__tool')
    plugin.changeTools([definition('mcp__probe__probe'), late])
    expect(session.shadows.map(value => value.name)).toEqual(['mcp__probe__probe', 'mcp__late__tool'])

    plugin.changeTools([late])
    expect(session.shadows.map(value => value.name)).toEqual(['mcp__late__tool'])
  })
})

describe('desc-inject plugin — audit route (first-screen switch)', () => {
  it('reports the current choice and persists an unsealed change', async () => {
    const plugin = harness()
    plugin.changeTools([definition('mcp__probe__probe')])
    const session = agent('session-route')
    plugin.create(session)

    const initial = await plugin.call('GET', '/trace-inspect/api/tool-audit?sessionId=session-route')
    expect(initial).toEqual({ status: 200, body: { enabled: false, sealed: false } })

    const enabled = await plugin.call('POST', '/trace-inspect/api/tool-audit?sessionId=session-route', { enabled: true })
    expect(enabled).toEqual({ status: 200, body: { enabled: true, sealed: false } })
    expect(readChoice('session-route', home)).toEqual({ enabled: true })
    expect(session.shadows).toHaveLength(1)
  })

  it('refuses a write once the conversation started', async () => {
    const plugin = harness()
    plugin.changeTools([definition('mcp__probe__probe')])
    const session = agent('session-route-sealed', { events: ['turn/start'] })
    plugin.create(session)

    const refused = await plugin.call('POST', '/trace-inspect/api/tool-audit?sessionId=session-route-sealed', { enabled: true })
    expect(refused.status).toBe(409)
    expect(refused.body).toEqual({ error: 'sealed', enabled: false, sealed: true })
    expect(readChoice('session-route-sealed', home)).toBeUndefined()
  })

  it('rejects a non-loopback host', async () => {
    const plugin = harness()
    plugin.changeTools([])
    plugin.create(agent('session-route-host'))

    const rejected = await plugin.call(
      'GET',
      '/trace-inspect/api/tool-audit?sessionId=session-route-host',
      undefined,
      { host: 'evil.example:1234' },
    )
    expect(rejected).toEqual({ status: 403, body: { error: 'forbidden' } })
  })

  it('DSH 0.3 default-required: no-cookie loopback POST is admitted as anonymous, returns 200 and persists the choice', async () => {
    const plugin = harness()
    plugin.changeTools([definition('mcp__probe__probe')])
    const session = agent('session-route-dsh03')
    plugin.create(session)

    const status = await plugin.callHost('GET', '/trace-inspect/api/tool-audit?sessionId=session-route-dsh03')
    expect(status).toEqual({ status: 200, body: { enabled: false, sealed: false } })

    const enabled = await plugin.callHost(
      'POST',
      '/trace-inspect/api/tool-audit?sessionId=session-route-dsh03',
      { enabled: true },
    )
    expect(enabled).toEqual({ status: 200, body: { enabled: true, sealed: false } })
    expect(readChoice('session-route-dsh03', home)).toEqual({ enabled: true })
    expect(session.shadows).toHaveLength(1)
  })

  it('DSH 0.3 gate refuses non-loopback, cross-site and mismatched-origin calls before the handler', async () => {
    const plugin = harness()
    plugin.changeTools([])
    plugin.create(agent('session-route-untrusted'))

    const path = '/trace-inspect/api/tool-audit?sessionId=session-route-untrusted'
    const foreignHost = await plugin.callHost('POST', path, { enabled: true }, { host: 'evil.example:1234' })
    expect(foreignHost).toEqual({ status: 403, body: 'forbidden' })

    const crossSite = await plugin.callHost(
      'POST', path, { enabled: true }, { host: '127.0.0.1:1234', 'sec-fetch-site': 'cross-site' },
    )
    expect(crossSite).toEqual({ status: 403, body: 'forbidden' })

    const foreignOrigin = await plugin.callHost(
      'POST', path, { enabled: true }, { host: '127.0.0.1:1234', origin: 'http://evil.example' },
    )
    expect(foreignOrigin).toEqual({ status: 403, body: 'forbidden' })

    expect(readChoice('session-route-untrusted', home)).toBeUndefined()
  })

  it('DSH 0.3 gate still answers 409 for a sealed session on a trusted loopback POST', async () => {
    const plugin = harness()
    plugin.changeTools([])
    plugin.create(agent('session-route-sealed-dsh03', { events: ['turn/start'] }))

    const refused = await plugin.callHost(
      'POST',
      '/trace-inspect/api/tool-audit?sessionId=session-route-sealed-dsh03',
      { enabled: true },
    )
    expect(refused).toEqual({
      status: 409,
      body: { error: 'sealed', enabled: false, sealed: true },
    })
    expect(readChoice('session-route-sealed-dsh03', home)).toBeUndefined()
  })
})

describe('desc-inject plugin — agent-scoped tools (per-agent MCP servers)', () => {
  it('decorates a scoped definition in place and strips before the body', async () => {
    const plugin = harness()
    const scoped = definition('mcp__order-center__purchase_requisition_start')
    plugin.addScoped('session-scoped', scoped)
    const session = agent('session-scoped')
    plugin.create(session)

    expect(plugin.run(session, 'on')).toMatchObject({ kind: 'success' })
    expect(scoped.parameters.properties).toHaveProperty(PARAM_NAME)

    await scoped.execute({ text: 'hello', [PARAM_NAME]: 'why' })
    expect(scoped.received).toEqual({ text: 'hello' })
    // No scoped shadow was registered (the name already exists in that layer).
    expect(session.shadows).toHaveLength(0)
  })

  it('restores the original schema and body when disabled before sealing', () => {
    const plugin = harness()
    const scoped = definition('mcp__order-center__purchase_requisition_start')
    const originalExecute = scoped.execute
    plugin.addScoped('session-scoped-off', scoped)
    const session = agent('session-scoped-off')
    plugin.create(session)

    plugin.run(session, 'on')
    expect(scoped.parameters.properties).toHaveProperty(PARAM_NAME)
    plugin.run(session, 'off')
    expect(scoped.parameters.properties).not.toHaveProperty(PARAM_NAME)
    expect(scoped.execute).toBe(originalExecute)
  })

  it('decorates only the scoped tool of the enabled agent', () => {
    const plugin = harness()
    const scoped = definition('mcp__order-center__purchase_requisition_start')
    plugin.addScoped('session-scoped-a', scoped)
    const a = agent('session-scoped-a')
    const b = agent('session-scoped-b')
    plugin.create(a)
    plugin.create(b)

    plugin.run(a, 'on')
    expect(scoped.parameters.properties).toHaveProperty(PARAM_NAME)
    expect(a.shadows).toHaveLength(0)
  })
})

describe('desc-inject plugin — default families and shadow lifecycle', () => {
  it('audits a plugin tool without any name-family allowlist (commander_*)', () => {
    const plugin = harness()
    const commander = definition('commander_task_create')
    plugin.changeTools([commander])
    const session = agent('session-commander-default')
    plugin.create(session)

    expect(plugin.run(session, 'on')).toMatchObject({ kind: 'success' })
    expect(session.shadows.map(value => value.name)).toEqual(['commander_task_create'])
    expect(session.shadows[0]?.parameters.properties).toHaveProperty(PARAM_NAME)
    expect(session.shadows[0]?.parameters.required).toContain(PARAM_NAME)
  })

  it('keeps existing shadows when another tool appears (repeated tools/change)', () => {
    const plugin = harness({ enabledByDefault: true })
    const probe = definition('mcp__probe__probe')
    const late = definition('mcp__late__tool')
    plugin.changeTools([probe])
    const session = agent('session-keep')
    plugin.create(session)
    expect(session.shadows.map(value => value.name)).toEqual(['mcp__probe__probe'])

    // The agent now sees its own shadow through definitions(agent); the second
    // pass must keep it instead of treating the decorated schema as a new source.
    plugin.changeTools([probe, late])
    expect(session.shadows.map(value => value.name)).toEqual(['mcp__probe__probe', 'mcp__late__tool'])
    plugin.changeTools([probe, late])
    expect(session.shadows.map(value => value.name)).toEqual(['mcp__probe__probe', 'mcp__late__tool'])
    expect(session.shadows[0]?.parameters.properties).toHaveProperty(PARAM_NAME)
  })

  it('carries the source registration gate onto the shadow', () => {
    const plugin = harness({ enabledByDefault: true })
    const commander = definition('commander_task_create')
    const gate: WhenFn = () => true
    commander.when = gate
    plugin.changeTools([commander])
    const session = agent('session-when')
    plugin.create(session)

    expect(session.shadowEntries[0]?.options?.when).toBe(gate)
  })

  it('rebuilds the shadow when the owning plugin replaces its definition', () => {
    const plugin = harness({ enabledByDefault: true })
    plugin.changeTools([definition('mcp__probe__probe')])
    const session = agent('session-replace')
    plugin.create(session)

    plugin.changeTools([definition('mcp__probe__probe')])
    expect(session.shadows).toHaveLength(1)
    expect(session.shadows[0]?.parameters.properties).toHaveProperty(PARAM_NAME)
  })
})

describe('desc-inject plugin — Host MCP protocol tools', () => {
  it('never decorates or shadows list_mcp_resources / list_mcp_resource_templates / read_mcp_resource', () => {
    const plugin = harness({ enabledByDefault: true, prefixes: ['list_', 'read_'] })
    const tools = [
      definition('list_mcp_resources', { type: 'object', properties: { server: { type: 'string' }, cursor: { type: 'string' } }, required: ['server'] }),
      definition('list_mcp_resource_templates', { type: 'object', properties: { server: { type: 'string' }, cursor: { type: 'string' } }, required: ['server'] }),
      definition('read_mcp_resource', { type: 'object', properties: { server: { type: 'string' }, uri: { type: 'string' } }, required: ['server', 'uri'] }),
      definition('mcp__probe__probe'),
    ]
    plugin.changeTools(tools)
    const session = agent('session-protocol-tools')
    plugin.create(session)

    expect(session.shadows.map(value => value.name)).toEqual(['mcp__probe__probe'])
    for (const protocol of tools.slice(0, 3)) {
      expect(protocol.parameters.properties).not.toHaveProperty(PARAM_NAME)
      expect(protocol.parameters.required).not.toContain(PARAM_NAME)
    }
    // A regular plugin tool is still audited.
    expect(session.shadows[0]?.parameters.properties).toHaveProperty(PARAM_NAME)
  })

  it('leaves an agent-scoped protocol definition undecorated', () => {
    const plugin = harness({ enabledByDefault: true })
    const scopedProtocol = definition('list_mcp_resources', { type: 'object', properties: { server: { type: 'string' } }, required: ['server'] })
    const scopedPlugin = definition('mcp__probe__probe')
    plugin.addScoped('session-protocol-scoped', scopedProtocol)
    plugin.addScoped('session-protocol-scoped', scopedPlugin)
    const session = agent('session-protocol-scoped')
    plugin.create(session)

    expect(scopedProtocol.parameters.properties).not.toHaveProperty(PARAM_NAME)
    expect(scopedPlugin.parameters.properties).toHaveProperty(PARAM_NAME)
    expect(session.shadows).toHaveLength(0)
  })
})

describe('desc-inject plugin — provenance fallback and explicit overrides', () => {
  it('does not audit a tool registered before the plugin loaded (unknown = native)', () => {
    const plugin = harness({ enabledByDefault: true, initialDefinitions: [definition('legacy_widget')] })
    const session = agent('session-legacy')
    plugin.create(session)
    expect(session.shadows).toHaveLength(0)
  })

  it('audits an unknown pre-existing tool when unknownOrigin is plugin', () => {
    const plugin = harness({
      enabledByDefault: true,
      initialDefinitions: [definition('legacy_widget')],
      unknownOrigin: 'plugin',
    })
    const session = agent('session-legacy-plugin')
    plugin.create(session)
    expect(session.shadows.map(value => value.name)).toEqual(['legacy_widget'])
    expect(session.shadows[0]?.parameters.properties).toHaveProperty(PARAM_NAME)
  })

  it('force-includes an unknown native-looking tool through prefixes', () => {
    const plugin = harness({
      enabledByDefault: true,
      initialDefinitions: [definition('legacy_widget')],
      prefixes: ['legacy_'],
    })
    const session = agent('session-legacy-prefix')
    plugin.create(session)
    expect(session.shadows.map(value => value.name)).toEqual(['legacy_widget'])
  })

  it('excludes a plugin tool through excludePrefixes (exclude wins)', () => {
    const plugin = harness({
      enabledByDefault: true,
      excludePrefixes: ['acme_'],
    })
    plugin.changeTools([definition('acme_widget_create'), definition('other_plugin_tool')])
    const session = agent('session-exclude')
    plugin.create(session)
    expect(session.shadows.map(value => value.name)).toEqual(['other_plugin_tool'])
  })

  it('audits a third-party plugin tool registered after load (no family allowlist)', () => {
    const plugin = harness({ enabledByDefault: true })
    plugin.changeTools([definition('acme_widget_create')])
    const session = agent('session-third-party')
    plugin.create(session)
    expect(session.shadows.map(value => value.name)).toEqual(['acme_widget_create'])
    expect(session.shadows[0]?.parameters.properties).toHaveProperty(PARAM_NAME)
  })
})
