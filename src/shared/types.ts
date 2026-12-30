/** Types shared by main, preload and renderer. */
import type { Transport } from '../main/transport'

export type { Transport }

export interface BotConfig {
  /** Stable id used for local state (unread markers, last-used). */
  id: string
  /** Fallback display name; the profile's own display name wins when it has one. */
  name?: string
  /** Fallback colour (any CSS colour); the profile's Bot Mode colour wins. */
  color?: string
  transport: Transport
}

export interface GooglePrompt {
  id: string
  product: 'gmail' | 'calendar'
  tool: string
  question: string
  message: string
  args: Record<string, unknown>
}

export interface AppConfig {
  googleApproval?: { botId: string; host: string; owner: string }
  bots: BotConfig[]
  /** Session sources hidden from the Chats list unless "show routine runs" is on. */
  hiddenSources?: string[]
}

export type ConnState = 'connecting' | 'ready' | 'reconnecting' | 'error'

export interface BotStatus {
  botId: string
  state: ConnState
  detail?: string
}

export interface GatewayEventEnvelope {
  botId: string
  event: { type: string; session_id?: string; payload?: any; replayed?: boolean }
}

export interface ServerRequestEnvelope {
  botId: string
  id: string
  method: string
  params: Record<string, any>
}

/** Result of looking for Hermes on this Mac or on an SSH host (setup flow). */
export interface SetupScan {
  ok: boolean
  /** Path to the `hermes` binary, when found. */
  hermes: string | null
  version: string | null
  /** Profile names on disk ("default" plus ~/.hermes/profiles/*). */
  profiles: string[]
  error?: string
  /** What to do about the error, in one sentence. */
  hint?: string
  /** A command that fixes it, shown copyable. */
  command?: string
  /** Offer the Hermes Agent install guide. */
  install?: boolean
}

/** One of a bot's workstreams (Conduit plugin): a task it runs in its own, usually hidden, session. */
export interface Workstream {
  ref: string
  /** starting | running | needs_you | waiting | ready | done | failed | stopped | interrupted */
  status: string
  sessionId: string
  title: string
  steps: { step: string; state: string }[]
  lastResult: string
  error: string
  createdAt: number
  updatedAt: number
  closedAt: number
  canResolve?: boolean
}

/** A Hermes Kanban board on a bot's host (boards are shared by every profile on that host). */
export interface KanbanBoardInfo {
  slug: string
  name: string
  /** Hermes's active board, the one new tasks land on. */
  current: boolean
  /** Live tasks (archived ones excluded). */
  total: number
  /** Tasks per status. */
  counts: Record<string, number>
}

export interface KanbanCard {
  id: string
  title: string
  status: string
  assignee: string
  priority: number
  createdAt: number
  /** When the current run started (running tasks). */
  runStartedAt: number
  completedAt: number
  /** The latest run's hand-off summary, a short preview. */
  summary: string
  comments: number
  parents: number
  children: number
  /** Hermes's health warnings for the task (stuck, failing, …). */
  warnings: { count: number; severity: string } | null
  /** Why it's blocked: dependency, human, … */
  blockKind: string
}

export interface KanbanBoard {
  /** In Hermes's workflow order: triage, todo, scheduled, ready, running, blocked, review, done. */
  columns: { status: string; cards: KanbanCard[] }[]
  /** Server clock, seconds. */
  now: number
}

export interface KanbanTaskDetail {
  card: KanbanCard
  body: string
  result: string
  /** The latest run's full summary. */
  summary: string
  createdBy: string
  lastError: string
  parents: { id: string; title: string; status: string }[]
  children: { id: string; title: string; status: string }[]
  comments: { author: string; body: string; at: number }[]
  runs: { id: number; profile: string; status: string; outcome: string; summary: string; error: string; startedAt: number; endedAt: number }[]
  diagnostics: { severity: string; title: string; detail: string }[]
}

/** One row of a native context menu. */
export interface ContextMenuItem {
  id?: string
  label?: string
  enabled?: boolean
  separator?: boolean
}

export interface ReplyNotice {
  botId: string
  sessionId: string
  title: string
  subtitle?: string
  body: string
}

export interface AppPreferences {
  theme: 'light' | 'dark' | 'system'
  notifications: boolean
  previews: boolean
  autoPinNewChats: boolean
}

export type MenuCommand = 'new-chat' | 'search' | 'manage-bots'
export type BotSettingsTab = 'connections' | 'profile' | 'soul' | 'skills' | 'tools'
export interface SettingsTarget { botId: string; tab: BotSettingsTab }

