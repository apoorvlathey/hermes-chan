import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  act,
  authOrigin,
  checkConnection,
  connection,
  subscribeConnections,
  type Operation,
  type Target
} from './connections'
import { openBotSettings } from './store'

export function useConnection(bot?: string, sid?: string | null) {
  return useSyncExternalStore(subscribeConnections, () =>
    bot && sid !== undefined ? connection(bot, sid) : undefined
  )
}

const verb = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).replaceAll('_', ' ')

function TargetRow({ op, t }: { op: Operation; t: Target }) {
  const done = op.settled || t.state === 'connected' || t.state === 'skipped'
  const failed = t.state === 'failed' || t.state === 'expired'
  const origin = t.state === 'initiated' ? authOrigin(t.connect_url) : undefined
  const catalog = t.kind === 'plugin' || t.kind === 'skill'
  const approve =
    !done &&
    (catalog || (t.kind === 'mcp' && t.action !== 'authorize')) &&
    (t.state === 'pending' || (catalog && failed))
  const label = verb(t.update && t.action === 'install' ? 'update' : t.action)
  const fields = t.required_env ?? []
  const launch = t.launch
  const opened = op.opened === t.name
  return (
    <section className="connection-row">
      <strong>{t.name}</strong> {t.alias && <span>· {t.alias}</span>} · {t.kind === 'mcp' ? 'MCP' : verb(t.kind)}
      <div className="prompt-desc">
        {label} · {verb(t.phase || t.state)}
        {opened && !done && !failed && ' · Waiting for browser authorization'}
      </div>
      {t.description && <div className="prompt-desc">{t.description}</div>}
      {launch && (
        <pre className="prompt-cmd">
          {[
            launch.previous_target && 'Replaces ' + launch.previous_target,
            (launch.kind === 'stdio' ? 'Run ' : 'Contact ') + launch.target,
            launch.cwd && 'In ' + launch.cwd,
            launch.env?.length && 'Environment · ' + launch.env.join(', ')
          ]
            .filter(Boolean)
            .join('\n')}
        </pre>
      )}
      {catalog && (
        <div className="prompt-desc">
          {[t.target_profile, t.tier, t.repo, t.subdir, t.sha, t.scan?.status, t.scan?.summary]
            .filter(Boolean)
            .join(' · ')}
        </div>
      )}
      {[t.detail, t.instructions, t.hint, t.discovery_error].filter(Boolean).map((text, i) => (
        <div key={i} className="prompt-desc">
          {text!.replace(/https?:\/\/\S+/gi, '[link]')}
        </div>
      ))}
      {t.state === 'failed' && !t.detail && (
        <div className="prompt-desc" role="alert">
          Couldn’t complete {t.action} for {t.name}.
        </div>
      )}
      {!done && (
        <form
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault()
            if (!approve) return
            const env = Object.fromEntries(
              [...new FormData(e.currentTarget)].filter(([, v]) => v !== '').map(([k, v]) => [k, String(v)])
            )
            HTMLFormElement.prototype.reset.call(e.currentTarget)
            void act(op, {
              result: { targets: [{ name: t.name, status: 'approved', ...(fields.length ? { env } : {}) }] }
            })
          }}
        >
          {approve &&
            fields.map((f) => (
              <label className="prompt-form" key={f.name}>
                {f.prompt || f.name}
                <input
                  name={f.name}
                  required={f.required}
                  disabled={op.busy}
                  type={f.secret ? 'password' : 'text'}
                  autoComplete="new-password"
                  defaultValue={f.secret ? '' : f.default}
                  placeholder={f.name}
                />
              </label>
            ))}
          {!failed && t.connect_url && (
            <div className="prompt-desc">{origin || 'Unsafe authorization link blocked'}</div>
          )}
          <div className="prompt-actions">
            {approve && (
              <button disabled={op.busy} className="primary" type="submit">
                {failed ? 'Retry ' + label : label}
              </button>
            )}
            {!approve && !failed && origin && (
              <button
                disabled={op.busy}
                className="primary"
                type="button"
                onClick={() => void act(op, { open: t })}
              >
                {opened ? 'Open again' : label + ' in browser'} ↗
              </button>
            )}
            {!catalog && failed && (
              <button disabled={op.busy} type="button" onClick={() => void act(op, { retry: t })}>
                Retry
              </button>
            )}
            <button
              disabled={op.busy}
              type="button"
              onClick={() => void act(op, { result: { targets: [{ name: t.name, status: 'skipped' }] } })}
            >
              Skip
            </button>
          </div>
        </form>
      )}
    </section>
  )
}

export function ConnectionCard({ op, name }: { op: Operation; name: string }) {
  const [now, setNow] = useState(Date.now)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!op.sid && !op.settled) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [op.sid, op.op_id, op.settled])
  const { botId, sid, op_id, settled, opened } = op
  useEffect(() => {
    if (settled) return
    const refresh = (wake = false) => {
      const latest = connection(botId, sid)
      if (latest?.op_id === op_id) void checkConnection(latest, wake)
    }
    const focus = () => refresh(!!opened)
    refresh()
    const tick = window.setInterval(() => setNow(Date.now()), 1000)
    const poll = window.setInterval(() => refresh(), 3000)
    window.addEventListener('focus', focus)
    return () => {
      window.removeEventListener('focus', focus)
      clearInterval(tick)
      clearInterval(poll)
    }
  }, [botId, sid, op_id, settled, opened])
  const seconds = Math.max(0, Math.ceil(op.deadline_at - now / 1000))
  const reason =
    op.closed ||
    (op.settled_by &&
      { deadline: 'Timed out', interrupt: 'Cancelled', continue: 'Continued', all_resolved: 'Finished' }[
        op.settled_by
      ])
  return (
    <div ref={ref} className="prompt-card connection-card" data-op-state={settled ? 'settled' : 'pending'}>
      <div className="prompt-head">{name} · Connections</div>
      <div className="prompt-desc" role="status">
        {settled
          ? reason || 'Finished'
          : op.busy
            ? 'Working…'
            : 'Waiting · ' + Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's left'}
      </div>
      {op.targets.map((t) => (
        <TargetRow
          key={JSON.stringify([t.name, t.attempt, t.launch, t.required_env?.map((f) => f.name)])}
          op={op}
          t={t}
        />
      ))}
      {!settled && op.display && (
        <>
          <div className="prompt-desc">{op.display.suggested.join(' · ')}</div>
          <div className="prompt-actions">
            <button onClick={() => openBotSettings(botId, 'connections')}>Browse connections</button>
          </div>
        </>
      )}
      {op.error && (
        <div className="prompt-desc" role="alert">
          {op.error}
        </div>
      )}
      {!settled && (
        <div className="prompt-actions">
          <button disabled={op.busy} onClick={() => void checkConnection(op, true)}>
            Check status
          </button>
          <button
            disabled={op.busy}
            className={op.display ? 'primary' : 'ghost'}
            onClick={() => void act(op, { result: { settled_by: 'continue' } })}
          >
            {op.display ? 'Continue' : 'Cancel and continue'}
          </button>
        </div>
      )}
    </div>
  )
}
