/** App state + all gateway plumbing for the renderer. A tiny external store (no deps) read with
 *  `useStore(selector)`. Threads are keyed `${botId}:${rootSessionId}`. */
import { useRef, useSyncExternalStore } from 'react'

import type { ReloadMcpResult } from '../../../vendor/hermes-shared/gateway-contract.generated'
import type { BotSettingsTab, AppConfig, BotConfig, BotStatus, GatewayEventEnvelope, KanbanBoardInfo, ServerRequestEnvelope, Workstream } from '../../shared/types'
import { hermes } from './bridge'
import { clearSettled, connection, connectionEvent, finishConnection, restoreConnection } from './connections'
import { pruneHistory, readHistory, saveHistory } from './historyCache'
import { applyFastAfterCreate, applyInfo, createParamsFor, fencedMutate, knownGeneration, loadModelOptions, loadSessionModel, type ModelPick, noteFence } from './models'
import { CLIENT_COMMANDS, forgetCatalog, loadCatalog, parseSlash } from './slash'
import { backgroundDone, type BackgroundDone, isSilentReply, kanbanUpdates, type KanbanUpdate, cronOutput, cronReport, handoff, splitReply, withReply, type ReplyQuote, humanJobName, typedAsk, unwrapSteer, userDisplay } from './transcript'


// ─── types ──────────────────────────────────────────────────────────────────────────────────────

export interface Bot {
  id: string
  name: string
  color: string
  description?: string
  avatar?: string
  model?: string
  /** The profile's forever Bot Chat. */
  canonical?: { id: string; resumeId: string; lastActive: number; preview?: string }
}

export interface SessionRow {
  key: string
  botId: string
  id: string
  resumeId: string
  title: string
  source: string
  preview: string
  lastReply: string
  lastActive: number
  messageCount: number
  running: boolean
  pinned: boolean
  draft?: boolean
  pinError?: string
}

/** Something waiting in the composer to go out with the next message. */
export interface Draft {
  id: string
  kind: 'image' | 'file'
  name: string
  mime: string
  size: number
  dataUrl: string
}

export interface ToolInfo {
  toolId?: string
  name: string
  label: string
  emoji?: string
  preview?: string
  /** The call's arguments (Hermes sends them with tool.start and on stored rows), for the expanded row. */
  args?: Record<string, unknown>
  /** The gateway's short argument preview. */
  context?: string
  /** What the tool returned: live on tool.complete; stored rows keep it only for file edits (the diff). */
  result?: unknown
  done: boolean
  duration?: number
}

export type Item =
  | {
      kind: 'user'
      id: string
      text: string
      ts?: number
      /** Data URLs of images sent from this window (instant preview). */
      images?: string[]
      /** Gateway-side paths of images in stored history (loaded lazily). */
      imagePaths?: string[]
      files?: string[]
      /** The message this one quote-replies to. */
      reply?: ReplyQuote
    }
  | { kind: 'assistant'; id: string; text: string; ts?: number; streaming?: boolean; report?: string }
  | { kind: 'tool'; id: string; tool: ToolInfo; ts?: number }
  | { kind: 'note'; id: string; text: string; tone?: 'error' | 'info'; ts?: number }
  /** A slash command run from this window and what it printed (not part of the stored transcript). */
  | { kind: 'command'; id: string; command: string; output?: string; pending?: boolean; failed?: boolean; unavailable?: boolean; ts?: number }
  /** A coordinator's task or follow-up in a workstream (Conduit plugin), not the user's own words. */
  | { kind: 'cron'; id: string; job: string; text: string; failed?: boolean; ts?: number }
  /** A subagent or background process finished (Hermes hands its report to the bot). */
  | ({ kind: 'background'; id: string; ts?: number } & BackgroundDone)
  /** Hermes reporting Kanban task status changes (done, blocked, crashed…). */
  | { kind: 'kanban'; id: string; updates: KanbanUpdate[]; ts?: number }
  | { kind: 'handoff'; id: string; from: string; type: 'brief' | 'follow-up'; text: string; quote?: string; ts?: number }

export interface Thread {
  key: string
  botId: string
  rootId?: string
  liveId?: string
  title: string
  isBotChat: boolean
  /** Only New Chat drafts carry this through session creation, never synced chats or workstreams. */
  awaitingFirstSend?: boolean
  /** History is pending, even when a cached transcript is already visible. */
  loading: boolean
  items: Item[]
  older?: OlderHistory
  mcpReload?: McpReload
  running: boolean
  thinking: boolean
  status?: string
  error?: string
  /** The running turn was submitted from this window (vs. a cron report or another device). */
  localTurn?: boolean
  /** The session's model pick (from session.info), or the pending pick for a chat not created yet. */
  model?: ModelPick
}

export interface Prompt {
  key: string
  botId: string
  sessionId: string
  kind: 'approval' | 'clarify' | 'value' | 'setup'
  method?: string
  risk?: string
  fields?: Record<string, any>
  error?: string
  busy?: boolean
  legacy?: boolean
  /** Canonical gateways: event-borne prompts answered over RPC. */
  promptId?: string
  generation?: number
  /** Legacy path: a server→client JSON-RPC request answered over the same socket. */
  requestId?: string
  command?: string
  description?: string
  question?: string
  questions?: { qid: string; question: string; choices?: string[] | null; multi_select?: boolean }[]
  choices?: string[]
}

export type View =
  | { kind: 'bot'; botId: string }
  | { kind: 'session'; key: string }
  | { kind: 'new'; botId: string; key: string }
  /** The Kanban board of this bot's host. */
  | { kind: 'kanban'; botId: string }

interface State {
  /** The message the composer is replying to, for the chat it was picked in. */
  replyDraft: (ReplyQuote & { key: string }) | null
  config: AppConfig | null
  statuses: Record<string, BotStatus>
  bots: Record<string, Bot>
  sessions: Record<string, SessionRow[]>
  threads: Record<string, Thread>
  live: Record<string, string>
  prompts: Prompt[]
  view: View | null
  replies: Record<string, { preview?: number; unread: boolean }>
  showRoutine: boolean
  /** Local order of pinned rows (row keys); the pin itself lives on the session in Hermes. */
  pinOrder: string[]
  /** The bots/setup screen is open over the app. */
  setupOpen: boolean
  search: string
  windowFocused: boolean
  /** Each bot's workstreams (Conduit plugin), when loaded. */
  workstreams: Record<string, Workstream[]>
  /** Pending (true) or a retryable error, keyed by bot and W ref. */
  resolutions: Record<string, true | string | undefined>
  /** The workstreams panel on the right is open. */
  showWorkstreams: boolean
  /** Kanban boards per host (see `hostKey`), when loaded. */
  kanbanBoards: Record<string, KanbanBoardInfo[]>
  /** A task to open when the board next shows (from a Kanban update in a chat). */
  kanbanFocus: { board: string; taskId: string } | null
  /** Every Hermes profile's display name, per host: names Kanban assignees that aren't our bots. */
  profileTitles: Record<string, Record<string, string>>
}



// ─── store core ─────────────────────────────────────────────────────────────────────────────────

const REPLIES_KEY = 'hermes-chan.replies.v1'
const PIN_ORDER_KEY = 'hermes-chan.pinOrder.v1'
const PREFS_KEY = 'hermes-chan.prefs.v1'

