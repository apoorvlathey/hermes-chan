/** App state + all gateway plumbing for the renderer. A tiny external store (no deps) read with
 *  `useStore(selector)`. Threads are keyed `${botId}:${rootSessionId}`. */
import { useRef, useSyncExternalStore } from 'react'

import type { AppConfig, BotStatus, GatewayEventEnvelope, KanbanBoardInfo, ServerRequestEnvelope, Workstream } from '../../shared/types'
import { hermes } from './bridge'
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
  loading: boolean
  items: Item[]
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
  kind: 'approval' | 'clarify'
  /** Canonical gateways: event-borne prompts answered over RPC. */
  promptId?: string
  generation?: number
  /** Legacy path: a server→client JSON-RPC request answered over the same socket. */
  requestId?: string
  command?: string
  description?: string
  question?: string
  questions?: { qid: string; question: string; choices?: string[] | null }[]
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
  seen: Record<string, number>
  showRoutine: boolean
  /** Local order of pinned rows (row keys); the pin itself lives on the session in Hermes. */
  pinOrder: string[]
  /** The bots/setup screen is open over the app. */
  setupOpen: boolean
  search: string
  windowFocused: boolean
  /** Each bot's workstreams (Conduit plugin), when loaded. */
  workstreams: Record<string, Workstream[]>
  /** The workstreams panel on the right is open. */
  showWorkstreams: boolean
  /** Kanban boards per host (see `hostKey`), when loaded. */
  kanbanBoards: Record<string, KanbanBoardInfo[]>
  /** A task to open when the board next shows (from a Kanban update in a chat). */
  kanbanFocus: { board: string; taskId: string } | null
  /** The bot settings sheet, when open: which bot and which section. */
  botSettings: { botId: string; tab: BotSettingsTab } | null
  /** Every Hermes profile's display name, per host: names Kanban assignees that aren't our bots. */
  profileTitles: Record<string, Record<string, string>>
}

export type BotSettingsTab = 'profile' | 'soul' | 'skills' | 'tools'

// ─── store core ─────────────────────────────────────────────────────────────────────────────────

const SEEN_KEY = 'hermes-chan.seen.v1'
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
  seen: readJson(SEEN_KEY, {}),
  showRoutine: prefs.showRoutine ?? false,
  pinOrder: readJson<string[]>(PIN_ORDER_KEY, []),
  setupOpen: false,
  search: '',
  windowFocused: document.hasFocus(),
  workstreams: {},
  showWorkstreams: prefs.showWorkstreams ?? true,
  kanbanBoards: {},
  kanbanFocus: null,
  botSettings: null,
  profileTitles: {}
}

const listeners = new Set<() => void>()

