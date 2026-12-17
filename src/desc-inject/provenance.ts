/**
 * Registration provenance for the tool audit.
 *
 * The Host `tools` service stores `{ definition, when }` per name and exposes
 * no owner field, so "did this registration come from the Host / an Agent
 * preset, or from a plugin?" has to be derived from the synchronous
 * registration stack that reaches `tools/change`. That is the same signal
 * dsh-context and dsh-capability-settings use to label tools.
 *
 * The rules, strongest first:
 *   1. A frame under `app.asar` or under a `node_modules/@deepseek-ai/`
 *      package is Host-owned.
 *   2. The MCP client bridge (`@deepseek-ai/dsh-mcp-client`) surfaces
 *      externally configured MCP server tools; its registrations are injected
 *      tools, not Host native tools. Other `dsh-mcp-*` packages are Host-owned:
 *      `dsh-mcp-resources` registers the shared `list_mcp_resources` /
 *      `list_mcp_resource_templates` / `read_mcp_resource` protocol tools, and
 *      `dsh-mcp-manager` only mounts client instances.
 *   3. Any other application frame is a plugin (profile package or a linked
 *      local checkout without `node_modules`).
 *   4. No usable frame -> `unknown`; the caller applies its configured
 *      fallback.
 *
 * `register` wrapper frames (the ecosystem patches `tools.register` to add
 * attribution) are skipped by name, because the wrapper is nearer to the
 * registry than the real caller and would otherwise mask a native tool.
 * Everything here is pure string work so it is unit-testable.
 *
 * @module dsh-trace-inspect/desc-inject/provenance
 */

/** Where one registration came from. */
export type ToolOriginKind = 'host' | 'plugin' | 'unknown'

/** One registration's provenance. `source` is the package id when known. */
export interface ToolOrigin {
  kind: ToolOriginKind
  source?: string
}

/** One parsed stack frame. */
export interface StackFrame {
  /** Function name when the frame carries one (`register`, `apply`, …). */
  functionName?: string
  /** File path without a `file://` scheme. */
  file: string
}

/** Packages that only route service access or registration, never own a tool. */
const FRAMEWORK_PACKAGES = new Set([
  '@deepseek-ai/cordis',
  '@deepseek-ai/cordis-plugin-include',
  '@deepseek-ai/cordis-plugin-loader',
  '@deepseek-ai/cordis-plugin-timer',
  '@deepseek-ai/dsh-app-boot',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-scope',
  '@deepseek-ai/dsh-session',
  '@deepseek-ai/dsh-tools',
  '@deepseek-ai/dsh-util-values',
])

/**
 * Host-owned packages that bridge tools from an external MCP server. Only the
 * client bridge registers externally configured tools; `dsh-mcp-resources`
 * (shared protocol tools) and `dsh-mcp-manager` (instance composition) stay
 * Host-native even though they live under the same `dsh-mcp-*` prefix.
 */
const BRIDGE_PACKAGES: ReadonlySet<string> = new Set(['@deepseek-ai/dsh-mcp-client'])

/** This plugin's own frames (listener, stack capture, shadow registration). */
const SELF_PATTERN = /(?:^|\/)(?:src|lib)\/desc-inject(?:\.js|\/|$)/u

/** A `register`-named frame from a non-framework package is an interceptor. */
const REGISTER_WRAPPER = /(?:^|\.)register$/u

