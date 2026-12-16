import { createServer } from 'node:http'
import { shell } from 'electron'
import type { BotConnection } from './bots'

export function safeAuthorization(raw: string) {
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.username || url.password) throw Error('Invalid authorization link')
  return url
}

export async function openAuthorization(raw: string) {
  try {
    await shell.openExternal(safeAuthorization(raw).href)
  } catch {
    // shell errors can contain the entire authorization URL.
    throw Error('Could not open authorization in your browser')
  }
}

// For remote MCP servers the provider must return to THIS Mac. Relay only
// the native callback fields to the original profile. The gateway owns PKCE,
// state verification and token exchange. No renderer ever sees the code.
const flows = new Map<string, (cancel: boolean, sessionId?: string) => void>()
export function disposeOAuth() {
  for (const close of flows.values()) close(true)
}

export async function startMcp(conn: BotConnection, name: string) {
  const key = JSON.stringify([conn.bot.id, name])
  if (flows.has(key)) throw Error('Already signing in')
  const remote = conn.bot.transport.kind === 'ssh'
  let id = ''
  let state: string | null = null
  let active = true
  let redirect: string | undefined
  const server = createServer((req, res) => {
    if (!req.url?.startsWith('/callback?')) {
      res.writeHead(404).end()
      return
    }
    const url = new URL(req.url, 'http://127.0.0.1')
    const q = url.searchParams
    if (
      !active ||
      !id ||
      !state ||
      req.method !== 'GET' ||
      url.pathname !== '/callback' ||
      q.get('state') !== state ||
      !(q.get('code') || q.get('error'))
    ) {
      res.writeHead(400).end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' })
    res.end('Authorization received. Return to HermesChan to check the result.')
    server.close()
    const params = { name, session_id: id, state, code: q.get('code'), error: q.get('error'), iss: q.get('iss') }
    state = null
    void conn.request('mcp.servers.oauth.callback', params).catch(() => close(true))
  })
  function close(cancel = false, sessionId?: string) {
    if (!active || (sessionId !== undefined && id !== sessionId)) return
    active = false
    flows.delete(key)
    clearTimeout(timer)
    server.close()
    if (cancel && id) void conn.request('mcp.servers.oauth.cancel', { name, session_id: id }).catch(() => {})
  }
  const timer = setTimeout(() => close(true), 300_000)
  flows.set(key, close)
  try {
    if (remote) {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      const address = server.address()
      if (!address || typeof address === 'string') throw Error()
      redirect = `http://127.0.0.1:${address.port}/callback`
    }
    const result = (await conn.request('mcp.servers.oauth.start', {
      name,
      ...(redirect && { client_redirect_uri: redirect })
    })) as { ok: boolean; auth_url: string; session_id: string }
    if (!result.ok || !result.session_id) throw Error()
    id = result.session_id
    if (!active) {
      await conn.request('mcp.servers.oauth.cancel', { name, session_id: id })
      throw Error()
    }
    state = safeAuthorization(result.auth_url).searchParams.get('state')
    if (remote && !state) throw Error()
    return { session_id: id, auth_url: result.auth_url }
  } catch {
    close(true)
    throw Error('Could not start sign-in')
  }
}

export function endMcp(botId: string, name: string, sessionId: string, cancel: boolean) {
  flows.get(JSON.stringify([botId, name]))?.(cancel, sessionId)
}
