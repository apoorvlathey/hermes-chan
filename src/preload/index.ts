import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'

import type { HermesBridge } from '../shared/types'

const listen = <T>(channel: string) => (cb: (v: T) => void) => {
  const fn = (_e: IpcRendererEvent, v: T) => cb(v)
  ipcRenderer.on(channel, fn)
  return () => ipcRenderer.removeListener(channel, fn)
}

const unwrap = async <T>(p: Promise<T>): Promise<T> => {
  try {
    return await p
  } catch (err) {
    // ipcRenderer.invoke wraps errors as "Error invoking remote method '…': Error: {json}".
    const msg = String((err as Error).message ?? err)
    let parsed: { message: string; code?: number } | null = null
    try {
      parsed = JSON.parse(msg.slice(msg.indexOf('{')))
    } catch {
      parsed = null
    }
    // contextBridge keeps only `message` on errors crossing into the page, so carry the whole
    // payload (code, data with fresh revision fences, …) as JSON there; renderer/bridge.ts revives it.
    throw new Error(JSON.stringify(parsed ?? { message: msg }))
  }
}

const bridge: HermesBridge = {
  googlePending: () => ipcRenderer.invoke('google:pending'),
  onGooglePending: listen('google:pending'),
  googleAnswer: (ids, allow) => ipcRenderer.invoke('google:answer', ids, allow),
  openPreferences: target => ipcRenderer.invoke('preferences:open', target),
  settingsReady: () => ipcRenderer.invoke('preferences:ready'),
  onSettingsConfig: listen('preferences:config'),
  onSettingsTarget: listen('preferences:target'),
  onProfileSaved: listen('preferences:saved'),
  preferences: () => ipcRenderer.invoke('preferences:get'),
  savePreferences: next => ipcRenderer.invoke('preferences:save', next),
  manageBots: () => ipcRenderer.send('app:manage-bots'),
  onMenuCommand: listen('app:command'),
  openAuthorization: url => ipcRenderer.invoke('hermes:authorize', url),
  startMcp: (bot, name) => ipcRenderer.invoke('hermes:mcp-start', bot, name),
  endMcp: (bot, name, sessionId, cancel) => ipcRenderer.invoke('hermes:mcp-end', bot, name, sessionId, cancel),
  config: () => ipcRenderer.invoke('hermes:config'),
  configPath: () => ipcRenderer.invoke('hermes:config-path'),
  statuses: () => ipcRenderer.invoke('hermes:statuses'),
  request: (botId, method, params = {}) => unwrap(ipcRenderer.invoke('hermes:request', botId, method, params)),
  uploadImage: (botId, dataUrl, filename) => unwrap(ipcRenderer.invoke('hermes:upload-image', botId, dataUrl, filename)),
  readDataUrl: (botId, filePath) => unwrap(ipcRenderer.invoke('hermes:read-data-url', botId, filePath)),
  saveFile: (botId, filePath) => unwrap(ipcRenderer.invoke('hermes:save-file', botId, filePath)),
  workstreams: botId => unwrap(ipcRenderer.invoke('hermes:workstreams', botId)),
  resolveWorkstream: (botId, ref) => unwrap(ipcRenderer.invoke('hermes:resolve-workstream', botId, ref)),
  historyPage: (botId, sessionId, cursor) => unwrap(ipcRenderer.invoke('hermes:history-page', botId, sessionId, cursor)),
  recentSessions: botId => unwrap(ipcRenderer.invoke('hermes:recent-sessions', botId)),
  kanbanBoards: botId => unwrap(ipcRenderer.invoke('hermes:kanban-boards', botId)),
  kanbanBoard: (botId, board) => unwrap(ipcRenderer.invoke('hermes:kanban-board', botId, board)),
  kanbanReply: (botId, board, taskId, body, unblock) => unwrap(ipcRenderer.invoke('hermes:kanban-reply', botId, board, taskId, body, unblock)),
  kanbanTask: (botId, board, taskId) => unwrap(ipcRenderer.invoke('hermes:kanban-task', botId, board, taskId)),
  desktopModelPrefs: () => ipcRenderer.invoke('hermes:desktop-model-prefs'),
  reconnect: botId => ipcRenderer.invoke('hermes:reconnect', botId),
  setupScanLocal: () => ipcRenderer.invoke('setup:scan-local'),
  setupScanRemote: host => ipcRenderer.invoke('setup:scan-remote', host),
  setupSshHosts: () => ipcRenderer.invoke('setup:ssh-hosts'),
  setupSave: bots => ipcRenderer.invoke('setup:save', bots),
  reorderBots: ids => ipcRenderer.invoke('hermes:reorder-bots', ids),
  respond: (botId, id, result) => ipcRenderer.invoke('hermes:respond', botId, id, result),
  onEvent: listen('hermes:event'),
  onRequest: listen('hermes:request'),
  onStatus: listen('hermes:status'),
  notify: n => ipcRenderer.send('hermes:notify', n),
  onOpenChat: listen('hermes:open-chat'),
  openExternal: url => ipcRenderer.send('hermes:open-external', url),
  contextMenu: items => ipcRenderer.invoke('app:context-menu', items)
}

contextBridge.exposeInMainWorld('hermes', bridge)