const readJson = <T>(k: string, fallback: T): T => {
  try {
    const raw = localStorage.getItem(k)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}

// Scope each snapshot to the configured connection as well as the bot id.
// Never restore transcripts, live subscriptions, activity spinners or mutation errors.
const SIDEBAR_PREFIX = 'hermes-chan.sidebar.v1:'
type ConfigBot = AppConfig['bots'][number]
const sidebarKey = ({ id, transport: t }: ConfigBot) =>
  SIDEBAR_PREFIX + JSON.stringify([id, t.kind, t.kind === 'ssh' ? t.host : '', t.profile, t.hermes])

type CachedRow = Pick<SessionRow, 'id' | 'resumeId' | 'title' | 'source' | 'preview' | 'lastActive' | 'messageCount' | 'pinned'>
interface SidebarCache {
  canonicalId?: string
  name: string
  color: string
  rows: CachedRow[]
}

function readSidebar(bot: ConfigBot) {
  const cache = readJson<SidebarCache | null>(sidebarKey(bot), null)
  if (!cache || typeof cache.name !== 'string' || typeof cache.color !== 'string' || !Array.isArray(cache.rows)) return
  const rows: SessionRow[] = []
  for (const r of cache.rows) {
    if (!r || typeof r.id !== 'string' || typeof r.resumeId !== 'string' || typeof r.title !== 'string' ||
        typeof r.source !== 'string' || typeof r.preview !== 'string' || typeof r.pinned !== 'boolean' ||
        !Number.isFinite(r.lastActive) || !Number.isFinite(r.messageCount)) return
    rows.push({
      key: threadKey(bot.id, r.id), botId: bot.id, id: r.id, resumeId: r.resumeId, title: r.title,
      source: r.source, preview: r.preview, lastActive: r.lastActive, messageCount: r.messageCount,
      pinned: r.pinned, lastReply: '', running: false
    })
  }
  const id = cache.canonicalId
  const canonical = typeof id === 'string' && id ? { id, resumeId: id, lastActive: 0 } : undefined
  return { name: cache.name, color: cache.color, canonical, rows }
}

function persistSidebar(previous: State['sessions']) {
  for (const cfg of state.config?.bots ?? []) {
    const rows = state.sessions[cfg.id]
    const bot = state.bots[cfg.id]
    if (!bot || !rows || rows === previous[cfg.id]) continue
    const cache: SidebarCache = {
      canonicalId: bot.canonical?.id,
      name: bot.name,
      color: bot.color,
      rows: rows.filter(r => !r.draft).map(r => ({
        id: r.id, resumeId: r.resumeId, title: r.title, source: r.source,
        preview: r.title ? '' : (r.preview ?? '').slice(0, 160), lastActive: r.lastActive,
        messageCount: r.messageCount, pinned: r.pinned
      }))
    }
    try {
      const key = sidebarKey(cfg)
      const text = JSON.stringify(cache)
      if (localStorage.getItem(key) !== text) localStorage.setItem(key, text)
    } catch {
      // A full or unavailable cache must never interrupt live updates.
    }
  }
}

const prefs = readJson<{ showRoutine?: boolean; lastBot?: string; showWorkstreams?: boolean }>(PREFS_KEY, {})

let state: State = {
  replyDraft: null,
  config: null,
  statuses: {},
  bots: {},
  sessions: {},
  threads: {},
  live: {},
  prompts: [],
  view: null,
  replies: readJson(REPLIES_KEY, {}),
  showRoutine: prefs.showRoutine ?? false,
  pinOrder: readJson<string[]>(PIN_ORDER_KEY, []),
  setupOpen: false,
  search: '',
  windowFocused: document.hasFocus(),
  workstreams: {},
  resolutions: {},
  showWorkstreams: prefs.showWorkstreams ?? true,
  kanbanBoards: {},
  kanbanFocus: null,
  profileTitles: {}
}

const listeners = new Set<() => void>()

function set(patch: Partial<State> | ((s: State) => Partial<State>)) {
  const next = typeof patch === 'function' ? patch(state) : patch
  const previous = state.sessions
  state = { ...state, ...next }
  if (next.sessions && !next.config) persistSidebar(previous) // boot already read these snapshots
  if ('replies' in next) localStorage.setItem(REPLIES_KEY, JSON.stringify(state.replies))
  if ('pinOrder' in next) localStorage.setItem(PIN_ORDER_KEY, JSON.stringify(state.pinOrder))
  for (const l of listeners) l()
}

export const getState = () => state

const subscribe = (cb: () => void) => {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

/** Selector hook. Results are cached per (state, selector) so derived arrays don't loop React. */
export function useStore<T>(sel: (s: State) => T): T {
  const cache = useRef<{ s: State; sel: (s: State) => T; v: T } | null>(null)
  const get = () => {
    const c = cache.current
    if (c && c.s === state && c.sel === sel) return c.v
    const v = sel(state)
    cache.current = { s: state, sel, v }
    return v
  }
  return useSyncExternalStore(subscribe, get)
}

const savePrefs = (p: Partial<typeof prefs>) => {
  Object.assign(prefs, p)
  localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
}

let uid = 0
const nid = () => `i${++uid}`

function patchThread(key: string, fn: (t: Thread) => Partial<Thread>) {
  set(s => {
    const t = s.threads[key]
    if (!t) return {}
    return { threads: { ...s.threads, [key]: { ...t, ...fn(t) } } }
  })
}

export const patchThreadPublic = (key: string, fn: (t: Thread) => Partial<Thread>) => patchThread(key, fn)

// ─── derived helpers ────────────────────────────────────────────────────────────────────────────

export const threadKey = (botId: string, rootId: string) => `${botId}:${rootId}`

export const focusedKey = (s: State = state): string | null => {
  const v = s.view
  if (!v) return null
  if (v.kind === 'session') return v.key
  if (v.kind === 'kanban') return null
  if (v.kind === 'bot') {
    const c = s.bots[v.botId]?.canonical
    return c ? threadKey(v.botId, c.id) : `${v.botId}:botchat`
  }
  return v.key
}

const reading = (key: string, s: State) => s.windowFocused && focusedKey(s) === key

export const isUnread = (key: string, s: State = state) =>
  !!s.replies[key]?.unread && !reading(key, s)

export const botUnread = (bot: Bot, s: State = state) =>
  bot.canonical ? isUnread(threadKey(bot.id, bot.canonical.id), s) : false

export const botBusy = (botId: string, s: State = state) =>
  Object.values(s.threads).some(t => t.botId === botId && t.running)

function markSeen(...keys: string[]) {
  if (!keys.some(key => state.replies[key]?.unread)) return
  const replies = { ...state.replies }
  for (const key of keys) replies[key] = { ...replies[key], unread: false }
  set({ replies })
}

// Persist a fingerprint, not the assistant's text. Activity timestamps also advance
// on tools, user messages and compaction, so they only belong in sidebar ordering.
function replyFingerprint(text: string) {
  let hash = 2166136261
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619)
  return hash
}

/** Unread chats in the sidebar (pinned and listed). */
export function unreadSessions(s: State = state): SessionRow[] {
  return [...pinnedSessions(s), ...visibleSessions(s)].filter(r => isUnread(r.key, s))
}

/** Mark every unread chat in the sidebar as read. */
export function markAllRead() {
  const rows = unreadSessions()
  if (!rows.length) return
  markSeen(...rows.map(r => r.key))
}

const isRoutine = (r: { source: string; title: string }, hidden: string[]) =>
  hidden.includes(r.source) || r.title.startsWith('[bot:')

const matchesSearch = (r: SessionRow, q: string) => !q || `${r.title} ${r.preview} ${r.lastReply}`.toLowerCase().includes(q)

/** Pinned chats in your drag order; pins without a slot (pinned elsewhere) follow, newest first. */
export function pinnedSessions(s: State = state): SessionRow[] {
  const q = s.search.trim().toLowerCase()
  const rows = Object.values(s.sessions).flat().filter(r => r.pinned && matchesSearch(r, q))
  const rank = new Map(s.pinOrder.map((k, i) => [k, i]))
  return rows.sort((a, b) => {
    // Pins you've placed (or just pinned) keep their slot; pins from elsewhere follow, newest first.
    const ra = rank.get(a.key) ?? Infinity
    const rb = rank.get(b.key) ?? Infinity
    if (ra !== rb) return ra === Infinity ? 1 : rb === Infinity ? -1 : ra - rb
    return b.lastActive - a.lastActive
  })
}

export function visibleSessions(s: State = state): SessionRow[] {
  const hidden = s.config?.hiddenSources ?? []
  const q = s.search.trim().toLowerCase()
  const rows = Object.values(s.sessions).flat()
  for (const t of Object.values(s.threads)) {
    if (t.isBotChat || t.liveId || t.rootId || (!t.items.length && focusedKey(s) !== t.key)) continue
    const first = t.items.find(i => i.kind === 'user')
    rows.push({ key: t.key, botId: t.botId, id: t.key, resumeId: '', draft: true,
      title: first?.text || 'New chat', preview: '', lastReply: '', source: 'local',
      lastActive: first?.ts ?? Date.now() / 1000, messageCount: 1, running: t.running, pinned: false })
  }
  return rows
    .filter(r => !r.pinned)
    .filter(r => r.messageCount > 0 || r.running)
    .filter(r => s.showRoutine || !isRoutine(r, hidden))
    .filter(r => !q || `${r.title} ${r.preview} ${r.lastReply}`.toLowerCase().includes(q))
    .sort((a, b) => b.lastActive - a.lastActive)
}

export function hiddenRoutineCount(s: State = state): number {
  const hidden = s.config?.hiddenSources ?? []
  return Object.values(s.sessions)
    .flat()
    .filter(r => r.messageCount > 0 && isRoutine(r, hidden)).length
}

// ─── loading bots + session lists ───────────────────────────────────────────────────────────────

const pendingRows = new Set<string>()
const pendingPins = new Set<string>()
const pinVersions = new Map<string, number>()
const avatarRequested = new Set<string>()

async function refreshBot(botId: string, profileOnly = false) {
  const cfg = state.config?.bots.find(b => b.id === botId)
  if (!cfg) return
  const profile = cfg.transport.profile
  try {
    const initialChat = state.bots[botId]?.canonical
    const pinSnapshot = new Map(pinVersions)
    const profiles = await hermes.request<{ profiles: any[] }>(botId, 'profiles.list', {})
    if (profileOnly && !state.config?.bots.some(b=>sidebarKey(b)===sidebarKey(cfg))) return
    const p = profiles.profiles.find(x => x.name === profile) ?? profiles.profiles.find(x => x.is_default)
    const meta = p?.ui_meta?.['hermes-bots'] ?? {}
    // The roster can omit an existing Bot Chat. The ordinary picker also
    // excludes hidden sessions, so use Desktop's exact title lookup.
    let canon = p?.canonical_session
    if (!canon && !profileOnly) {
      const registry = await hermes.request<{ sessions: any[] }>(botId, 'session.list', {
        title: 'Bot Chat', include_hidden: true
      }).catch(() => null)
      canon = registry?.sessions?.find(r => r.id && (r.root_title || r.title) === 'Bot Chat')
    }
    const currentChat = state.bots[botId]?.canonical
    const active = currentChat && state.threads[threadKey(botId, currentChat.id)]
    // A refresh can straddle a titled create. Never switch the view out
    // from under the pending send or detach a live chat on a partial read.
    if (creating.has(`${botId}:botchat`) || currentChat !== initialChat ||
        (!canon && (active?.liveId || profileOnly))) {
      canon = currentChat && { id: currentChat.id, resolved_id: currentChat.resumeId,
        last_active: currentChat.lastActive, preview: currentChat.preview }
    }
    const bot: Bot = {
      id: botId,
      // The bot's title (what Hermes's desktop app shows and our settings edit) wins over the CLI label.
      name: meta.title || p?.display_name || cfg.name || profile,
      color: meta.color || cfg.color || 'hsl(45 90% 60%)',
      description: meta.description || p?.description,
      model: p?.model,
      avatar: state.bots[botId]?.avatar,
      canonical: canon
        ? { id: canon.id, resumeId: canon.resolved_id || canon.id, lastActive: canon.last_active || 0, preview: canon.preview }
        : undefined
    }
    const titles = Object.fromEntries(
      profiles.profiles.map(x => [String(x.name), String(x.ui_meta?.['hermes-bots']?.title || x.display_name || x.name)])
    )
    const firstProfile = !profilesLoaded.has(botId)
    const canonicalChanged = state.bots[botId]?.canonical?.id !== bot.canonical?.id
    profilesLoaded.add(botId)
    set(s => ({
      bots: { ...s.bots, [botId]: bot },
      profileTitles: { ...s.profileTitles, [hostKey(botId, s)]: titles }
    }))

    if ((firstProfile || canonicalChanged) && state.view?.kind === 'bot' && state.view.botId === botId) {
      openBot(botId)
    }

    if (p?.has_avatar && !avatarRequested.has(botId)) {
      avatarRequested.add(botId)
      hermes
        .request<{ data?: string }>(botId, 'profiles.get_asset', { name: p.name, asset: 'avatar' })
        .then(a => a.data && set(s => ({ bots: { ...s.bots, [botId]: { ...s.bots[botId], avatar: a.data } } })))
        .catch(() => avatarRequested.delete(botId))
    }

    if (profileOnly) return
    // Dashboard history filters cron before LIMIT. The live feed adds running state,
    // recent routines and sessions that have not reached storage yet.
    const before = state.replies
    const [history, live] = await Promise.all([
      hermes.recentSessions(botId).catch(err => {
        console.warn('History unavailable', botId, err)
        return null
      }),
      hermes.request<{ sessions: any[] }>(botId, 'session.list', { picker: true, limit: 200 }).catch(() => null)
    ])
    if (!history && !live) return
    const byId = new Map((history ?? []).map(r => [r.id, r]))
    for (const r of live?.sessions ?? []) {
      const stored = byId.get(r.id)
      byId.set(r.id, stored ? { ...stored, running: r.running, last_reply: r.last_reply,
        resolved_id: r.resolved_id || r.session_id, message_count: Math.max(stored.message_count ?? 0, r.message_count ?? 0) } : r)
    }
    const rows: SessionRow[] = [...byId.values()]
      .filter(r => !canon || ![canon.id, canon.resolved_id].filter(Boolean).includes(r.id))
      .map(r => ({
        key: threadKey(botId, r.id), botId, id: r.id,
        resumeId: r.resolved_id || r.session_id || r.id,
        title: r.title || r.root_title || '', source: r.source || '',
        preview: r.preview || '', lastReply: r.last_reply || '',
        lastActive: r.last_active_at || r.last_active || r.started_at || 0,
        messageCount: r.message_count || 0, running: !!r.running, pinned: !!r.pinned
      }))
    const indexed = new Map(rows.map(r => [r.key, r]))
    for (const old of state.sessions[botId] ?? []) {
      const row = indexed.get(old.key)
      const protectPin = pendingPins.has(old.key) || pinSnapshot.get(old.key) !== pinVersions.get(old.key)
      if (row && (protectPin || !history)) row.pinned = old.pinned
      if (row && old.pinError) row.pinError = old.pinError
      // A partial or pre-create snapshot must not erase a locally submitted conversation.
      if (pendingRows.has(old.key) && row?.messageCount && history?.some(r => r.id === old.id && r.message_count)) pendingRows.delete(old.key)
      if (!row && (protectPin || pendingRows.has(old.key) || !live || !history)) rows.push(old)
      else if (row && pendingRows.has(old.key)) Object.assign(row, old)
    }

    // The picker provides the last assistant preview even for chats we haven't
    // opened. First sight establishes a baseline. Never infer a reply from a
    // missing feed, a running turn or a preview disappearing during compaction.
    const replies = { ...state.replies }
    let changed = false
    for (const r of live?.sessions ?? []) {
      const canonical = canon && (r.id === canon.id || r.id === canon.resolved_id)
      const key = threadKey(botId, canonical ? canon.id : r.id)
      const prev = replies[key]
      if (prev !== before[key] || (r.running && prev) || r.last_reply === undefined) continue
      const text = r.last_reply?.trim() || ''
      if (prev?.preview !== undefined && (!text || isSilentReply(text))) continue
      const preview = replyFingerprint(text)
      if (prev?.preview === preview) continue
      const unread = prev?.preview === undefined ? !!prev?.unread : !reading(key, state)
      replies[key] = { preview, unread }
      changed = true
    }

    set(s => ({
      sessions: { ...s.sessions, [botId]: rows },
      ...(changed ? { replies } : {})
    }))
  } catch (err) {
    console.warn('refresh failed', botId, err)
  }
}

const refreshTimers = new Map<string, number>()
const refreshing = new Set<string>()
const refreshAgain = new Set<string>()
export function scheduleRefresh(botId: string, delay = 600) {
  if (refreshing.has(botId)) {
    refreshAgain.add(botId)
    return
  }
  if (refreshTimers.has(botId)) return
  refreshTimers.set(botId, window.setTimeout(async () => {
    refreshTimers.delete(botId)
    refreshing.add(botId)
    try {
      await refreshBot(botId)
    } finally {
      refreshing.delete(botId)
      if (refreshAgain.delete(botId)) scheduleRefresh(botId)
    }
  }, delay))
}

// ─── transcript mapping ─────────────────────────────────────────────────────────────────────────

function textOf(m: any): string {
  if (typeof m.text === 'string') return m.text
  if (typeof m.content === 'string') return m.content
  if (Array.isArray(m.content)) {
    return m.content.map((c: any) => (typeof c === 'string' ? c : c?.text ?? '')).join('')
  }
  return ''
}

function toolFromLabels(m: any): ToolInfo {
  const label = Array.isArray(m.labels) && m.labels[0]
  return {
    toolId: m.tool_call_id,
    name: m.name,
    label: label?.text || m.context || prettyTool(m.name),
    emoji: label?.emoji,
    preview: label?.preview || undefined,
    args: m.args && typeof m.args === 'object' ? m.args : undefined,
    context: m.context || undefined,
    result: parseResult(m.content),
    done: true
  }
}

function parseResult(v: unknown): unknown {
  if (typeof v !== 'string') return v ?? undefined
  try {
    return JSON.parse(v)
  } catch {
    return v || undefined
  }
}

export const prettyTool = (name: string) =>
  (name || 'tool').replace(/^mcp_/, '').replace(/[_.]+/g, ' ').replace(/^\w/, c => c.toUpperCase())

function userItem(shown: { text: string; images: string[] }, ts?: number): Item {
  const { reply, text } = splitReply(shown.text)
  return { kind: 'user', id: nid(), text, ts, ...(shown.images.length ? { imagePaths: shown.images } : {}), ...(reply ? { reply } : {}) }
}

function mapMessages(messages: any[], positions?: Map<string, number>): Item[] {
  const out: Item[] = []
  for (const m of messages) {
    const ts = m.timestamp ?? undefined
    const append = (item: Item) => {
      const id = positions && historyIdentity(m)
      if (id) positions.set(id, out.length)
      out.push(item)
    }
    if (m.role === 'user') {
      const raw = typeof m.display_content === 'string' ? m.display_content : textOf(m)
      if (m.display_kind === 'hidden' || !raw) continue
      const done = backgroundDone(m, raw)
      if (done) {
        append({ kind: 'background', id: nid(), ts, ...done })
        continue
      }
      const updates = kanbanUpdates(m, raw)
      if (updates) {
        append({ kind: 'kanban', id: nid(), ts, updates })
        continue
      }
      const report = cronReport(m, raw)
      const output = report ? null : cronOutput(m, raw)
      const passed = report || output ? null : handoff(raw)
      if (output) {
        append({ kind: 'cron', id: nid(), ts, job: humanJobName(output.jobName), text: output.text, failed: output.failed })
      } else if (report) {
        append({ kind: 'assistant', id: nid(), text: report.text, ts, report: humanJobName(report.jobName) })
      } else if (passed) {
        append({ kind: 'handoff', id: nid(), ts, ...passed })
      } else if (m.display_kind === 'steer') {
        // A message you sent while the bot was working, delivered into its running turn.
        const shown = userDisplay(unwrapSteer(raw))
        if (shown?.text || shown?.images.length) append(userItem(shown, ts))
      } else if (m.display_kind && m.display_kind !== 'user') {
        const text = raw.replace(/^\[INTERNAL NOTIFICATION[^\]]*\]\s*$/gm, '').trim()
        if (text) append({ kind: 'note', id: nid(), text, ts })
      } else {
        const shown = userDisplay(typedAsk(m) ?? raw)
        if (shown && (shown.text || shown.images.length)) {
          append(userItem(shown, ts))
        }
      }
    } else if (m.role === 'assistant') {
      const text = textOf(m)
      if (text.trim() && !isSilentReply(text)) append({ kind: 'assistant', id: nid(), text, ts })
    } else if (m.role === 'tool') {
      append({ kind: 'tool', id: nid(), tool: toolFromLabels(m), ts })
    } else if (m.display_kind) {
      const text = textOf(m)
      if (text) append({ kind: 'note', id: nid(), text, ts })
    }
  }
  return out
}

