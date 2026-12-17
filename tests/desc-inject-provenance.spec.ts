/**
 * desc-inject-provenance.spec.ts — registration provenance derived from the
 * synchronous `tools/change` stack: Host/preset packages are native, plugin
 * packages (profile or linked checkout) are auditable, MCP bridges count as
 * plugins, and a registration with no usable frame stays unknown.
 */
import { describe, expect, it } from 'vitest'
import {
  captureRegistrationStack, classifyRegistrationStack, combineOrigins, isHostFile,
  isSelfFile, packageFromPath, stackFrames,
} from '../src/desc-inject/provenance'

/** Build a V8-shaped stack from `at <function> (<file>:line:col)` rows. */
function stack(...frames: string[]): string {
  return ['Error', ...frames.map(frame => `    at ${frame}`)].join('\n')
}

const appHost = 'file:///Applications/DeepSeek%20Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tool-fs/lib/index.js'
const npmHost = 'file:///Users/lzx/.nvm/versions/node/v24.19.0/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-tool-bash/lib/index.js'
const profilePlugin = 'file:///Users/lzx/.dsh/profiles/desktop/node_modules/dsh-commander/lib/host/tools/index.js'
const linkedPlugin = 'file:///Users/lzx/Documents/GitHub/dsh-commander/packages/dsh-commander/lib/host/tools/index.js'
const bridge = 'file:///Users/lzx/.nvm/versions/node/v24.19.0/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-mcp-client/lib/index.js'
const resourceTools = 'file:///Users/lzx/.nvm/versions/node/v24.19.0/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-mcp-resources/lib/index.js'
const mcpManager = 'file:///Users/lzx/.nvm/versions/node/v24.19.0/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-mcp-manager/lib/index.js'
const self = 'file:///Users/lzx/.dsh/profiles/desktop/node_modules/dsh-trace-inspect/lib/desc-inject.js'

describe('desc-inject provenance — stack parsing', () => {
  it('extracts file frames and ignores runtime frames', () => {
    const frames = stackFrames(stack(
      'ToolsService.register (file:///tmp/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js:1:2)',
      'apply (file:///tmp/plugin/index.js:3:4)',
      'Generator.next (<anonymous>)',
      'processTicksAndRejections (node:internal/process/task_queues:95:5)',
    ))
    expect(frames.map(frame => frame.file)).toEqual([
      '/tmp/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js',
      '/tmp/plugin/index.js',
    ])
    expect(frames[0]?.functionName).toBe('ToolsService.register')
  })

  it('normalizes Windows separators and decodes file URLs', () => {
    const frames = stackFrames(stack('apply (file:///C:/Users/x/plugin/lib/index.js:9:1)'))
    expect(frames[0]?.file).toBe('C:/Users/x/plugin/lib/index.js')
    expect(packageFromPath('C:\\Users\\x\\node_modules\\dsh-commander\\lib\\index.js')).toBe('dsh-commander')
  })

  it('reads scoped and unscoped package ids from the last node_modules', () => {
    expect(packageFromPath('/a/node_modules/dsh-commander/node_modules/dsh-tools/lib/x.js')).toBe('dsh-tools')
    expect(packageFromPath('/a/node_modules/@deepseek-ai/dsh-tool-fs/lib/x.js')).toBe('@deepseek-ai/dsh-tool-fs')
    expect(packageFromPath('/a/packages/plugin/lib/x.js')).toBeUndefined()
  })

  it('recognizes Host paths and its own bundle', () => {
    expect(isHostFile(appHost)).toBe(true)
    expect(isHostFile(npmHost)).toBe(true)
    expect(isHostFile(profilePlugin)).toBe(false)
    expect(isSelfFile(self)).toBe(true)
    expect(isSelfFile('/Users/x/dsh-trace-inspect/src/desc-inject/index.ts')).toBe(true)
    expect(isSelfFile('/Users/x/dsh-trace-inspect/tests/desc-inject.spec.ts')).toBe(false)
  })
})

