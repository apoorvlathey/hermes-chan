import type {
  ConnectionAnswer,
  ConnectionOperationStatus,
  ConnectionRequestPayload,
  ConnectionUpdatePayload,
  ConnectionSettleReason,
  ConnectionOperationTarget
} from '../../../vendor/hermes-shared/gateway-contract.generated'
import { hermes } from './bridge'

export type Target = ConnectionOperationTarget
export type Operation = ConnectionOperationStatus & {
  botId: string
  sid: string | null
  toolId?: string | null
  display?: ConnectionRequestPayload['display']
  error?: string
  busy?: boolean
  opened?: string
  closed?: string
}
type Snapshot = ConnectionRequestPayload | ConnectionUpdatePayload | ConnectionOperationStatus
// Each configured bot owns a separate, profile-ticketed socket. Null is the
// account owner, never a fallback for a missing session on a chat event.
const route = (bot: string, sid: string | null) => JSON.stringify([bot, sid])
const operations = new Map<string, Operation>()
const listeners = new Set<() => void>()
const retired = new Set<string>()
const deadlines = new Map<string, number>()
export function subscribeConnections(fn: () => void) {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}
export const connection = (bot: string, sid: string | null) => operations.get(route(bot, sid))
const current = (op: Operation) => {
  const latest = connection(op.botId, op.sid)
  return latest?.op_id === op.op_id && !latest.settled ? latest : undefined
}
function publish(op: Operation) {
  const key = route(op.botId, op.sid)
  operations.set(key, op)
  for (const fn of listeners) fn()
}

function retire(op: Operation) {
  const key = route(op.botId, op.sid)
  window.clearTimeout(deadlines.get(key))
  deadlines.delete(key)
  retired.add(JSON.stringify([key, op.op_id]))
  if (retired.size > 512) retired.delete(retired.values().next().value!)
}

export function finishConnection(op: Operation, reason?: ConnectionSettleReason, closed?: string) {
  const latest = current(op)
  if (!latest) return
  retire(latest)
  publish({
    ...latest,
    opened: undefined,
    settled: true,
    settled_by: reason,
    closed,
    busy: false,
    error: undefined,
    targets: latest.targets.map(({ name, state, action, kind }) => ({ name, state, action, kind }))
  })
}

export function receiveConnection(botId: string, sid: string | null, data: Snapshot, opening = false) {
  if (
    typeof data?.op_id !== 'string' ||
    !data.op_id ||
    !Number.isFinite(data.seq) ||
    !Number.isFinite(data.deadline_at) ||
    !Array.isArray(data.targets) ||
    data.targets.some((t) => !t?.name || !t.kind || typeof t.state !== 'string' || typeof t.action !== 'string')
  )
    return
  const key = route(botId, sid)
  if (retired.has(JSON.stringify([key, data.op_id]))) return
  const existing = operations.get(key)
  const same = existing?.op_id === data.op_id ? existing : undefined
  if (existing && !same && !opening) return
  if (same?.settled) return
  if (same && data.seq < same.seq) {
    if (opening && 'tool_call_id' in data && !same.toolId)
      publish({ ...same, toolId: data.tool_call_id, display: data.display })
    return
  }
  if (existing && !same) retire(existing)
  const op: Operation = {
    ...same,
    botId,
    sid,
    op_id: data.op_id,
    seq: data.seq,
    deadline_at: data.deadline_at,
    targets: data.targets,
    settled: false,
    opened: data.targets.some((t) => t.name === same?.opened && t.state === 'initiated')
      ? same?.opened
      : undefined,
    toolId: 'tool_call_id' in data ? data.tool_call_id : same?.toolId,
    display: 'display' in data ? data.display : same?.display,
    error: data.seq > (same?.seq ?? -1) ? undefined : same?.error
  }
  operations.set(key, op)
  if ('settled' in data && data.settled) return finishConnection(op, data.settled_by ?? undefined)
  const delay = op.deadline_at * 1000 - Date.now()
  if (delay <= 0) return finishConnection(op, 'deadline')
  if (!same || same.deadline_at !== op.deadline_at) {
    window.clearTimeout(deadlines.get(key))
    deadlines.set(
      key,
      window.setTimeout(() => finishConnection(op, 'deadline'), delay)
    )
  }
  publish(op)
}