// ─── opening threads ────────────────────────────────────────────────────────────────────────────

const profilesLoaded = new Set<string>()
const attaching = new Map<string, symbol>()
const refreshingHistory = new Set<string>()

function historyScope(botId: string) {
  const bot = state.config?.bots.find(b => b.id === botId)
  return bot && sidebarKey(bot)
}

function cacheThread(t: Thread, items = t.items) {
  const scope = historyScope(t.botId)
  if (scope && t.rootId) void saveHistory(scope, t.rootId, items)
}

async function restoreThread(t: Thread) {
  const scope = historyScope(t.botId)
  if (!scope || !t.rootId) return
  const items = await readHistory(scope, t.rootId)
  const current = state.threads[t.key]
  // The gateway may have won the race. Cached ids also belong to a previous
  // renderer process and must not collide with ids allocated in this one.
  if (!items.length || !current || current.liveId || current.items.length || current.running) return
  patchThread(t.key, () => ({ items: items.map(item => ({ ...item, id: nid() })) }))
}

// Retain mounted message nodes (including expanded tools and inner scroll
// positions) when a refresh only adds messages at the end.
function reconcile(previous: Item[], fresh: Item[]) {
  return fresh.map((item, i) => {
    const old = previous[i]
    return old?.kind === item.kind && old.ts === item.ts ? { ...item, id: old.id } : item
  })
}

// A resume has no paging cursor. Walk backwards from the latest page until
// it overlaps a displayed row, then use the gateway's opaque cursor. Some
// early turns survive compaction, so archived rows can also fill gaps
// *between* resumed messages. Row ids are identities, not sort positions.
interface OlderHistory {
  positions: Map<string, number>
  before: Map<number, Item[]>
  boundary?: number
  fetched?: Set<number>
  cursor?: string | number | null
  status: 'ready' | 'loading' | 'failed'
}

function historyIdentity(row: any): string | undefined {
  // The gateway omits row_id on projected tool results.
  if (row.role === 'tool' && row.tool_call_id) return `tool:${row.tool_call_id}`
  if (row.row_id != null) return `row:${row.row_id}`
}

function historyWindow(thread: Thread, sessionId: string, messages: any[], stored?: any[]) {
  const positions = new Map<string, number>()
  const fresh = mapMessages(messages, positions)
  const items = reconcile(thread.items, fresh)
  // An archive-bearing snapshot without the gateway's truncation flag already
  // includes the full lineage. An active-only snapshot may still have ancestors.
  const truncated = stored?.[0]?.archived_truncated || messages[0]?.archived_truncated
  if (!truncated && stored?.some(row => row.archived)) return { items, older: undefined }
  if (!positions.size && !(truncated && !items.length)) return { items, older: undefined }
  const old = thread.older
  // Reuse pages after an append, but never after a rewind or a replaced snapshot.
  const same = old && old.positions.size > 0 && thread.liveId === sessionId &&
    [...old.positions].every(([id, index]) => positions.get(id) === index)
  const older: OlderHistory = {
    ...(same ? old : { before: new Map<number, Item[]>(), boundary: positions.size ? undefined : 0 }),
    positions, status: 'ready'
  }
  return { items, older }
}

// Keep paged history out of the live turn reducer and the startup cache.
export function displayedItems(thread?: Thread): Item[] {
  if (!thread) return []
  const before = thread.older?.before
  if (!before?.size) return thread.items
  const items: Item[] = [...(before.get(0) ?? [])]
  thread.items.forEach((item, index) => {
    const earlier = index > 0 && before.get(index)
    if (earlier) items.push(...earlier)
    items.push(item)
  })
  return items
}

export async function loadOlder(key: string, beforeInsert?: () => void) {
  const t = state.threads[key]
  const old = t?.older
  if (!t?.liveId || t.loading || !old || old.cursor === null || old.status === 'loading' || focusedKey() !== key) return
  const pending: OlderHistory = { ...old, status: 'loading' }
  const scope = historyScope(t.botId)
  patchThread(key, () => ({ older: pending }))
  const current = () => state.threads[key]?.older === pending && historyScope(t.botId) === scope
  let cursor: string | number | null | undefined = old.cursor
  let boundary = old.boundary
  const seen = new Set<string | number>()
  const fetched = new Set(old.fetched)
  try {
    do {
      const page = await hermes.historyPage(t.botId, t.liveId, cursor)
      if (!current()) return
      if (focusedKey() !== key) {
        patchThread(key, () => ({ older: old }))
        return
      }
      cursor = page.cursor
      if (cursor && seen.has(cursor)) throw Error('Repeated history cursor')
      if (cursor) seen.add(cursor)

      // Each latest-order page is itself chronological. Ignore new live
      // rows after the overlap and keep each archived run with its neighbour.
      const runs = new Map<number, any[]>()
      for (let i = page.messages.length - 1; i >= 0; i--) {
        const row = page.messages[i]!
        // New rows can shift a numeric offset between requests. Never
        // reinsert the overlapping rows or move the boundary back over them.
        if (row.row_id != null) {
          if (fetched.has(row.row_id)) continue
          fetched.add(row.row_id)
        }
        const at = old.positions.get(historyIdentity(row) ?? '')
        if (at !== undefined) {
          boundary = at
        } else if (boundary !== undefined && (boundary === 0 || row.compacted)) {
          if (!runs.has(boundary)) runs.set(boundary, [])
          runs.get(boundary)!.push(row)
        }
      }
      const before = new Map(old.before)
      let added = false
      for (const [index, rows] of runs) {
        const items = mapMessages(rows.reverse())
        if (!items.length) continue
        before.set(index, [...items, ...(before.get(index) ?? [])])
        added = true
      }
      if (!added && cursor) continue
      if (boundary === undefined) throw Error('History changed')
      beforeInsert?.()
      patchThread(key, () => ({ older: { ...old, before, cursor, boundary, fetched, status: 'ready' } }))
      return
    } while (cursor)
  } catch {
    if (current()) patchThread(key, () => ({ older: { ...old, status: 'failed' } }))
  }
}

