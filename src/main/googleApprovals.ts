import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { GooglePrompt } from '../shared/types'

// Separate from the bot gateway. Only this local owner's SSH identity can answer.
// No OAuth material, Google requestState or generic shell commands reach the UI.
export function watchGoogle(host: string, owner: string, emit: (cards: GooglePrompt[]) => void) {
  if (![host, owner].every(x => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(x))) throw Error('Invalid approval host')
  const cards = new Map<string, GooglePrompt>()
  let child: ReturnType<typeof spawn> | undefined
  let retry: NodeJS.Timeout | undefined
  let stopped = false
  const publish = () => emit([...cards.values()])
  function start() {
    const proc = spawn('/usr/bin/ssh', [
      '-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oForwardAgent=no',
      '-oClearAllForwardings=yes', '-oConnectTimeout=8', '-oServerAliveInterval=10',
      '-oServerAliveCountMax=2', '-S', 'none', '-l', owner, host,
      'exec /usr/bin/nc -N -U /run/hermes-google-approval.sock'
    ], { stdio: ['pipe', 'pipe', 'ignore'] })
    child = proc
    let ready = false
    proc.stdin.on('error', () => proc.kill())
    proc.on('error', () => proc.kill())
    createInterface({ input: proc.stdout }).on('line', line => {
      if (stopped || proc !== child) return
      try {
        const row = JSON.parse(line)
        if (!ready && row.ready === true) { ready = true; return }
        if (!ready) return proc.kill()
        if (row.remove) cards.delete(row.remove)
        else {
          const { id, product, tool, message, question, args } = row
          if (!/^[a-f0-9]{32}$/.test(id) || cards.has(id) ||
              !['gmail','calendar'].includes(product) || typeof tool !== 'string' ||
              typeof message !== 'string' || typeof question !== 'string' || !args) return proc.kill()
          cards.set(id, { id, product, tool, message, question, args })
        }
        publish()
      } catch { proc.kill() }
    })
    proc.on('close', () => {
      if (stopped) return
      child = undefined
      cards.clear()
      publish()
      retry = setTimeout(start, ready ? 2000 : 15000)
    })
  }
  start()
  return {
    snapshot: () => [...cards.values()],
    answer(ids: string[], allow: boolean) {
      if (!child?.stdin?.writable || typeof allow !== 'boolean' || !Array.isArray(ids) ||
          !ids.length || new Set(ids).size !== ids.length || ids.some(id => !cards.has(id))) {
        throw Error('Approval expired')
      }
      const choice = allow ? 'ALLOW_ONCE' : 'DENY_ONCE'
      for (const id of ids) cards.delete(id)
      child.stdin.write(ids.map(id => JSON.stringify({ id, choice }) + '\n').join(''))
      publish()
    },
    stop() {
      stopped = true
      clearTimeout(retry)
      child?.kill()
      cards.clear()
      publish()
    }
  }
}
