/**
 * TrailTab.tsx — the 「轮次轨迹」sidebar shell (v0.9 redesign).
 *
 * Same data/interaction model as v0.8 (useTrail subscription → fold → turns /
 * steps / parallel batches; per-turn expansion; single-open inline detail;
 * remembered result view; filter chips; follow-latest; jump-to-conversation;
 * keyboard), but the STRUCTURE and presentation follow the v0.9 prototype
 * (`docs/prototype/1-01`, `2-02`, `2b`, `6-06`):
 *
 *   root
 *   ├ header.ttl-header          brand icon · 轮次轨迹 · 「7 轮 · 208 步」 · 搜索框 · 跟随
 *   │                            （v0.10.24：搜索从独立一行收进头部；⋯ 已移除）
 *   ├ div.ttl-filters            chips: 全部 / 失败 / top tools / ⋯ dropdown
 *   ├ div.ttl-summary            steps · turns · duration + cluster bar + icon/count mix
 *   ├ div.ttl-list               turn cards (three-line: head / 2-line preview / body)
 *   │   └ section.ttl-turn       head: #N · HH:mm · dur · mix · ⚠n · ∥n · steps · ↗ · ⌄
 *   │       └ div.ttl-turnBody   input row → steps (parallel groups inline) → output → foot
 *   ├ div.ttl-statusbar          read-only sync dot · seq
 *   └ jump banner / to-bottom
 *
 * Contracts honoured here (see `docs/redesign-v09-impl.md` §2):
 *  - search is an in-memory, case-insensitive substring filter over
 *    name / argsPreview / result.text (no extra network work);
 *  - durations render ONLY from the wire timestamps (`startedAt` / `endedAt`,
 *    `format.ts`); missing timestamps mean the slot is omitted, never faked;
 *  - parallel batches are same-level (no extra indent) with a full-width
 *    tinted row + 2px violet rail, sharing the step columns;
 *  - the inline detail band is the redesigned `StepDetail` (separate file);
 *    this file only plumbs on-demand detail loading.
 *
 * Rendering cost model (kept from v0.2.1): closed turns keep object identity
 * across polls, rows are keyed by event seq and every turn is a memoized
 * component, so the hot path only re-renders the open turn.
 */
import * as React from 'react'
import type {
  SessionEventLike,
  TrailParallelGroup,
  TrailStep,
  TrailTurn,
  TurnItem,
} from '../trail-model'
import { groupParallelItems, isToolCallStep, parallelGroupsOf, stepsOf } from '../trail-model'
import { detectLang, t, type Lang } from './locales'
import {
  fetchToolDetail,
  fetchTrailEvents,
  useTrail,
  type FetchEventsResult,
  type SessionsServiceLike,
  type ToolDetailResult,
  type TrailPageRequest,
} from './useTrail'
import { jumpToItem, type ConversationTargetsLike, type JumpTarget, type SessionFace } from './trail-jump'
import { inkOf, splitMcpName, summarizeToolCall, toolIconKind, type ToolIconKind } from './tool-summary'
import { ToolIcon } from './tool-icon'
import { MarkdownResult, RawText, looksLikeMarkdown } from './markdown-result'
import { markdownLabels } from './markdown-labels'
import { formatClock, formatDuration, turnDuration } from './format'
import { StepDetail } from './StepDetail'
import { copyToClipboard } from './ui-shared'

/** Transport for the on-demand full tool detail (契约 §10.3.4). */
export type FetchToolDetail = (sessionId: string, seqs: number[], signal?: AbortSignal) => Promise<ToolDetailResult>

export interface TrailTabProps {
  /** cordis client context (used only for ctx.get('sessions') / ctx.get('uiConversation')). */
  ctx?: { get(name: string): unknown }
  scope: { sessionId: string; cwd?: string }
  visible: boolean
  tab: { id: string }
  /** test seam: override the events transport (forward + backwards pages). */
  fetchEventsOverride?: (sessionId: string, request: TrailPageRequest) => Promise<FetchEventsResult>
  /** test seam: override the on-demand full-detail transport. */
  fetchToolDetailOverride?: FetchToolDetail
}

