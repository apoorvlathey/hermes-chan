import { useEffect, useState } from 'react'
import type { GooglePrompt } from '../../shared/types'
import { hermes } from './bridge'

export function useGoogleCards(enabled: boolean) {
  const [cards, setCards] = useState<GooglePrompt[]>([])
  useEffect(() => {
    setCards([])
    if (!enabled) return
    let changed = false
    const off = hermes.onGooglePending(rows => { changed = true; setCards(rows) })
    void hermes.googlePending().then(rows => { if (!changed) setCards(rows) })
    return () => { changed = true; off() }
  }, [enabled])
  return enabled ? cards : []
}

function archive(p: GooglePrompt) {
  if (p.product !== 'gmail' || typeof p.args.messageId !== 'string') return false
  const key = p.tool === 'unlabel_message' ? 'labelIds' : 'removeLabelIds'
  return ['unlabel_message', 'update_message_labels'].includes(p.tool) &&
    Object.keys(p.args).length === 2 && JSON.stringify(p.args[key]) === '["INBOX"]'
}

export function GoogleCard({ cards, color }: { cards: GooglePrompt[]; color: string }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const first = cards[0]
  // Only group identical archive operations. The button is bound to the exact displayed IDs.
  const batch = archive(first) ? cards.filter(archive).slice(0, 8) : [first]
  const ids = batch.map(p => p.id)
  const answer = async (allow: boolean) => {
    if (busy) return
    setBusy(true)
    try { await hermes.googleAnswer(ids, allow); setError('') }
    catch { setError('Could not confirm. Check the result before retrying.') }
    finally { setBusy(false) }
  }
  return <section className="prompt-card google-card" style={{ ['--bot' as string]: color }} aria-label="Google approval">
    <div className="prompt-head">
      {archive(first) ? `Gmail · Archive ${batch.length} message${batch.length === 1 ? '' : 's'}?`
        : `${first.product === 'calendar' ? 'Google Calendar' : 'Gmail'} · ${first.tool.replaceAll('_', ' ')}`}
    </div>
    {batch.map(p => <div key={p.id} className="google-action">
      <div className="prompt-desc" dir="auto">{p.message}</div>
      <strong dir="auto">{p.question}</strong>
      <details><summary>{p.tool} · Request details</summary>
        <pre className="prompt-cmd">{JSON.stringify(p.args, null, 2)}</pre>
      </details>
    </div>)}
    {archive(first) && <div className="prompt-desc">Remove INBOX only. Keep other labels and read status.</div>}
    {error && <div role="alert">{error}</div>}
    <div className="prompt-actions" key={ids.join(':')}>
      <button disabled={busy} className="primary" onClick={() => void answer(true)}>
        {batch.length > 1 ? `Allow all ${batch.length} once` : 'Allow once'}
      </button>
      <button disabled={busy} className="ghost" onClick={() => void answer(false)}>Deny</button>
    </div>
  </section>
}