/** Already subscribed chats only need a read. Never replace a turn that
 * started while that read was in flight, or erase local command output. */
async function refreshHistory(t: Thread) {
  if (!t.liveId || t.running || attaching.has(t.key) || refreshingHistory.has(t.key) || t.items.some(i => i.kind === 'command')) return
  refreshingHistory.add(t.key)
  patchThread(t.key, () => ({ loading: true }))
  try {
    const res = await hermes.request<{ messages: any[] }>(t.botId, 'session.history', { session_id: t.liveId })
    const current = state.threads[t.key]
    if (current?.items !== t.items || current.running || attaching.has(t.key) || !Array.isArray(res.messages)) return
    const { items, older } = historyWindow(current, t.liveId, res.messages)
    patchThread(t.key, () => ({ items, older }))
    cacheThread(t, items)
  } catch {
    // Keep the subscribed transcript when offline.
  } finally {
    refreshingHistory.delete(t.key)
    patchThread(t.key, () => ({ loading: false }))
  }
}

async function attach(key: string, botId: string, resumeId: string) {
  const ticket = Symbol()
  attaching.set(key, ticket)
  const before = state.threads[key]
  const pending = connection(botId, before.liveId ?? resumeId)
  const prompts = state.prompts.filter(p => p.botId === botId && p.sessionId === (before.liveId ?? resumeId))
  if (!before.liveId && !before.loading) patchThread(key, () => ({ loading: true, error: undefined }))
  try {
    const res = await hermes.request<any>(botId, 'session.resume', { session_id: resumeId })
    const current = state.threads[key]
    if (attaching.get(key) !== ticket || !current) return
    restoreConnection(botId, res.session_id, res.pending_connection, pending)
    restorePrompts(botId, res, prompts)
    if (before.liveId && (before.items !== current.items || before.running !== current.running)) return
    const { items, older } = historyWindow(current, res.session_id, res.messages ?? [], res.stored_messages)
    if (Array.isArray(res.messages)) cacheThread(current, items.slice())
    const inflight = res.inflight
    if (inflight?.assistant) items.push({ kind: 'assistant', id: nid(), text: inflight.assistant, streaming: !!inflight.streaming })
    const running = !!(res.running ?? res.info?.running)
    set(s => ({
      live: { ...s.live, [`${botId}:${res.session_id}`]: key },
      threads: {
        ...s.threads,
        [key]: {
          ...s.threads[key],
          liveId: res.session_id,
          mcpReload: current.liveId === res.session_id ? current.mcpReload : undefined,
          older,
          error: undefined,
          title: res.info?.title || s.threads[key]?.title || '',
          loading: false,
          items,
          running,
          thinking: running && !inflight?.assistant
        }
      }
    }))
    noteFence(botId, res.session_id, res.revision, res.execution_generation ?? res.info?.execution_generation)
    void loadSessionModel(key, botId, res.session_id)
  } catch (err) {
    if (attaching.get(key) === ticket) patchThread(key, () => ({ loading: false, error: (err as Error).message }))
  } finally {
    if (attaching.get(key) === ticket) attaching.delete(key)
  }
}

function ensureThread(key: string, init: Partial<Thread> & { botId: string }) {
  if (state.threads[key]) return false
  set(s => ({
    threads: {
      ...s.threads,
      [key]: { key, title: '', isBotChat: false, loading: true, items: [], running: false, thinking: false, ...init }
    }
  }))
  if (init.rootId) void restoreThread(state.threads[key])
  return true
}

export function openBot(botId: string) {
  const previous = focusedKey()
  savePrefs({ lastBot: botId })
  set({ view: { kind: 'bot', botId } })
  const bot = state.bots[botId]
  if (!bot?.canonical) {
    if (!profilesLoaded.has(botId)) return
    const key = `${botId}:botchat`
    ensureThread(key, { botId, isBotChat: true, loading: false, title: 'Bot Chat' })
    return
  }
  const key = threadKey(botId, bot.canonical.id)
  markSeen(key)
  ensureThread(key, { botId, rootId: bot.canonical.id, isBotChat: true, title: 'Bot Chat' })
  // A cached canonical id is only for display. Confirm the current bot chat
  // and its compaction tip before subscribing or allowing a send.
  if (!profilesLoaded.has(botId) || attaching.has(key)) return
  const thread = state.threads[key]
  if (!thread.liveId) void attach(key, botId, bot.canonical.resumeId)
  else if (previous !== key) void refreshHistory(thread)
}

const waitingForBot = new Map<string, SessionRow>()

export function openSession(row: SessionRow) {
  if (row.draft) {
    set({ view: { kind: 'new', botId: row.botId, key: row.key } })
    return
  }
  const previous = focusedKey()
  set({ view: { kind: 'session', key: row.key } })
  markSeen(row.key)
  // A cached row can be selected before its bot connects. Wait for ready
  // rather than leaving a failed, unsubscribed thread in the store.
  const created = ensureThread(row.key, { botId: row.botId, rootId: row.id, title: row.title })
  const thread = state.threads[row.key]
  if (thread.liveId) {
    if (previous !== row.key) void refreshHistory(thread)
    return
  }
  if (attaching.has(row.key) || waitingForBot.has(row.key)) return
  if (!created) patchThread(row.key, () => ({ loading: true, error: undefined }))
  const status = state.statuses[row.botId]?.state
  if (status && status !== 'ready') {
    waitingForBot.set(row.key, row)
    return
  }
  void attach(row.key, row.botId, row.resumeId)
}

// Profiles and session IDs can be identical on a Mac and its VPS.
export function botForProfile(profile: string | undefined, fromBotId: string, s: State = state) {
  const bots = s.config?.bots ?? []
  const from = bots.find(b => b.id === fromBotId)
  if (!from || !profile || from.transport.profile === profile) return from?.id
  const host = hostKey(fromBotId, s)
  return bots.find(b => b.transport.profile === profile && hostKey(b.id, s) === host)?.id
}

export function findSession(id: string, botId: string, s: State = state): SessionRow | undefined {
  return s.sessions[botId]?.find(r => r.id === id || r.resumeId === id)
}

/** Hidden or older sessions may not be in the sidebar. Resume them directly on the owning bot. */
export function openSessionRef(id: string, profile: string | undefined, fromBotId: string, title = '') {
  const botId = botForProfile(profile, fromBotId)
  if (!botId) return
  const bot = state.bots[botId]
  if (bot?.canonical && (bot.canonical.id === id || bot.canonical.resumeId === id)) return openBot(bot.id)
  const known = findSession(id, botId)
  if (known) return openSession(known)
  openSession({
    key: threadKey(botId, id),
    botId,
    id,
    resumeId: id,
    title,
    source: '',
    preview: '',
    lastReply: '',
    lastActive: 0,
    messageCount: 0,
    running: false,
    pinned: false
  })
}

export function newChat(botId?: string) {
  const id = botId ?? prefs.lastBot ?? state.config?.bots[0]?.id
  if (!id) return
  savePrefs({ lastBot: id })
  const key = threadKey(id, crypto.randomUUID())
  const threads = { ...state.threads }
  for (const t of Object.values(threads)) {
    if (!t.isBotChat && !t.rootId && !t.liveId && !t.items.length) delete threads[t.key]
  }
  threads[key] = { key, botId: id, title: '', isBotChat: false, awaitingFirstSend: true, loading: false, items: [], running: false, thinking: false }
  set({ threads, view: { kind: 'new', botId: id, key }, search: '' })
}

export function setNewChatBot(botId: string) {
  newChat(botId)
}

// ─── sending ────────────────────────────────────────────────────────────────────────────────────

interface McpReload {
  phase: 'confirm' | 'running' | 'done' | 'failed'
  message: string
  sessionId?: string
}

export function dismissMcpReload(key: string) {
  if (state.threads[key]?.mcpReload?.phase !== 'running') patchThread(key, () => ({ mcpReload: undefined }))
}

// Both gateway generations accept one-time confirmation. Ask before even
// creating a chat, since some profiles have disabled the gateway's own prompt.
export async function confirmMcpReload(key: string) {
  const thread = state.threads[key]
  const card = thread?.mcpReload
  if (!card || card.phase !== 'confirm' || focusedKey() !== key || card.sessionId !== thread.liveId) return
  const running: McpReload = { phase: 'running', message: 'Reloading MCP servers…' }
  patchThread(key, () => ({ mcpReload: running }))
  const { botId } = thread
  let target = key
  let sessionId = thread.liveId
  const current = () => state.threads[target]?.mcpReload === running && state.threads[target]?.liveId === sessionId
  const finish = (phase: McpReload['phase'], message: string) => {
    if (current()) patchThread(target, () => ({ mcpReload: { phase, message, sessionId } }))
  }
  try {
    const live = await ensureLive(key, botId)
    target = live.key
    sessionId = live.liveId
    if (!current()) return
    const result = await hermes.request<ReloadMcpResult>(botId, 'reload.mcp', { session_id: sessionId, confirm: true })
    if (result.status === 'cancelled') return finish('done', 'MCP reload cancelled.')
    if (result.status !== 'reloaded') return finish('failed', 'The gateway didn’t confirm the reload.')
    const lines = [result.message || 'MCP servers reloaded.']
    if (result.session === 'busy' && !result.message) {
      lines.push('This chat is busy. Reopen it or reload again after the turn finishes.')
    }
    const missing = result.unavailable?.filter(name => !result.message?.includes(name))
    if (missing?.length) lines.push(`Unavailable servers: ${missing.join(', ')}`)
    finish('done', lines.join('\n'))
  } catch (err) {
    const reason = (err as { data?: { reason?: string } }).data?.reason
    finish('failed', reason === 'mcp_servers_unavailable'
      ? 'MCP servers couldn’t connect. Check Connections in bot settings.'
      : 'Couldn’t confirm the reload. Check the gateway connection and try again.')
  }
}

