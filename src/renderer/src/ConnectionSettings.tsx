import { useEffect, useRef, useState } from 'react'
import type {
  ConnectorAccountRow,
  ConnectorCatalogRow,
  ConnectorRow,
  ConnectorsConnectResult,
  McpCatalogEntry,
  McpOauthPollResult,
  McpServerSummary,
  McpServersTestResult
} from '../../../vendor/hermes-shared/gateway-contract.generated'
import { hermes } from './bridge'
import { useStore } from './store'
import { authOrigin, receiveConnection } from './connections'
import { ConnectionCard, useConnection } from './ConnectionCard'

const owner = { type: 'account' }
function SignIn({ botId, name, done }: { botId: string; name: string; done: (message: string) => void }) {
  const [url, setUrl] = useState('')
  const panel = useRef<HTMLDivElement>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    panel.current?.scrollIntoView({ block: 'nearest' })
    let id = ''
    let timer = 0
    const end = (cancel: boolean) => {
      active = false
      clearTimeout(timer)
      clearTimeout(deadline)
      if (id) void hermes.endMcp(botId, name, id, cancel)
      id = ''
    }
    const deadline = window.setTimeout(() => {
      end(true)
      done('Sign-in timed out')
    }, 300000)
    async function poll() {
      try {
        const r = await hermes.request<McpOauthPollResult>(botId, 'mcp.servers.oauth.poll', {
          name,
          session_id: id
        })
        if (!active) return
        if (r.status === 'pending') {
          timer = window.setTimeout(poll, 2000)
          return
        }
        const ok = r.ok && r.status === 'approved'
        end(!ok)
        done(ok ? 'Signed in' : 'Sign-in failed. Try again.')
      } catch {
        if (active) {
          end(true)
          done('Lost connection during sign-in. Try again.')
        }
      }
    }
    void hermes
      .startMcp(botId, name)
      .then((r) => {
        id = r.session_id
        if (!active) return end(true)
        setUrl(r.auth_url)
        timer = window.setTimeout(poll, 2000)
      })
      .catch(() => {
        if (active) {
          end(true)
          done('Couldn’t start sign-in. Try again.')
        }
      })
    return () => end(true)
  }, [botId, name])
  return (
    <div ref={panel} className="prompt-card">
      <strong>{name}</strong> · {url ? authOrigin(url) : 'Starting sign-in…'}
      <div className="prompt-actions">
        {url && (
          <button
            className="primary"
            onClick={() => void hermes.openAuthorization(url).catch(() => setError('Couldn’t open browser'))}
          >
            Open in browser ↗
          </button>
        )}
        <button onClick={() => done('Sign-in cancelled')}>Cancel</button>
      </div>
      {error}
    </div>
  )
}

