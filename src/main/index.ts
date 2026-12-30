import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { app, BrowserWindow, ipcMain, Menu, Notification, powerMonitor, shell } from 'electron'

import type { AppConfig, BotConfig, BotStatus, ContextMenuItem, GatewayEventEnvelope, MenuCommand, ReplyNotice, ServerRequestEnvelope } from '../shared/types'
import { disposeOAuth, endMcp, openAuthorization, startMcp } from './authorization'
import { watchGoogle } from './googleApprovals'
import { BotConnection, friendlyError } from './bots'
import { CONFIG_PATH, loadConfig, saveConfig } from './config'
import { kanbanBoard, kanbanBoards, kanbanReply, kanbanTask } from './kanban'
import { canvasColor, initializePreferences, openPreferences, preferences, sendToSettings } from './preferences'
import { scanLocal, scanRemote, sshHosts } from './setup'
import { closeTransports } from './transport'
import { listWorkstreams, resolveWorkstream } from './workstreams'

/** `HERMESCHAN_DEMO=1` (pnpm demo): fake backend in the renderer, no gateway connections, and a
 *  separate userData folder so demo unread/pin state never mixes with the real app's. */
const DEMO = process.env.HERMESCHAN_DEMO === '1' || process.env.HERMESCHAN_DEMO === 'onboarding'
/** `HERMESCHAN_DEMO=onboarding` starts the demo on its first-run setup screen. */
const DEMO_Q = process.env.HERMESCHAN_DEMO === 'onboarding' ? 'onboarding' : '1'
if (DEMO) app.setPath('userData', path.join(os.homedir(), '.hermes-chan', 'demo-userdata'))
// A custom config folder also gets its own unread/pin state.
else if (process.env.HERMESCHAN_HOME) app.setPath('userData', path.join(process.env.HERMESCHAN_HOME, 'userdata'))

let config: AppConfig = DEMO ? { bots: [] } : loadConfig()
const bots = new Map<string, BotConnection>()
let win: BrowserWindow | null = null

const send = (channel: string, payload: unknown) => {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
}

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 760,
    minHeight: 520,
    title: 'HermesChan',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 18 },
    backgroundColor: canvasColor(),
    webPreferences: {
      preload: path.join(import.meta.dirname, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true
    }
  })

  win.webContents.on('render-process-gone', disposeOAuth)
  win.webContents.on('did-start-navigation', (_e, _url, inPlace, main) => {
    if (main && !inPlace) disposeOAuth()
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('http://localhost') && !url.startsWith('file://')) {
      e.preventDefault()
      void shell.openExternal(url)
    }
  })

  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(`${process.env.ELECTRON_RENDERER_URL}${DEMO ? `?demo=${DEMO_Q}` : ''}`)
  else void win.loadFile(path.join(import.meta.dirname, '../renderer/index.html'), DEMO ? { query: { demo: DEMO_Q } } : undefined)
}

let google: ReturnType<typeof watchGoogle> | undefined
ipcMain.handle('google:pending', e => e.sender === win?.webContents ? google?.snapshot() ?? [] : [])
ipcMain.handle('google:answer', (e, ids: string[], allow: boolean) => {
  if (!google || e.sender !== win?.webContents || e.senderFrame !== win.webContents.mainFrame)
    throw Error('Approval unavailable')
  google.answer(ids, allow)
})
app.on('before-quit', () => google?.stop())

function startBots() {
  google?.stop()
  google = undefined
  const route = config.googleApproval
  const target = config.bots.find(b => b.id === route?.botId)?.transport
  if (!DEMO && route && target?.kind === 'ssh' && target.host === route.host && target.profile === 'default') {
    google = watchGoogle(route.host, route.owner, cards => send('google:pending', cards))
  }
  for (const bot of config.bots) {
    const conn = new BotConnection(bot, {
      event: (e: GatewayEventEnvelope) => {
        send('hermes:event', e)
        if (e.event.type === 'connection.update' && e.event.payload?.owner?.type === 'account')
          sendToSettings('hermes:event', e)
      },
      request: (r: ServerRequestEnvelope) => send('hermes:request', r),
      status: (s: BotStatus) => {
        send('hermes:status', s)
        sendToSettings('hermes:status', s)
      }
    })
    bots.set(bot.id, conn)
    conn.start()
  }
}

