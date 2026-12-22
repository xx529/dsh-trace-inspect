/**
 * Per-session on/off state for the opt-in `description` parameter.
 *
 * Only sessions that actually enabled the audit are persisted. Absence means
 * "not enabled" (the caller may still inherit an enabled parent or use the
 * configured default); choosing off removes the record instead of writing a
 * disabled one.
 *
 * Layout under DSH's shared storages root (`dshHomePath('storages')`):
 *
 *   $DSH_HOME/storages/dsh-trace-inspect/tool-description/<sessionId>.json
 *
 * Schema v1 has `{ version: 1, enabled: true, updatedAt }`. The previous (v0)
 * layout `$DSH_HOME/dsh-trace-inspect/tool-description/` also stored disabled
 * choices. `maintainState` backs that directory up, migrates only enabled
 * records, then removes the old directory. It runs once per process on plugin
 * activation; the old directory being gone makes later runs a no-op.
 *
 * File count stays bounded by only recording opt-ins, sweeping disabled /
 * malformed / temp files, and evicting the oldest records past
 * MAX_STATE_FILES. Sealing is still derived from the session log
 * (`turn/start`), so the only mutable state is one bool recorded before the
 * first turn.
 */
import {
  cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Folder created under the shared storages root, named after this plugin. */
export const PLUGIN_DIR = 'dsh-trace-inspect'

/** Shared storage root, matching `dshHomePath('storages')`. */
export const STORAGES_DIR = 'storages'

/** Sub-folder holding one JSON file per enabled session. */
export const STATE_SUBDIR = 'tool-description'

/** Current on-disk record version. */
export const STATE_VERSION = 1

/** Hard cap so one-file-per-enabled-session can never grow without bound. */
export const MAX_STATE_FILES = 512

/** Resolve DSH home the same way `@deepseek-ai/dsh-home-paths` does. */
export function resolveDshHome(env: Record<string, string | undefined> = process.env): string {
  const configured = env.DSH_HOME?.trim()
  return configured !== undefined && configured.length > 0 ? configured : join(homedir(), '.dsh')
}

/** This plugin's folder under the shared storages root. */
export function storageDirectory(home: string = resolveDshHome()): string {
  return join(home, STORAGES_DIR, PLUGIN_DIR)
}

/** This plugin's state folder under the shared storages root. */
export function stateDirectory(home: string = resolveDshHome()): string {
  return join(storageDirectory(home), STATE_SUBDIR)
}

/** Pre-v1 state folder under DSH home (kept for migration/fallback reads). */
export function legacyStateDirectory(home: string = resolveDshHome()): string {
  return join(home, PLUGIN_DIR, STATE_SUBDIR)
}

/** File name safe for one session id (ids are opaque, so encode them). */
export function stateFile(sessionId: string, home: string = resolveDshHome()): string {
  return join(stateDirectory(home), `${encodeURIComponent(sessionId)}.json`)
}

/** Pre-v1 file name (same encoding, different root). */
export function legacyStateFile(sessionId: string, home: string = resolveDshHome()): string {
  return join(legacyStateDirectory(home), `${encodeURIComponent(sessionId)}.json`)
}

/** One resolved persisted choice. Only `enabled: true` is ever on disk. */
export interface SessionChoice {
  enabled: boolean
}

type ParsedState =
  | { kind: 'enabled'; updatedAt?: string }
  | { kind: 'disabled' | 'invalid' | 'unsupported' }

/** Parse one record, distinguishing "no longer stored" from "future schema". */
function parseStoredChoice(text: string): ParsedState {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { kind: 'invalid' }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'invalid' }
  const record = parsed as { enabled?: unknown; version?: unknown; updatedAt?: unknown }
  if (record.version !== undefined && record.version !== STATE_VERSION) return { kind: 'unsupported' }
  if (record.enabled === false) return { kind: 'disabled' }
  if (record.enabled !== true) return { kind: 'invalid' }
  if (record.updatedAt !== undefined && typeof record.updatedAt !== 'string') return { kind: 'invalid' }
  return typeof record.updatedAt === 'string'
    ? { kind: 'enabled', updatedAt: record.updatedAt }
    : { kind: 'enabled' }
}