describe('desc-inject provenance — classification', () => {
  it('classifies Host packages in the app archive and in an npm install', () => {
    expect(classifyRegistrationStack(stack(`new apply (${appHost}:10:2)`))).toMatchObject({ kind: 'host', source: '@deepseek-ai/dsh-tool-fs' })
    expect(classifyRegistrationStack(stack(`new apply (${npmHost}:10:2)`))).toMatchObject({ kind: 'host' })
  })

  it('classifies profile-installed and linked plugins as plugins', () => {
    expect(classifyRegistrationStack(stack(`new apply (${profilePlugin}:10:2)`))).toMatchObject({ kind: 'plugin', source: 'dsh-commander' })
    expect(classifyRegistrationStack(stack(`new apply (${linkedPlugin}:10:2)`))).toMatchObject({ kind: 'plugin' })
  })

  it('treats MCP bridge registrations as injected plugin tools', () => {
    expect(classifyRegistrationStack(stack(`register (${bridge}:10:2)`))).toMatchObject({ kind: 'plugin', source: '@deepseek-ai/dsh-mcp-client' })
  })

  it('keeps Host MCP protocol tools and the MCP manager Host-native', () => {
    // dsh-mcp-resources registers list_mcp_resources / list_mcp_resource_templates
    // / read_mcp_resource; dsh-mcp-manager only mounts client instances. The
    // old broad `dsh-mcp-*` bridge pattern misclassified both as plugins, so the
    // audit shadowed the shared protocol tools into every agent layer.
    expect(classifyRegistrationStack(stack(`registerResourceTools (${resourceTools}:10:2)`))).toMatchObject({ kind: 'host', source: '@deepseek-ai/dsh-mcp-resources' })
    expect(classifyRegistrationStack(stack(`new apply (${mcpManager}:10:2)`))).toMatchObject({ kind: 'host', source: '@deepseek-ai/dsh-mcp-manager' })
  })

  it('skips a register wrapper frame and keeps the real caller', () => {
    const value = classifyRegistrationStack(stack(
      `register (${profilePlugin}:20:2)`,
      `new apply (${appHost}:30:2)`,
    ))
    expect(value).toMatchObject({ kind: 'host', source: '@deepseek-ai/dsh-tool-fs' })
  })

  it('skips this plugin and framework frames', () => {
    expect(classifyRegistrationStack(stack(
      `listener (${self}:1:1)`,
      'ScopedLayers.effect (file:///tmp/dsh/node_modules/@deepseek-ai/dsh-scope/lib/index.js:1:2)',
      'entrant (file:///tmp/dsh/node_modules/@deepseek-ai/cordis/lib/index.js:3:4)',
      `new apply (${appHost}:5:6)`,
    ))).toMatchObject({ kind: 'host' })
  })

  it('stays unknown when no application frame exists', () => {
    expect(classifyRegistrationStack(undefined)).toEqual({ kind: 'unknown' })
    expect(classifyRegistrationStack(stack('emit (node:events:1:1)'))).toEqual({ kind: 'unknown' })
  })

  it('combines the wrapper-free access stack with the registration stack', () => {
    const host = { kind: 'host' as const, source: '@deepseek-ai/dsh-tool-jobs' }
    const plugin = { kind: 'plugin' as const, source: 'dsh-commander' }
    const unknown = { kind: 'unknown' as const }
    // A register interceptor or a cached tools reference must not hide a Host tool.
    expect(combineOrigins(host, plugin)).toMatchObject({ kind: 'host' })
    expect(combineOrigins(plugin, host)).toMatchObject({ kind: 'host' })
    expect(combineOrigins(plugin, unknown)).toMatchObject({ kind: 'plugin' })
    expect(combineOrigins(unknown, plugin)).toMatchObject({ kind: 'plugin' })
    expect(combineOrigins(unknown, unknown)).toEqual({ kind: 'unknown' })
  })

  it('captures a stack deep enough and restores the limit', () => {
    const before = Error.stackTraceLimit
    const captured = captureRegistrationStack(32)
    expect(Error.stackTraceLimit).toBe(before)
    expect(captured).toContain('Error')
  })
})
