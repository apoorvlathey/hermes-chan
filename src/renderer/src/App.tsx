import { useEffect } from 'react'

import { Chat } from './Chat'
import { Kanban } from './Kanban'
import { Setup } from './Setup'
import { Sidebar } from './Sidebar'
import { getState, newChat, openBot, openSetup, scheduleRefresh, useStore, viewBot } from './store'
import { WorkstreamsPanel } from './Workstreams'

export function App() {
  const view = useStore(s => s.view)
  const noBots = useStore(s => !!s.config && s.config.bots.length === 0)
  const setupOpen = useStore(s => s.setupOpen)

  useEffect(() => {
    const command = (action: import('../../shared/types').MenuCommand) => {
      const state = getState()
      if (state.setupOpen || !state.config?.bots.length) return
      const botId = viewBot(state) ?? state.config.bots[0]?.id
      if (action === 'manage-bots') openSetup()
      if (action === 'new-chat') newChat(botId)
      if (action === 'search') document.querySelector<HTMLInputElement>('#search')?.focus()
    }
    const saved = window.hermes?.onProfileSaved(id => scheduleRefresh(id, 0))
    const unsubscribe = window.hermes?.onMenuCommand(command)
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey) return
      if (e.key === ',' && !e.altKey && !e.ctrlKey && !e.shiftKey) {
        e.preventDefault()
        void window.hermes?.openPreferences()
      } else if (e.key === 'n' || e.key === 'k') {
        e.preventDefault()
        command(e.key === 'n' ? 'new-chat' : 'search')
      } else if (/^[1-9]$/.test(e.key)) {
        const bot = getState().config?.bots[Number(e.key) - 1]
        if (bot) {
          e.preventDefault()
          openBot(bot.id)
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      saved?.()
      unsubscribe?.()
      window.removeEventListener('keydown', onKey)
    }
  }, [])

  // A fresh install has no bots yet: the whole window is the getting-started flow.
  if (noBots) return <Setup firstRun />

  return (
    <div className="app">
      <Sidebar />
      <main className="main">
        {view?.kind === 'kanban' ? (
          <Kanban />
        ) : view ? (
          <div className="main-split">
            <Chat />
            <WorkstreamsPanel />
          </div>
        ) : (
          <div className="boot">Waking the bots…</div>
        )}
      </main>
      {setupOpen && (
        <div className="setup-overlay">
          <Setup firstRun={false} />
        </div>
      )}
    </div>
  )
}