/**
 * Read one persisted enabled choice, or undefined when the session has no
 * record (the default-off state). A legacy record is still honoured until the
 * one-time migration gets to run, so a migration error never silently drops
 * an existing opt-in. A disabled/corrupt record never counts as an opt-in.
 */
export function readChoice(sessionId: string, home: string = resolveDshHome()): SessionChoice | undefined {
  for (const file of [stateFile(sessionId, home), legacyStateFile(sessionId, home)]) {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const parsed = parseStoredChoice(text)
    return parsed.kind === 'enabled' ? { enabled: true } : undefined
  }
  return undefined
}

/** Write one record atomically (write-then-rename). */
function writeStoredChoice(file: string, updatedAt: string): void {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  const record = { version: STATE_VERSION, enabled: true, updatedAt }
  writeFileSync(temporary, `${JSON.stringify(record)}\n`, 'utf8')
  renameSync(temporary, file)
}

/** Remove one persisted choice from both the new and legacy locations. */
export function removeChoice(sessionId: string, home: string = resolveDshHome()): void {
  for (const file of [stateFile(sessionId, home), legacyStateFile(sessionId, home)]) {
    try {
      unlinkSync(file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

/**
 * Persist one choice. Enabling writes an atomic v1 record; disabling deletes
 * the record (absence is the off/default state), so disabled sessions never
 * accumulate files.
 */
export function writeChoice(sessionId: string, enabled: boolean, home: string = resolveDshHome()): void {
  if (!enabled) {
    removeChoice(sessionId, home)
    return
  }
  writeStoredChoice(stateFile(sessionId, home), new Date().toISOString())
  // Keep the one-file-per-enabled-session count bounded while the process is
  // alive too, not only on the next activation sweep.
  cleanupState(home)
}

/** One resolved value and where it came from. */
export interface ResolvedChoice {
  enabled: boolean
  source: 'session' | 'parent' | 'default'
}

/**
 * Resolve one session's value: its own persisted choice, else the nearest
 * ancestor's (subagent inheritance), else the configured default. The parent
 * chain is bounded and cycle-safe.
 */
export function resolveChoice(
  sessionId: string,
  parentOf: (id: string) => string | undefined,
  read: (id: string) => SessionChoice | undefined = id => readChoice(id),
  fallback = false,
): ResolvedChoice {
  const seen = new Set<string>()
  let current: string | undefined = sessionId
  for (let depth = 0; depth < 16 && current !== undefined; depth += 1) {
    if (seen.has(current)) break
    seen.add(current)
    const own = read(current)
    if (own !== undefined) return { enabled: own.enabled, source: depth === 0 ? 'session' : 'parent' }
    current = parentOf(current)
  }
  return { enabled: fallback, source: 'default' }
}

/** Result of the one-time legacy migration and the startup sweep. */
export interface StateMaintenance {
  /** Legacy enabled records copied into the shared storage root. */
  migrated: number
  /** Legacy enabled records whose new copy already existed (left untouched). */
  alreadyPresent: number
  /** Deprecated `enabled: false` records dropped from the legacy directory. */
  droppedDisabled: number
  /** Malformed legacy records dropped from the legacy directory. */
  droppedInvalid: number
  /** Backup of the whole legacy directory, when there was one. */
  backupDir?: string
  /** Disabled / malformed / temp / over-cap files removed from the new root. */
  cleaned: number
}

/**
 * Remove disabled, malformed, temp and over-cap records from the current
 * state directory. Future-version records are left alone for a newer build.
 * Returns the number of files removed.
 */
export function cleanupState(home: string = resolveDshHome()): number {
  const directory = stateDirectory(home)
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch {
    return 0
  }

  let removed = 0
  const kept: Array<{ name: string; updatedAt: number }> = []
  for (const name of names) {
    const file = join(directory, name)
    if (!name.endsWith('.json')) {
      if (name.endsWith('.tmp')) {
        try {
          unlinkSync(file)
          removed += 1
        } catch {
          /* best-effort sweep */
        }
      }
      continue
    }
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const parsed = parseStoredChoice(text)
    if (parsed.kind === 'enabled') {
      const stamp = parsed.updatedAt === undefined ? Number.NaN : Date.parse(parsed.updatedAt)
      kept.push({ name, updatedAt: Number.isNaN(stamp) ? 0 : stamp })
    } else if (parsed.kind === 'disabled' || parsed.kind === 'invalid') {
      try {
        unlinkSync(file)
        removed += 1
      } catch {
        /* best-effort sweep */
      }
    }
  }

  if (kept.length > MAX_STATE_FILES) {
    kept.sort((a, b) => a.updatedAt - b.updatedAt || a.name.localeCompare(b.name))
    for (const oldest of kept.slice(0, kept.length - MAX_STATE_FILES)) {
      try {
        unlinkSync(join(directory, oldest.name))
        removed += 1
      } catch {
        /* best-effort sweep */
      }
    }
  }
  return removed
}

/**
 * Move the pre-v1 state out of `$DSH_HOME/dsh-trace-inspect/`:
 *   1. copy the whole legacy directory to `storageDirectory/backup/...`;
 *   2. copy only `enabled: true` records to the shared storages root,
 *      stamping them with the current schema version (an existing newer copy
 *      wins and is never overwritten);
 *   3. remove the legacy directory only after every copy succeeded.
 * A failure leaves the legacy directory untouched for the next attempt.
 */
export function migrateLegacyState(home: string = resolveDshHome()): StateMaintenance {
  const report: StateMaintenance = {
    migrated: 0,
    alreadyPresent: 0,
    droppedDisabled: 0,
    droppedInvalid: 0,
    cleaned: 0,
  }
  const legacy = legacyStateDirectory(home)
  if (!existsSync(legacy)) return report

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backupDir = join(storageDirectory(home), 'backup', `legacy-tool-description-${stamp}`)
  mkdirSync(backupDir, { recursive: true })
  cpSync(legacy, backupDir, { recursive: true })
  report.backupDir = backupDir

  mkdirSync(stateDirectory(home), { recursive: true })
  for (const name of readdirSync(legacy)) {
    if (!name.endsWith('.json')) continue
    let text: string
    try {
      text = readFileSync(join(legacy, name), 'utf8')
    } catch {
      report.droppedInvalid += 1
      continue
    }
    const parsed = parseStoredChoice(text)
    if (parsed.kind === 'enabled') {
      const target = join(stateDirectory(home), name)
      if (existsSync(target)) {
        report.alreadyPresent += 1
        continue
      }
      writeStoredChoice(target, parsed.updatedAt ?? new Date().toISOString())
      report.migrated += 1
    } else if (parsed.kind === 'disabled') {
      report.droppedDisabled += 1
    } else {
      report.droppedInvalid += 1
    }
  }

  rmSync(legacy, { recursive: true, force: true })
  // The old plugin folder only held tool-description state; remove it if empty.
  try {
    rmdirSync(dirname(legacy))
  } catch {
    /* non-empty or already gone: leave it */
  }
  return report
}

/**
 * Run the one-time legacy migration (if any) and sweep the current state
 * directory. Safe to call on every plugin activation: once the legacy
 * directory is gone, only the cheap cleanup sweep runs.
 */
export function maintainState(home: string = resolveDshHome()): StateMaintenance {
  const report = migrateLegacyState(home)
  report.cleaned = cleanupState(home)
  return report
}