/** A native context menu at the pointer; resolves with the picked item's id, or null if dismissed. */
ipcMain.handle('app:context-menu', (e, items: ContextMenuItem[]) =>
  new Promise<string | null>(resolve => {
    let picked: string | null = null
    const menu = Menu.buildFromTemplate(
      (Array.isArray(items) ? items : []).map(i =>
        i.separator
          ? { type: 'separator' as const }
          : { label: String(i.label ?? ''), enabled: i.enabled !== false, click: () => (picked = String(i.id ?? '')) }
      )
    )
    const owner = BrowserWindow.fromWebContents(e.sender) ?? undefined
    // `callback` runs after the menu closes, and after the click handler when an item was picked.
    menu.popup({ window: owner, callback: () => setTimeout(() => resolve(picked), 0) })
  })
)
ipcMain.handle('hermes:config', () => config)
ipcMain.handle('setup:scan-local', () => scanLocal())
ipcMain.handle('setup:scan-remote', (_e, host: string) => scanRemote(String(host).trim()))
ipcMain.handle('setup:ssh-hosts', () => sshHosts())
ipcMain.handle('setup:save', async (_e, next: BotConfig[]) => {
  if (DEMO) return
  // Stop every current connection (and SSH masters of hosts we drop), save, start fresh, repaint.
  disposeOAuth()
  const oldHosts = new Set(config.bots.flatMap(b => (b.transport.kind === 'ssh' ? [b.transport.host] : [])))
  for (const b of bots.values()) b.stop()
  bots.clear()
  config = { ...config, bots: next }
  saveConfig(config)
  sendToSettings('preferences:config', config)
  const keep = new Set(next.flatMap(b => (b.transport.kind === 'ssh' ? [b.transport.host] : [])))
  await closeTransports([...oldHosts].filter(h => !keep.has(h)))
  startBots()
  win?.webContents.reload()
})
ipcMain.handle('hermes:reorder-bots', (_e, ids: string[]) => {
  if (DEMO || !Array.isArray(ids)) return
  const rank = (id: string) => {
    const i = ids.indexOf(id)
    return i < 0 ? ids.length : i
  }
  config = { ...config, bots: [...config.bots].sort((a, b) => rank(a.id) - rank(b.id)) }
  saveConfig(config)
  sendToSettings('preferences:config', config)
})
ipcMain.handle('hermes:config-path', () => CONFIG_PATH)
ipcMain.handle('hermes:statuses', () => [...bots.values()].map(b => b.status))
ipcMain.handle('hermes:authorize', (_e, url: string) => openAuthorization(url))
ipcMain.handle('hermes:mcp-start', (_e, botId: string, name: string) => {
  const bot = bots.get(botId)
  if (!bot) throw Error('Unknown bot')
  return startMcp(bot, name)
})
ipcMain.handle('hermes:mcp-end', (_e, botId: string, name: string, sessionId: string, cancel: boolean) => endMcp(botId, name, sessionId, cancel))
app.on('before-quit', disposeOAuth)
ipcMain.handle('hermes:request', (_e, botId: string, method: string, params: Record<string, unknown>) => {
  const conn = bots.get(botId)
  if (!conn) throw new Error(`unknown bot ${botId}`)
  return conn.request(method, params).then(result => {
    if (method === 'profiles.configure') send('preferences:saved', botId)
    return result
  })
})
ipcMain.handle('hermes:upload-image', async (_e, botId: string, dataUrl: string, filename: string) => {
  const conn = bots.get(botId)
  if (!conn) throw new Error(`unknown bot ${botId}`)
  try {
    return await conn.uploadImage(dataUrl, filename)
  } catch (err) {
    throw new Error(JSON.stringify({ message: (err as Error).message }))
  }
})
ipcMain.handle('hermes:read-data-url', async (_e, botId: string, filePath: string) => {
  const conn = bots.get(botId)
  if (!conn) throw new Error(`unknown bot ${botId}`)
  try {
    return await conn.readDataUrl(filePath)
  } catch (err) {
    throw new Error(JSON.stringify({ message: (err as Error).message }))
  }
})
/** Save a file a bot attached (a path on its machine) into ~/Downloads and show it in Finder. Never
 *  overwrites: a name that's taken gets " (2)", " (3)"… */
