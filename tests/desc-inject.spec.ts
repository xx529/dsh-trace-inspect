/**
 * desc-inject.spec.ts — the opt-in `description` parameter's pure rules and
 * per-session state (default off, per-conversation, subagent inheritance,
 * persisted under DSH home).
 */
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MCP_PROTOCOL_TOOLS, isMcpProtocolTool, shouldInject } from '../src/desc-inject/policy'
import {
  MARKER, PARAM_NAME, describeSchemas, hasInjectedParameter, injectable,
  projectSchema, stripInjected, withDescriptionParameter,
} from '../src/desc-inject/schema'
import {
  PLUGIN_DIR, STATE_SUBDIR, readChoice, resolveChoice, stateDirectory, stateFile, writeChoice,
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
  it('writes and reads one choice under the plugin folder in DSH home', () => {
    const home = mkdtempSync(join(tmpdir(), 'desc-inject-home-'))
    expect(readChoice('session-a', home)).toBeUndefined()
    writeChoice('session-a', true, home)
    expect(readChoice('session-a', home)).toEqual({ enabled: true })
    expect(stateDirectory(home)).toBe(join(home, PLUGIN_DIR, STATE_SUBDIR))
    const stored = JSON.parse(readFileSync(stateFile('session-a', home), 'utf8')) as { enabled: boolean }
    expect(stored.enabled).toBe(true)
    writeChoice('session-a', false, home)
    expect(readChoice('session-a', home)).toEqual({ enabled: false })
  })

  it('prefers the session choice, then the parent, then the default', () => {
    const home = mkdtempSync(join(tmpdir(), 'desc-inject-home-'))
    writeChoice('parent', true, home)
    const parentOf = (id: string): string | undefined => (id === 'child' ? 'parent' : undefined)

    expect(resolveChoice('child', parentOf, id => readChoice(id, home), false)).toEqual({ enabled: true, source: 'parent' })
    expect(resolveChoice('other', parentOf, id => readChoice(id, home), true)).toEqual({ enabled: true, source: 'default' })

    writeChoice('child', false, home)
    expect(resolveChoice('child', parentOf, id => readChoice(id, home), false)).toEqual({ enabled: false, source: 'session' })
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