/** Normalize a stack file path (Windows separators, file URLs). */
function normalizeFile(raw: string): string {
  let file = raw.replace(/\\/gu, '/')
  if (file.startsWith('file://')) {
    try {
      file = decodeURIComponent(file.slice('file://'.length))
    } catch {
      file = file.slice('file://'.length)
    }
    if (/^\/[A-Za-z]:\//u.test(file)) file = file.slice(1)
  }
  return file
}

/** Whether one file belongs to this plugin's own bundle. */
export function isSelfFile(file: string): boolean {
  return SELF_PATTERN.test(normalizeFile(file))
}

/** Whether one file sits inside the Host installation. */
export function isHostFile(file: string): boolean {
  const path = normalizeFile(file)
  return path.includes('/app.asar/') || path.includes('/node_modules/@deepseek-ai/')
}

/** Extract the package id from a `node_modules/<pkg>` path (last occurrence). */
export function packageFromPath(file: string): string | undefined {
  const path = normalizeFile(file)
  const index = path.lastIndexOf('/node_modules/')
  if (index < 0) return undefined
  const parts = path.slice(index + '/node_modules/'.length).split('/')
  if (parts.length === 0 || parts[0] === '') return undefined
  if (parts[0].startsWith('@')) {
    if (parts[1] === undefined || parts[1] === '') return undefined
    return `${parts[0]}/${parts[1]}`
  }
  return parts[0]
}

/** Parse an `Error.stack` string into file frames, innermost first. */
export function stackFrames(stack: string | undefined): StackFrame[] {
  if (typeof stack !== 'string' || stack.length === 0) return []
  const frames: StackFrame[] = []
  for (const rawLine of stack.split('\n').slice(1)) {
    let line = rawLine.trim()
    if (!line.startsWith('at ')) continue
    line = line.slice(3).trim()
    if (line.startsWith('async ')) line = line.slice('async '.length)
    if (line.startsWith('new ')) line = line.slice('new '.length)
    const location = /\(?((?:file:\/\/)?[^()\s]+?):\d+:\d+\)?\s*$/u.exec(line)
    if (location === null) continue
    const rawFile = location[1] ?? ''
    if (rawFile.startsWith('node:') || rawFile.startsWith('internal/') || rawFile.includes('<anonymous>')) continue
    const namePart = line.slice(0, line.length - (location[0]?.length ?? 0)).trim()
    frames.push({
      ...namePart.length > 0 ? { functionName: namePart.replace(/^new /u, '') } : {},
      file: normalizeFile(rawFile),
    })
  }
  return frames
}

/**
 * Classify one registration stack.
 *
 * The first frame that is neither this plugin, a framework package, nor a
 * `register` wrapper decides: Host-owned path -> `host`, anything else ->
 * `plugin`. No usable frame -> `unknown`.
 */
export function classifyRegistrationStack(stack: string | undefined): ToolOrigin {
  for (const frame of stackFrames(stack)) {
    if (isSelfFile(frame.file)) continue
    const pkg = packageFromPath(frame.file)
    // A bridge's own registration frame is the owner, not an interceptor.
    if (pkg !== undefined && BRIDGE_PACKAGES.has(pkg)) return { kind: 'plugin', source: pkg }
    if (pkg !== undefined && FRAMEWORK_PACKAGES.has(pkg)) continue
    if (frame.functionName !== undefined && REGISTER_WRAPPER.test(frame.functionName)) continue
    if (isHostFile(frame.file) || pkg?.startsWith('@deepseek-ai/') === true) {
      return { kind: 'host', ...pkg === undefined ? {} : { source: pkg } }
    }
    return { kind: 'plugin', ...pkg === undefined ? {} : { source: pkg } }
  }
  return { kind: 'unknown' }
}

/**
 * Combine the wrapper-free access stack with the registration stack.
 *
 * Host wins a disagreement: a cached `tools` reference or an unnamed register
 * interceptor can make one of the two signals look like a plugin, and the
 * audit must never decorate a Host native tool by mistake. Two plugins or one
 * plugin + unknown resolves to that plugin.
 */
export function combineOrigins(access: ToolOrigin, registration: ToolOrigin): ToolOrigin {
  if (access.kind === 'host') return access
  if (registration.kind === 'host') return registration
  if (access.kind === 'plugin') return access
  if (registration.kind === 'plugin') return registration
  return { kind: 'unknown' }
}

/**
 * Capture the current registration stack with enough depth to leave the
 * listener/framework frames behind. Restores `Error.stackTraceLimit` even when
 * the capture throws.
 */
export function captureRegistrationStack(limit = 64): string | undefined {
  const previous = Error.stackTraceLimit
  Error.stackTraceLimit = limit
  try {
    return new Error().stack
  } catch {
    return undefined
  } finally {
    Error.stackTraceLimit = previous
  }
}
