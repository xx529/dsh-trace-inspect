/**
 * desc-inject.spec.ts — the opt-in `description` parameter's pure rules and
 * per-session state (default off, per-conversation, subagent inheritance,
 * persisted under DSH home).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MCP_PROTOCOL_TOOLS, isMcpProtocolTool, shouldInject } from '../src/desc-inject/policy'
import {
  MARKER, PARAM_NAME, describeSchemas, hasInjectedParameter, injectable,
  projectSchema, stripInjected, withDescriptionParameter,
} from '../src/desc-inject/schema'
import {
  MAX_STATE_FILES, PLUGIN_DIR, STATE_SUBDIR, STATE_VERSION, cleanupState, legacyStateDirectory,
  maintainState, migrateLegacyState, readChoice, resolveChoice, stateDirectory, stateFile, writeChoice,
} from '../src/desc-inject/state'

const mcpTool = {
  name: 'mcp__probe__probe',
  description: 'Verification probe',
  parameters: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
}

describe('desc-inject schema — injection eligibility', () => {
  it('eligibility is schema-only: an extendable object root without description', () => {
    expect(injectable(mcpTool.parameters)).toBe(true)
    expect(injectable({ type: 'object', properties: { text: { type: 'string' } } })).toBe(true)
  })

  it('never injects into a tool that already declares description', () => {
    const bash = {
      type: 'object',
      properties: { description: { type: 'string' }, command: { type: 'string' } },
      required: ['description', 'command'],
    }
    expect(injectable(bash)).toBe(false)
  })

  it('needs an object schema with a property map', () => {
    expect(injectable({ type: 'array' })).toBe(false)
    expect(injectable({ type: 'object' })).toBe(false)
    expect(injectable(undefined)).toBe(false)
  })
})

describe('desc-inject schema — projection and stripping', () => {
  it('adds the required parameter without mutating the definition schema', () => {
    const schema = withDescriptionParameter(mcpTool.parameters)
    expect(schema.properties).toHaveProperty(PARAM_NAME)
    expect((schema.properties as Record<string, { description?: string }>)[PARAM_NAME]?.description).toBe(MARKER)
    expect(schema.required).toEqual(['text', PARAM_NAME])
    expect(mcpTool.parameters.required).toEqual(['text'])
  })

  it('recognizes its own injected parameter and rejects a foreign one', () => {
    expect(hasInjectedParameter(withDescriptionParameter(mcpTool.parameters))).toBe(true)
    expect(hasInjectedParameter(mcpTool.parameters)).toBe(false)
    expect(hasInjectedParameter({ type: 'object', properties: { description: { type: 'string', description: 'other' } } })).toBe(false)
  })

  it('strips only the injected parameter, leaving the call untouched', () => {
    const args = { text: 'hello', description: 'why' }
    expect(stripInjected(args)).toEqual({ text: 'hello' })
    expect(args).toEqual({ text: 'hello', description: 'why' })
    expect(stripInjected('not json')).toBe('not json')
    expect(stripInjected(null)).toBe(null)
    expect(stripInjected({ text: 'hello' })).toEqual({ text: 'hello' })
  })

  it('projects untouched schemas when disabled', () => {
    const schemas = describeSchemas([mcpTool], false)
    expect(schemas).toHaveLength(1)
    expect(schemas[0]?.parameters).toBe(mcpTool.parameters)
    expect(schemas[0]?.parameters.properties).not.toHaveProperty(PARAM_NAME)
  })

  it('injects every schema-eligible tool when enabled', () => {
    const other = { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } }
    const bash = { name: 'bash', description: 'Shell', parameters: { type: 'object', properties: { description: { type: 'string' } } } }
    const schemas = describeSchemas([mcpTool, other, bash], true)
    expect(schemas[0]?.parameters.properties).toHaveProperty(PARAM_NAME)
    expect(schemas[1]?.parameters.properties).toHaveProperty(PARAM_NAME)
    expect(schemas[2]?.parameters).toBe(bash.parameters)
    expect(projectSchema(other).deferLoading).toBeUndefined()
  })
})

describe('desc-inject policy — provenance decides, prefixes override', () => {
  const base = {
    name: 'acme_widget_create',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    includePrefixes: [] as string[],
    excludePrefixes: [] as string[],
    unknownOrigin: 'native' as const,
  }

  it('audits a plugin-registered tool in any layer', () => {
    for (const layer of ['deployment', 'scoped', 'agent'] as const) {
      expect(shouldInject({ ...base, layer, origin: { kind: 'plugin', source: 'dsh-acme' } })).toBe(true)
    }
  })

  it('never audits a host/preset native tool', () => {
    for (const layer of ['deployment', 'scoped', 'agent'] as const) {
      expect(shouldInject({ ...base, layer, origin: { kind: 'host', source: '@deepseek-ai/dsh-tool-fs' } })).toBe(false)
    }
  })

  it('falls back to native for unknown provenance outside the agent layer', () => {
    for (const layer of ['deployment', 'scoped'] as const) {
      expect(shouldInject({ ...base, layer })).toBe(false)
      expect(shouldInject({ ...base, layer, unknownOrigin: 'plugin' })).toBe(true)
    }
    // A per-agent registration is always a plugin (an MCP server mounted on the agent).
    expect(shouldInject({ ...base, layer: 'agent' })).toBe(true)
  })

  it('honours explicit include/exclude overrides', () => {
    expect(shouldInject({ ...base, layer: 'deployment', origin: { kind: 'host' }, includePrefixes: ['acme_'] })).toBe(true)
    expect(shouldInject({ ...base, layer: 'deployment', origin: { kind: 'plugin' }, excludePrefixes: ['acme_'] })).toBe(false)
    expect(shouldInject({ ...base, layer: 'deployment', origin: { kind: 'plugin' }, includePrefixes: ['acme_'], excludePrefixes: ['acme_'] })).toBe(false)
  })

  it('keeps the schema guard ahead of every override', () => {
    const withDescription = { type: 'object', properties: { description: { type: 'string' } } }
    expect(shouldInject({ ...base, layer: 'deployment', parameters: withDescription, includePrefixes: ['acme_'], origin: { kind: 'plugin' } })).toBe(false)
  })

  it('never audits the Host MCP protocol tools', () => {
    const parameters = { type: 'object', properties: { server: { type: 'string' } }, required: ['server'] }
    expect([...MCP_PROTOCOL_TOOLS].sort()).toEqual([
      'list_mcp_resource_templates', 'list_mcp_resources', 'read_mcp_resource',
    ])
    for (const name of MCP_PROTOCOL_TOOLS) {
      expect(isMcpProtocolTool(name)).toBe(true)
      // Even a misclassified plugin origin, an agent layer, and force-include
      // prefixes must leave the shared protocol tools untouched.
      expect(shouldInject({
        ...base,
        name,
        parameters,
        layer: 'agent',
        origin: { kind: 'plugin', source: '@deepseek-ai/dsh-mcp-resources' },
        includePrefixes: ['list_', 'read_'],
        unknownOrigin: 'plugin',
      })).toBe(false)
    }
    expect(isMcpProtocolTool('mcp__probe__probe')).toBe(false)
  })
})

describe('desc-inject state — persistence and inheritance', () => {
  it('writes only enabled choices under the shared storages root', () => {
    const home = mkdtempSync(join(tmpdir(), 'desc-inject-home-'))
    expect(readChoice('session-a', home)).toBeUndefined()
    writeChoice('session-a', true, home)
    expect(readChoice('session-a', home)).toEqual({ enabled: true })
    expect(stateDirectory(home)).toBe(join(home, 'storages', PLUGIN_DIR, STATE_SUBDIR))
    const stored = JSON.parse(readFileSync(stateFile('session-a', home), 'utf8')) as {
      enabled: boolean; version: number; updatedAt: string
    }
    expect(stored.enabled).toBe(true)
    expect(stored.version).toBe(STATE_VERSION)
    expect(typeof stored.updatedAt).toBe('string')

    writeChoice('session-a', false, home)
    expect(readChoice('session-a', home)).toBeUndefined()
    expect(existsSync(stateFile('session-a', home))).toBe(false)
  })

  it('does not write a file for a disabled/default session', () => {
    const home = mkdtempSync(join(tmpdir(), 'desc-inject-home-'))
    writeChoice('never-enabled', false, home)
    expect(existsSync(stateDirectory(home))).toBe(false)
    expect(readChoice('never-enabled', home)).toBeUndefined()
  })

  it('prefers the session choice, then the parent, then the default', () => {
    const home = mkdtempSync(join(tmpdir(), 'desc-inject-home-'))
    writeChoice('parent', true, home)
    const parentOf = (id: string): string | undefined => (id === 'child' ? 'parent' : undefined)

    expect(resolveChoice('child', parentOf, id => readChoice(id, home), false)).toEqual({ enabled: true, source: 'parent' })
    expect(resolveChoice('other', parentOf, id => readChoice(id, home), true)).toEqual({ enabled: true, source: 'default' })

    writeChoice('child', true, home)
    expect(resolveChoice('child', parentOf, id => readChoice(id, home), false)).toEqual({ enabled: true, source: 'session' })
    writeChoice('child', false, home)
    expect(readChoice('child', home)).toBeUndefined()
  })

  it('walks deeper chains and stops on a cycle', () => {
    const home = mkdtempSync(join(tmpdir(), 'desc-inject-home-'))
    writeChoice('root', true, home)
    const parents: Record<string, string | undefined> = { grandchild: 'child', child: 'root', root: undefined }
    const parentOf = (id: string): string | undefined => parents[id]
    expect(resolveChoice('grandchild', parentOf, id => readChoice(id, home), false)).toEqual({ enabled: true, source: 'parent' })

    const cyclic: Record<string, string | undefined> = { a: 'b', b: 'a' }
    expect(resolveChoice('a', id => cyclic[id], id => readChoice(id, home), false)).toEqual({ enabled: false, source: 'default' })
  })
})

describe('desc-inject state — legacy migration and cleanup', () => {
  it('migrates only enabled v0 records, backs up the old directory, then removes it', () => {
    const home = mkdtempSync(join(tmpdir(), 'desc-inject-home-'))
    const legacy = legacyStateDirectory(home)
    mkdirSync(legacy, { recursive: true })
    const on = JSON.stringify({ enabled: true, updatedAt: '2026-12-01T00:00:00.000Z' })
    writeFileSync(join(legacy, 'session-on.json'), on)
    writeFileSync(join(legacy, 'session-off.json'), JSON.stringify({ enabled: false, updatedAt: '2026-12-01T00:00:00.000Z' }))
    writeFileSync(join(legacy, 'session-bad.json'), 'not json')

    // Until migration runs, an enabled legacy record is still readable.
    expect(readChoice('session-on', home)).toEqual({ enabled: true })
    expect(readChoice('session-off', home)).toBeUndefined()

    const report = migrateLegacyState(home)
    expect(report).toMatchObject({ migrated: 1, droppedDisabled: 1, droppedInvalid: 1 })
    expect(report.backupDir).toBeTruthy()
    expect(readdirSync(report.backupDir as string).sort()).toEqual(
      ['session-bad.json', 'session-off.json', 'session-on.json'],
    )
    expect(readdirSync(stateDirectory(home))).toEqual(['session-on.json'])
    expect(JSON.parse(readFileSync(stateFile('session-on', home), 'utf8'))).toMatchObject({
      version: STATE_VERSION,
      enabled: true,
      updatedAt: '2026-12-01T00:00:00.000Z',
    })
    expect(readChoice('session-on', home)).toEqual({ enabled: true })
    expect(readChoice('session-off', home)).toBeUndefined()
    expect(existsSync(legacy)).toBe(false)

    // A second run has nothing left to do.
    expect(migrateLegacyState(home)).toMatchObject({ migrated: 0, droppedDisabled: 0, droppedInvalid: 0 })
  })

  it('never overwrites a newer shared-root record with a legacy one', () => {
    const home = mkdtempSync(join(tmpdir(), 'desc-inject-home-'))
    writeChoice('session-a', true, home)
    const before = readFileSync(stateFile('session-a', home), 'utf8')
    mkdirSync(legacyStateDirectory(home), { recursive: true })
    writeFileSync(
      join(legacyStateDirectory(home), 'session-a.json'),
      JSON.stringify({ enabled: true, updatedAt: '2026-01-01T00:00:00.000Z' }),
    )

    expect(migrateLegacyState(home)).toMatchObject({ migrated: 0, alreadyPresent: 1 })
    expect(readFileSync(stateFile('session-a', home), 'utf8')).toBe(before)
    expect(existsSync(legacyStateDirectory(home))).toBe(false)
  })

  it('sweeps disabled, malformed and temp files from the current root', () => {
    const home = mkdtempSync(join(tmpdir(), 'desc-inject-home-'))
    writeChoice('keep', true, home)
    const directory = stateDirectory(home)
    writeFileSync(join(directory, 'off.json'), JSON.stringify({ version: STATE_VERSION, enabled: false }))
    writeFileSync(join(directory, 'bad.json'), 'not json')
    writeFileSync(join(directory, 'leftover.json.123.tmp'), '{}')
    writeFileSync(join(directory, 'future.json'), JSON.stringify({ version: STATE_VERSION + 1, enabled: true }))

    expect(cleanupState(home)).toBe(3)
    expect(readdirSync(directory).sort()).toEqual(['future.json', 'keep.json'])
    expect(readChoice('keep', home)).toEqual({ enabled: true })
    expect(readChoice('future', home)).toBeUndefined()
  })

  it('caps the number of enabled records by evicting the oldest', () => {
    const home = mkdtempSync(join(tmpdir(), 'desc-inject-home-'))
    const directory = stateDirectory(home)
    mkdirSync(directory, { recursive: true })
    for (let i = 0; i < MAX_STATE_FILES + 5; i += 1) {
      writeFileSync(
        join(directory, `s-${String(i).padStart(4, '0')}.json`),
        JSON.stringify({ version: STATE_VERSION, enabled: true, updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() }),
      )
    }
    expect(cleanupState(home)).toBe(5)
    const names = readdirSync(directory)
    expect(names).toHaveLength(MAX_STATE_FILES)
    expect(names).not.toContain('s-0000.json')
    expect(names).toContain(`s-${String(MAX_STATE_FILES + 4).padStart(4, '0')}.json`)
  })

  it('maintainState migrates and then sweeps in one activation step', () => {
    const home = mkdtempSync(join(tmpdir(), 'desc-inject-home-'))
    mkdirSync(legacyStateDirectory(home), { recursive: true })
    writeFileSync(join(legacyStateDirectory(home), 'session-on.json'), JSON.stringify({ enabled: true }))
    mkdirSync(stateDirectory(home), { recursive: true })
    writeFileSync(join(stateDirectory(home), 'stale.json'), 'not json')
    const report = maintainState(home)
    expect(report.migrated).toBe(1)
    expect(report.cleaned).toBe(1)
    expect(readChoice('session-on', home)).toEqual({ enabled: true })
  })
})