export async function send(text: string, drafts: Draft[] = []) {
  const v = state.view
  const key = focusedKey()
  if (!v || !key || (!text.trim() && !drafts.length)) return
  const botId = v.kind === 'session' ? state.threads[key]?.botId : v.botId
  if (!botId) return
  if (!state.threads[key] || (state.threads[key].rootId && !state.threads[key].liveId)) return

  // `/status`, `/skill-name …`: run it rather than sending it to the model as text.
  const slash = !drafts.length && !state.replyDraft ? parseSlash(text) : null
  // Resolve the native command before catalog lookup. Older gateways mark
  // it advanced or omit the underscore alias from the catalog entirely.
  if (slash) {
    const reload = /^\/reload(?:[-_]|\s+)mcp(?:\s+([\s\S]+))?$/i.exec(text.trim())
    if (reload) {
      const t = state.threads[key]
      if (t.mcpReload?.phase === 'running') return
      const arg = reload[1]?.trim().toLowerCase()
      if (arg === 'cancel') return dismissMcpReload(key)
      const mcpReload: McpReload = arg && arg !== 'now'
        ? { phase: 'failed', message: 'Use /reload mcp to review the reload or /reload mcp now to reload once.' }
        : { phase: 'confirm', sessionId: t.liveId, message: 'This refreshes MCP servers for every chat on this profile. The next message may use more input tokens.' }
      patchThread(key, () => ({ mcpReload }))
      if (arg === 'now') await confirmMcpReload(key)
      return
    }
  }
  if (slash && (await runSlash(key, botId, text.trim(), slash))) return
  let t = state.threads[key]
  if (!t) return

  const images = drafts.filter(d => d.kind === 'image')
  const files = drafts.filter(d => d.kind === 'file')
  const draft = state.replyDraft?.key === key ? state.replyDraft : null
  const reply: ReplyQuote | undefined = draft ? { text: draft.text, own: draft.own } : undefined
  if (draft) set({ replyDraft: null })
  const sent: Item = {
    kind: 'user',
    id: nid(),
    text,
    ts: Date.now() / 1000,
    ...(reply ? { reply } : {}),
    ...(images.length ? { images: images.map(d => d.dataUrl) } : {}),
    ...(files.length ? { files: files.map(d => d.name) } : {})
  }
  patchThread(key, th => ({ items: [...th.items, sent], running: true, thinking: true, status: undefined, localTurn: true }))

  let sendKey = key
  try {
    const live = await ensureLive(key, botId)
    sendKey = live.key
    const { liveId } = live
    // Images: stored on the gateway host over REST, then admitted with the turn as `attachments`
    // (canonical gateways own the composer queue). Other files: staged into the session workspace by
    // `file.attach`, which hands back an `@file:` ref the message carries.
    const [uploaded, refs] = await Promise.all([
      Promise.all(images.map(d => hermes.uploadImage(botId, d.dataUrl, d.name))),
      Promise.all(
        files.map(async d => {
          const r = await hermes.request<{ attached?: boolean; ref_text?: string; message?: string }>(botId, 'file.attach', {
            session_id: liveId,
            name: d.name,
            data_url: d.dataUrl
          })
          if (!r.attached || !r.ref_text) throw new Error(r.message || `Couldn't attach ${d.name}`)
          return r.ref_text
        })
      )
    ])
    if (uploaded.length) {
      patchThread(sendKey, th => ({
        items: th.items.map(i => i.id === sent.id && i.kind === 'user' ? { ...i, imagePaths: uploaded.map(u => u.path) } : i)
      }))
    }
    const typed = [refs.join('\n'), text].filter(s => s.trim()).join('\n\n')
    const body = reply ? withReply(reply, typed) : typed
    await submitText(botId, liveId, body, uploaded)
  } catch (err) {
    const message = (err as Error).message
    patchThread(sendKey, th => ({
      running: false,
      thinking: false,
      localTurn: false,
      items: [...th.items, { kind: 'note', id: nid(), tone: 'error', text: message.startsWith('Delivery is uncertain') ? message : `Couldn't send: ${message}` }]
    }))
  }
}

/** The chat's gateway session, created first for a new chat (or a bot that has never had a Bot Chat).
 *  Creating it re-keys the thread, so callers get the key it lives under now. */
const creating = new Map<string, Promise<{ liveId: string; key: string }>>()
function ensureLive(key: string, botId: string) {
  const pending = creating.get(key)
  if (pending) return pending
  const result = createOrReuse(key, botId).finally(() => creating.delete(key))
  creating.set(key, result)
  return result
}

async function createOrReuse(key: string, botId: string) {
  let t = state.threads[key]
  if (t.liveId) return { liveId: t.liveId, key }
  const pick = createParamsFor(t.model)
  // A titled create atomically opens the existing Bot Chat or creates it.
  // A later session.title can lose the title race and strand the first turn.
  const params = t.isBotChat ? { ...pick.params, title: 'Bot Chat' } : pick.params
  const created = await hermes.request<any>(botId, 'session.create', params)
  const liveId = created.session_id as string
  noteFence(botId, liveId, created.revision, created.execution_generation)
  await applyFastAfterCreate(botId, liveId, pick.fast)
  const rootId = (created.stored_session_id || created.info?.stored_session_id || liveId) as string
  const finalKey = threadKey(botId, rootId)
  t = state.threads[key]
  if (t.isBotChat && created.messages?.length) {
    const { items, older } = historyWindow({ ...t, items: [] }, liveId, created.messages, created.stored_messages)
    t = { ...t, items: [...items, ...t.items], older }
  }
  const first = t.items.find(i => i.kind === 'user')
  const row: SessionRow = { key: finalKey, botId, id: rootId, resumeId: liveId, title: '',
    preview: first?.text || 'New chat', source: 'local', lastReply: '', lastActive: Date.now() / 1000,
    messageCount: 1, running: t.running, pinned: false }
  if (!t.isBotChat) pendingRows.add(finalKey)
  set(s => {
    const threads = { ...s.threads }
    delete threads[key]
    threads[finalKey] = { ...t, key: finalKey, rootId, liveId, isBotChat: t.isBotChat }
    return {
      threads,
      // focusedKey derives the bot view from canonical.id. Publish the
      // identity in the same update that removes the temporary thread.
      ...(t.isBotChat ? { bots: { ...s.bots, [botId]: { ...s.bots[botId],
        canonical: { id: rootId, resumeId: liveId, lastActive: row.lastActive } } } } : {}),
      live: { ...s.live, [`${botId}:${liveId}`]: finalKey },
      view: t.isBotChat || focusedKey(s) !== key ? s.view : { kind: 'session', key: finalKey },
      ...(!t.isBotChat ? { sessions: { ...s.sessions, [botId]: [row, ...(s.sessions[botId] ?? []).filter(r => r.key !== finalKey)] } } : {}),
      replies: { ...s.replies, [finalKey]: { preview: replyFingerprint(''), unread: false } },
      ...(s.replyDraft?.key === key ? { replyDraft: { ...s.replyDraft, key: finalKey } } : {})
    }
  })
  return { liveId, key: finalKey }
}

async function submitText(botId: string, liveId: string, body: string, uploaded: { path: string; mime: string }[] = []) {
  // submission_id is the gateway's idempotency key for this turn (required on canonical gateways).
  const params = {
    session_id: liveId,
    text: body,
    submission_id: crypto.randomUUID(),
    ...(uploaded.length ? { attachments: uploaded.map(u => ({ path: u.path, mime: u.mime })) } : {})
  }
  try {
    await hermes.request(botId, 'prompt.submit', params)
  } catch (err) {
    if (!/request timed out.*prompt\.submit/i.test((err as Error).message)) throw err
    // Hermes deduplicates by principal, session and input ID. Replay the exact same
    // payload once to recover a lost acknowledgement, never mint a second turn.
    const receipt = await hermes.request<{ status?: string }>(botId, 'prompt.submit', params).catch(() => {
      throw new Error('Delivery is uncertain. Check this chat before sending again.')
    })
    if (receipt.status === 'terminal') {
      const key = state.live[`${botId}:${liveId}`]
      if (key && state.threads[key]?.running) await attach(key, botId, liveId)
    }
  }
  const thread = state.threads[state.live[`${botId}:${liveId}`]]
  if (thread?.running) cacheThread(thread)
  if (thread?.awaitingFirstSend) {
    patchThread(thread.key, () => ({ awaitingFirstSend: false }))
    void window.hermes.preferences().then(prefs => {
      if (!prefs.autoPinNewChats) return
      const row = state.sessions[botId]?.find(r => r.key === thread.key)
      if (row) return setPinned(row, true, 0)
    }).catch(err => console.warn('Auto-pin failed', err))
  }
  scheduleRefresh(botId, 1500)
}

// ─── slash commands ─────────────────────────────────────────────────────────────────────────────

type Dispatch =
  | { type: 'exec' | 'plugin'; output?: string }
  | { type: 'alias'; target: string }
  | { type: 'send' | 'skill' | 'prefill'; message?: string; notice?: string }

/** Hand-off for `prefill` results (`/undo`): the composer picks the text up for editing. */
let prefillSink: ((key: string, text: string) => void) | null = null
export const onPrefill = (fn: typeof prefillSink) => {
  prefillSink = fn
}

/** Run a typed `/command` the way the Hermes desktop app does: `slash.exec` on the gateway, falling
 *  back to `command.dispatch` for skills, bundles and commands that turn into a message. Returns false
 *  when the bot doesn't know the command, so the text goes to the model as an ordinary message. */
async function runSlash(key: string, botId: string, typed: string, cmd: { name: string; arg: string }, depth = 0): Promise<boolean> {
  let catalog
  try {
    catalog = await loadCatalog(botId)
  } catch {
    return false
  }
  const entry = catalog.byName.get(cmd.name)
  if (!entry) return false
  const canonical = entry.aliasOf ?? entry.name

  if (CLIENT_COMMANDS.has(canonical)) {
    newChat(botId)
    return true
  }
  // The gateway's /stop ends background processes; the running reply is stopped from here.
  if (canonical === '/stop' && state.threads[key]?.running) await stop()

  const id = nid()
  const ts = Date.now() / 1000
  const show = (patch: Partial<Extract<Item, { kind: 'command' }>>) =>
    patchThread(liveKey, th => ({ items: th.items.map(i => (i.id === id && i.kind === 'command' ? { ...i, ...patch } : i)) }))
  let liveKey = key
  patchThread(key, th => ({ items: [...th.items, { kind: 'command', id, command: typed, ts, ...(entry.unavailable ? { output: `${entry.name} ${entry.unavailable}.`, failed: true, unavailable: true } : { pending: true }) }] }))
  if (entry.unavailable) return true

  try {
    const live = await ensureLive(key, botId)
    liveKey = live.key
    const name = canonical.slice(1)
    let dispatch: Dispatch | null = null
    let execError: unknown = null
    try {
      const r = await hermes.request<any>(botId, 'slash.exec', { session_id: live.liveId, command: typed.replace(/^\/+/, '') })
      if (r?.type) dispatch = r as Dispatch
      else {
        const body = r?.output || `${entry.name}: no output`
        show({ pending: false, output: r?.warning ? `warning: ${r.warning}\n${body}` : body })
        return true
      }
    } catch (err) {
      // Skills, bundles and message-making commands are refused by slash.exec and run through
      // command.dispatch instead; anything else that failed here is the real error.
      execError = err
    }
    if (!dispatch) {
      try {
        dispatch = await hermes.request<Dispatch>(botId, 'command.dispatch', { session_id: live.liveId, name, arg: cmd.arg })
      } catch (err) {
        const msg = (err as Error).message
        throw execError && /not a quick\/plugin\/(?:bundle\/)?skill command/i.test(msg) ? execError : err
      }
    }

    if (dispatch.type === 'exec' || dispatch.type === 'plugin') {
      show({ pending: false, output: dispatch.output || '(no output)' })
      return true
    }
    if (dispatch.type === 'alias') {
      patchThread(liveKey, th => ({ items: th.items.filter(i => i.id !== id) }))
      if (depth < 3) await runSlash(liveKey, botId, `/${dispatch.target}${cmd.arg ? ` ${cmd.arg}` : ''}`, { name: `/${dispatch.target}`, arg: cmd.arg }, depth + 1)
      return true
    }
    const turn = dispatch as Extract<Dispatch, { type: 'send' | 'skill' | 'prefill' }>
    const notice = turn.notice?.trim()
    const message = turn.message?.trim() ?? ''
    if (turn.type === 'prefill') {
      show({ pending: false, output: notice || 'Moved back into the composer for editing.' })
      if (message) prefillSink?.(liveKey, message)
      return true
    }
    if (!message) {
      show({ pending: false, failed: true, output: `${entry.name}: ${turn.type === 'skill' ? 'the skill sent nothing' : 'empty message'}` })
      return true
    }
    // The command became a turn (a skill, `/plan …`, `/queue …`): the bubble shows what was typed, the
    // model gets the expanded message.
    patchThread(liveKey, th => ({
      items: [
        ...th.items.filter(i => i.id !== id || !!notice).map(i => (i.id === id && i.kind === 'command' ? { ...i, pending: false, output: notice } : i)),
        { kind: 'user', id: nid(), text: typed, ts }
      ],
      running: true,
      thinking: true,
      status: undefined,
      localTurn: true
    }))
    await submitText(botId, live.liveId, message)
  } catch (err) {
    show({ pending: false, failed: true, output: (err as Error).message })
    patchThread(liveKey, () => ({ running: false, thinking: false }))
  }
  return true
}

