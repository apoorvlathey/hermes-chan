import { useEffect, useRef, useState } from 'react'
import type { AppPreferences, SettingsTarget } from '../../shared/types'

import { Avatar } from './Avatar'
import { BotSettings } from './BotSettings'
import { bootSettings, hostLabel, useStore } from './store'

export function Settings() {
  const [target, setTarget] = useState<SettingsTarget | null>(null)
  const config = useStore(s => s.config)
  const bots = useStore(s => s.bots)
  const statuses = useStore(s => s.statuses)
  const guard = useRef<(() => boolean) | null>(null)
  const selected = useRef<string | undefined>(undefined)
  const select = (next: SettingsTarget | null) => {
    if (next?.botId !== selected.current && guard.current && !guard.current()) return
    selected.current = next?.botId
    setTarget(next)
  }
  useEffect(() => {
    const off = window.hermes.onSettingsTarget(select)
    void bootSettings().then(async () => {
      const initial = await window.hermes.settingsReady()
      if (initial) select(initial)
    })
    const close = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) window.close()
    }
    window.addEventListener('keydown', close)
    return () => {
      off()
      window.removeEventListener('keydown', close)
    }
  }, [])
  const active = target && bots[target.botId] ? target : null
  return (
    <div className="bs-sheet">
      <nav className="bs-nav" aria-label="Settings">
        <button className="settings-item" aria-pressed={!active} onClick={() => select(null)}>
          <span className="global-symbol" aria-hidden>
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
            >
              <path d="M3 6h4m4 0h10M3 12h10m4 0h4M3 18h4m4 0h10" />
              <circle cx="9" cy="6" r="2" />
              <circle cx="15" cy="12" r="2" />
              <circle cx="9" cy="18" r="2" />
            </svg>
          </span>
          Global
        </button>
        {!!config?.bots.length && <h3>Bots</h3>}
        {config?.bots.map(({ id, transport }) => {
          const bot = bots[id]
          if (!bot) return null
          return (
            <button
              key={id}
              className="settings-item"
              aria-pressed={active?.botId === id}
              onClick={() => {
                if (active?.botId !== id) select({ botId: id, tab: 'profile' })
              }}
            >
              <Avatar bot={bot} size={30} />
              <span className="settings-label">
                {bot.name}
                <small>
                  {statuses[id]?.state === 'ready' ? hostLabel(transport) : 'Offline'}
                </small>
              </span>
            </button>
          )
        })}
      </nav>
      {active ? (
        <BotSettings
          key={JSON.stringify(config?.bots.find(b => b.id === active.botId))}
          target={active}
          guard={guard}
          onTab={tab => select({ ...active, tab })}
        />
      ) : (
        <GlobalSettings />
      )}
    </div>
  )
}

function GlobalSettings() {
  const [prefs, setPrefs] = useState<AppPreferences>()
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    void window.hermes
      .preferences()
      .then(setPrefs)
      .catch(() => setError('Couldn’t load settings.'))
  }, [])

  async function save(change: Partial<AppPreferences>) {
    if (!prefs || saving) return
    setSaving(true)
    setError('')
    try {
      setPrefs(await window.hermes.savePreferences({ ...prefs, ...change }))
    } catch {
      setError('Couldn’t save this change. Please try again.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <main className="preferences">
      <header className="preferences-header">
        <h1>Global settings</h1>
        <button className="su-btn" onClick={() => window.hermes.manageBots()}>Manage Bots…</button>
      </header>
      {prefs && (
        <>
          <h2>Appearance</h2>
          <div className="theme-options">
            {(['system', 'light', 'dark'] as const).map(theme => (
              <label key={theme}>
                <input
                  type="radio"
                  name="theme"
                  checked={prefs.theme === theme}
                  disabled={saving}
                  onChange={() => void save({ theme })}
                />
                <span className={'theme-preview ' + theme} aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
                {theme === 'system' ? 'System' : theme === 'dark' ? 'Dark' : 'Light'}
              </label>
            ))}
          </div>
          <h2>Chats</h2>
          <div className="preference-group">
            <label>
              Auto-pin new chats
              <input
                type="checkbox"
                role="switch"
                checked={prefs.autoPinNewChats}
                disabled={saving}
                onChange={e => void save({ autoPinNewChats: e.target.checked })}
              />
            </label>
          </div>
          <h2>Notifications</h2>
          <div className="preference-group">
            <label>
              Notify me of new replies
              <input
                type="checkbox"
                role="switch"
                checked={prefs.notifications}
                disabled={saving}
                onChange={e => void save({ notifications: e.target.checked })}
              />
            </label>
            <label>
              Show message previews
              <input
                type="checkbox"
                role="switch"
                checked={prefs.notifications && prefs.previews}
                disabled={saving || !prefs.notifications}
                onChange={e => void save({ previews: e.target.checked })}
              />
            </label>
          </div>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </main>
  )
}