export interface HermesBridge {
  googlePending(): Promise<GooglePrompt[]>
  onGooglePending(cb: (cards: GooglePrompt[]) => void): () => void
  googleAnswer(ids: string[], allow: boolean): Promise<void>
  manageBots(): void
  openPreferences(target?: SettingsTarget): Promise<void>
  settingsReady(): Promise<SettingsTarget | null>
  onSettingsConfig(cb: (config: AppConfig) => void): () => void
  onSettingsTarget(cb: (target: SettingsTarget) => void): () => void
  onProfileSaved(cb: (botId: string) => void): () => void
  preferences(): Promise<AppPreferences>
  savePreferences(next: AppPreferences): Promise<AppPreferences>
  onMenuCommand(cb: (command: MenuCommand) => void): () => void
  openAuthorization(url: string): Promise<void>
  startMcp(botId: string, name: string): Promise<{ session_id: string; auth_url: string }>
  endMcp(botId: string, name: string, sessionId: string, cancel: boolean): Promise<void>
  config(): Promise<AppConfig>
  request<T = any>(botId: string, method: string, params?: Record<string, unknown>): Promise<T>
  respond(botId: string, requestId: string, result: Record<string, unknown>): Promise<void>
  /** Store an image on the bot's gateway host; returns the gateway-visible path for `attachments`. */
  uploadImage(botId: string, dataUrl: string, filename: string): Promise<{ path: string; mime: string }>
  /** Setup flow: look for Hermes here / on a host, list ~/.ssh/config hosts, save the bot list. */
  setupScanLocal(): Promise<SetupScan>
  setupScanRemote(host: string): Promise<SetupScan>
  setupSshHosts(): Promise<string[]>
  /** Writes ~/.hermes-chan/config.json, reconnects every bot and reloads the window. */
  setupSave(bots: BotConfig[]): Promise<void>
  /** Saves a new order for the configured bots (ids, first to last); connections stay up. */
  reorderBots(ids: string[]): Promise<void>
  /** Rebuild a bot's connection from scratch (or every offline bot when omitted). */
  reconnect(botId?: string): Promise<void>
  /** Hermes Desktop's favourite models (`provider::model`) and per-model presets. */
  desktopModelPrefs(): Promise<{
    favorites: string[]
    presets: Record<string, { fast?: boolean; effort?: string; serviceTier?: string }>
  }>
  /** Read a gateway-visible file back as a data URL. */
  readDataUrl(botId: string, filePath: string): Promise<string>
  /** Save a file on the bot's machine into ~/Downloads (shown in Finder); returns where it went. */
  saveFile(botId: string, filePath: string): Promise<string>
  /** The bot's workstreams from the Conduit plugin's registry ([] when it has none). */
  workstreams(botId: string): Promise<Workstream[]>
  resolveWorkstream(botId: string, ref: string): Promise<Pick<Workstream, 'status' | 'closedAt'>>
  /** Recent conversations plus all pins, with routine runs excluded before paging. */
  recentSessions(botId: string): Promise<Record<string, any>[]>
  historyPage(botId: string, sessionId: string, cursor?: string | number): Promise<{
    messages: Record<string, any>[]
    cursor: string | number | null
  }>
  /** Read-only views of Hermes Kanban on the bot's host, from its dashboard API. */
  kanbanBoards(botId: string): Promise<KanbanBoardInfo[]>
  kanbanBoard(botId: string, board: string): Promise<KanbanBoard>
  kanbanTask(botId: string, board: string, taskId: string): Promise<KanbanTaskDetail>
  /** Comment on a task, and with `unblock` send a blocked task back to the queue. */
  kanbanReply(botId: string, board: string, taskId: string, body: string, unblock: boolean): Promise<void>
  onEvent(cb: (e: GatewayEventEnvelope) => void): () => void
  onRequest(cb: (r: ServerRequestEnvelope) => void): () => void
  onStatus(cb: (s: BotStatus) => void): () => void
  /** A finished reply while the window is in the background: bounce the dock icon and post a
   *  notification (skipped by the main process if the window has focus). */
  notify(n: ReplyNotice): void
  /** The user clicked a reply notification: open that chat. */
  onOpenChat(cb: (target: { botId: string; sessionId: string }) => void): () => void
  statuses(): Promise<BotStatus[]>
  openExternal(url: string): void
  /** Show a native context menu at the pointer; the picked item's id, or null. */
  contextMenu(items: ContextMenuItem[]): Promise<string | null>
  configPath(): Promise<string>
}