/** Stop the running turn. The gateway only takes a Stop that names the turn's execution generation
 *  (anything else is refused as stale_generation), so send the one we know and, when it's stale (the
 *  turn started after our last event, or another client started it), read the current one and retry. */
export async function stop() {
  const key = focusedKey()
  const t = key ? state.threads[key] : null
  if (!t?.liveId) return
  const { botId, liveId } = t
  const interrupt = (generation: number) =>
    hermes.request<any>(botId, 'session.interrupt', { session_id: liveId, execution_generation: generation })
  try {
    try {
      await interrupt(knownGeneration(botId, liveId))
    } catch (err) {
      if (rpcReason(err) !== 'stale_generation') throw err
      const snap = await hermes.request<any>(botId, 'session.resume', { session_id: liveId })
      noteFence(botId, liveId, snap.revision, snap.execution_generation)
      if (!(snap.running ?? snap.info?.running)) {
        patchThread(key!, () => ({ running: false, thinking: false }))
        return
      }
      await interrupt(knownGeneration(botId, liveId))
    }
  } catch (err) {
    patchThread(key!, th => ({
      items: [...th.items, { kind: 'note', id: nid(), tone: 'error', text: `Couldn't stop: ${(err as Error).message}` }]
    }))
  }
}

const rpcReason = (err: unknown): string | undefined => {
  const d = (err as { data?: any })?.data
  return d?.reason ?? d?.data?.reason ?? ((err as Error)?.message === 'stale_generation' ? 'stale_generation' : undefined)
}

// ─── prompts (approvals / clarify) ──────────────────────────────────────────────────────────────

function addPrompt(p: Prompt) {
  set(s => ({ prompts: [...s.prompts.filter(x => x.key !== p.key), p] }))
}

function dropPrompt(match: (p: Prompt) => boolean) {
  set(s => ({ prompts: s.prompts.filter(p => !match(p)) }))
}

function approvalFields(params: Record<string, any>) {
  const { kind, path, access, host, label, risk, allow_session, allow_permanent } = params
  const command =
    kind === 'access'
      ? `${access === 'read' ? 'Read' : 'Read and write'} · ${path}`
      : kind === 'network'
        ? `Network · ${host || label}`
        : params.command
  if ((kind === 'access' && !path) || (kind === 'network' && !host))
    return { choices: ['deny'], description: 'Missing permission target' }
  const choices = (params.choices?.length ? params.choices : ['once', 'deny']) as string[]
  return {
    command,
    description: params.description,
    risk,
    choices: [...new Set([...choices, 'deny'])].filter(
      c =>
        ['once', 'deny', 'session', 'always'].includes(c) &&
        !(c === 'session' && allow_session === false) &&
        !(c === 'always' && allow_permanent === false)
    )
  }
}

function canonicalPrompt(botId: string, sessionId: string, kind: 'approval' | 'clarify', p: Record<string, any>) {
  if (!sessionId || !p.prompt_id) return
  addPrompt({
    botId,
    sessionId,
    kind,
    key: JSON.stringify([botId, sessionId, kind, p.prompt_id]),
    fields: p,
    promptId: p.prompt_id,
    generation: p.execution_generation,
    ...(kind === 'approval'
      ? approvalFields(p)
      : {
          questions: [{ qid: 'q', question: p.question, choices: p.choices, multi_select: p.multi_select }]
        })
  })
}

function restorePrompts(botId: string, res: any, previous: Prompt[]) {
  const sessionId = res.session_id
  // The wire channel re-delivers open_requests before session.resume resolves.
  // Only canonical event prompts and the legacy approval need projection here.
  const pending = Array.isArray(res.prompts) ? res.prompts : []
  dropPrompt(
    p =>
      previous.includes(p) &&
      !pending.some((v: any) => v.prompt_id === p.promptId) &&
      !(p.requestId && res.open_requests?.some((r: any) => r.id === p.requestId))
  )
  for (const p of pending) {
    if (p.kind === 'approval' || p.kind === 'clarify') canonicalPrompt(botId, sessionId, p.kind, p)
  }
  if (res.pending_approval) restoreApproval(botId, sessionId, res.pending_approval)
  if (!res.prompts || res.pending_approval) void reconcileApprovals(botId, sessionId)
}

function restoreApproval(botId: string, sessionId: string, pa: Record<string, any>) {
  if (
    !pa.request_id ||
    state.prompts.some(
      p =>
        p.botId === botId &&
        p.sessionId === sessionId &&
        (p.promptId === pa.request_id || p.fields?.request_id === pa.request_id)
    )
  )
    return
  addPrompt({
    key: JSON.stringify([botId, sessionId, 'legacy', pa.request_id]),
    botId,
    sessionId,
    kind: 'approval',
    fields: pa,
    legacy: true,
    requestId: pa.request_id,
    ...approvalFields(pa)
  })
}

// A queued permission may outlive the turn. A delayed read must never remove
// the live server request or bring a just-answered approval back.
async function reconcileApprovals(botId: string, sessionId: string) {
  const relevant = () =>
    state.prompts.filter(p => p.botId === botId && p.sessionId === sessionId && p.kind === 'approval')
  const before = relevant()
  try {
    const { approvals } = await hermes.request<{ approvals: Record<string, any>[] }>(botId, 'approval.pending', {
      session_id: sessionId
    })
    const after = relevant()
    if (!Array.isArray(approvals) || before.length !== after.length || before.some(p => !after.includes(p))) return
    dropPrompt(
      p =>
        before.includes(p) && p.fields?.request_id && !approvals.some(a => a.request_id === p.fields?.request_id)
    )
    for (const row of approvals) restoreApproval(botId, sessionId, row)
  } catch {
    /* canonical-only gateway */
  }
}

export async function answerPrompt(p: Prompt, answer: string | Record<string, unknown>) {
  if (p.busy || !state.prompts.includes(p)) return
  const sending = { ...p, busy: true, error: undefined }
  addPrompt(sending)
  try {
    if (p.legacy) {
      await hermes.request(p.botId, 'approval.respond', {
        session_id: p.sessionId,
        request_id: p.requestId,
        choice: answer
      })
    } else if (p.requestId) {
      const result =
        typeof answer === 'object' ? answer : p.kind === 'approval' ? { choice: answer } : { value: answer }
      await hermes.respond(p.botId, p.requestId, result)
    } else {
      const field = p.kind === 'approval' ? 'choice' : 'answer'
      await hermes.request(p.botId, p.kind + '.respond', {
        session_id: p.sessionId,
        execution_generation: p.generation,
        prompt_id: p.promptId,
        [field]: answer
      })
    }
    dropPrompt(x => x === sending)
  } catch {
    if (state.prompts.includes(sending))
      addPrompt({ ...p, busy: false, error: 'Couldn’t send your answer. Try again after reconnecting.' })
  }
}

function onServerRequest(r: ServerRequestEnvelope) {
  const { botId, id, method, params } = r
  const sessionId = String(params.session_id ?? '')
  const base = {
    key: JSON.stringify([botId, sessionId, method, id]),
    botId,
    sessionId,
    requestId: id,
    method,
    fields: params
  }
  if (method === 'approval') {
    if ((params.kind === 'network' && !params.host) || (params.kind === 'access' && !params.path)) {
      void hermes.respond(botId, id, { choice: 'deny' }).catch(() => {})
      return
    }
    if (params.request_id && sessionId) {
      dropPrompt(
        p => !!p.legacy && p.botId === botId && p.sessionId === sessionId && p.requestId === params.request_id
      )
      void hermes
        .request(botId, 'approval.received', { session_id: sessionId, request_id: params.request_id })
        .catch(() => {})
    }
    addPrompt({ ...base, kind: 'approval', ...approvalFields(params) })
  } else if (method === 'clarify') {
    const questions = Array.isArray(params.questions)
      ? params.questions.filter(q => typeof q?.qid === 'string' && typeof q.question === 'string')
      : []
    if (questions.length) addPrompt({ ...base, kind: 'clarify', questions })
    else void hermes.respond(botId, id, {}).catch(() => {})
  } else if (
    ['secret', 'sudo', 'display.install.sudo', 'vault.code', 'vault.save_login', 'vault.unlock_prompt'].includes(
      method
    )
  ) {
    addPrompt({ ...base, kind: 'value' })
  } else if (method === 'setup_beat') {
    addPrompt({ ...base, kind: 'setup' })
  } else {
    // Never grant plugin, computer, terminal or preview access implicitly.
    void hermes.respond(botId, id, {}).catch(() => {})
  }
}

// ─── reply notifications ────────────────────────────────────────────────────────────────────────

