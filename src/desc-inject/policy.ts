/**
 * Pure injection policy for the tool audit.
 *
 * The audit decorates *plugin-registered* tools and never Host / Agent-preset
 * native tools. Provenance decides by default; `prefixes` / `excludePrefixes`
 * are explicit overrides, and a registration whose provenance cannot be
 * observed falls back to a configured side (`unknownOrigin`, native by
 * default, so a native tool is never decorated because of a missed stack).
 *
 * @module dsh-trace-inspect/desc-inject/policy
 */
import type { ToolOrigin } from './provenance'
import { injectable, matchesPrefix } from './schema'

/** The registry layer a tool was registered in. */
export type ToolLayerKind =
  /** Deployment layer: profile bundles and other non-scoped plugins. */
  | 'deployment'
  /** An ancestor of the agent: Agent-preset group scopes. */
  | 'scoped'
  /** The agent's own layer: per-agent MCP servers and agent plugins. */
  | 'agent'

/** How to treat a registration with no observable provenance. */
export type UnknownOrigin = 'native' | 'plugin'

/** One injection decision's inputs. */
export interface InjectionInput {
  name: string
  parameters: unknown
  /** Observed registration provenance, if any. */
  origin?: ToolOrigin
  /** Registry layer the visible definition came from. */
  layer: ToolLayerKind
  /** Explicit include overrides (also force-include native tools). */
  includePrefixes: readonly string[]
  /** Explicit exclude overrides (wins over includes and provenance). */
  excludePrefixes: readonly string[]
  /** Fallback for `unknown` provenance. */
  unknownOrigin: UnknownOrigin
}

/**
 * Whether the audit should decorate this registration.
 *
 * Order: schema eligibility -> explicit exclude -> explicit include ->
 * observed provenance -> layer -> unknown fallback.
 */
export function shouldInject(input: InjectionInput): boolean {
  if (!injectable(input.parameters)) return false
  if (matchesPrefix(input.name, input.excludePrefixes)) return false
  if (matchesPrefix(input.name, input.includePrefixes)) return true
  if (input.origin?.kind === 'host') return false
  if (input.origin?.kind === 'plugin') return true
  // An agent-scoped registration is a per-agent plugin (an MCP server mounted
  // on the agent), never a native preset tool, so keep auditing it even when
  // its provenance could not be captured.
  if (input.layer === 'agent') return true
  return input.unknownOrigin === 'plugin'
}