/** Tiny chat-bubble glyph for the assistant message block (12px, currentColor). */
function messageIcon(): React.ReactElement {
  return React.createElement(
    'svg',
    { viewBox: '0 0 24 24', width: 12, height: 12, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    React.createElement('path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }),
  )
}

/** Tiny user glyph for the input row (12px, currentColor). */
function inputIcon(): React.ReactElement {
  return React.createElement(
    'svg',
    { viewBox: '0 0 24 24', width: 12, height: 12, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    React.createElement('circle', { cx: 12, cy: 8, r: 3.4 }),
    React.createElement('path', { d: 'M4.6 20a7.4 7.4 0 0 1 14.8 0' }),
  )
}

/**
 * Inbox glyph for a context-injection row (v0.10.46): context goes *into* the
 * model, so the row reads as a tray receiving material rather than a tool run.
 */
function contextIcon(): React.ReactElement {
  return React.createElement(
    'svg',
    { viewBox: '0 0 24 24', width: 12, height: 12, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    React.createElement('polyline', { points: '22 12 16 12 14 15 10 15 8 12 2 12' }),
    React.createElement('path', { d: 'M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z' }),
  )
}

/**
 * Fold glyph for a compaction checkpoint (Lucide `chevrons-down-up`): the
 * outer chevrons point at each other, reading as context collapsing inward.
 * Drawn at the same 12px / 1.8 stroke as the other row glyphs.
 */
function compactionIcon(): React.ReactElement {
  return React.createElement(
    'svg',
    { viewBox: '0 0 24 24', width: 12, height: 12, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    React.createElement('path', { d: 'm7 20 5-5 5 5' }),
    React.createElement('path', { d: 'm7 4 5 5 5-5' }),
  )
}

/** One-line character budget of the collapsed assistant-message row. */
const OUTPUT_PREVIEW_CHARS = 32

/**
 * Flatten a Markdown snippet onto one line with the noisiest markers removed
 * (fenced code, heading hashes, list bullets/numbers, emphasis, link targets).
 * Rows never show raw `##` / `-` syntax; the rendered Markdown lives in the
 * expanded body.
 */
function flattenInline(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/(^|\s)(?:#{1,6}|[>*+-])\s+/g, '$1')
    .replace(/(^|\s)\d+[.)]\s+/g, '$1')
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .trim()
}

/**
 * One-line preview of an assistant message: flattened to a single line with the
 * noisiest Markdown markers removed, then cut to `OUTPUT_PREVIEW_CHARS` so the
 * row can show "first N chars + how many are left" like a tool step.
 */
function outputPreviewText(text: string): string {
  return flattenInline(text).slice(0, OUTPUT_PREVIEW_CHARS).trimEnd()
}

/** `12345` → `12,345` (stable across environments; no Intl grouping). */
function groupThousands(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/** Compact token count for tight rows: 473,332 → 473K; 1,200,000 → 1.2M. */
function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${Math.round(n / 100_000) / 10}M`
  if (n >= 10_000) return `${Math.round(n / 1_000)}K`
  return groupThousands(n)
}

/**
 * Tooltip/title of a compaction badge: the count is the visible statistic,
 * the tokens DSH shadowed and the start→summary wall time ride in the hover.
 * A missing token/ms field (old projected stream) is simply omitted.
 */
function compactionTitle(ui: UiStrings, count: number, tokens: number, ms: number): string {
  const parts = [ui.compactionStat(count)]
  if (tokens > 0) parts.push(ui.compactionSaved(groupThousands(tokens)))
  if (ms > 0) parts.push(formatDuration(ms))
  return parts.join(' · ')
}

/** `all` | `failed` | `inject` | `cluster:<ToolIconKind>` (the summary mix chips). */
type StepFilter = 'all' | 'failed' | string

const CLUSTER_FILTER_PREFIX = 'cluster:'

function clusterOfFilter(filter: StepFilter): ToolIconKind | null {
  if (!filter.startsWith(CLUSTER_FILTER_PREFIX)) return null
  return filter.slice(CLUSTER_FILTER_PREFIX.length) as ToolIconKind
}

/** Max step/items rows mounted per expanded turn (bounds the DOM). */
const STEP_CAP = 250

/**
 * Scroll distance from the top that triggers the earlier-segment load
 * (v0.12.0), mirroring DSH's own trajectory pane (48px).
 */
const OLDER_LOAD_THRESHOLD_PX = 48

/** Full tooltip text cap (server already trims to TEXT_CAP; belt and braces). */
const TITLE_CAP = 512

// ── Copy the new shell needs that locales.ts does not hold yet ───────────
//
// The Lead owns `locales.ts`; these keys are local so this file can land
// without a cross-owner edit. Suggested dictionary entries are mirrored in
// the hand-off message: searchPlaceholder / emptyTitle / skeletonReading /
// synced / stepCount / parallelGroups / failCount / others / …
interface UiStrings {
  searchPlaceholder: string
  /** Short placeholder for the inline header search (v0.10.24). */
  searchPlaceholderShort: string
  clearSearch: string
  /** Summary-row master toggle: open every turn / fold every turn (v0.12.8). */
  expandAll: string
  collapseAll: string
  more: string
  reading: string
  /** Header count while the first read is still in flight (v0.12.19). */
  loadingCount: string
  emptyTitle: string
  emptyDesc: string
  refresh: string
  errorTitle: string
  errorNote: string
  copyError: string
  synced: string
  syncing: string
  syncFailed: string
  stepCount: (n: number) => string
  /** Tool count (`z 工具`): tool/call rows only, never non-tool events. */
  callCount: (n: number) => string
  /** Tooltip of the step / call counters. */
  stepsLabel: string
  callsLabel: string
  parallelGroups: (n: number) => string
  failCount: (n: number) => string
  calls: (n: number) => string
  parallelHint: string
  others: string
  totalDuration: string
  toolDist: string
  /** Trailing meta of a collapsed assistant message: how many chars are hidden. */
  charsLeft: (n: number) => string
  shownAll: (turns: number, steps: number, calls: number) => string
  shownFiltered: (turns: number, steps: number, calls: number) => string
  /** Footer for non-tool row filters (injections / compactions). */
  shownFilteredRows: (turns: number, rows: number) => string
  /**
   * Footer line while an earlier segment exists (v0.12.0): the counts describe
   * the LOADED window, never a silent total.
   */
  shownRecent: (turns: number, steps: number, calls: number) => string
  /** Header / summary count while an earlier segment exists (v0.12.0). */
  partialCount: (turns: number, steps: number, calls: number) => string
  /** Load-earlier control (idle / busy). */
  loadEarlier: string
  loadingEarlier: string
  /** Search-scope note while an earlier segment is not loaded yet. */
  searchLoadedOnly: (turns: number) => string
  /** Caption above a `snapshot` injection's sections (v0.10.46). */
  contextSupersedes: string
  /** Legend / chip label of the injection category (v0.10.48). */
  injectLabel: string
  /** Row role word of an injection; the product wants the English `context` (v0.10.52). */
  contextRole: string
  /** Accessible label / title of a compaction count (v0.12.18). */
  compactionStat: (n: number) => string
  /** Saved-token run of a compaction tooltip (`tokens` is pre-grouped). */
  compactionSaved: (tokens: string) => string
  /** Snapshot body mode: structured sections (default) vs the verbatim content (v0.10.54). */
  contextSectionsMode: string
  contextRawMode: string
  /** Accessible name of that two-way switch. */
  contextViewLabel: string
}

const ZH_UI: UiStrings = {
  searchPlaceholder: '搜索步骤、文件或命令',
  searchPlaceholderShort: '搜索步骤…',
  clearSearch: '清除搜索',
  expandAll: '全部展开',
  collapseAll: '全部收起',
  more: '更多',
  reading: '正在读取事件流…',
  loadingCount: '正在读取…',
  emptyTitle: '还没有可折叠的步骤',
  emptyDesc: '发送一条消息后，轨迹会自动出现在这里',
  refresh: '刷新',
  errorTitle: '轨迹加载失败',
  errorNote: '重试只会重新拉取事件，不会打断当前会话。',
  copyError: '复制错误',
  synced: '只读 · 事件流已同步',
  syncing: '只读 · 同步中…',
  syncFailed: '只读 · 同步失败',
  stepCount: (n) => `${n} 步`,
  callCount: (n) => `${n} 工具`,
  stepsLabel: 'DSH 步数（step/end：每个助手步骤计 1 步，并行调用不额外计步）',
  callsLabel: '工具调用次数（只统计 tool/call，不含注入 / 压缩 / 输出等非工具事件）',
  parallelGroups: (n) => `${n} 个并行组`,
  failCount: (n) => `${n} 失败`,
  calls: (n) => `${n} 个调用`,
  parallelHint: '同一助手步骤内并行下发',
  others: '其他',
  totalDuration: '总时长',
  toolDist: '工具分布',
  charsLeft: (n) => `还有 ${groupThousands(n)} 字符`,
  shownAll: (turns, steps, calls) => `已显示全部 ${turns} 轮 ${steps} 步 ${calls} 工具`,
  shownFiltered: (turns, steps, calls) => `已筛选 ${turns} 轮 ${steps} 步 ${calls} 工具`,
  shownFilteredRows: (turns, rows) => `已筛选 ${turns} 轮 · ${rows} 条`,
  shownRecent: (turns, steps, calls) => `已加载最近 ${turns} 轮 ${steps} 步 ${calls} 工具`,
  partialCount: (turns, steps, calls) => `最近 ${turns} 轮 ${steps} 步 ${calls} 工具`,
  loadEarlier: '加载更早的历史',
  loadingEarlier: '正在加载更早历史…',
  searchLoadedOnly: (turns) => `搜索只覆盖已加载的最近 ${turns} 轮`,
  contextSupersedes: '取代先前的快照',
  injectLabel: '注入',
  contextRole: 'context',
  compactionStat: (n) => `压缩 ${n} 次`,
  compactionSaved: (tokens) => `节省 ${tokens} tokens`,
  contextSectionsMode: '分节',
  contextRawMode: '原文',
  contextViewLabel: '正文视图',
}

const EN_UI: UiStrings = {
  searchPlaceholder: 'Search steps, files or commands',
  searchPlaceholderShort: 'Search steps…',
  clearSearch: 'Clear search',
  expandAll: 'Expand all',
  collapseAll: 'Collapse all',
  more: 'More',
  reading: 'Reading the event stream…',
  loadingCount: 'Reading…',
  emptyTitle: 'No foldable steps yet',
  emptyDesc: 'Steps will appear here after you send a message',
  refresh: 'Refresh',
  errorTitle: 'Failed to load the trail',
  errorNote: 'Retrying only re-pulls events; the current conversation is not interrupted.',
  copyError: 'Copy error',
  synced: 'Read-only · event stream synced',
  syncing: 'Read-only · syncing…',
  syncFailed: 'Read-only · sync failed',
  stepCount: (n) => `${n} step${n === 1 ? '' : 's'}`,
  callCount: (n) => `${n} tool${n === 1 ? '' : 's'}`,
  stepsLabel: 'DSH steps (step/end: one per assistant step; parallel calls add no steps)',
  callsLabel: 'Tool calls (tool/call rows only — no injections, compactions or other non-tool events)',
  parallelGroups: (n) => `${n} parallel group${n === 1 ? '' : 's'}`,
  failCount: (n) => `${n} failed`,
  calls: (n) => `${n} call${n === 1 ? '' : 's'}`,
  parallelHint: 'Issued together within one assistant step',
  others: 'Others',
  totalDuration: 'Total duration',
  toolDist: 'Tool distribution',
  charsLeft: (n) => `${groupThousands(n)} more chars`,
  shownAll: (turns, steps, calls) => `Showing all ${turns} turns ${steps} steps ${calls} tools`,
  shownFiltered: (turns, steps, calls) => `Filtered to ${turns} turns ${steps} steps ${calls} tools`,
  shownFilteredRows: (turns, rows) => `Filtered to ${turns} turns · ${rows} rows`,
  shownRecent: (turns, steps, calls) => `Loaded the latest ${turns} turns ${steps} steps ${calls} tools`,
  partialCount: (turns, steps, calls) => `Latest ${turns} turns ${steps} steps ${calls} tools`,
  loadEarlier: 'Load earlier history',
  loadingEarlier: 'Loading earlier history…',
  searchLoadedOnly: (turns) => `Search covers only the latest ${turns} loaded turns`,
  contextSupersedes: 'Supersedes earlier snapshots',
  injectLabel: 'Injections',
  contextRole: 'context',
  compactionStat: (n) => `${n} compaction${n === 1 ? '' : 's'}`,
  compactionSaved: (tokens) => `saved ${tokens} tokens`,
  contextSectionsMode: '分节',
  contextRawMode: '原文',
  contextViewLabel: '正文视图',
}

function uiStrings(lang: Lang): UiStrings {
  return lang === 'en' ? EN_UI : ZH_UI
}

// ── Context / identity helpers (unchanged from v0.8) ────────────────────

function sessionsOf(ctx: TrailTabProps['ctx']): SessionsServiceLike | undefined {
  if (ctx === undefined || typeof ctx.get !== 'function') return undefined
  const service = ctx.get('sessions')
  return service !== undefined && service !== null && typeof (service as { binding?: unknown }).binding === 'function'
    ? service as SessionsServiceLike
    : undefined
}

/**
 * The 0.2.0 conversation view registry (`ctx.uiConversation`) — optional
 * peer: absent on older hosts, and `binding()` throws for sessions without a
 * retained generation, so every read is guarded and the jump degrades to the
 * legacy snapshot path.
 */
function conversationOf(ctx: TrailTabProps['ctx'], sessionId: string): ConversationTargetsLike | undefined {
  if (ctx === undefined || typeof ctx.get !== 'function') return undefined
  const service = ctx.get('uiConversation') as { binding?: unknown } | null | undefined
  if (service === undefined || service === null || typeof service.binding !== 'function') return undefined
  try {
    const targets = (service as { binding(source: string): ConversationTargetsLike }).binding(sessionId)
    return targets !== undefined && targets !== null && typeof targets.target === 'function'
      ? targets
      : undefined
  } catch {
    return undefined
  }
}

function turnByIdentity(turn: TrailTurn): string {
  return turn.turn !== null ? `turn:${turn.turn}` : `input:${turn.anchorSeq}`
}

function clipTitle(value: string): string {
  return value.length > TITLE_CAP ? `${value.slice(0, TITLE_CAP)}…` : value
}

/** Stable per-item key: event seq (never shifts when new steps arrive). */
function keyOfItem(item: TurnItem): string {
  return `seq:${item.kind === 'tool' ? item.step.seq : item.seq}`
}

/** The fold item a click targets (seq + kind + call id). */
function targetFor(item: TurnItem): JumpTarget {
  if (item.kind === 'tool') {
    return {
      seq: item.step.seq,
      kind: item.step.kind === 'error' ? 'error' : 'tool',
      ...(item.step.callId !== null ? { callId: item.step.callId } : {}),
    }
  }
  return { seq: item.seq, kind: item.kind }
}

// ── Filter / search predicates (shared by the list and the turn card) ────

function stepFailed(step: TrailStep): boolean {
  return step.kind === 'error' || step.result?.isError === true
}

function stepMatchesFilter(step: TrailStep, filter: StepFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'failed') return stepFailed(step)
  const kind = clusterOfFilter(filter)
  if (kind !== null) {
    // Successful rows only: the chip count comes from the healthy mix (failing
    // rows all draw the alert triangle and are counted by the failed chip).
    if (stepFailed(step)) return false
    return toolIconKind(step.name) === kind
  }
  return step.kind === 'tool' && step.name === filter
}

/** Case-insensitive substring search over name / argsPreview / result.text. */
function stepMatchesQuery(step: TrailStep, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (needle.length === 0) return true
  if (step.name.toLowerCase().includes(needle)) return true
  if (step.argsPreview.toLowerCase().includes(needle)) return true
  if (step.result !== undefined && step.result.text.toLowerCase().includes(needle)) return true
  if (step.kind === 'error' && step.error.toLowerCase().includes(needle)) return true
  return false
}

function stepMatches(step: TrailStep, filter: StepFilter, query: string): boolean {
  return stepMatchesFilter(step, filter) && stepMatchesQuery(step, query)
}

// ── Cluster helpers (colours come from the row ink classes in styles.ts) ──

/** Human name of a turn-head cluster chip (hover tooltip; zh / en). */
const CLUSTER_LABEL: Record<ToolIconKind, { zh: string; en: string }> = {
  terminal: { zh: '命令执行', en: 'shell' },
  'terminal-session': { zh: '长驻终端', en: 'terminal session' },
  jobs: { zh: '后台作业', en: 'jobs' },
  code: { zh: '代码执行', en: 'code' },
  cua: { zh: '电脑操作', en: 'computer use' },
  'file-read': { zh: '读取文件', en: 'file read' },
  'file-write': { zh: '写入文件', en: 'file write' },
  'file-edit': { zh: '编辑文件', en: 'file edit' },
  search: { zh: '检索', en: 'search' },
  web: { zh: '联网', en: 'web' },
  todo: { zh: '计划清单', en: 'plan' },
  goal: { zh: '目标', en: 'goal' },
  schedule: { zh: '定时任务', en: 'schedule' },
  timeline: { zh: '时间线', en: 'timeline' },
  ask: { zh: '询问用户', en: 'ask' },
  present: { zh: '交付物', en: 'present' },
  subagent: { zh: '子代理', en: 'subagent' },
  claude: { zh: 'Claude Code 子代理', en: 'Claude Code' },
  codex: { zh: 'Codex 子代理', en: 'Codex' },
  team: { zh: '团队协作', en: 'team' },
  'team-task': { zh: '团队任务板', en: 'team tasks' },
  workflow: { zh: '工作流 / 循环', en: 'workflow' },
  skill: { zh: '技能', en: 'skill' },
  session: { zh: '会话回溯', en: 'session' },
  folder: { zh: '工作区', en: 'workspace' },
  plugin: { zh: '运行时插件', en: 'plugin' },
  mcp: { zh: 'MCP', en: 'MCP' },
  alert: { zh: '失败', en: 'failed' },
  generic: { zh: '其他工具', en: 'other tool' },
}

/** Cluster chip tooltip, e.g. `团队协作 2`. */
function clusterLabel(kind: ToolIconKind, lang: Lang): string {
  return CLUSTER_LABEL[kind][lang]
}

/**
 * v0.12.2: one summary chip IS a turn-head mix item — same 13px glyph, same
 * SVG counter, same ink — wrapped in a button so it still filters the rows.
 * `context` is the inbox glyph (not a ToolIcon kind); `alert` is the failure
 * triangle. Both keep the exact glyph their rows draw.
 */
function clusterSlug(kind: ToolIconKind | 'context' | 'compaction' | 'alert'): string {
  switch (kind) {
    case 'terminal': return 'bash'
    case 'file-read': return 'read'
    case 'file-edit': return 'edit'
    case 'file-write': return 'write'
    case 'context': return 'inject'
    case 'compaction': return 'compact'
    case 'alert': return 'failed'
    default: return kind
  }
}

/** Span of one step from its wire timestamps — '' when either end is unknown. */
function stepDuration(step: TrailStep): string {
  if (step.startedAt === undefined || step.endedAt === undefined) return ''
  const span = step.endedAt - step.startedAt
  return span >= 0 ? formatDuration(span) : ''
}

// ── Step row ────────────────────────────────────────────────────────────

interface StepRowProps {
  step: TrailStep
  turn: TrailTurn
  open: boolean
  lang: Lang
  sessionId: string
  onJump: (target: JumpTarget, turn: TrailTurn) => void
  onToggleStep: (step: TrailStep) => void
  onStepOpen: (step: TrailStep) => void
  onStepClose: (step: TrailStep) => void
  onLoadDetail: (seq: number) => Promise<ToolDetailResult>
}

/**
 * One 32px timeline step row: rail + 18px neutral icon chip (ToolIcon, glyph
 * keeps its family ink; failing rows show the alert triangle on a red chip),
 * mono name, single-line description, ✓/✗ status and the wire duration.
 * Click toggles the inline `StepDetail`; `↗` keeps the locate action.
 * Error rows turn the whole line red (`data-kind="error"`); hover / open are
 * expressed on `.ttl-stepWrap` for the stylesheet.
 */
const StepRow = React.memo(function StepRow(props: StepRowProps): React.ReactElement {
  const {
    step, turn, open, lang, sessionId,
    onJump, onToggleStep, onStepOpen, onStepClose, onLoadDetail,
  } = props
  const summary = React.useMemo(
    () => summarizeToolCall(step.name, step.args, step.argsPreview, lang),
    [step.name, step.args, step.argsPreview, lang],
  )
  const errored = step.kind === 'error' || step.result?.isError === true
  // v0.10.2: every failing row leads with the prototype's alert triangle, not
  // with the tool's own glyph tinted red (prototype 2-02 / 6-06「失败」).
  const iconKind: ToolIconKind = errored ? 'alert' : summary.icon
  // v0.10.19: ink follows the work cluster, not the coarse statistics family.
  const ink = inkOf(iconKind)
  const mcp = splitMcpName(step.name)
  /** A4: the tool is the row's name; the server moves into the description
   *  column as a pink prefix (see the step-row contract in styles.ts). */
  const name = mcp !== null ? mcp.tool : summary.label
  const desc = step.kind === 'error'
    ? step.error
    : mcp === null
      ? summary.detail
      : (summary.detail === mcp.tool
          ? ''
          : summary.detail.startsWith(`${mcp.tool} · `)
            ? summary.detail.slice(mcp.tool.length + 3)
            : summary.detail)
  const status = errored ? '✗' : '✓'
  const duration = stepDuration(step)
  const detailId = `ttl-detail-${step.kind}-${step.seq}`
  const title = step.kind === 'error'
    ? step.error
    : (step.argsPreview.length > 0 ? step.argsPreview : desc)
  /** The band's own ✕ collapses exactly this step. */
  const closeDetail = React.useCallback((): void => { onStepClose(step) }, [onStepClose, step])
  return (
    <div
      className="ttl-stepWrap"
      data-open={open ? 'true' : undefined}
      data-kind={errored ? 'error' : step.kind}
      data-testid="ttl-step-wrap"
    >
      <button
        type="button"
        className="ttl-step"
        data-testid="ttl-step"
        data-step-kind={errored ? 'error' : step.kind}
        aria-expanded={open}
        aria-controls={detailId}
        title={clipTitle(title)}
        onClick={() => { onToggleStep(step) }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowRight') {
            event.preventDefault()
            onStepOpen(step)
          } else if (event.key === 'ArrowLeft') {
            event.preventDefault()
            onStepClose(step)
          }
        }}
      >
        <span className="ttl-stepRail" aria-hidden="true" />
        <span className={`ttl-stepIcon ttl-ink-${ink}`} aria-hidden="true">
          <ToolIcon kind={iconKind} />
        </span>
        <span className="ttl-stepName">{name}</span>
        <span className="ttl-stepDesc">
          {mcp !== null
            ? (
              <>
                <span className="ttl-stepServer">{mcp.server}</span>{' '}
                {desc.length > 0 ? <span className="ttl-stepServerDot" aria-hidden="true">·</span> : null}
              </>
            )
            : null}
          {desc}
        </span>
        <span className="ttl-stepStatus" aria-hidden="true">{status}</span>
        {duration.length > 0 ? <span className="ttl-stepDur">{duration}</span> : null}
      </button>
      <button
        type="button"
        className="ttl-stepJump"
        data-testid="ttl-step-jump"
        title={t(lang, 'locateInChat') as string}
        aria-label={t(lang, 'locateInChat') as string}
        onClick={() => { onJump(targetFor({ kind: 'tool', step }), turn) }}
      >↗</button>
      {open
        ? (
          <StepDetail
            id={detailId}
            step={step}
            sessionId={sessionId}
            lang={lang}
            onLoadDetail={onLoadDetail}
            onClose={closeDetail}
          />
        )
        : null}
    </div>
  )
})

// ── Turn card ───────────────────────────────────────────────────────────

interface TurnRowProps {
  turn: TrailTurn
  /** Position in the CURRENT visible list (drives default-latest semantics). */
  index: number
  expanded: boolean
  active: boolean
  showFull: boolean
  filter: StepFilter
  query: string
  isToolFilter: boolean
  lang: Lang
  sessionId: string
  openSeqs: ReadonlySet<number>
  onToggle: (id: string) => void
  onShowEarlier: (id: string) => void
  onJump: (target: JumpTarget, turn: TrailTurn) => void
  onToggleStep: (step: TrailStep) => void
  onStepOpen: (step: TrailStep) => void
  onStepClose: (step: TrailStep) => void
  onLoadDetail: (seq: number) => Promise<ToolDetailResult>
}

/**
 * One turn as the v0.9 three-line card: a head (tag/time/duration + family mix
 * + failure & parallel badges + step count + locate + chevron), a two-line
 * input preview, and the expanded body (input → steps/parallel → output →
 * foot). The whole head toggles the card; `↗` locates the turn input.
 */
const TurnRow = React.memo(function TurnRow(props: TurnRowProps): React.ReactElement {
  const {
    turn, index, expanded, active, showFull, filter, query, isToolFilter, lang, sessionId, openSeqs,
    onToggle, onShowEarlier, onJump, onToggleStep, onStepOpen, onStepClose, onLoadDetail,
  } = props
  const ui = uiStrings(lang)
  const id = turnByIdentity(turn)
  const searchActive = query.trim().length > 0
  const matches = (step: TrailStep): boolean => stepMatches(step, filter, query)

  const items = turn.items.filter((item) => {
    // v0.10.48: the 「注入」 chip narrows the turn body to its injections.
    if (filter === 'inject') return item.kind === 'context'
    if (filter === 'compact') return item.kind === 'compaction'
    if (item.kind === 'tool') return matches(item.step)
    if (item.kind === 'input') return false
    return !isToolFilter && !searchActive
  })

  /**
   * Parallel batches of THIS turn, computed on the unfiltered items so the
   * header badge counts what the turn did, not what the active chip shows.
   */
  const parallelGroups = React.useMemo(
    // A batch is visible whenever the turn made >= 2 tool calls (stepsCount now
    // counts batches, so one parallel batch has stepsCount === 1).
    () => (turn.callsCount >= 2 ? parallelGroupsOf(turn.items) : []),
    // Open-turn items are APPENDED in place (same array identity), so length is
    // the structural signal; closed turns keep a frozen items array.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [turn.callsCount, turn.items.length],
  )
  const parallelBadgeTitle = parallelGroups.length > 0
    ? (t(lang, 'parallelGroupsTitle') as (groups: number, calls: number) => string)(
      parallelGroups.length,
      parallelGroups.reduce((sum, group) => sum + group.steps.length, 0),
    )
    : ''

  /** Failed steps of the turn (the red `✗n` badge + the foot line). */
  /** A step row draws the alert triangle (instead of its cluster glyph) when failed. */
  const stepFailed = (step: TrailStep): boolean => step.kind === 'error' || step.result?.isError === true

  /** Failed rows = the rows that lead with the alert triangle (wire errors AND `isError` results). */
  const errorCount = React.useMemo(() => {
    let count = 0
    for (const item of items) {
      if (item.kind !== 'tool') continue
      if (stepFailed(item.step)) count += 1
    }
    return count
  }, [items])

  /**
   * Head mix (v0.10.22): tool steps by WORK CLUSTER — the exact glyph each row
   * draws — counted over the same filtered step list the expanded body renders,
   * so every `icon + N` chip can be counted 1:1 in the opened turn. Failed
   * steps are not chips: they all draw the alert triangle and are counted by
   * the red error badge instead. No cap: every cluster present gets a chip (the
   * row wraps when a narrow dock cannot fit them on one line).
   */
  const clusterMix = React.useMemo(() => {
    const counts = new Map<ToolIconKind | 'context' | 'compaction', number>()
    for (const item of items) {
      // v0.10.48: injections are counted beside the tool clusters, with the same
      // inbox glyph their rows draw — the head then accounts for every row.
      if (item.kind === 'context') {
        counts.set('context', (counts.get('context') ?? 0) + 1)
        continue
      }
      // v0.12.18: a compaction checkpoint is a row too — count it with the fold
      // glyph its row draws so the head ledger covers every visible row.
      if (item.kind === 'compaction') {
        counts.set('compaction', (counts.get('compaction') ?? 0) + 1)
        continue
      }
      if (item.kind !== 'tool') continue
      if (stepFailed(item.step)) continue
      const kind = toolIconKind(item.step.name)
      counts.set(kind, (counts.get(kind) ?? 0) + 1)
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([kind, count]) => ({ kind, count }))
  }, [items])

  const [openOutputs, setOpenOutputs] = React.useState<ReadonlySet<string>>(() => new Set<string>())
  const toggleOutput = React.useCallback((key: string): void => {
    setOpenOutputs((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  /** v0.10.46: open context-injection rows (keyed by event seq). */
  const [openContexts, setOpenContexts] = React.useState<ReadonlySet<string>>(() => new Set<string>())
  /** v0.10.54: rows showing the verbatim content instead of the snapshot sections. */
  const [rawContexts, setRawContexts] = React.useState<ReadonlySet<number>>(() => new Set<number>())
  const setContextView = React.useCallback((seq: number, raw: boolean): void => {
    setRawContexts((current) => {
      const next = new Set(current)
      if (raw) next.add(seq)
      else next.delete(seq)
      return next
    })
  }, [])
  const toggleContext = React.useCallback((key: string): void => {
    setOpenContexts((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  const turnNo = turn.turn ?? index + 1
  const turnTag = `#${turnNo}`
  const turnTagTitle = (t(lang, 'turnPrefix') as (n: number) => string)(turnNo)
  const clock = formatClock(turn.startedAt)
  const duration = turnDuration(turn.startedAt, turn.endedAt)
  const preview = turn.inputPreview
  const hasError = turn.hasError
  /** The turn's user input; rendered as the first row of the expanded body. */
  const inputItem = turn.items.find((item): item is Extract<TurnItem, { kind: 'input' }> => item.kind === 'input')
  /** The body's input row replaces the header preview while it is shown. */
  const inputRowShown = inputItem !== undefined && filter === 'all' && !searchActive

  /**
   * First row of the expanded body: the user's own message on the same 32px
   * grid as steps / outputs (icon + 输入 + one-line preview + char budget).
   * A click keeps the v0.4-v0.8 behaviour: locate the message in the chat.
   */
  const renderInputRow = (item: Extract<TurnItem, { kind: 'input' }>): React.ReactElement => {
    const text = item.text
    const flat = outputPreviewText(text)
    // v0.12.12: count against the message's REAL length (`item.chars`, from the
    // wire's pre-clip `textBytes` when `content` was clipped), never against
    // the folded text: on block-array content that text used to be the 120-char
    // one-line preview, so the budget was always a bogus `120 - 32 = 88`.
    const rest = item.chars > OUTPUT_PREVIEW_CHARS ? item.chars - OUTPUT_PREVIEW_CHARS : 0
    return (
      <button
        type="button"
        className="ttl-itemInput ttl-msgRow"
        data-testid="ttl-item-input"
        title={clipTitle(text)}
        onClick={() => { onJump({ seq: item.seq, kind: 'input' }, turn) }}
      >
        <span className="ttl-stepRail" aria-hidden="true" />
        <span className="ttl-stepIcon ttl-inputIcon" aria-hidden="true">{inputIcon()}</span>
        <span className="ttl-msgRole">{t(lang, 'input') as string}</span>
        <span className="ttl-msgPreview" data-testid="ttl-input-preview">{rest > 0 ? `${flat}…` : flat}</span>
        {rest > 0
          ? <span className="ttl-msgRest" data-testid="ttl-input-rest">{ui.charsLeft(rest)}</span>
          : null}
      </button>
    )
  }

  const renderStep = (step: TrailStep, key: string): React.ReactElement => (
    <StepRow
      key={key}
      step={step}
      turn={turn}
      open={openSeqs.has(step.seq)}
      lang={lang}
      sessionId={sessionId}
      onJump={onJump}
      onToggleStep={onToggleStep}
      onStepOpen={onStepOpen}
      onStepClose={onStepClose}
      onLoadDetail={onLoadDetail}
    />
  )

  /**
   * One assistant-step batch: a compact `∥ 并行 ×N` caption (hint + call /
   * duration aggregate) over the same step columns — same level, no indent,
   * only a full-width tinted row and a violet rail (styles.ts).
   */
  const renderParallelGroup = (group: TrailParallelGroup): React.ReactElement => {
    const label = (t(lang, 'parallelGroup') as (n: number) => string)(group.steps.length)
    const hint = (t(lang, 'parallelGroupHint') as (n: number) => string)(group.steps.length)
    return (
      <div
        className="ttl-parallel"
        key={group.key}
        role="group"
        aria-label={label}
        title={hint}
        data-testid="ttl-parallel-group"
        data-step={group.step}
      >
        <div className="ttl-parallelBody">
          {group.steps.map((step) => renderStep(step, `seq:${step.seq}`))}
        </div>
      </div>
    )
  }

  /**
   * v0.10.46: one injected `user/message` as a row on the same 32px grid as
   * tools and messages. The collapsed line names the producer (`time-context`,
   * `runtime-context`, a skill name, an instruction path) and its first line;
   * opening it renders the producer's own form — snapshot sections when it
   * declared one, otherwise the model-facing text.
   */
  const renderContext = (item: Extract<TurnItem, { kind: 'context' }>, key: string): React.ReactElement => {
    const open = openContexts.has(key)
    const rawView = rawContexts.has(item.seq)
    const expandable = item.sections.length > 0 || item.text.trim().length > 0
    const title = item.sections.length > 0 ? item.sections[0].text : item.text
    return (
      <div
        className="ttl-msg ttl-ctx"
        key={key}
        data-open={open ? 'true' : undefined}
        data-testid="ttl-context-wrap"
        data-source={item.source}
      >
        <button
          type="button"
          className="ttl-msgRow"
          data-testid="ttl-item-context"
          aria-expanded={expandable ? open : undefined}
          title={clipTitle(title)}
          onClick={() => { if (expandable) toggleContext(key) }}
        >
          <span className="ttl-stepRail" aria-hidden="true" />
          <span className="ttl-stepIcon ttl-ctxIcon" aria-hidden="true">{contextIcon()}</span>
          {/* v0.10.46: the row's name slot is the injection's own title
              (`time-context`, `runtime-context`, a skill name, an instruction
              path) — no generic 「上下文」 prefix, so the column reads like the
              tool-name column it sits in. */}
          {/* v0.10.53: `context <name>` — the role word takes the tool-name
              column, the injection's own name sits exactly where a tool row's
              description starts, so both columns line up. */}
          <span className="ttl-ctxRole" data-testid="ttl-context-role">{ui.contextRole}</span>
          <span className="ttl-ctxName" data-testid="ttl-context-name" title={item.label}>{item.label}</span>
          {expandable
            ? (
              <span
                className={`ttl-msgChevron${open ? ' ttl-msgChevronOpen' : ''}`}
                aria-hidden="true"
              >{chevronIcon()}</span>
            )
            : null}
        </button>
        {open && expandable
          ? (
            <div className="ttl-msgBody ttl-ctxBody" data-testid="ttl-context-body">
              {item.sections.length > 0
                ? (
                  <>
                    {item.text.trim().length > 0
                      ? (
                        <div className="ttl-ctxModes" role="group" aria-label={ui.contextViewLabel}>
                          <button
                            type="button"
                            className="ttl-ctxMode"
                            data-active={rawView ? 'false' : 'true'}
                            aria-pressed={!rawView}
                            data-testid="ttl-context-mode-sections"
                            onClick={() => { setContextView(item.seq, false) }}
                          >{ui.contextSectionsMode}</button>
                          <button
                            type="button"
                            className="ttl-ctxMode"
                            data-active={rawView ? 'true' : 'false'}
                            aria-pressed={rawView}
                            data-testid="ttl-context-mode-raw"
                            onClick={() => { setContextView(item.seq, true) }}
                          >{ui.contextRawMode}</button>
                        </div>
                      )
                      : null}
                    {rawView
                      ? <div className="ttl-msgFull" data-testid="ttl-context-raw">{item.text}</div>
                      : <p className="ttl-ctxNote">{ui.contextSupersedes}</p>}
                    {rawView
                      ? null
                      : (
                        <div className="ttl-ctxSections">
                          {item.sections.map((section, index) => (
                            <div className="ttl-ctxSection" key={`${section.name}:${index}`}>
                              {section.name === item.label
                                ? null
                                : <div className="ttl-ctxSectionName">{section.name}</div>}
                              <div className="ttl-ctxSectionText">
                                {/* v0.10.49: injected prose goes through the same
                                    Markdown pipeline as a tool result or assistant
                                    message; only machine-shaped text stays raw. */}
                                {looksLikeMarkdown(section.text)
                                  ? (
                                    <div className="ttl-ctxMd">
                                      <MarkdownResult text={section.text} labels={markdownLabels(lang)} />
                                    </div>
                                  )
                                  : section.text}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                  </>
                )
                : looksLikeMarkdown(item.text)
                  ? (
                    <div className="ttl-ctxMd" data-testid="ttl-context-md">
                      <MarkdownResult text={item.text} labels={markdownLabels(lang)} />
                    </div>
                  )
                  : <div className="ttl-msgFull">{item.text}</div>}
            </div>
          )
          : null}
      </div>
    )
  }

  const renderItem = (item: TurnItem, key: string): React.ReactElement | null => {
    if (item.kind === 'tool') return renderStep(item.step, key)
    if (item.kind === 'input') return null // shown as the body's first row
    if (item.kind === 'context') return renderContext(item, key)
    if (item.kind === 'output') {
      // Assistant prose is a MESSAGE row on the same 32px grid as tool steps:
      // neutral chip + role label + one-line preview + `还有 N 字符` meta; a
      // click opens the full Markdown body right below the row.
      const open = openOutputs.has(key)
      const text = item.text
      const preview = outputPreviewText(text)
      const expandable = text.length > OUTPUT_PREVIEW_CHARS || text.includes('\n')
      const rest = expandable ? Math.max(0, text.length - OUTPUT_PREVIEW_CHARS) : 0
      return (
        <div
          className="ttl-msg"
          key={key}
          data-open={open ? 'true' : undefined}
          data-testid="ttl-output-wrap"
        >
          <button
            type="button"
            className="ttl-msgRow"
            data-testid="ttl-item-output"
            aria-expanded={expandable ? open : undefined}
            title={clipTitle(text)}
            onClick={() => { if (expandable) toggleOutput(key) }}
          >
            <span className="ttl-stepRail" aria-hidden="true" />
            <span className="ttl-stepIcon ttl-msgIcon" aria-hidden="true">{messageIcon()}</span>
            <span className="ttl-msgRole">{t(lang, 'output') as string}</span>
            <span className="ttl-msgPreview" data-testid="ttl-output-preview">{rest > 0 ? `${preview}…` : preview}</span>
            {rest > 0
              ? <span className="ttl-msgRest" data-testid="ttl-output-rest">{ui.charsLeft(rest)}</span>
              : null}
            {expandable
              ? (
                <span
                  className={`ttl-msgChevron${open ? ' ttl-msgChevronOpen' : ''}`}
                  aria-hidden="true"
                >{chevronIcon()}</span>
              )
              : null}
          </button>
          {open && expandable
            ? (
              <div className="ttl-msgBody" data-testid="ttl-output-body">
                {looksLikeMarkdown(text)
                  ? <MarkdownResult text={text} labels={markdownLabels(lang)} />
                  : <div className="ttl-msgFull">{text}</div>}
              </div>
            )
            : null}
          <button
            type="button"
            className="ttl-msgJump"
            data-testid="ttl-output-jump"
            title={t(lang, 'locateInChat') as string}
            aria-label={t(lang, 'locateInChat') as string}
            onClick={() => { onJump(targetFor(item), turn) }}
          >↗</button>
        </div>
      )
    }
    // v0.12.14: the fold checkpoint is a normal row on the shared 32px grid —
    // same rail / icon chip / role column / one-line preview as the input,
    // output and context rows. The summary is Markdown, so the preview is
    // flattened (`##` / `-` markers stripped) instead of leaking raw syntax
    // into the list; the tooltip keeps the full folded preview.
    return (
      <button
        type="button"
        key={key}
        className="ttl-msgRow ttl-item-compaction"
        data-testid="ttl-item-compaction"
        title={clipTitle(item.preview)}
        onClick={() => { onJump(targetFor(item), turn) }}
      >
        <span className="ttl-stepRail" aria-hidden="true" />
        <span className="ttl-stepIcon ttl-foldIcon" aria-hidden="true">{compactionIcon()}</span>
        <span className="ttl-foldRole" data-testid="ttl-compaction-role">{t(lang, 'compactionTag') as string}</span>
        <span className="ttl-msgPreview" data-testid="ttl-compaction-preview">{flattenInline(item.preview)}</span>
      </button>
    )
  }

  /**
   * v0.10.21: a collapsed card reads as one click target — the header is a real
   * button, and this handler lets the 2-line input preview (and the card's own
   * padding) open the turn too. Inner controls keep their own behaviour, and a
   * drag-select of the preview text is not treated as a click.
   */
  const onCardClick = React.useCallback((event: React.MouseEvent<HTMLElement>): void => {
    const target = event.target as HTMLElement
    if (target.closest('button, a, input, textarea, select') !== null) return
    if ((window.getSelection()?.toString() ?? '').length > 0) return
    onToggle(id)
  }, [id, onToggle])

  const footParts = [ui.stepCount(turn.stepsCount), ui.callCount(turn.callsCount)]
  if (parallelGroups.length > 0) footParts.push(ui.parallelGroups(parallelGroups.length))
  if (errorCount > 0) footParts.push(ui.failCount(errorCount))
  if (duration.length > 0) footParts.push(duration)

  return (
    <section
      className="ttl-turn"
      data-testid="ttl-turn"
      data-collapsed={expanded ? 'false' : 'true'}
      onClick={expanded ? undefined : onCardClick}
      data-active={active ? 'true' : undefined}
      data-error={hasError ? 'true' : undefined}
    >
      <div className="ttl-turnHead">
        <button
          type="button"
          className="ttl-turnToggle"
          aria-expanded={expanded}
          title={turnTagTitle}
          onClick={() => { onToggle(id) }}
        >
          <span className="ttl-turnTag" data-testid="ttl-turn-tag">{turnTag}</span>
          {clock.length > 0 ? <span className="ttl-turnTime">{clock}</span> : null}
          {duration.length > 0 ? <span className="ttl-turnDur">{duration}</span> : null}
          {/* v0.10.25: the cluster ledger sits on the duration side (left group),
              so the right edge only keeps the badges / 「N 步」 / chevron. */}
          {clusterMix.length > 0
            ? (
              <span className="ttl-mix" aria-hidden="true">
                {clusterMix.map((entry) => (
                  <i
                    key={entry.kind}
                    className={`ttl-mixItem ttl-ink-${entry.kind === 'context' || entry.kind === 'compaction' ? 'teal' : inkOf(entry.kind)}`}
                    data-cluster={entry.kind}
                    title={entry.kind === 'compaction'
                      ? compactionTitle(ui, entry.count, turn.compactionTokens, turn.compactionMs)
                      : `${entry.kind === 'context' ? ui.injectLabel : clusterLabel(entry.kind, lang)} ${entry.count}`}
                  >
                    {entry.kind === 'context'
                      ? contextIcon()
                      : entry.kind === 'compaction' ? compactionIcon() : <ToolIcon kind={entry.kind} />}
                    <MixCount count={entry.count} />
                  </i>
                ))}
              </span>
            )
            : null}
            {errorCount > 0
              ? (
                <span
                  className="ttl-badge ttl-badgeErr"
                  data-testid="ttl-error-dot"
                  title={(t(lang, 'error') as string)}
                >
                  {/* v0.10.16: same alert-triangle glyph as the failed rows.
                      v0.12.2: same 13px glyph + SVG counter as every mix item —
                      no red plate behind the triangle (summary alert chip too). */}
                  <ToolIcon kind="alert" />
                  <span className="ttl-badgeCount" data-testid="ttl-error-count"><MixCount count={errorCount} /></span>
                </span>
              )
              : null}
          <span className="ttl-turnHeadSpacer" />
          <span className="ttl-turnMeta">
            {parallelGroups.length > 0
              ? (
                <span
                  className="ttl-badge ttl-badgeParallel"
                  data-testid="ttl-turn-parallel"
                  title={parallelBadgeTitle}
                  aria-label={parallelBadgeTitle}
                >{`∥${parallelGroups.length}`}</span>
              )
              : null}
            <span
              className="ttl-stepsNum"
              data-testid="ttl-steps-count"
              title={ui.stepsLabel}
            >{ui.stepCount(turn.stepsCount)}</span>
            <span
              className="ttl-stepsNum ttl-callsNum"
              data-testid="ttl-calls-count"
              title={ui.callsLabel}
            >{ui.callCount(turn.callsCount)}</span>
            <span className={`ttl-chevron${expanded ? ' ttl-chevronOpen' : ''}`} aria-hidden="true">{chevronIcon()}</span>
          </span>
        </button>
        <button
          type="button"
          className="ttl-locateBtn"
          data-testid="ttl-locate"
          title={t(lang, 'locate') as string}
          aria-label={t(lang, 'locate') as string}
          onClick={() => { onJump({ seq: turn.anchorSeq, kind: 'input' }, turn) }}
        >{arrowIcon()}</button>
      </div>
      {preview.length > 0 && (!expanded || !inputRowShown)
        ? (
          <p
            className="ttl-turnPreview"
            data-testid="ttl-turn-preview"
            title={clipTitle(preview)}
          >{preview}</p>
        )
        : null}
      {expanded
        ? (() => {
            // Bound the expanded body so a turn with thousands of steps
            // doesn't mount thousands of rows. Show the most recent STEP_CAP
            // items plus a "show earlier" affordance; keys are seq-based, so
            // appended steps reconcile in place.
            const truncated = items.length > STEP_CAP && !showFull
            const shownItems = truncated ? items.slice(items.length - STEP_CAP) : items
            const hiddenCount = items.length - shownItems.length
            // Group AFTER filtering/slicing, so a chip keeps only the calls it
            // shows (a half-hidden batch renders as the visible run's own group).
            const shownEntries = groupParallelItems(shownItems)
            const showInput = inputRowShown
            const emptyBody = items.length === 0 && (filter !== 'all' || searchActive)
            return (
              <div className="ttl-turnBody">
                {showInput ? renderInputRow(inputItem) : null}
                {hiddenCount > 0
                  ? <button
                      type="button"
                      className="ttl-showEarlier"
                      data-testid="ttl-show-earlier"
                      onClick={() => { onShowEarlier(id) }}
                    >{(t(lang, 'showEarlierSteps') as (n: number) => string)(hiddenCount)}</button>
                  : null}
                {emptyBody
                  ? <div className="ttl-emptyInline" data-testid="ttl-empty-inline">{t(lang, 'emptyFiltered') as string}</div>
                  : shownEntries.map((entry) => (
                    entry.kind === 'group'
                      ? renderParallelGroup(entry.group)
                      : renderItem(entry.item, keyOfItem(entry.item))
                  ))}
                <div className="ttl-turnFoot" data-testid="ttl-turn-foot">{footParts.join(' · ')}</div>
              </div>
            )
          })()
        : null}
    </section>
  )
})

// ── The panel ───────────────────────────────────────────────────────────

/**
 * Turn-expansion state (v0.12.8 master toggle):
 *  - `null`  → the default: only the latest turn is open;
 *  - `'all'` → every turn is open, including turns that arrive later;
 *  - a set   → an explicit per-turn choice (any single click materializes it).
 */
type TurnExpansion = ReadonlySet<string> | 'all' | null

export function TrailTab(props: TrailTabProps): React.ReactElement | null {
  const lang: Lang = detectLang()
  const ui = uiStrings(lang)
  const sessionId = props.scope?.sessionId ?? ''
  const visible = props.visible === true
  const sessionsService = React.useMemo(() => sessionsOf(props.ctx), [props.ctx])
  const fetchEvents = React.useMemo(
    () => props.fetchEventsOverride !== undefined
      ? props.fetchEventsOverride
      : (sid: string, request: TrailPageRequest) => fetchTrailEvents(sid, request),
    [props.fetchEventsOverride],
  )

  const { turns, stats, status, error, refresh, hasOlder, loadingOlder, loadOlder } = useTrail(
    sessionId,
    visible,
    fetchEvents,
    sessionsService,
  )

  const [filter, setFilter] = React.useState<StepFilter>('all')
  const [query, setQuery] = React.useState('')
  const [expandedTurns, setExpandedTurns] = React.useState<TurnExpansion>(null)
  const [jumping, setJumping] = React.useState<number | null>(null)
  const [jumpPages, setJumpPages] = React.useState(0)
  const [jumpMessage, setJumpMessage] = React.useState<string | null>(null)
  const [activeTurnId, setActiveTurnId] = React.useState<string | null>(null)
  const [followLatest, setFollowLatest] = React.useState(true)
  const [followPaused, setFollowPaused] = React.useState(false)
  const [showFullTurn, setShowFullTurn] = React.useState<Set<string>>(new Set())
  /** Expanded step seqs (inline detail band). Each click toggles only its own row. */
  const [openSeqs, setOpenSeqs] = React.useState<ReadonlySet<number>>(() => new Set<number>())
  const listRef = React.useRef<HTMLDivElement | null>(null)
  /** Latest session id for async continuations (jump) to compare against. */
  const sessionIdRef = React.useRef(sessionId)
  sessionIdRef.current = sessionId
  /**
   * v0.10.28: when a toggle makes the list shorter than the current scroll
   * offset (collapsing a turn near the end), the browser clamps `scrollTop`
   * and the whole list visibly jumps. `pendingScroll` remembers the offset at
   * click time; `holdExtra` is the temporary bottom padding that keeps the
   * scroll valid (blank space below, released as soon as the user scrolls
   * back into the real content).
   */
  const pendingScrollRef = React.useRef<number | null>(null)
  const holdExtraRef = React.useRef(0)
  const basePadRef = React.useRef('')
  const searchRef = React.useRef<HTMLInputElement | null>(null)
  const jumpingRef = React.useRef(false)
  /** The row to focus again once the dialog closes (契约: 焦点回到触发行). */

  // ── Derived: filtered turns ────────────────────────────────────────────
  // `inject` is its own row filter, not a tool-family filter: it keeps the
  // context items visible instead of hiding them with the message rows.
  const isToolFilter = filter !== 'all' && filter !== 'failed' && filter !== 'inject' && filter !== 'compact'
  const searchActive = query.trim().length > 0

  const visibleTurns = React.useMemo(() => {
    // `failed` used to keep every turn (the chips only narrow the rows inside),
    // so it stays that way unless a search narrows the list.
    if (filter === 'all' && !searchActive) return turns
    if (filter === 'failed' && !searchActive) return turns
    if (filter === 'inject') {
      return turns.filter((turn) => turn.items.some((item) => item.kind === 'context'))
    }
    if (filter === 'compact') {
      return turns.filter((turn) => turn.items.some((item) => item.kind === 'compaction'))
    }
    return turns.filter((turn) => stepsOf(turn).some((step) => stepMatches(step, filter, query)))
  }, [turns, filter, query, searchActive])

  /**
   * Native displayed counts under the current filters (footer). Turns/steps
   * follow DSH sessionStats (step/end) while calls count only the tool/call
   * rows that match the active filter/search.
   */
  const shownCounts = React.useMemo(() => {
    if (filter === 'all' && !searchActive) {
      return { turns: turns.length, steps: stats.total, calls: stats.calls }
    }
    if (filter === 'inject' || filter === 'compact') return null
    let visibleTurnCount = 0
    let steps = 0
    let calls = 0
    for (const turn of visibleTurns) {
      visibleTurnCount += 1
      steps += turn.stepsCount
      for (const item of turn.items) {
        if (item.kind === 'tool' && isToolCallStep(item.step) && stepMatches(item.step, filter, query)) {
          calls += 1
        }
      }
    }
    return { turns: visibleTurnCount, steps, calls }
  }, [turns.length, visibleTurns, filter, query, searchActive, stats.total, stats.calls])

  /** Row count for the non-tool filters (injections / compactions). */
  const shownRowCount = React.useMemo(() => {
    if (filter !== 'inject' && filter !== 'compact') return 0
    const kind = filter === 'inject' ? 'context' : 'compaction'
    let count = 0
    for (const turn of visibleTurns) {
      for (const item of turn.items) if (item.kind === kind) count += 1
    }
    return count
  }, [visibleTurns, filter])

  /** Latest event seq seen in the trail — the footer's sync watermark. */
  const latestSeq = React.useMemo(() => {
    let max = 0
    for (const turn of turns) {
      for (const item of turn.items) {
        const seq = item.kind === 'tool' ? item.step.seq : item.seq
        if (seq > max) max = seq
      }
    }
    return max
  }, [turns])

  /**
   * v0.10.48: injected `user/message` rows are counted as their own category in
   * the summary mix. The step total stays tool-call based (the turn cards'
   * 「N 步」 and the footer keep that meaning), so the injection chip adds the
   * second dimension instead of inflating the tool counts.
   */
  const injectionCount = React.useMemo(() => {
    let count = 0
    for (const turn of turns) {
      for (const item of turn.items) if (item.kind === 'context') count += 1
    }
    return count
  }, [turns])

  /**
   * v0.12.2: the summary row counts WORK CLUSTERS — the exact glyph every row
   * draws — so it is the same `icon + N` ledger as a turn head, and every row
   * is accounted for: healthy clusters (from `stats.tools`) + injections (the
   * inbox glyph) + failures (the alert triangle). The old tool-family legend
   * hid whole clusters (subagent / present / web …) inside 「其他」.
   */
  const overview = React.useMemo(() => {
    type MixKind = ToolIconKind | 'context' | 'compaction' | 'alert'
    const counts = new Map<MixKind, number>()
    for (const tool of stats.tools) {
      const kind = toolIconKind(tool.name)
      counts.set(kind, (counts.get(kind) ?? 0) + tool.count)
    }
    if (injectionCount > 0) counts.set('context', injectionCount)
    // v0.12.18: compactions are rows in the trail, so the summary ledger counts
    // them beside clusters / injections (the global counter follows the EVENTS,
    // exactly like DSH's totals.compactions).
    if (stats.compactions > 0) counts.set('compaction', stats.compactions)
    const mix = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([kind, count]) => ({ kind, count }))
    // The distribution bar paints the same ledger; failures close it in red,
    // exactly like the alert badge closes a turn head's mix.
    const segments: Array<{ kind: MixKind; count: number }> = stats.failed > 0
      ? [...mix, { kind: 'alert', count: stats.failed }]
      : mix
    const total = segments.reduce((sum, entry) => sum + entry.count, 0)
    let durationMs: number | undefined
    for (const turn of turns) {
      if (turn.startedAt === undefined || turn.endedAt === undefined) continue
      const span = turn.endedAt - turn.startedAt
      if (span < 0) continue
      durationMs = (durationMs ?? 0) + span
    }
    return { mix, segments, total, durationMs }
  }, [stats, turns, injectionCount])

  // ── Follow-latest auto-scroll (rAF-coalesced; no forced reflow per burst) ─
  /** Drop the temporary bottom padding (never called while it would clamp). */
  const releaseScrollHold = React.useCallback((): void => {
    const el = listRef.current
    if (el === null) return
    if (holdExtraRef.current > 0) {
      el.style.paddingBottom = basePadRef.current
      holdExtraRef.current = 0
    }
  }, [])

  /** Remember where the list was scrolled before a toggle changes its height. */
  const captureScrollAnchor = React.useCallback((): void => {
    const el = listRef.current
    pendingScrollRef.current = el === null ? null : el.scrollTop
  }, [])

  // Layout effect (before paint): a toggle must not move the viewport. If the
  // resulting list is too short for the old offset, hold the scroll with a
  // temporary bottom pad instead of letting the browser clamp it.
  React.useLayoutEffect(() => {
    const desired = pendingScrollRef.current
    if (desired === null) return
    pendingScrollRef.current = null
    const el = listRef.current
    if (el === null) return
    const naturalMax = el.scrollHeight - el.clientHeight - holdExtraRef.current
    const need = desired - naturalMax
    if (need > 0.5) {
      if (basePadRef.current === '' && holdExtraRef.current === 0) {
        const computed = Number.parseFloat(window.getComputedStyle(el).paddingBottom)
        basePadRef.current = Number.isFinite(computed) && computed > 0 ? `${computed}px` : ''
      }
      holdExtraRef.current = need
      const base = Number.parseFloat(basePadRef.current)
      const basePx = Number.isFinite(base) ? base : 0
      el.style.paddingBottom = `${basePx + need}px`
      el.scrollTop = desired
    } else {
      releaseScrollHold()
    }
  })

  /**
   * v0.12.0 — "load earlier" anchoring. The list opens scrolled to the bottom
   * (and every live append keeps it there), so prepending a segment above the
   * viewport would shift the rows the user is reading down by exactly the
   * inserted height. The geometry is remembered before the request and
   * restored before paint once the prepend has rendered.
   */
  const olderAnchorRef = React.useRef<{ height: number; top: number } | null>(null)
  const requestOlder = React.useCallback((): void => {
    if (!hasOlder || loadingOlder) return
    const el = listRef.current
    const anchor = el === null ? null : { height: el.scrollHeight, top: el.scrollTop }
    if (!loadOlder()) return
    olderAnchorRef.current = anchor
  }, [hasOlder, loadingOlder, loadOlder])

  React.useLayoutEffect(() => {
    const anchor = olderAnchorRef.current
    if (anchor === null || loadingOlder) return
    olderAnchorRef.current = null
    const el = listRef.current
    if (el === null) return
    const grown = el.scrollHeight - anchor.height
    if (grown > 0) el.scrollTop = anchor.top + grown
  }, [turns, loadingOlder])

  const onScroll = React.useCallback((): void => {
    const el = listRef.current
    if (el === null) return
    if (holdExtraRef.current > 0) {
      const naturalMax = el.scrollHeight - el.clientHeight - holdExtraRef.current
      if (el.scrollTop <= naturalMax + 0.5) releaseScrollHold()
    }
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 32
    setFollowPaused(!nearBottom)
    // Reaching the top pulls one earlier segment, exactly like the session
    // window's loadOlder(). A window that fits the viewport has nothing to
    // scroll, so it must not cascade through the whole history on open (the
    // explicit button stays available).
    if (hasOlder && !loadingOlder && !nearBottom && el.scrollTop <= OLDER_LOAD_THRESHOLD_PX) {
      requestOlder()
    }
  }, [releaseScrollHold, hasOlder, loadingOlder, requestOlder])

  React.useEffect(() => {
    if (!followLatest || followPaused) return undefined
    const el = listRef.current
    if (el === null) return undefined
    releaseScrollHold()
    if (typeof window.requestAnimationFrame === 'function') {
      const raf = window.requestAnimationFrame(() => { el.scrollTop = el.scrollHeight })
      return () => window.cancelAnimationFrame(raf)
    }
    const timeout = window.setTimeout(() => { el.scrollTop = el.scrollHeight }, 0)
    return () => window.clearTimeout(timeout)
  }, [turns, followLatest, followPaused, releaseScrollHold])

  const scrollToBottom = React.useCallback((): void => {
    const el = listRef.current
    if (el === null) return
    el.scrollTop = el.scrollHeight
    setFollowPaused(false)
  }, [])

  // ── ⌘F / Ctrl+F focuses the search field ─
  React.useEffect(() => {
    if (!visible) return undefined
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'f') return
      const input = searchRef.current
      if (input === null) return
      event.preventDefault()
      input.focus()
      if (typeof input.select === 'function') input.select()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [visible])

  // ── Expansion helpers ──────────────────────────────────────────────────
  const latestIdRef = React.useRef('')
  /** Every known turn id — materializes `'all'` when one card folds (v0.12.8). */
  const turnIdsRef = React.useRef<string[]>([])
  React.useEffect(() => {
    turnIdsRef.current = turns.map(turnByIdentity)
    latestIdRef.current = turnIdsRef.current.length > 0
      ? turnIdsRef.current[turnIdsRef.current.length - 1]
      : ''
  }, [turns])

  // A search narrows the list: expand every matching turn once so the hits are
  // visible without a second click (the user can still collapse one after).
  React.useEffect(() => {
    if (!searchActive) return
    setExpandedTurns((current) => {
      // 「全部展开」 already covers every match; never downgrade it to a set.
      if (current === 'all') return current
      const next = current === null
        ? new Set<string>(latestIdRef.current.length > 0 ? [latestIdRef.current] : [])
        : new Set(current)
      let changed = current === null
      for (const turn of visibleTurns) {
        const id = turnByIdentity(turn)
        if (!next.has(id)) {
          next.add(id)
          changed = true
        }
      }
      return changed ? next : current
    })
  }, [searchActive, visibleTurns])

  React.useEffect(() => {
    releaseScrollHold()
  }, [filter, query, releaseScrollHold])

  // Leaving search returns to the default expansion (latest turn only), so a
  // transient search does not leave every matched turn open afterwards.
  const prevSearchRef = React.useRef(false)
  React.useEffect(() => {
    if (prevSearchRef.current && !searchActive) {
      // Keep an explicit 「全部展开」 across the search round-trip; a transient
      // search only materialized its own set, which returns to the default.
      setExpandedTurns((current) => (current === 'all' ? current : null))
    }
    prevSearchRef.current = searchActive
  }, [searchActive])

  const isTurnExpanded = React.useCallback((id: string, index: number): boolean => {
    if (expandedTurns === 'all') return true
    if (expandedTurns === null) return index === turns.length - 1
    return expandedTurns.has(id)
  }, [expandedTurns, turns.length])

  const toggleTurn = React.useCallback((id: string): void => {
    captureScrollAnchor()
    setExpandedTurns((current) => {
      if (current === 'all') {
        // Leave the master mode with every OTHER turn still open (v0.12.8).
        const next = new Set<string>(turnIdsRef.current)
        next.delete(id)
        return next
      }
      if (current === null) {
        // Default state = only the latest turn expanded. Materialize THAT
        // single set, then toggle just the clicked turn — never "expand
        // every other turn" (that inverted the default on first click).
        const latestId = latestIdRef.current
        const next = new Set<string>()
        if (latestId.length > 0) next.add(latestId)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      }
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  /**
   * v0.12.8 — the summary row's master toggle. 「全部展开」 uses the `'all'`
   * sentinel so turns that arrive later stay open too (the old default only
   * opened the latest one); 「全部收起」 folds everything with an empty set.
   */
  const setAllTurnsExpanded = React.useCallback((expand: boolean): void => {
    captureScrollAnchor()
    setExpandedTurns(expand ? 'all' : new Set<string>())
  }, [])

  /**
   * The toggle reads the RENDERED cards: under a filter or a search the visible
   * subset decides whether 「全部收起」 is the offered action.
   */
  const allExpanded = React.useMemo(() => {
    if (expandedTurns === 'all') return true
    if (visibleTurns.length === 0) return false
    return visibleTurns.every((turn, index) => isTurnExpanded(turnByIdentity(turn), index))
  }, [expandedTurns, visibleTurns, isTurnExpanded])

  const toggleShowFull = React.useCallback((id: string): void => {
    captureScrollAnchor()
    setShowFullTurn((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  // ── Inline step detail (v0.4.0, 契约 §6) ───────────────────────────────

  /**
   * Row click: toggle exactly this step. Opening another step never closes a
   * band the user already opened — collapse is always an explicit action on
   * that same row (click again / ✕ / ArrowLeft).
   */
  const toggleStep = React.useCallback((step: TrailStep): void => {
    captureScrollAnchor()
    setOpenSeqs((current) => {
      const next = new Set(current)
      if (next.has(step.seq)) next.delete(step.seq)
      else next.add(step.seq)
      return next
    })
  }, [])

  /** ArrowRight: open (never close) this step, keeping every other band open. */
  const openStep = React.useCallback((step: TrailStep): void => {
    captureScrollAnchor()
    setOpenSeqs((current) => {
      if (current.has(step.seq)) return current
      const next = new Set(current)
      next.add(step.seq)
      return next
    })
  }, [])

  /** ArrowLeft: collapse this step. */
  const closeStep = React.useCallback((step: TrailStep): void => {
    captureScrollAnchor()
    setOpenSeqs((current) => {
      if (!current.has(step.seq)) return current
      const next = new Set(current)
      next.delete(step.seq)
      return next
    })
  }, [])

  // ── On-demand full detail (v0.5.0, 契约 §10.5.2) ───────────────────────
  // `fetcherRef` (not a dependency) keeps `loadDetail` stable for the whole
  // session: a re-render must never re-trigger every open step's request.
  const fetcherRef = React.useRef<FetchToolDetail>(props.fetchToolDetailOverride ?? fetchToolDetail)
  fetcherRef.current = props.fetchToolDetailOverride ?? fetchToolDetail
  const detailInflight = React.useRef(new Map<string, Promise<ToolDetailResult>>())
  /** Load a step's full detail, joining an identical in-flight request. */
  const loadDetail = React.useCallback((seq: number): Promise<ToolDetailResult> => {
    // Seq numbers are per session: keying the in-flight map by seq alone
    // could hand the NEW session's step the PREVIOUS session's pending bytes.
    const key = `${sessionId}:${seq}`
    const pending = detailInflight.current.get(key)
    if (pending !== undefined) return pending
    const request = (async (): Promise<ToolDetailResult> => {
      try {
        return await fetcherRef.current(sessionId, [seq])
      } catch {
        // fetchToolDetail never rejects; a foreign override might.
        return { ok: false, reason: 'network' }
      } finally {
        detailInflight.current.delete(key)
      }
    })()
    detailInflight.current.set(key, request)
    return request
  }, [sessionId])

  // A different session starts from a clean slate; hiding the tab does too
  // (contract §6) so a re-shown panel never resurrects a stale open band.
  React.useEffect(() => {
    setOpenSeqs(new Set<number>())
    setQuery('')
    setExpandedTurns(null)
    // Filter / search / expansion choices and transient jump state belong to
    // the session that produced them. Keeping them would hide rows of the
    // new session or resurrect another session's expanded detail bands.
    setFilter('all')
    setShowFullTurn(new Set<string>())
    setActiveTurnId(null)
    setJumpMessage(null)
    setJumping(null)
    setJumpPages(0)
    setFollowPaused(false)
    jumpingRef.current = false
    olderAnchorRef.current = null
    pendingScrollRef.current = null
  }, [sessionId])
  React.useEffect(() => {
    if (visible) return
    setOpenSeqs(new Set<number>())
  }, [visible])

  // ── Locate (jump) ──────────────────────────────────────────────────────
  const sessionForJump = React.useMemo<SessionFace | null>(() => {
    if (sessionsService === undefined) return null
    const binding = sessionsService.binding(sessionId)
    const session = binding !== undefined && binding.session !== undefined ? binding.session : undefined
    if (session === undefined) return null
    const face = session as unknown as { loadOlder?: unknown; getSnapshot?: unknown }
    if (typeof face.loadOlder !== 'function' || typeof face.getSnapshot !== 'function') return null
    return session as unknown as SessionFace
  }, [sessionsService, sessionId])

  const conversationForJump = React.useMemo<ConversationTargetsLike | undefined>(
    () => conversationOf(props.ctx, sessionId),
    [props.ctx, sessionId],
  )

  const doJump = React.useCallback(async (target: JumpTarget, turn: TrailTurn): Promise<void> => {
    if (jumpingRef.current) return // ignore re-entry while a jump is in flight
    const jumpSessionId = sessionId
    setActiveTurnId(turnByIdentity(turn))
    if (sessionForJump === null) {
      setJumpMessage(t(lang, 'jumpFailed') as string)
      return
    }
    jumpingRef.current = true
    setJumping(target.seq)
    setJumpPages(0)
    setJumpMessage(null)
    const outcome = await jumpToItem(sessionForJump, target, {
      document: window.document,
      onProgress: (pages) => setJumpPages(pages),
      ...(conversationForJump !== undefined ? { conversation: conversationForJump } : {}),
    })
    // The session may have changed while the jump was paging: its result is
    // about the old session and must not touch the new panel's state.
    if (sessionIdRef.current !== jumpSessionId) return
    jumpingRef.current = false
    setJumping(null)
    if (outcome.ok) {
      setJumpMessage(t(lang, outcome.mode === 'trajectory' ? 'jumpTrajectory' : 'jumpDone') as string)
    } else {
      setJumpMessage(t(lang, 'jumpFailed') as string)
    }
  }, [sessionForJump, conversationForJump, lang, sessionId])

  // The jump result is a transient hint on the status bar, not a new state.
  React.useEffect(() => {
    if (jumpMessage === null) return undefined
    const timer = window.setTimeout(() => { setJumpMessage(null) }, 3200)
    return () => window.clearTimeout(timer)
  }, [jumpMessage])

  // A step hidden by the active filter/search must not keep its detail band
  // "open" underneath (contract §6): drop every open seq it no longer shows.
  React.useEffect(() => {
    if (filter === 'all' && !searchActive) return
    setOpenSeqs((current) => {
      if (current.size === 0) return current
      const allowed = new Set<number>()
      for (const turn of turns) {
        for (const step of stepsOf(turn)) {
          if (stepMatches(step, filter, query)) allowed.add(step.seq)
        }
      }
      let changed = false
      const next = new Set<number>()
      for (const seq of current) {
        if (allowed.has(seq)) next.add(seq)
        else changed = true
      }
      return changed ? next : current
    })
  }, [filter, searchActive, query, turns])

  const clearFilters = React.useCallback((): void => {
    setFilter('all')
    setQuery('')
  }, [])

  /**
   * Width of the name column, sized to the longest visible label so names like
   * `open-computer-use` render in full instead of `open-...`. Tool rows use the
   * wire tool name (MCP rows their tool; the server is a desc prefix), and
   * v0.10.50 also measures the injection titles — with only `bash` in a
   * session the column used to shrink
   * to 52px and render `time-context` as `time-co…`. Capped so the description
   * keeps enough room.
   */
  const stepNameWidth = React.useMemo(() => {
    let max = 0
    for (const turn of turns) {
      for (const item of turn.items) {
        if (item.kind === 'context') {
          if (item.label.length > max) max = item.label.length
          continue
        }
        if (item.kind !== 'tool') continue
        const mcp = splitMcpName(item.step.name)
        // A4: the name slot now holds the TOOL; the server is a desc prefix.
        const label = mcp !== null ? mcp.tool : item.step.name
        if (label.length > max) max = label.length
      }
    }
    // 132 → 150: long MCP tool names (browser_take_screenshot) need the room;
    // the server prefix still keeps ~60px of the description column.
    return Math.min(150, Math.max(52, Math.round(max * 6.5) + 8))
  }, [turns])

  if (!visible) return null

  // ── Render pieces ──────────────────────────────────────────────────────
  const chipButton = (
    value: StepFilter,
    label: React.ReactNode,
    count: number,
  ): React.ReactElement => (
    <button
      type="button"
      key={value}
      className={`ttl-chip${filter === value ? ' ttl-chipSelected' : ''}`}
      aria-pressed={filter === value}
      data-testid={`ttl-chip-${value}`}
      onClick={() => { setFilter((current) => (current === value ? 'all' : value)) }}
    >
      <span className="ttl-chipLabel">{label}</span>
      {count > 0 ? <span className="ttl-chipCount">{String(count)}</span> : null}
    </button>
  )

  // `idle` only belongs to a panel without a session; a real session whose
  // first read has not settled yet is loading, never the true-empty state.
  const awaitingFirstRead = status === 'loading' || (status === 'idle' && sessionId.length > 0)

  const header = (
    <header className="ttl-header">
      <span className="ttl-brandIcon" aria-hidden="true">{brandIcon()}</span>
      <h2 className="ttl-title">{t(lang, 'tabTitle') as string}</h2>
      <span className="ttl-count" data-testid="ttl-count" aria-busy={awaitingFirstRead || undefined}>
        {turns.length === 0 && awaitingFirstRead
          ? ui.loadingCount
          : hasOlder
            ? ui.partialCount(turns.length, stats.total, stats.calls)
            : `${(t(lang, 'turnsCount') as (n: number) => string)(turns.length)} ${ui.stepCount(stats.total)} ${ui.callCount(stats.calls)}`}
      </span>
      <span className="ttl-headerSpacer" />
      <button
        type="button"
        className="ttl-follow"
        aria-pressed={followLatest}
        data-testid="ttl-follow-toggle"
        data-paused={followPaused ? 'true' : undefined}
        title={t(lang, followLatest ? 'followLatest' : 'followPaused') as string}
        onClick={() => { setFollowLatest((current) => !current) }}
      >
        <span className="ttl-followDot" aria-hidden="true" />
        {t(lang, followLatest ? 'followLatest' : 'followPaused') as string}
      </button>
      {turns.length > 0
        ? (
          <div className="ttl-search" title={`${ui.searchPlaceholder} (⌘F)`}>
            <span className="ttl-searchIcon" aria-hidden="true">{searchIcon()}</span>
            <input
              ref={searchRef}
              type="search"
              className="ttl-searchInput"
              data-testid="ttl-search"
              value={query}
              placeholder={ui.searchPlaceholderShort}
              aria-label={ui.searchPlaceholder}
              onChange={(event) => { setQuery(event.target.value) }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  setQuery('')
                }
              }}
            />
            {query.length > 0
              ? <button
                  type="button"
                  className="ttl-searchClear"
                  data-testid="ttl-search-clear"
                  aria-label={ui.clearSearch}
                  title={ui.clearSearch}
                  onClick={() => { setQuery('') }}
                >×</button>
              : null}
          </div>
        )
        : null}
    </header>
  )

  /**
   * v0.10.37: the overview bar and the filter chips used to repeat the same
   * counts on two rows. The summary now owns ONE clickable row.
   *
   * v0.12.2: that row is the same `glyph + count` mix a turn head draws — same
   * 13px glyph, same SVG counter, same cluster ink — so the header and the
   * turns read with one vocabulary. It also closes the old gap: the coarse
   * tool-family legend bucketed whole clusters (subagent / present / web …)
   * into 「其他」, while a per-cluster row accounts for every step 1:1.
   * `全部` stays a text chip because it is the total, not a cluster.
   */
  const mixChip = (kind: ToolIconKind | 'context' | 'compaction' | 'alert', count: number): React.ReactElement => {
    const value = kind === 'alert'
      ? 'failed'
      : kind === 'context'
        ? 'inject'
        : kind === 'compaction' ? 'compact' : `${CLUSTER_FILTER_PREFIX}${kind}`
    const selected = filter === value
    const label = kind === 'context'
      ? ui.injectLabel
      : kind === 'compaction' ? ui.compactionStat(count) : clusterLabel(kind, lang)
    // The compaction chip's tooltip carries the two numbers that do not fit on
    // the row: shadowed tokens and the start→summary wall time.
    const title = kind === 'compaction'
      ? compactionTitle(ui, count, stats.compactionTokens, stats.compactionMs)
      : `${label} ${count}`
    return (
      <button
        key={kind}
        type="button"
        className={`ttl-chip ttl-mixChip${selected ? ' ttl-chipSelected' : ''}`}
        aria-pressed={selected}
        aria-label={title}
        title={title}
        data-testid={`ttl-chip-${clusterSlug(kind)}`}
        data-summary-kind={kind}
        onClick={() => { setFilter((current) => (current === value ? 'all' : value)) }}
      >
        {/* Ink lives on the inner run: a chip hover must not wash the glyphs. */}
        <span className={`ttl-mixItem ttl-ink-${kind === 'context' || kind === 'compaction' ? 'teal' : inkOf(kind)}`} aria-hidden="true">
          {kind === 'context'
            ? contextIcon()
            : kind === 'compaction' ? compactionIcon() : <ToolIcon kind={kind} />}
          <MixCount count={count} />
        </span>
      </button>
    )
  }

  const summaryBar = turns.length > 0
    ? (
      <div className="ttl-summary">
        <div className="ttl-summaryTop">
          <span className="ttl-summaryStat">
            {hasOlder
              ? ui.partialCount(turns.length, stats.total, stats.calls)
              : `${(t(lang, 'turnsCount') as (n: number) => string)(turns.length)} ${ui.stepCount(stats.total)} ${ui.callCount(stats.calls)}`}
          </span>
          {/* v0.12.8: one-click 「全部展开 / 全部收起」 for the whole trail. */}
          <button
            type="button"
            className="ttl-summaryToggle"
            data-testid="ttl-expand-toggle"
            data-mode={allExpanded ? 'collapse' : 'expand'}
            aria-pressed={allExpanded}
            aria-label={allExpanded ? ui.collapseAll : ui.expandAll}
            title={allExpanded ? ui.collapseAll : ui.expandAll}
            onClick={() => { setAllTurnsExpanded(!allExpanded) }}
          >
            <span className="ttl-summaryToggleIcon" aria-hidden="true">
              {allExpanded ? collapseAllIcon() : expandAllIcon()}
            </span>
            <span className="ttl-summaryToggleLabel">{allExpanded ? ui.collapseAll : ui.expandAll}</span>
          </button>
          <span className="ttl-summarySpacer" />
          {stats.compactions > 0 && stats.compactionTokens > 0
            ? (
              <span
                className="ttl-summarySaved"
                data-testid="ttl-summary-saved"
                title={compactionTitle(ui, stats.compactions, stats.compactionTokens, stats.compactionMs)}
              >{`−${formatTokenCount(stats.compactionTokens)} tokens`}</span>
            )
            : null}
          {overview.durationMs !== undefined
            ? <span className="ttl-summaryDur" title={ui.totalDuration}>{formatDuration(overview.durationMs)}</span>
            : null}
        </div>
        {overview.segments.length > 0
          ? (
            <div className="ttl-dist" role="img" aria-label={ui.toolDist}>
              {overview.segments.map((entry) => (
                <i
                  key={entry.kind}
                  className={`ttl-distSeg ttl-ink-${entry.kind === 'context' || entry.kind === 'compaction' ? 'teal' : inkOf(entry.kind)}`}
                  style={{ width: `${(entry.count / overview.total) * 100}%` }}
                />
              ))}
            </div>
          )
          : null}
        <div className="ttl-summaryFilters" role="group" data-testid="ttl-chips">
          {chipButton('all', t(lang, 'filterAll') as string, stats.calls)}
          {overview.mix.map((entry) => mixChip(entry.kind, entry.count))}
          {stats.failed > 0 ? mixChip('alert', stats.failed) : null}
        </div>
      </div>
    )
    : null

  let body: React.ReactElement
  if (turns.length === 0 && awaitingFirstRead) {
    body = (
      <div className="ttl-skeleton" data-testid="ttl-status" role="status" aria-live="polite">
        {[0, 1, 2].map((index) => (
          <div className="ttl-skeletonRow" key={index}>
            <span className="ttl-skeletonDot" aria-hidden="true" />
            <span
              className="ttl-skeletonBar"
              style={{ width: index === 0 ? '56%' : index === 1 ? '72%' : '63%' }}
              aria-hidden="true"
            />
            <span className="ttl-skeletonBud" aria-hidden="true" />
          </div>
        ))}
        <div className="ttl-skeletonFoot">
          <span className="ttl-spin">{spinnerIcon()}</span>
          {ui.reading}
          <button
            type="button"
            className="ttl-chip ttl-skeletonRetry"
            data-testid="ttl-retry-loading"
            onClick={refresh}
          >{ui.refresh}</button>
        </div>
      </div>
    )
  } else if (turns.length === 0 && status === 'error') {
    const message = error ?? (t(lang, 'loadFailed') as string)
    body = (
      <div className="ttl-errorCard" data-testid="ttl-error" role="alert">
        <div className="ttl-errorHead">
          <span className="ttl-errorIcon" aria-hidden="true">{warningIcon()}</span>
          <span className="ttl-errorTitle">{ui.errorTitle}</span>
        </div>
        <p className="ttl-errorCode">{message}</p>
        <div className="ttl-errorActions">
          <button type="button" className="ttl-chip ttl-errorRetry" data-testid="ttl-retry" onClick={refresh}>
            {t(lang, 'retry') as string}
          </button>
          <button
            type="button"
            className="ttl-chip"
            data-testid="ttl-error-copy"
            onClick={() => { copyToClipboard(message) }}
          >{ui.copyError}</button>
        </div>
        <p className="ttl-errorNote">{ui.errorNote}</p>
      </div>
    )
  } else if (turns.length === 0) {
    body = (
      <div className="ttl-empty" data-testid="ttl-empty" role="status">
        <span className="ttl-emptyIcon" aria-hidden="true">{brandIcon(26)}</span>
        <p className="ttl-emptyTitle">{ui.emptyTitle}</p>
        <p className="ttl-emptyDesc">{ui.emptyDesc}</p>
        <button type="button" className="ttl-chip ttl-emptyAction" data-testid="ttl-refresh" onClick={refresh}>
          {ui.refresh}
        </button>
      </div>
    )
  } else if (visibleTurns.length === 0) {
    body = (
      <div className="ttl-emptyFiltered ttl-empty-filtered" data-testid="ttl-empty-filtered" role="status">
        <p className="ttl-emptyFilteredText">{t(lang, 'emptyFiltered') as string}</p>
        <button type="button" className="ttl-chip" data-testid="ttl-clear-filter" onClick={clearFilters}>
          {t(lang, 'clearFilter') as string}
        </button>
        {hasOlder && searchActive
          ? <p className="ttl-emptyFilteredNote">{ui.searchLoadedOnly(turns.length)}</p>
          : null}
      </div>
    )
  } else {
    body = (
      <div className="ttl-list" ref={listRef} onScroll={onScroll} data-testid="ttl-list">
        {hasOlder || loadingOlder
          ? (
            <div className="ttl-older" data-testid="ttl-older">
              <button
                type="button"
                className="ttl-olderBtn"
                data-testid="ttl-load-older"
                disabled={loadingOlder}
                aria-label={loadingOlder ? ui.loadingEarlier : ui.loadEarlier}
                onClick={requestOlder}
              >
                {loadingOlder
                  ? <span className="ttl-spin" aria-hidden="true">{spinnerIcon()}</span>
                  : <span className="ttl-olderIcon" aria-hidden="true">{olderIcon()}</span>}
                <span>{loadingOlder ? ui.loadingEarlier : ui.loadEarlier}</span>
              </button>
            </div>
          )
          : null}
        {visibleTurns.map((turn, index) => (
          <TurnRow
            key={`${sessionId}:${turnByIdentity(turn)}`}
            turn={turn}
            index={index}
            expanded={isTurnExpanded(turnByIdentity(turn), index)}
            active={activeTurnId === turnByIdentity(turn) || (activeTurnId === null && index === visibleTurns.length - 1)}
            showFull={showFullTurn.has(turnByIdentity(turn))}
            filter={filter}
            query={query}
            isToolFilter={isToolFilter}
            lang={lang}
            sessionId={sessionId}
            openSeqs={openSeqs}
            onToggle={toggleTurn}
            onShowEarlier={toggleShowFull}
            onJump={doJump}
            onToggleStep={toggleStep}
            onStepOpen={openStep}
            onStepClose={closeStep}
            onLoadDetail={loadDetail}
          />
        ))}
        <div className="ttl-listFoot" data-testid="ttl-list-foot">
          {filter === 'all' && !searchActive
            ? (hasOlder
                ? ui.shownRecent(turns.length, stats.total, stats.calls)
                : ui.shownAll(turns.length, stats.total, stats.calls))
            : shownCounts === null
              ? ui.shownFilteredRows(visibleTurns.length, shownRowCount)
              : ui.shownFiltered(shownCounts.turns, shownCounts.steps, shownCounts.calls)}
        </div>
      </div>
    )
  }

  const showStatusBar = turns.length > 0 || jumping !== null
  const syncText = status === 'loading'
    ? ui.syncing
    : error !== null ? ui.syncFailed : ui.synced


  const statusBar = showStatusBar
    ? (
      <div className="ttl-statusbar" data-testid="ttl-statusbar">
        <span className="ttl-statusDot" aria-hidden="true" />
        <span className="ttl-statusText">{syncText}</span>
        {jumping !== null
          ? (
            <span className="ttl-statusMsg">
              <span className="ttl-spin">{spinnerIcon()}</span>
              {(t(lang, 'jumpProgress') as (n: number) => string)(jumpPages)}
            </span>
          )
          : jumpMessage !== null ? <span className="ttl-statusMsg">{jumpMessage}</span> : null}
        <span className="ttl-statusSpacer" />
        {followPaused && turns.length > 0
          ? (
            <button
              type="button"
              className="ttl-toBottom ttl-toBottomInline"
              data-testid="ttl-to-bottom"
              onClick={scrollToBottom}
            >{t(lang, 'newUpdates') as string}</button>
          )
          : null}
        {latestSeq > 0
          ? <span className="ttl-statusSeq" data-testid="ttl-status-seq">{`seq #${latestSeq}`}</span>
          : null}
      </div>
    )
    : null

  return (
    <div
      className="ttl-root"
      role="complementary"
      aria-label={t(lang, 'tabTitle') as string}
      data-testid="ttl-root"
      style={{ ['--ttl-step-name-w' as string]: `${stepNameWidth}px` }}
    >
      {header}
      {summaryBar}
      {body}
      {statusBar}
      {jumping !== null
        ? <div className="ttl-jumpBanner" data-testid="ttl-jump-banner" role="status">
            <span className="ttl-spin">{spinnerIcon()}</span>
            {(t(lang, 'jumpProgress') as (n: number) => string)(jumpPages)}
          </div>
        : null}
    </div>
  )
}

/**
 * v0.10.34: the cluster counters are SVG text, not HTML text.
 *
 * The chips pair a 13px SVG glyph with a 9.5px counter. With a plain text
 * line box the counter drifts ~1px above the glyph under fractional zoom/DPR
 * (0.9 / 1.1 etc.), even with `line-height: 13px`. Keeping the digits inside
 * an SVG of the same 13px height makes both scale by exactly the same factor,
 * so the optical centre matches at every zoom level. `textLength` keeps 1–2
 * digits inside their box regardless of the live code font.
 */
const MixCount = React.memo(function MixCount({ count }: { count: number }): React.ReactElement {
  const digits = String(count)
  const width = digits.length * 5.7 + 0.2
  return (
    <span className="ttl-mixCount">
      <svg width={width} height={13} viewBox={`0 0 ${width} 13`} aria-hidden="true" focusable="false">
        <text
          x="0"
          y="10"
          textLength={digits.length * 5.7 - 0.6}
          lengthAdjust="spacingAndGlyphs"
          fill="currentColor"
        >{digits}</text>
      </svg>
    </span>
  )
})

// ── Inline glyphs (hand-drawn, currentColor) ────────────────────────────

function chevronIcon(): React.ReactElement {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** Double chevron ↓ = 「全部展开」 (v0.12.8). */
function expandAllIcon(): React.ReactElement {
  return (
    <svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true">
      <path d="M4.5 3.5L8 7l3.5-3.5M4.5 8.5L8 12l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** Double chevron ↑ = 「全部收起」 (v0.12.8). */
function collapseAllIcon(): React.ReactElement {
  return (
    <svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true">
      <path d="M4.5 12.5L8 9l3.5 3.5M4.5 7.5L8 4l3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** Arrow-up glyph for the "load earlier history" control (v0.12.0). */
function olderIcon(): React.ReactElement {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path d="M8 13V3M3.5 7.5L8 3l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function spinnerIcon(): React.ReactElement {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5v3h-3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

/** Locate affordance (↗ = jump back into the conversation). */
function arrowIcon(): React.ReactElement {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path d="M5 11l6-6M6 5h5v5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** Brand mark: the Lucide `route` glyph (same family as the tab icon). */
function brandIcon(size = 15): React.ReactElement {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="6" cy="19" r="3" />
      <path d="M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15" />
      <circle cx="18" cy="5" r="3" />
    </svg>
  )
}

function searchIcon(): React.ReactElement {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M10.5 10.5L14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

function warningIcon(): React.ReactElement {
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
      <path
        d="M8 2.5l6 10.5H2z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path d="M8 6v4M8 11.6v.1" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  )
}