/** Markdown to one plain line for a notification body. */
function plainText(md: string): string {
  return md
    .replace(/```[\s\S]*?(```|$)/g, ' [code] ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`#>~|]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** A reply finished while HermesChan is in the background: bounce the dock and post a notification
 *  (the main process skips both if the window has focus). Only for chats you'd see: a Bot Chat, a
 *  chat in the sidebar, or one open here; hidden routine and workstream runs stay quiet. */
function notifyReply(botId: string, sid: string, payload: Record<string, any>, key?: string) {
  if (state.windowFocused) return
  if (payload.status === 'interrupted' || payload.status === 'cancelled') return
  if (typeof payload.text === 'string' && isSilentReply(payload.text)) return
  const bot = state.bots[botId]
  if (!bot) return
  const canonical = !!bot.canonical && (bot.canonical.id === sid || bot.canonical.resumeId === sid)
  const row = findSession(sid, botId)
  const hidden = state.config?.hiddenSources ?? []
  if (!key && !canonical && (!row || isRoutine(row, hidden))) return
  const err = payload.error || (payload.status === 'error' ? payload.failure_reason : null)
  const text = err ? `Couldn't finish: ${err}` : plainText(typeof payload.text === 'string' ? payload.text : '')
  const thread = key ? state.threads[key] : undefined
  const isBotChat = canonical || !!thread?.isBotChat
  const body = text.length > 180 ? `${text.slice(0, 177)}…` : text || 'New message'
  hermes.notify({ botId, sessionId: sid, title: bot.name, subtitle: isBotChat ? undefined : thread?.title || row?.title || undefined, body })
}

function openFromNotice({ botId, sessionId }: { botId: string; sessionId: string }) {
  const bot = state.bots[botId]
  if (bot?.canonical && (bot.canonical.id === sessionId || bot.canonical.resumeId === sessionId)) return openBot(botId)
  const key = state.live[`${botId}:${sessionId}`]
  if (key && state.threads[key]?.isBotChat) return openBot(botId)
  if (key && state.threads[key]) return set({ view: { kind: 'session', key } })
  openSessionRef(sessionId, undefined, botId)
}

// ─── streaming events ───────────────────────────────────────────────────────────────────────────

function lastStreaming(t: Thread) {
  const last = t.items[t.items.length - 1]
  return last?.kind === 'assistant' && last.streaming ? last : null
}

function closeStreaming(items: Item[]): Item[] {
  return items.map(i => (i.kind === 'assistant' && i.streaming ? { ...i, streaming: false } : i))
}

function onEvent({ botId, event }: GatewayEventEnvelope) {
  const { type, payload = {} } = event
  if (type === 'sessions.changed' || type === 'gateway.ready') {
    scheduleRefresh(botId, type === 'gateway.ready' ? 50 : 600)
    return
  }

  const sid = event.session_id
  if (type === 'connection.request' || type === 'connection.update') {
    connectionEvent(botId, sid, type, payload)
    return
  }
  if (type === 'approval.request' || type === 'clarify.request') {
    if (sid) canonicalPrompt(botId, sid, type === 'approval.request' ? 'approval' : 'clarify', payload)
    return
  }
  if (type === 'approval.settled' || type === 'clarify.settled') {
    dropPrompt(p => p.botId === botId && p.sessionId === sid && p.promptId === payload.prompt_id)
    return
  }
  if (type === 'approval.cancelled') {
    dropPrompt(p => p.botId === botId && p.sessionId === (sid || payload.session_id) && p.kind === 'approval' &&
      (!payload.request_ids?.length || payload.request_ids.includes(p.promptId ?? p.fields?.request_id ?? p.requestId)))
    return
  }
  if (type === 'request.cancel') {
    dropPrompt(p => p.botId === botId && (!sid || p.sessionId === sid) && p.requestId === payload.id)
    return
  }

  if (!sid) return
  noteFence(botId, sid, payload?.revision, (event as { execution_generation?: number }).execution_generation)
  const key = state.live[`${botId}:${sid}`]
  if (type === 'message.complete' || type === 'error') {
    const op = connection(botId, sid)
    if (op && !op.settled) {
      if (['interrupted', 'cancelled'].includes(payload.status)) finishConnection(op,'interrupt')
      else finishConnection(op,undefined,'Turn ended')
    }
    dropPrompt(p => p.botId === botId && p.sessionId === sid && !p.fields?.request_id)
    if (state.prompts.some(p=>p.botId===botId && p.sessionId===sid && p.fields?.request_id))
      void reconcileApprovals(botId,sid)
  }
  if (type === 'message.complete') {
    const canonical = state.bots[botId]?.canonical
    const root = canonical && (sid === canonical.id || sid === canonical.resumeId)
      ? canonical.id
      : state.sessions[botId]?.find(r => r.id === sid || r.resumeId === sid)?.id ?? sid
    const target = key ?? threadKey(botId, root)
    const text = typeof payload.text === 'string' ? payload.text.trim() : ''
    const complete = !payload.error && !payload.partial && (!payload.status || payload.status === 'complete')
    const delivered = complete && text && !isSilentReply(text)
    // Count even identical live replies. Take the next picker snapshot as a
    // baseline so neither this reply nor an interrupted turn can light a dot later.
    const unread = delivered ? !reading(target, state) : !!state.replies[target]?.unread
    set(s => ({ replies: { ...s.replies, [target]: { unread } } }))
  }
  if (!key) {
    if (type === 'message.complete') {
      notifyReply(botId, sid, payload)
      scheduleRefresh(botId)
    }
    return
  }

  switch (type) {
    case 'message.start': {
      clearSettled(botId,sid)
      // Turns we didn't start here (cron reports, another device or client) re-sync from the stored
      // transcript when they finish, so they get the same presentation as history.
      patchThread(key, () => ({ running: true, thinking: true }))
      break
    }
    case 'message.delta': {
      const chunk = typeof payload.text === 'string' ? payload.text : ''
      if (!chunk) break
      patchThread(key, t => {
        const cur = lastStreaming(t)
        if (cur) {
          return { thinking: false, running: true, items: [...t.items.slice(0, -1), { ...cur, text: cur.text + chunk }] }
        }
        return { thinking: false, running: true, items: [...t.items, { kind: 'assistant', id: nid(), text: chunk, streaming: true, ts: Date.now() / 1000 }] }
      })
      break
    }
    case 'thinking.delta':
    case 'reasoning.delta':
      patchThread(key, t => (t.thinking ? {} : { thinking: !lastStreaming(t) }))
      break
    case 'status.update':
      if (payload.text) patchThread(key, () => ({ status: String(payload.text) }))
      break
    case 'tool.start':
    case 'tool.generating': {
      const id = payload.tool_id
      patchThread(key, t => {
        if (id && t.items.some(i => i.kind === 'tool' && i.tool.toolId === id)) return {}
        const label = Array.isArray(payload.labels) && payload.labels[0]
        const tool: ToolInfo = {
          toolId: id,
          name: payload.name,
          label: label?.text || payload.context || prettyTool(payload.name),
          emoji: label?.emoji,
          preview: label?.preview || payload.preview || undefined,
          args: payload.args && typeof payload.args === 'object' ? payload.args : undefined,
          context: payload.context || undefined,
          done: false
        }
        return { thinking: true, items: [...closeStreaming(t.items), { kind: 'tool', id: nid(), tool, ts: Date.now() / 1000 }] }
      })
      break
    }
    case 'tool.complete': {
      patchThread(key, t => ({
        items: t.items.map(i =>
          i.kind === 'tool' && i.tool.toolId === payload.tool_id
            ? {
                ...i,
                tool: {
                  ...i.tool,
                  done: true,
                  duration: payload.duration_s ?? undefined,
                  args: payload.args && typeof payload.args === 'object' && Object.keys(payload.args).length ? payload.args : i.tool.args,
                  result: payload.result ?? payload.summary ?? i.tool.result
                }
              }
            : i
        )
      }))
      break
    }
    case 'message.complete': {
      const finalText = typeof payload.text === 'string' ? payload.text : ''
      patchThread(key, t => {
        let items = t.items
        const cur = lastStreaming(t)
        if (cur && finalText) items = [...items.slice(0, -1), { ...cur, text: finalText }]
        else if (!cur && finalText.trim()) {
          const lastUser = [...items].reverse().findIndex(i => i.kind === 'user')
          const tail = lastUser === -1 ? items : items.slice(items.length - lastUser)
          const already = tail.some(i => i.kind === 'assistant' && i.text === finalText)
          if (!already) items = [...items, { kind: 'assistant', id: nid(), text: finalText, ts: Date.now() / 1000 }]
        }
        items = closeStreaming(items)
          .filter(i => !(i.kind === 'assistant' && isSilentReply(i.text)))
          .map(i => (i.kind === 'tool' && !i.tool.done ? { ...i, tool: { ...i.tool, done: true } } : i))
        const err = payload.error || (payload.status === 'error' ? payload.failure_reason : null)
        if (err) items = [...items, { kind: 'note', id: nid(), tone: 'error', text: String(err) }]
        return { items, running: false, thinking: false, status: undefined }
      })
      notifyReply(botId, sid, payload, key)
      const done = state.threads[key]
      if (done && !payload.error && (!payload.status || payload.status === 'complete')) cacheThread(done)
      if (done && !done.localTurn && done.liveId) void attach(key, botId, done.liveId)
      patchThread(key, () => ({ localTurn: false }))
      scheduleRefresh(botId, 800)
      break
    }
    case 'session.info':
      applyInfo(key, payload, { trustFast: false })
      break
    case 'session.title':
      if (payload.title) patchThread(key, () => ({ title: String(payload.title) }))
      scheduleRefresh(botId)
      break
    case 'session.replay_gap': {
      const t = state.threads[key]
      if (t?.liveId) void attach(key, botId, t.liveId)
      break
    }
    case 'error':
      patchThread(key, t => ({ running: false, thinking: false, items: [...t.items, { kind: 'note', id: nid(), tone: 'error', text: String(payload.message ?? 'Something went wrong') }] }))
      break
  }
}

// ─── misc actions ───────────────────────────────────────────────────────────────────────────────

export const setSearch = (search: string) => set({ search })

function patchRow(key: string, patch: Partial<SessionRow>) {
  set(s => {
    const sessions: State['sessions'] = {}
    for (const [bot, rows] of Object.entries(s.sessions)) sessions[bot] = rows.map(r => (r.key === key ? { ...r, ...patch } : r))
    return { sessions }
  })
}

/** Pin or unpin a chat (stored on the session in Hermes, so it syncs). `at` places a new pin. */
export async function setPinned(row: SessionRow, pinned: boolean, at?: number) {
  if (row.pinned === pinned && at === undefined) return
  if (pendingPins.has(row.key) || row.draft) return
  const before = state.pinOrder.indexOf(row.key)
  patchRow(row.key, { pinned, pinError: undefined })
  if (pinned) {
    const order = state.pinOrder.filter(k => k !== row.key)
    order.splice(at ?? 0, 0, row.key)
    set({ pinOrder: order })
  } else {
    set(s => ({ pinOrder: s.pinOrder.filter(k => k !== row.key) }))
  }
  if (row.pinned === pinned) return
  pendingPins.add(row.key)
  try {
    await fencedMutate(row.botId, row.resumeId, 'sidebar', { pinned })
  } catch (err) {
    const order = state.pinOrder.filter(k => k !== row.key)
    if (before >= 0) order.splice(before, 0, row.key)
    set({ pinOrder: order })
    patchRow(row.key, { pinned: row.pinned, pinError: pinned ? 'Couldn’t pin chat' : 'Couldn’t unpin chat' })
    console.warn('pin failed', err)
  } finally {
    pendingPins.delete(row.key)
    pinVersions.set(row.key, (pinVersions.get(row.key) ?? 0) + 1)
    scheduleRefresh(row.botId)
  }
}

/** Rename a chat. Hermes stores the title on the session, so it syncs to its other clients. */
export async function renameSession(row: SessionRow, title: string) {
  const next = title.replace(/\s+/g, ' ').trim()
  if (!next || next === row.title) return
  const before = row.title
  patchRow(row.key, { title: next })
  if (state.threads[row.key]) patchThread(row.key, () => ({ title: next }))
  try {
    await fencedMutate(row.botId, row.resumeId, 'rename', { title: next })
  } catch (err) {
    patchRow(row.key, { title: before })
    if (state.threads[row.key]) patchThread(row.key, () => ({ title: before }))
    console.warn('rename failed', err)
    throw err
  }
}

/** Move a pinned chat to `index` within the pinned list (drag to reorder). */
export function movePinned(key: string, index: number) {
  const current = pinnedSessions().map(r => r.key)
  const from = current.indexOf(key)
  if (from < 0) return
  current.splice(from, 1)
  current.splice(Math.max(0, Math.min(index, current.length)), 0, key)
  // Keep slots for pins not currently listed (other bot offline, search filter) after the visible ones.
  set(s => ({ pinOrder: [...current, ...s.pinOrder.filter(k => !current.includes(k))] }))
}

/** Put the bots in this order (ids, first to last) and save it to the config. */
export function reorderBots(ids: string[]) {
  const config = state.config
  if (!config) return
  const rank = (id: string) => {
    const i = ids.indexOf(id)
    return i < 0 ? ids.length : i
  }
  const bots = [...config.bots].sort((a, b) => rank(a.id) - rank(b.id))
  if (bots.every((b, i) => b.id === config.bots[i].id)) return
  set({ config: { ...config, bots } })
  hermes.reorderBots(bots.map(b => b.id)).catch(err => console.warn('reorder failed', err))
}

/** Quote-reply to a message in the focused chat (`own`: it's the bot's message). */
export function startReply(text: string, own: boolean) {
  const key = focusedKey()
  const quote = text.trim()
  if (key && quote) set({ replyDraft: { key, text: quote, own } })
}

export const cancelReply = () => set({ replyDraft: null })

export const openSetup = () => set({ setupOpen: true })
export const closeSetup = () => set({ setupOpen: false })

/** Rebuild a bot's connection from scratch (all offline bots when no id). */
export function reconnectBot(botId?: string) {
  if (botId) set(s => ({ statuses: { ...s.statuses, [botId]: { botId, state: 'connecting', detail: 'Reconnecting…' } } }))
  return hermes.reconnect(botId).catch(err => console.warn('reconnect failed', err))
}

export function toggleRoutine() {
  savePrefs({ showRoutine: !state.showRoutine })
  set(s => ({ showRoutine: !s.showRoutine }))
}

export const lastBotId = () => prefs.lastBot

// ─── boot ───────────────────────────────────────────────────────────────────────────────────────

export async function boot() {
  const config = await hermes.config()
  const statuses = Object.fromEntries((await hermes.statuses()).map(s => [s.botId, s]))
  const bots: Record<string, Bot> = {}
  const sessions: State['sessions'] = {}
  const keys = new Set(config.bots.map(sidebarKey))
  void pruneHistory(keys)
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i)
      if (key?.startsWith(SIDEBAR_PREFIX) && !keys.has(key)) localStorage.removeItem(key)
    }
  } catch { /* storage unavailable */ }
  for (const b of config.bots) {
    const cached = readSidebar(b)
    bots[b.id] = {
      id: b.id, canonical: cached?.canonical, name: cached?.name ?? b.name ?? b.transport.profile,
      color: cached?.color ?? b.color ?? 'hsl(45 90% 60%)'
    }
    if (cached) sessions[b.id] = cached.rows
  }
  set({ config, statuses, bots, sessions })

  hermes.onEvent(onEvent)
  hermes.onOpenChat(openFromNotice)
  hermes.onRequest(onServerRequest)
  hermes.onStatus(st => {
    const was = state.statuses[st.botId]?.state
    if (st.state !== 'ready') dropPrompt(p => p.botId === st.botId && !!p.requestId)
    set(s => ({ statuses: { ...s.statuses, [st.botId]: st } }))
    if (st.state === 'ready') {
      scheduleRefresh(st.botId, 50)
      if (was !== 'ready') void loadModelOptions(st.botId)
      // Back after a drop: a new socket has no session subscriptions, so re-open this bot's loaded
      // chats to get live replies (and anything that arrived while offline).
      if (was && was !== 'ready') {
        forgetCatalog(st.botId)
        for (const t of Object.values(state.threads)) {
          if (t.botId === st.botId && t.liveId) void attach(t.key, t.botId, t.liveId)
        }
      }
      for (const [key, row] of waitingForBot) {
        if (row.botId !== st.botId) continue
        waitingForBot.delete(key)
        void attach(key, st.botId, row.resumeId)
      }
    }
  })

  // The network came back: retry anything offline right away instead of waiting on backoff.
  window.addEventListener('online', () => void hermes.reconnect().catch(() => undefined))

  for (const b of config.bots) {
    if (statuses[b.id]?.state === 'ready') {
      scheduleRefresh(b.id, 50)
      void loadModelOptions(b.id)
    }
  }
  setInterval(() => config.bots.forEach(b => scheduleRefresh(b.id, 0)), 45_000)

  window.addEventListener('focus', () => {
    set({ windowFocused: true })
    const k = focusedKey()
    if (k) markSeen(k)
  })
  window.addEventListener('blur', () => set({ windowFocused: false }))

  const first = prefs.lastBot && config.bots.some(b => b.id === prefs.lastBot) ? prefs.lastBot : config.bots[0]?.id
  if (first) openBot(first)
}

