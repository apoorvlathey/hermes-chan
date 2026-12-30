import assert from 'node:assert/strict'
import test from 'node:test'
import * as work from '../src/main/workstreams'
import type { BotConnection } from '../src/main/bots'
import { load } from './load-module'

const row = { ref: 'W7', kind: 'workstream', status: 'ready', closed: true, closed_at: 123 }
const answer = { ok: true, ref: 'W7', status: 'ready', work: row }
function connection(api: (...args: any[]) => Promise<unknown>, profile = 'lab') {
  return { bot: { transport: { profile } }, api } as unknown as BotConnection
}

test('resolve sends only a canonical W ref to the selected ticketed profile', async () => {
  for (const profile of ['default', 'lab']) {
    const calls: unknown[] = []
    const bot = connection(async (...args) => { calls.push(args); return answer }, profile)
    for (const ref of ['W0', 'W01', 'W7/stop', 'w7', 'W7\n', ' W7', 'P7', ['W7']]) {
      await assert.rejects(work.resolveWorkstream(bot, ref as string), /Invalid/)
    }
    assert.deepEqual(await work.resolveWorkstream(bot, 'W7'), { status: 'ready', closedAt: 123 })
    assert.deepEqual(calls, [['POST', '/api/plugins/conduit_push/workstreams/W7/resolve', { profile }, {}]])
  }
})

test('require native confirmation for this workstream, independent of status', async () => {
  for (const result of [null, {}, { ...answer, ok: false }, { ...answer, ref: 'W9' },
    ...[{ ref: 'W8' }, { kind: 'ask_in' }, { closed: false }, { closed_at: 0 }, { closed_at: '1' },
      { closed_at: Infinity }, { status: 'failed' }].map(change => ({ ...answer, work: { ...row, ...change } }))]) {
    await assert.rejects(work.resolveWorkstream(connection(async () => result), 'W7'), /confirm/)
  }
  await assert.rejects(work.resolveWorkstream(connection(async () => { throw Error('Not found') }), 'W7'), /Conduit/)
})

test('only native resolve permissions on matching open workstreams enable the action', async () => {
  const rows = ['ready', 'waiting', 'failed', 'needs_you', 'starting', 'running', 'done', 'ready', 'ready', 'ready']
    .map((status, i) => ({ ref: 'W' + (i + 1), status, closed_at: i === 6 ? 123 : 0 }))
  const native = rows.map(r => ({ ...r, kind: 'workstream', closed: false, manage: ['resolve'] }))
  native[7].manage = []
  native[8].kind = 'ask_out'
  native[9].closed = true
  const { api } = load('../src/main/workstreams.ts', {
    './transport': {}, 'node:child_process': {}, 'node:util': { promisify: () => async () => ({ stdout: JSON.stringify(rows) }) }
  })
  const calls: unknown[] = []
  const list = await api.listWorkstreams(connection(async (...args) => {
    calls.push(args)
    return { ok: true, work: native }
  }))
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['GET', '/api/plugins/conduit_push/workstreams', { profile: 'lab' }]])
  assert.deepEqual(Array.from(list, (w: any) => !!w.canResolve), rows.map((_, i) => i < 3))
  const offline = await api.listWorkstreams(connection(async () => { throw Error('Plugin not found') }))
  assert.equal(offline.length, rows.length)
  assert.ok(offline.every((w: any) => !w.canResolve))
})

function fixture(hermes: object) {
  const { api } = load('../src/renderer/src/store.ts', {
    react: {}, './bridge': { hermes }, './models': {}, './connections': {}, './historyCache': {}, './slash': {}, './transcript': {}
  })
  const open = { ref: 'W7', status: 'ready', sessionId: 'history', closedAt: 0, canResolve: true }
  api.getState().workstreams = { a: [open], b: [open] }
  return api
}

test('duplicate submissions, switching bots and a pre-resolution poll cannot undo closure', async () => {
  let finish!: (v: unknown) => void
  let stale!: (v: unknown) => void
  const calls: string[] = []
  let reads = 0
  const api = fixture({
    workstreams: async (id: string) => {
      calls.push(id)
      if (++reads === 1) return new Promise(r => { stale = r })
      throw Error('offline')
    },
    resolveWorkstream: (id: string, ref: string) => {
      calls.push(id + ref)
      return new Promise(r => { finish = r })
    }
  })
  const before = api.getState().workstreams.a
  const poll = api.loadWorkstreams('a')
  const saving = api.resolveWorkstream('a', 'W7')
  void api.resolveWorkstream('a', 'W7')
  api.getState().view = { kind: 'bot', botId: 'b' }
  finish({ closedAt: 123, status: 'ready' })
  await saving
  stale(before)
  await poll
  await api.resolveWorkstream('a', 'W7')
  assert.deepEqual(calls, ['a', 'aW7', 'a'])
  const [closed] = api.getState().workstreams.a
  assert.equal(closed.closedAt, 123)
  assert.equal(closed.status, 'ready')
  assert.equal(closed.sessionId, 'history')
  assert.equal(api.isActiveWork(closed), false)
  assert.equal(api.isActiveWork(api.getState().workstreams.b[0]), true)
})

test('refusal is retryable and a refresh reconciles a race with another client', async () => {
  let tries = 0
  const api = fixture({
    workstreams: async () => [{ ref: 'W7', status: 'ready', closedAt: tries === 1 ? 0 : 456, canResolve: tries === 1 }],
    resolveWorkstream: async () => { tries++; throw Error('Try again') }
  })
  await api.resolveWorkstream('a', 'W7')
  assert.equal(api.getState().resolutions['a:W7'], 'Try again')
  assert.equal(api.getState().workstreams.a[0].closedAt, 0)
  await api.resolveWorkstream('a', 'W7')
  assert.equal(api.getState().workstreams.a[0].closedAt, 456)
  assert.equal(tries, 2)
})

test('older registry snapshots cannot resurrect a confirmed closure, but a later reopen can', async () => {
  let updatedAt = 100
  const api = fixture({
    workstreams: async () => [{ ref: 'W7', status: 'ready', closedAt: 0, updatedAt, canResolve: true }],
    resolveWorkstream: async () => ({ status: 'ready', closedAt: 123 })
  })
  await api.resolveWorkstream('a', 'W7')
  assert.equal(api.getState().workstreams.a[0].closedAt, 123)
  updatedAt = 124
  await api.loadWorkstreams('a')
  assert.equal(api.getState().workstreams.a[0].closedAt, 0)
})

test('never resolve against an implicit or trimmed profile', async () => {
  let sent = false
  for (const profile of ['', ' ', ' lab ']) {
    const bot = connection(async () => { sent = true; return answer }, profile)
    await assert.rejects(work.resolveWorkstream(bot, 'W7'), /profile/)
  }
  assert.equal(sent, false)
})