ipcMain.handle('hermes:save-file', async (_e, botId: string, filePath: string) => {
  const conn = bots.get(botId)
  if (!conn) throw new Error(`unknown bot ${botId}`)
  if (typeof filePath !== 'string' || !/^(~\/|\/)/.test(filePath) || filePath.includes('\0')) throw new Error(JSON.stringify({ message: 'Not a file path' }))
  try {
    const dataUrl = await conn.readDataUrl(filePath)
    const comma = dataUrl.indexOf(',')
    const bytes = Buffer.from(dataUrl.slice(comma + 1), dataUrl.slice(0, comma).includes(';base64') ? 'base64' : 'utf8')
    const dir = app.getPath('downloads')
    const base = path.basename(filePath).replace(/[/\\:]/g, '_') || 'download'
    const ext = path.extname(base)
    const stem = base.slice(0, base.length - ext.length)
    let target = path.join(dir, base)
    for (let n = 2; existsSync(target); n++) target = path.join(dir, `${stem} (${n})${ext}`)
    writeFileSync(target, bytes, { flag: 'wx' })
    shell.showItemInFolder(target)
    return target
  } catch (err) {
    throw new Error(JSON.stringify({ message: friendlyError(err) }))
  }
})
ipcMain.handle('hermes:workstreams', async (_e, botId: string) => {
  const conn = bots.get(botId)
  if (!conn) throw new Error(`unknown bot ${botId}`)
  try {
    return await listWorkstreams(conn)
  } catch (err) {
    throw new Error(JSON.stringify({ message: friendlyError(err) }))
  }
})
/** Read-only Kanban: the renderer names a bot and a board/task; main resolves the connection. */
const withBot = async <T>(botId: string, read: (conn: BotConnection) => Promise<T>) => {
  const conn = bots.get(botId)
  if (!conn) throw new Error(`unknown bot ${botId}`)
  try {
    return await read(conn)
  } catch (err) {
    throw new Error(JSON.stringify({ message: friendlyError(err) }))
  }
}
ipcMain.handle('hermes:resolve-workstream', (_e, botId: string, ref: string) =>
  withBot(botId, c => resolveWorkstream(c, ref)))
ipcMain.handle('hermes:history-page', (_e, botId: string, sessionId: string, cursor?: string | number) =>
  withBot(botId, c => c.historyPage(sessionId, cursor)))
ipcMain.handle('hermes:recent-sessions', (_e, botId: string) => withBot(botId, c => c.recentSessions()))
ipcMain.handle('hermes:kanban-boards', (_e, botId: string) => withBot(botId, c => kanbanBoards(c)))
ipcMain.handle('hermes:kanban-board', (_e, botId: string, board: string) => withBot(botId, c => kanbanBoard(c, String(board))))
ipcMain.handle('hermes:kanban-reply', (_e, botId: string, board: string, taskId: string, body: string, unblock: boolean) =>
  withBot(botId, c => kanbanReply(c, String(board), String(taskId), String(body ?? ''), unblock === true))
)
ipcMain.handle('hermes:kanban-task', (_e, botId: string, board: string, taskId: string) =>
  withBot(botId, c => kanbanTask(c, String(board), String(taskId)))
)
/** Favourite models and per-model presets from Hermes Desktop's own preferences, so the picker
 *  starts with the same stars and fast/effort defaults. Read-only; missing file → empty. */
ipcMain.handle('hermes:desktop-model-prefs', () => {
  try {
    const raw = JSON.parse(readFileSync(path.join(os.homedir(), '.hermes', 'ui-preferences.json'), 'utf8'))
    const v = raw?.values ?? {}
    const parse = (s: unknown, fallback: unknown) => {
      try {
        return typeof s === 'string' ? JSON.parse(s) : fallback
      } catch {
        return fallback
      }
    }
    return { favorites: parse(v['hermes.desktop.favorite-models'], []), presets: parse(v['hermes.desktop.model-presets'], {}) }
  } catch {
    return { favorites: [], presets: {} }
  }
})
ipcMain.handle('hermes:respond', (_e, botId: string, id: string, result: Record<string, unknown>) => {
  const bot = bots.get(botId)
  if (!bot) throw Error('Unknown bot')
  bot.respond(id, result)
})
/** Reconnect one bot, or every bot that isn't online. */
const reconnect = (botId?: string) =>
  Promise.all(
    [...bots.values()]
      .filter(b => (botId ? b.bot.id === botId : b.status.state !== 'ready'))
      .map(b => b.reconnect())
  ).then(() => undefined)