function set(patch: Partial<State> | ((s: State) => Partial<State>)) {
  const next = typeof patch === 'function' ? patch(state) : patch
  state = { ...state, ...next }
  if ('seen' in next) localStorage.setItem(SEEN_KEY, JSON.stringify(state.seen))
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

export const isUnread = (key: string, lastActive: number, s: State = state) => {
  if (s.windowFocused && focusedKey(s) === key) return false
  const seen = s.seen[key]
  return seen !== undefined && lastActive > seen + 1
}

export const botUnread = (bot: Bot, s: State = state) =>
  bot.canonical ? isUnread(threadKey(bot.id, bot.canonical.id), bot.canonical.lastActive, s) : false

export const botBusy = (botId: string, s: State = state) =>
  Object.values(s.threads).some(t => t.botId === botId && t.running)

function markSeen(key: string, ts = Date.now() / 1000) {
  if ((state.seen[key] ?? 0) >= ts) return
  set(s => ({ seen: { ...s.seen, [key]: ts } }))
}

/** Unread chats in the sidebar (pinned and listed). */
export function unreadSessions(s: State = state): SessionRow[] {
  return [...pinnedSessions(s), ...visibleSessions(s)].filter(r => isUnread(r.key, r.lastActive, s))
}

/** Mark every unread chat in the sidebar as read. */
export function markAllRead() {
  const rows = unreadSessions()
  if (!rows.length) return
  set(s => ({ seen: { ...s.seen, ...Object.fromEntries(rows.map(r => [r.key, Math.max(r.lastActive, Date.now() / 1000)])) } }))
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

async function refreshBot(botId: string) {
  const cfg = state.config?.bots.find(b => b.id === botId)
  if (!cfg) return
  const profile = cfg.transport.profile
  try {
    const pinSnapshot = new Map(pinVersions)
    const profiles = await hermes.request<{ profiles: any[] }>(botId, 'profiles.list', {})
    const p = profiles.profiles.find(x => x.name === profile) ?? profiles.profiles.find(x => x.is_default)
    const meta = p?.ui_meta?.['hermes-bots'] ?? {}
    const canon = p?.canonical_session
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
    set(s => ({
      bots: { ...s.bots, [botId]: bot },
      profileTitles: { ...s.profileTitles, [hostKey(botId, s)]: titles }
    }))

    if (p?.has_avatar && !avatarRequested.has(botId)) {
      avatarRequested.add(botId)
      hermes
        .request<{ data?: string }>(botId, 'profiles.get_asset', { name: p.name, asset: 'avatar' })
        .then(a => a.data && set(s => ({ bots: { ...s.bots, [botId]: { ...s.bots[botId], avatar: a.data } } })))
        .catch(() => avatarRequested.delete(botId))
    }

    // Dashboard history filters cron before LIMIT. The live feed adds running state,
    // recent routines and sessions that have not reached storage yet.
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

    // First sight of a row: treat as already read so a fresh install isn't a wall of dots.
    const seen = { ...state.seen }
    let seenChanged = false
    const prime = (key: string, ts: number) => {
      if (seen[key] === undefined) {
        seen[key] = ts
        seenChanged = true
      }
    }
    rows.forEach(r => prime(r.key, r.lastActive))
    if (bot.canonical) prime(threadKey(botId, bot.canonical.id), bot.canonical.lastActive)

    set(s => ({
      sessions: { ...s.sessions, [botId]: rows },
      ...(seenChanged ? { seen } : {})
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

function mapMessages(messages: any[]): Item[] {
  const out: Item[] = []
  for (const m of messages) {
    const ts = m.timestamp ?? undefined
    if (m.role === 'user') {
      const raw = typeof m.display_content === 'string' ? m.display_content : textOf(m)
      if (m.display_kind === 'hidden' || !raw) continue
      const done = backgroundDone(m, raw)
      if (done) {
        out.push({ kind: 'background', id: nid(), ts, ...done })
        continue
      }
      const updates = kanbanUpdates(m, raw)
      if (updates) {
        out.push({ kind: 'kanban', id: nid(), ts, updates })
        continue
      }
      const report = cronReport(m, raw)
      const output = report ? null : cronOutput(m, raw)
      const passed = report || output ? null : handoff(raw)
      if (output) {
        out.push({ kind: 'cron', id: nid(), ts, job: humanJobName(output.jobName), text: output.text, failed: output.failed })
      } else if (report) {
        out.push({ kind: 'assistant', id: nid(), text: report.text, ts, report: humanJobName(report.jobName) })
      } else if (passed) {
        out.push({ kind: 'handoff', id: nid(), ts, ...passed })
      } else if (m.display_kind === 'steer') {
        // A message you sent while the bot was working, delivered into its running turn.
        const shown = userDisplay(unwrapSteer(raw))
        if (shown?.text || shown?.images.length) out.push(userItem(shown, ts))
      } else if (m.display_kind && m.display_kind !== 'user') {
        const text = raw.replace(/^\[INTERNAL NOTIFICATION[^\]]*\]\s*$/gm, '').trim()
        if (text) out.push({ kind: 'note', id: nid(), text, ts })
      } else {
        const shown = userDisplay(typedAsk(m) ?? raw)
        if (shown && (shown.text || shown.images.length)) {
          out.push(userItem(shown, ts))
        }
      }
    } else if (m.role === 'assistant') {
      const text = textOf(m)
      if (text.trim() && !isSilentReply(text)) out.push({ kind: 'assistant', id: nid(), text, ts })
    } else if (m.role === 'tool') {
      out.push({ kind: 'tool', id: nid(), tool: toolFromLabels(m), ts })
    } else if (m.display_kind) {
      const text = textOf(m)
      if (text) out.push({ kind: 'note', id: nid(), text, ts })
    }
  }
  return out
}

// ─── opening threads ────────────────────────────────────────────────────────────────────────────

async function attach(key: string, botId: string, resumeId: string) {
  try {
    const res = await hermes.request<any>(botId, 'session.resume', { session_id: resumeId })
    const items = mapMessages(res.messages ?? [])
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
    const pa = res.pending_approval
    if (pa?.request_id) {
      addPrompt({ key: `${botId}:${pa.request_id}`, botId, sessionId: res.session_id, kind: 'approval', requestId: pa.request_id, command: pa.command, description: pa.description, choices: pa.choices })
    }
  } catch (err) {
    patchThread(key, () => ({ loading: false, error: (err as Error).message }))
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
  return true
}

export function openBot(botId: string) {
  savePrefs({ lastBot: botId })
  set({ view: { kind: 'bot', botId } })
  const bot = state.bots[botId]
  if (!bot?.canonical) {
    const key = `${botId}:botchat`
    ensureThread(key, { botId, isBotChat: true, loading: false, title: 'Bot Chat' })
    return
  }
  const key = threadKey(botId, bot.canonical.id)
  markSeen(key)
  if (ensureThread(key, { botId, rootId: bot.canonical.id, isBotChat: true, title: 'Bot Chat' })) {
    void attach(key, botId, bot.canonical.resumeId)
  }
}

export function openSession(row: SessionRow) {
  if (row.draft) {
    set({ view: { kind: 'new', botId: row.botId, key: row.key } })
    return
  }
  set({ view: { kind: 'session', key: row.key } })
  markSeen(row.key, Math.max(row.lastActive, Date.now() / 1000))
  if (ensureThread(row.key, { botId: row.botId, rootId: row.id, title: row.title })) {
    void attach(row.key, row.botId, row.resumeId)
  }
}

/** Find the bot that owns `profile` (preferring the one the link was clicked in). */
function botForProfile(profile: string | undefined, fromBotId?: string): string | undefined {
  const bots = state.config?.bots ?? []
  const from = bots.find(b => b.id === fromBotId)
  if (!profile || from?.transport.profile === profile) return from?.id ?? bots[0]?.id
  return bots.find(b => b.transport.profile === profile)?.id ?? from?.id
}

/** Look up a session row anywhere in the loaded lists. */
export function findSession(id: string): SessionRow | undefined {
  for (const rows of Object.values(state.sessions)) {
    const hit = rows.find(r => r.id === id || r.resumeId === id)
    if (hit) return hit
  }
  return undefined
}

/** Open a session referenced from a message (`conduit://session/<id>?profile=…`, `@session:<id>`). Works for
 *  sessions hidden from the list too (worker / routine runs): resume takes any id the gateway knows. */
export function openSessionRef(id: string, profile?: string, fromBotId?: string, title = '') {
  const bot = state.bots[fromBotId ?? '']
  if (bot?.canonical && (bot.canonical.id === id || bot.canonical.resumeId === id)) return openBot(bot.id)
  const known = findSession(id)
  if (known) return openSession(known)
  const botId = botForProfile(profile, fromBotId)
  if (!botId) return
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
  threads[key] = { key, botId: id, title: '', isBotChat: false, loading: false, items: [], running: false, thinking: false }
  set({ threads, view: { kind: 'new', botId: id, key }, search: '' })
}

export function setNewChatBot(botId: string) {
  newChat(botId)
}

// ─── sending ────────────────────────────────────────────────────────────────────────────────────

export async function send(text: string, drafts: Draft[] = []) {
  const v = state.view
  const key = focusedKey()
  if (!v || !key || (!text.trim() && !drafts.length)) return
  const botId = v.kind === 'session' ? state.threads[key]?.botId : v.botId
  if (!botId) return
  if (!state.threads[key]) return

  // `/status`, `/skill-name …`: run it rather than sending it to the model as text.
  const slash = !drafts.length && !state.replyDraft ? parseSlash(text) : null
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
  const created = await hermes.request<any>(botId, 'session.create', pick.params)
  const liveId = created.session_id as string
  await applyFastAfterCreate(botId, liveId, pick.fast)
  // Bot Mode finds a bot's forever-chat by this exact title.
  if (t.isBotChat) await hermes.request(botId, 'session.title', { session_id: liveId, title: 'Bot Chat' }).catch(() => undefined)
  const rootId = (created.stored_session_id || created.info?.stored_session_id || liveId) as string
  const finalKey = threadKey(botId, rootId)
  t = state.threads[key]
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
      live: { ...s.live, [`${botId}:${liveId}`]: finalKey },
      view: t.isBotChat || focusedKey(s) !== key ? s.view : { kind: 'session', key: finalKey },
      ...(!t.isBotChat ? { sessions: { ...s.sessions, [botId]: [row, ...(s.sessions[botId] ?? []).filter(r => r.key !== finalKey)] } } : {}),
      seen: { ...s.seen, [finalKey]: Date.now() / 1000 },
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

export async function answerPrompt(p: Prompt, answer: string | Record<string, string>) {
  dropPrompt(x => x.key === p.key)
  if (p.requestId && !p.promptId) {
    const result = p.kind === 'approval' ? { choice: answer } : { answers: answer }
    await hermes.respond(p.botId, p.requestId, result)
    return
  }
  const method = p.kind === 'approval' ? 'approval.respond' : 'clarify.respond'
  const field = p.kind === 'approval' ? 'choice' : 'answer'
  const value = typeof answer === 'string' ? answer : Object.values(answer)[0] ?? ''
  await hermes
    .request(p.botId, method, { session_id: p.sessionId, execution_generation: p.generation, prompt_id: p.promptId, [field]: value })
    .catch(err => console.warn('prompt answer failed', err))
}

function onServerRequest(r: ServerRequestEnvelope) {
  const sid = String(r.params.session_id ?? '')
  if (r.method === 'approval') {
    addPrompt({ key: `${r.botId}:${r.id}`, botId: r.botId, sessionId: sid, kind: 'approval', requestId: r.id, command: r.params.command, description: r.params.description, choices: r.params.choices })
  } else if (r.method === 'clarify') {
    addPrompt({ key: `${r.botId}:${r.id}`, botId: r.botId, sessionId: sid, kind: 'clarify', requestId: r.id, questions: r.params.questions })
  } else {
    // Secrets, sudo, vault, previews: not supported here; decline so the agent isn't stuck.
    void hermes.respond(r.botId, r.id, {})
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
  const row = findSession(sid)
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
  if (type === 'approval.request' || type === 'clarify.request') {
    addPrompt({
      key: `${botId}:${payload.prompt_id}`,
      botId,
      sessionId: sid ?? '',
      kind: type === 'approval.request' ? 'approval' : 'clarify',
      promptId: payload.prompt_id,
      generation: payload.execution_generation,
      command: payload.command,
      description: payload.description,
      question: payload.question,
      choices: payload.choices
    })
    return
  }
  if (type === 'approval.settled' || type === 'clarify.settled') {
    dropPrompt(p => p.botId === botId && p.promptId === payload.prompt_id)
    return
  }
  if (type === 'request.cancel') {
    dropPrompt(p => p.botId === botId && p.requestId === payload.id)
    return
  }

  if (!sid) return
  noteFence(botId, sid, payload?.revision, (event as { execution_generation?: number }).execution_generation)
  const key = state.live[`${botId}:${sid}`]
  if (!key) {
    if (type === 'message.complete') {
      notifyReply(botId, sid, payload)
      scheduleRefresh(botId)
    }
    return
  }

  switch (type) {
    case 'message.start': {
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
      if (done && !done.localTurn && done.liveId) void attach(key, botId, done.liveId)
      patchThread(key, () => ({ localTurn: false }))
      if (state.windowFocused && focusedKey() === key) markSeen(key)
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
  for (const b of config.bots) {
    bots[b.id] = { id: b.id, name: b.name ?? b.transport.profile, color: b.color ?? 'hsl(45 90% 60%)' }
  }
  set({ config, statuses, bots })

  hermes.onEvent(onEvent)
  hermes.onOpenChat(openFromNotice)
  hermes.onRequest(onServerRequest)
  hermes.onStatus(st => {
    const was = state.statuses[st.botId]?.state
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
  if (first) {
    set({ view: { kind: 'bot', botId: first } })
    // Open once the bot's canonical chat is known.
    const tryOpen = () => {
      if (state.view?.kind === 'bot' && state.view.botId === first && state.bots[first]?.canonical) {
        openBot(first)
        return true
      }
      return false
    }
    if (!tryOpen()) {
      const unsub = (() => {
        const l = () => {
          if (state.bots[first]?.canonical || state.statuses[first]?.state === 'error') {
            listeners.delete(l)
            if (state.view?.kind === 'bot' && state.view.botId === first) openBot(first)
          }
        }
        listeners.add(l)
        return () => listeners.delete(l)
      })()
      setTimeout(unsub, 60_000)
    }
  }
}

// ─── workstreams ───────────────────────────────────────────────────────────────────────────────

const ACTIVE_WORK = ['starting', 'running', 'needs_you', 'waiting', 'ready']
/** Conduit's own rule (work_store `is_active`): an active status and not closed. Closing a workstream
 *  leaves its status as it was (often "ready"), so `closedAt` decides whether it still needs you. */
export const isActiveWork = (w: Workstream) => ACTIVE_WORK.includes(w.status) && !w.closedAt

/** Refresh a bot's workstreams. A bot without the Conduit plugin just gets an empty list; a failed
 *  read keeps whatever was shown before. */
export async function loadWorkstreams(botId: string) {
  try {
    const list = await hermes.workstreams(botId)
    set(s => ({ workstreams: { ...s.workstreams, [botId]: list } }))
  } catch {
    /* offline or unreadable: keep the last list */
  }
}

// ─── kanban ─────────────────────────────────────────────────────────────────────────────────────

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
      hosts.set(key, { key, label: b.transport.kind === 'ssh' ? b.transport.host : 'This Mac', botId: b.id, bots: [name] })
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

export const openBotSettings = (botId: string, tab: BotSettingsTab = 'profile') => set({ botSettings: { botId, tab } })
export const closeBotSettings = () => set({ botSettings: null })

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
