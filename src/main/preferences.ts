import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, nativeTheme } from 'electron'
import type { AppPreferences, SettingsTarget } from '../shared/types'

const defaults: AppPreferences = { theme: 'system', notifications: true, previews: true, autoPinNewChats: false }
const file = () => path.join(app.getPath('userData'), 'preferences.json')
function validate(p: Partial<AppPreferences>): AppPreferences {
  return {
    theme: p?.theme === 'dark' || p?.theme === 'light' ? p.theme : 'system',
    notifications: typeof p?.notifications === 'boolean' ? p.notifications : defaults.notifications,
    previews: typeof p?.previews === 'boolean' ? p.previews : defaults.previews,
    autoPinNewChats: p?.autoPinNewChats === true
  }
}

export let preferences = defaults
let panel: BrowserWindow | null = null
let requested: SettingsTarget | null = null
let ready = false
export function sendToSettings(channel: string, payload: unknown) {
  if (panel && !panel.isDestroyed()) panel.webContents.send(channel, payload)
}

export const canvasColor = () => (nativeTheme.shouldUseDarkColors ? '#17151c' : '#faf8f4')

let demoMode: string | undefined
export function initializePreferences(demo?: string) {
  demoMode = demo
  try {
    preferences = validate(JSON.parse(readFileSync(file(), 'utf8')))
  } catch {
    /* First launch or invalid preferences. */
  }
  nativeTheme.themeSource = preferences.theme
  nativeTheme.on('updated', () => {
    for (const window of BrowserWindow.getAllWindows()) window.setBackgroundColor(canvasColor())
  })
  ipcMain.handle('preferences:open', (_event, target?: SettingsTarget) => openPreferences(target))
  ipcMain.handle('preferences:ready', event => {
    if (event.sender !== panel?.webContents) return null
    ready = true
    const target = requested
    requested = null
    return target
  })
  ipcMain.handle('preferences:get', () => preferences)
  ipcMain.handle('preferences:save', (event, input: AppPreferences) => {
    if (event.sender !== panel?.webContents) throw Error('Settings window required')
    const next = validate(input)
    const target = file()
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target + '.tmp', JSON.stringify(next), { mode: 0o600 })
    renameSync(target + '.tmp', target)
    preferences = next
    nativeTheme.themeSource = next.theme
    return next
  })
}

export function openPreferences(target?: SettingsTarget) {
  if (target) {
    if (ready) sendToSettings('preferences:target', target)
    else requested = target
  }
  if (panel) {
    if (panel.isMinimized()) panel.restore()
    panel.show()
    panel.focus()
    return
  }
  const window = new BrowserWindow({
    title: 'Settings',
    width: 840,
    height: 610,
    minWidth: 740,
    minHeight: 480,
    fullscreenable: false,
    backgroundColor: canvasColor(),
    show: false,
    webPreferences: {
      preload: path.join(import.meta.dirname, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true
    }
  })
  panel = window
  window.on('closed', () => {
    panel = null
    requested = null
    ready = false
  })
  window.webContents.on('did-start-loading', () => {
    ready = false
  })
  window.webContents.on('will-prevent-unload', event => {
    const choice = dialog.showMessageBoxSync(window, {
      message: 'Discard unsaved bot settings?',
      buttons: ['Keep editing', 'Discard'],
      cancelId: 0,
      defaultId: 0
    })
    if (choice === 1) event.preventDefault()
  })
  window.on('page-title-updated', e => e.preventDefault())
  window.once('ready-to-show', () => window.show())
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', e => e.preventDefault())
  if (process.env.ELECTRON_RENDERER_URL)
    void window.loadURL(process.env.ELECTRON_RENDERER_URL + (demoMode ? '?demo=' + demoMode : '') + '#settings')
  else
    void window.loadFile(path.join(import.meta.dirname, '../renderer/index.html'), {
      hash: 'settings',
      query: demoMode ? { demo: demoMode } : undefined
    })
}