ipcMain.handle('hermes:reconnect', (_e, botId?: string) => reconnect(botId))
/** Notifications must stay referenced until they're dismissed, or a click after GC does nothing. */
const notices = new Set<Notification>()

ipcMain.on('hermes:notify', (_e, n: ReplyNotice) => {
  if (!preferences.notifications || !win || win.isDestroyed() || win.isFocused()) return
  app.dock?.bounce('informational')
  if (!Notification.isSupported()) return
  const note = new Notification({ title: n.title, subtitle: preferences.previews ? n.subtitle : undefined, body: preferences.previews ? n.body : 'New reply' })
  notices.add(note)
  const drop = () => notices.delete(note)
  note.on('click', () => {
    drop()
    if (!win || win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    send('hermes:open-chat', { botId: n.botId, sessionId: n.sessionId })
  })
  note.on('close', drop)
  note.show()
})
ipcMain.on('hermes:open-external', (_e, url: string) => {
  if (/^https?:\/\//.test(url)) void shell.openExternal(url)
})

app.setName('HermesChan')
function menuCommand(command: MenuCommand) {
  return () => {
    if (!win || win.isDestroyed()) createWindow()
    const main = win!
    if (main.isMinimized()) main.restore()
    main.show()
    main.focus()
    const deliver = () => main.webContents.send('app:command', command)
    if (main.webContents.isLoading()) main.webContents.once('did-finish-load', deliver)
    else deliver()
  }
}

ipcMain.on('app:manage-bots', menuCommand('manage-bots'))

function installMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: app.name, submenu: [
      { role: 'about' },
      { type: 'separator' },
      { label: 'Settings…', accelerator: 'Cmd+,', click: () => openPreferences() },
      { label: 'Manage Bots…', click: menuCommand('manage-bots') },
      { type: 'separator' },
      { role: 'services' },
      { type: 'separator' },
      { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
      { type: 'separator' },
      { role: 'quit' }
    ] },
    { label: 'File', submenu: [
      { label: 'New Chat', accelerator: 'Cmd+N', click: menuCommand('new-chat') },
      { label: 'Search Chats', accelerator: 'Cmd+K', click: menuCommand('search') },
      { type: 'separator' }, { role: 'close' }
    ] },
    { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' },
    { role: 'help', submenu: [
      { label: 'HermesChan Help', click: () => { void shell.openExternal('https://github.com/apoorvlathey/hermes-chan#readme') } }
    ] }
  ]))
}

/** build/icon.png, relative to out/main/ (dev and `pnpm start`). Packaged builds use build/icon.icns. */
const ICON_PATH = path.join(import.meta.dirname, '../../build/icon.png')

app.whenReady().then(() => {
  initializePreferences(DEMO ? DEMO_Q : undefined)
  if (process.platform === 'darwin') installMenu()
  // After sleep or a lock, SSH links are usually dead; rebuild the ones that didn't come back.
  const nudge = () => setTimeout(() => void reconnect(), 3000)
  powerMonitor.on('resume', nudge)
  powerMonitor.on('unlock-screen', nudge)
  // Without a packaged bundle the Dock shows Electron's icon; set ours.
  if (process.platform === 'darwin' && existsSync(ICON_PATH)) app.dock?.setIcon(ICON_PATH)
  startBots()
  createWindow()
  app.on('activate', () => {
    if (!win || win.isDestroyed()) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

let quitting = false
app.on('before-quit', e => {
  if (quitting) return
  quitting = true
  e.preventDefault()
  for (const b of bots.values()) b.stop()
  const hosts = config.bots.flatMap(b => (b.transport.kind === 'ssh' ? [b.transport.host] : []))
  const done = () => app.exit(0)
  setTimeout(done, 3000)
  void closeTransports([...new Set(hosts)]).finally(done)
})

for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => app.quit())