// ─── workstreams ───────────────────────────────────────────────────────────────────────────────

const ACTIVE_WORK = ['starting', 'running', 'needs_you', 'waiting', 'ready']
/** Conduit's own rule (work_store `is_active`): an active status and not closed. Closing a workstream
 *  leaves its status as it was (often "ready"), so `closedAt` decides whether it still needs you. */
export const isActiveWork = (w: Workstream) => ACTIVE_WORK.includes(w.status) && !w.closedAt

const workReads = new Map<string, number>()

export async function resolveWorkstream(botId: string, ref: string) {
  const key = threadKey(botId, ref)
  const row = state.workstreams[botId]?.find(w => w.ref === ref)
  if (!row?.canResolve || row.closedAt || state.resolutions[key] === true) return
  set(s => ({ resolutions: { ...s.resolutions, [key]: true } }))
  try {
    const result = await hermes.resolveWorkstream(botId, ref)
    set(s => ({
      resolutions: { ...s.resolutions, [key]: undefined },
      workstreams: {
        ...s.workstreams,
        [botId]: s.workstreams[botId].map(w => w.ref === ref ? { ...w, ...result, canResolve: false } : w)
      }
    }))
  } catch (err) {
    set(s => ({ resolutions: { ...s.resolutions, [key]: (err as Error).message || 'Could not resolve. Try again.' } }))
  }
  // A refusal can mean another client already closed it or a new run started.
  await loadWorkstreams(botId)
}

/** Refresh a bot's workstreams. A bot without the Conduit plugin just gets an empty list; a failed
 *  read keeps whatever was shown before. */
export async function loadWorkstreams(botId: string) {
  // A slow poll started before a resolution must not replace its refresh.
  const read = (workReads.get(botId) ?? 0) + 1
  workReads.set(botId, read)
  try {
    const list = await hermes.workstreams(botId)
    if (workReads.get(botId) !== read) return
    // Both timestamps come from the bot. A real reopen updates the work after closure.
    const previous = new Map(state.workstreams[botId]?.map(w => [w.ref, w]))
    const rows = list.map(w => {
      const prior = previous.get(w.ref)
      return prior?.closedAt && !w.closedAt && w.updatedAt < prior.closedAt ? prior : w
    })
    set(s => ({ workstreams: { ...s.workstreams, [botId]: rows } }))
  } catch {
    /* offline or unreadable: keep the last list */
  }
}

// ─── kanban ─────────────────────────────────────────────────────────────────────────────────────

export function hostLabel(transport: BotConfig['transport']) {
  return transport.kind === 'ssh' ? transport.host : 'This Mac'
}

/** Kanban boards live on a host and every profile there shares them, so bots are grouped by host. */
export function hostKey(botId: string, s: State = state): string {
  const t = s.config?.bots.find(b => b.id === botId)?.transport
  return !t ? botId : t.kind === 'ssh' ? `ssh:${t.host}` : 'local'
}

/** The bot whose view (chat, Bot Chat or board) is on screen. */
export function viewBot(s: State = state): string | undefined {
  const v = s.view
  if (!v) return undefined
  return v.kind === 'session' ? s.threads[v.key]?.botId : v.botId
}

/** One bot per host to read its boards through, preferring one that's online. */
export function kanbanHosts(s: State = state): { key: string; label: string; botId: string; bots: string[] }[] {
  const hosts = new Map<string, { key: string; label: string; botId: string; bots: string[] }>()
  for (const b of s.config?.bots ?? []) {
    const key = hostKey(b.id, s)
    const name = s.bots[b.id]?.name ?? b.name ?? b.id
    const h = hosts.get(key)
    if (!h) {
      hosts.set(key, { key, label: hostLabel(b.transport), botId: b.id, bots: [name] })
      continue
    }
    h.bots.push(name)
    if (s.statuses[h.botId]?.state !== 'ready' && s.statuses[b.id]?.state === 'ready') h.botId = b.id
  }
  return [...hosts.values()]
}

/** Hermes names things by profile (`default`, `research`); this turns a profile on `botId`'s host into
 *  the name of the bot that runs it, else the profile's own display name in Hermes, else the profile. */
export function profileNamer(botId: string, s: State = state): (profile: string) => string {
  const host = hostKey(botId, s)
  const names = new Map<string, string>()
  for (const b of s.config?.bots ?? []) {
    if (hostKey(b.id, s) === host) names.set(b.transport.profile, s.bots[b.id]?.name ?? b.name ?? b.transport.profile)
  }
  const titles = s.profileTitles[host] ?? {}
  return profile => {
    const p = profile.replace(/^@/, '')
    return names.get(p) ?? titles[p] ?? p
  }
}

/** Open the Kanban board, on the host of the bot in view unless another bot is given, optionally with
 *  one task open. */
export function openKanban(botId?: string, focus?: { board: string; taskId: string }) {
  const id = botId ?? viewBot() ?? prefs.lastBot ?? state.config?.bots[0]?.id
  if (!id) return
  const host = kanbanHosts().find(h => h.key === hostKey(id))
  set({ view: { kind: 'kanban', botId: host?.botId ?? id }, kanbanFocus: focus ?? null })
}

export const openBotSettings = (botId: string, tab: BotSettingsTab = 'profile') =>
  void hermes.openPreferences({ botId, tab })

// The settings renderer shares the main process's gateways. Never subscribe to
// chat transcripts, handle agent prompts, or send notifications in this window.
export const refreshSettingsBot = (botId: string) => refreshBot(botId, true)
function setSettingsConfig(config: AppConfig) {
  const bots: Record<string, Bot> = {}
  for (const b of config.bots) {
    if (state.bots[b.id] && state.config?.bots.some(prev => sidebarKey(prev) === sidebarKey(b))) {
      bots[b.id] = state.bots[b.id]
      continue
    }
    const cached = readSidebar(b)
    bots[b.id] = {
      id: b.id,
      name: cached?.name ?? b.name ?? b.transport.profile,
      color: cached?.color ?? b.color ?? 'hsl(45 90% 60%)'
    }
  }
  set({ config, bots })
}

export async function bootSettings() {
  const config = await hermes.config()
  setSettingsConfig(config)
  hermes.onSettingsConfig(setSettingsConfig)
  hermes.onEvent(({ botId, event }) => {
    if (event.type === 'connection.update') connectionEvent(botId, event.session_id, event.type, event.payload)
  })
  hermes.onStatus(st => {
    set(s => ({ statuses: { ...s.statuses, [st.botId]: st } }))
    if (st.state === 'ready') void refreshSettingsBot(st.botId)
  })
  const statuses = await hermes.statuses()
  set(s => ({ statuses: { ...Object.fromEntries(statuses.map(st => [st.botId, st])), ...s.statuses } }))
  for (const b of config.bots) if (state.statuses[b.id]?.state === 'ready') void refreshSettingsBot(b.id)
}

export const clearKanbanFocus = () => state.kanbanFocus && set({ kanbanFocus: null })

export async function loadKanbanBoards(botId: string) {
  try {
    const boards = await hermes.kanbanBoards(botId)
    set(s => ({ kanbanBoards: { ...s.kanbanBoards, [hostKey(botId)]: boards } }))
    return boards
  } catch (err) {
    set(s => ({ kanbanBoards: { ...s.kanbanBoards, [hostKey(botId)]: s.kanbanBoards[hostKey(botId)] ?? [] } }))
    throw err
  }
}

export function toggleWorkstreams(open = !state.showWorkstreams) {
  savePrefs({ showWorkstreams: open })
  set({ showWorkstreams: open })
}