export function connectionEvent(bot: string, sid: string | undefined, type: string, data: any) {
  if (type === 'connection.request') {
    if (data?.owner && (data.owner.type !== 'session' || data.owner.session_id !== sid)) return
    if (sid) receiveConnection(bot, sid, data, true)
    return
  }
  const owner = data?.owner
  if (owner?.type === 'account') {
    // Account broadcasts may be for another operation in this profile.
    if (connection(bot, null)?.op_id === data.op_id) receiveConnection(bot, null, data)
  } else {
    const session = owner?.session_id ?? sid
    if (!session || (sid && sid !== session) || (owner && owner.type !== 'session')) return
    receiveConnection(bot, session, data)
  }
}

export function restoreConnection(
  bot: string,
  sid: string,
  data: ConnectionRequestPayload | null | undefined,
  before: Operation | undefined
) {
  const active = connection(bot, sid)
  if (active?.op_id !== before?.op_id && active?.op_id !== data?.op_id) return
  if (data) receiveConnection(bot, sid, data, true)
  else if (active && active.op_id === before?.op_id) finishConnection(active, undefined, 'No longer pending')
}

const owner = (op: Operation) => (op.sid === null ? { type: 'account' } : { type: 'session', session_id: op.sid })
const params = (op: Operation) => ({ owner: owner(op), op_id: op.op_id })
export function authOrigin(url?: string | null) {
  if (!url) return
  try {
    const u = new URL(url)
    if (u.protocol === 'https:' && !u.username && !u.password) return u.origin
  } catch {
    /* never display or log the raw authorization link */
  }
}

export function clearSettled(bot: string, sid: string) {
  if (!connection(bot, sid)?.settled) return
  operations.delete(route(bot, sid))
  for (const fn of listeners) fn()
}

const checking = new Set<string>()
const checkError = 'Couldn’t check progress. Retrying…'
export async function checkConnection(op: Operation, wake = false) {
  const key = JSON.stringify([op.botId, op.sid, op.op_id])
  if (!current(op)) return
  if (wake) await hermes.request(op.botId, 'connectors.operation.wake', params(op)).catch(() => {})
  if (!current(op) || checking.has(key)) return
  checking.add(key)
  try {
    const next = await hermes.request<ConnectionOperationStatus>(
      op.botId,
      'connectors.operation.status',
      params(op)
    )
    const active = current(op)
    if (!active || next.op_id !== op.op_id) return
    if (next.seq > active.seq || next.settled) receiveConnection(op.botId, op.sid, next)
    else if (active.error === checkError) publish({ ...active, error: undefined })
  } catch (err) {
    const reason = (err as { data?: { reason?: string } }).data?.reason
    const active = current(op)
    if (!active) return
    if (reason?.toLowerCase() === 'unknown_operation') finishConnection(active, undefined, 'No longer pending')
    else if (!active.error) publish({ ...active, error: checkError })
  } finally {
    checking.delete(key)
  }
}

export type Action = { open: Target } | { retry: Target } | { result: ConnectionAnswer }
export async function act(op: Operation, action: Action) {
  if (current(op) !== op || op.busy || Date.now() >= op.deadline_at * 1000) return
  publish({ ...op, busy: true, error: undefined })
  try {
    if ('open' in action) {
      const target = action.open
      if (!op.targets.includes(target) || !target.connect_url || !authOrigin(target.connect_url)) throw Error()
      await hermes.openAuthorization(target.connect_url)
      const active = current(op)
      if (
        active?.targets.some(
          (t) => t.name === target.name && t.connect_url === target.connect_url && t.state === 'initiated'
        )
      )
        publish({ ...active, opened: target.name })
      return
    }
    if ('retry' in action) {
      const t = action.retry
      const next = await hermes.request<ConnectionOperationStatus>(op.botId, 'connectors.connect', {
        owner: owner(op),
        reconnect: true,
        connectors: [t.name],
        ...(op.sid !== null
          ? {}
          : t.alias
            ? { alias: t.alias }
            : t.connection_id
              ? { connection_id: t.connection_id }
              : {})
      })
      if (op.sid !== null && next.op_id !== op.op_id) throw Error()
      if (current(op)) receiveConnection(op.botId, op.sid, next, true)
    } else {
      const res = await hermes.request<{ settled: boolean }>(op.botId, 'connection.respond', {
        ...params(op),
        result: action.result
      })
      if (res.settled) {
        await checkConnection(op)
        finishConnection(op, action.result.settled_by ?? 'all_resolved')
        return
      }
    }
    void checkConnection(op)
  } catch {
    const active = current(op)
    if (active) publish({ ...active, error: 'Couldn’t complete that action. Check the connection and try again.' })
    void checkConnection(op)
  } finally {
    const active = current(op)
    if (active) publish({ ...active, busy: false })
  }
}