export function ConnectionSettings({ botId, profile }: { botId: string; profile: string }) {
  const [accounts, setAccounts] = useState<ConnectorAccountRow[]>([])
  const [presets, setPresets] = useState<McpCatalogEntry[]>([])
  const [servers, setServers] = useState<McpServerSummary[]>([])
  const [catalog, setCatalog] = useState<ConnectorCatalogRow[]>([])
  const [rows, setRows] = useState<ConnectorRow[]>([])
  const [query, setQuery] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [login, setLogin] = useState('')
  const [revision, refresh] = useState(0)
  const [missing, setMissing] = useState<string[]>([])
  const op = useConnection(botId, null)
  const transport = useStore((s) => s.config?.bots.find((b) => b.id === botId)?.transport)
  const scope = 'hermeschan.account.operation.' + JSON.stringify([botId, transport])
  const [restoring, setRestoring] = useState(false)
  // Only retain an opaque id for this window. Always ask the same profile for
  // the live status and authorization URL after a renderer reload.
  useEffect(() => {
    if (op) {
      if (op.settled) sessionStorage.removeItem(scope)
      else sessionStorage.setItem(scope, op.op_id)
      setRestoring(false)
      return
    }
    const id = sessionStorage.getItem(scope)
    if (!id) return
    let active = true
    setRestoring(true)
    void hermes
      .request<ConnectorsConnectResult>(botId, 'connectors.operation.status', { owner, op_id: id })
      .then((v) => {
        if (active && v.op_id === id) receiveConnection(botId, null, v, true)
      })
      .catch(() => {
        if (active) setNotice('Couldn’t restore the previous connection. Check the account status.')
      })
      .finally(() => {
        if (active) setRestoring(false)
      })
    return () => {
      active = false
    }
  }, [scope, botId, op?.op_id, op?.settled])
  const pending = restoring || (op && !op.settled)
  const done = (msg: string) => {
    setLogin('')
    setNotice(msg)
    refresh((n) => n + 1)
  }
  useEffect(() => {
    let active = true
    setMissing([])
    function read<T>(method: string, apply: (v: T) => void, params = {}) {
      void hermes
        .request<T>(botId, method, params)
        .then((v) => {
          if (active) apply(v)
        })
        .catch(() => {
          if (active) setMissing((prev) => [...prev, method])
        })
    }
    read<{ servers: McpCatalogEntry[] }>('mcp.catalog', (v) => setPresets(v.servers ?? []))
    read<{ servers: McpServerSummary[] }>('mcp.servers.list', (v) => setServers(v.servers ?? []))
    read<{ accounts: ConnectorAccountRow[] }>('connectors.accounts', (v) => setAccounts(v.accounts ?? []))
    read<{ connectors: ConnectorRow[] }>('connectors.list', (v) => setRows(v.connectors ?? []), { owner })
    read<{ connectors: ConnectorCatalogRow[] }>('connectors.catalog', (v) => setCatalog(v.connectors ?? []))
    return () => {
      active = false
    }
  }, [botId, revision, op?.settled])
  async function run(method: string, params: Record<string, unknown>) {
    if (busy) return
    setBusy(true)
    setNotice('Working…')
    try {
      if (method === 'connectors.connect') {
        const result = await hermes.request<ConnectorsConnectResult>(botId, method, { owner, ...params })
        if (!result.op_id) throw Error()
        receiveConnection(botId, null, result, true)
        setNotice('')
      } else if (method === 'mcp.servers.test') {
        const test = await hermes.request<McpServersTestResult>(botId, method, params)
        setNotice(
          test.ok
            ? 'Available tools · ' + test.tools.length
            : test.oauth_needed
              ? 'Sign in to continue'
              : 'Test failed'
        )
      } else {
        const res = await hermes.request(botId, method, params)
        if (res.ok === false) throw Error()
        done('Saved')
      }
    } catch {
      setNotice('Couldn’t complete that action. Check your profile and try again.')
    } finally {
      setBusy(false)
    }
  }
  const directory = new Map(rows.map((r) => [r.connector, r.connector]))
  for (const entry of catalog) directory.set(entry.slug, entry.name)
  const results = [...directory].filter((pair) => pair.join(' ').toLowerCase().includes(query.toLowerCase()))
  return (
    <div className="connection-settings">
      <div className="prompt-head">
        Accounts · {transport?.kind === 'ssh' && transport.host + ' · '}
        {profile}
      </div>
      <p className="prompt-desc">Changes apply immediately to this profile.</p>
      {op && <ConnectionCard key={op.op_id} op={op} name={profile} />}
      {restoring && <p>Checking the previous connection…</p>}
      {login && <SignIn botId={botId} name={login} done={done} />}
      <div role="status" className="prompt-desc connection-notice">
        {notice}
      </div>
      {missing.length > 0 && <div className="prompt-desc">Unavailable · {missing.join(', ')}</div>}
      <fieldset className="prompt-fields" disabled={busy || !!login || pending}>
        {accounts.map((a) => (
          <section className="connection-row" key={a.connection_id}>
            <strong>{a.connector}</strong> · {a.alias || a.label} · {a.status}
            <div className="prompt-actions">
              <button
                onClick={() =>
                  void run('connectors.connect', {
                    connectors: [a.connector],
                    reconnect: true,
                    ...(a.alias ? { alias: a.alias } : { connection_id: a.connection_id })
                  })
                }
              >
                Reconnect
              </button>
              <button
                className="ghost"
                onClick={() => {
                  if (
                    confirm('Disconnect ' + a.connector + ' · ' + (a.alias || a.label) + ' from ' + profile + '?')
                  )
                    void run('connectors.accounts.remove', { connection_id: a.connection_id })
                }}
              >
                Disconnect
              </button>
            </div>
            <form
              className="prompt-form"
              onSubmit={(e) => {
                e.preventDefault()
                void run('connectors.accounts.rename', {
                  connection_id: a.connection_id,
                  alias: new FormData(e.currentTarget).get('alias')
                })
              }}
            >
              <input name="alias" placeholder="New alias" required />
              <button>Rename</button>
            </form>
          </section>
        ))}
        <div className="prompt-form">
          <input
            type="search"
            placeholder="Find a connector"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="connector-list">
          {results.map(([slug, title]) => {
            const row = rows.find((r) => r.connector === slug)
            return (
              <form
                key={slug}
                className="prompt-form"
                onSubmit={(e) => {
                  e.preventDefault()
                  const alias = new FormData(e.currentTarget).get('alias')
                  void run('connectors.connect', { connectors: [slug], ...(alias ? { alias } : {}) })
                }}
              >
                <span>
                  {title}
                  {row?.connected && ' · Active'}
                </span>
                <input name="alias" placeholder="Optional alias" />
                <button>Connect</button>
              </form>
            )
          })}
        </div>
        <h3>MCP servers</h3>
        {presets.length > 0 && (
          <details>
            <summary>Available presets</summary>
            <div className="connector-list">
              {presets
                .filter((p) => !p.installed)
                .map((p) => (
                  <div key={p.name} className="connection-row">
                    <strong>{p.name}</strong> · {p.transport}
                    <div className="prompt-desc">{p.description}</div>
                    {p.requires.length > 0 && <div className="prompt-desc">Requires {p.requires.join(', ')}</div>}
                    <div className="prompt-actions">
                      <button onClick={() => void run('mcp.servers.add', { name: p.name, preset: p.name })}>
                        Add preset
                      </button>
                    </div>
                  </div>
                ))}
            </div>
          </details>
        )}
        {servers.map((s) => (
          <section className="connection-row" key={s.name}>
            <strong>{s.name}</strong> · {s.transport} · {s.enabled ? 'Enabled' : 'Disabled'}{' '}
            {s.oauth_tokens_present && '· Signed in'}
            <div className="prompt-desc">{s.url ? authOrigin(s.url) : s.command}</div>
            <div className="prompt-actions">
              <button onClick={() => void run('mcp.servers.test', { name: s.name, refresh: true })}>Test</button>
              {s.url && <button onClick={() => setLogin(s.name)}>Sign in</button>}
              {s.source === 'config' && (
                <button
                  className="ghost"
                  onClick={() => {
                    if (confirm('Remove ' + s.name + ' from ' + profile + '?'))
                      void run('mcp.servers.remove', { name: s.name })
                  }}
                >
                  Remove
                </button>
              )}
            </div>
            {s.source === 'config' && (
              <form
                className="prompt-form"
                autoComplete="off"
                onSubmit={(e) => {
                  e.preventDefault()
                  const data = new FormData(e.currentTarget)
                  const value = data.get('key')
                  const env_var = data.get('env_var')
                  e.currentTarget.reset()
                  void run('mcp.servers.set_api_key', { name: s.name, value, ...(env_var ? { env_var } : {}) })
                }}
              >
                {s.transport === 'stdio' && (
                  <input name="env_var" pattern="[A-Za-z_][A-Za-z0-9_]*" placeholder="Environment variable" />
                )}
                <input required type="password" autoComplete="new-password" placeholder="New API key" name="key" />
                <button>Save key</button>
              </form>
            )}
          </section>
        ))}
        <form
          className="prompt-form"
          onSubmit={(e) => {
            e.preventDefault()
            const form = new FormData(e.currentTarget)
            const url = String(form.get('url'))
            if (!authOrigin(url) || new URL(url).search || new URL(url).hash)
              return setNotice('Use an HTTPS address without embedded credentials.')
            void run('mcp.servers.add', { name: form.get('name'), config: { url } })
          }}
        >
          <input required name="name" placeholder="Server name" />
          <input required name="url" type="url" placeholder="https://…" />
          <button>Add server</button>
        </form>
        <div className="prompt-actions">
          <button onClick={() => refresh((n) => n + 1)}>Refresh</button>
        </div>
      </fieldset>
    </div>
  )
}
