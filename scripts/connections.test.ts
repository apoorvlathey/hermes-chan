import assert from 'node:assert/strict'
import * as http from 'node:http'
import test from 'node:test'
import { load } from './load-module'

const target = {
  name: 'gmail',
  action: 'reconnect',
  kind: 'connector',
  state: 'initiated',
  connect_url: 'https://example.invalid/?secret=x'
}
const op = { op_id: 'op', seq: 1, targets: [target], deadline_at: Date.now() / 1000 + 600 }
function setup(request = async (): Promise<unknown> => ({})) {
  return load('../src/renderer/src/connections.ts', { './bridge': { hermes: { request } } })
}
test('update before request retains the highest sequence and binds to the correct session and bot', () => {
  const { api } = setup()
  const owner = { type: 'session', session_id: 'one' }
  api.connectionEvent('a', 'one', 'connection.update', { ...op, owner, seq: 4 })
  api.connectionEvent('a', 'one', 'connection.request', { ...op, tool_call_id: 'tool' })
  api.connectionEvent('b', 'one', 'connection.request', op)
  api.connectionEvent('a', 'two', 'connection.update', { ...op, owner, seq: 7, settled: true })
  assert.equal(api.connection('a', 'one').seq, 4)
  assert.equal(api.connection('a', 'one').toolId, 'tool')
  assert.equal(api.connection('a', 'two'), undefined)
  api.connectionEvent('a', 'one', 'connection.update', {
    ...op,
    owner,
    seq: 5,
    settled: true,
    settled_by: 'interrupt'
  })
  api.connectionEvent('a', 'one', 'connection.request', op)
  assert.equal(api.connection('a', 'one').settled_by, 'interrupt')
  assert.equal(api.connection('a', 'one').targets[0].connect_url, undefined)
  assert.equal(api.connection('b', 'one').settled, false)
})
test('a stale resume, timer and in-flight status reply cannot replace a new operation', async () => {
  let complete!: (value: unknown) => void
  const { api, expire, timers } = setup(
    async () =>
      new Promise((resolve) => {
        complete = resolve
      })
  )
  api.restoreConnection('a', 'one', op, undefined)
  const first = api.connection('a', 'one')
  const checking = api.checkConnection(first)
  api.connectionEvent('a', 'one', 'connection.request', { ...op, op_id: 'second' })
  api.restoreConnection('a', 'one', null, first)
  complete({ ...op, settled: true, seq: 20 })
  await checking
  assert.equal(api.connection('a', 'one').op_id, 'second')
  assert.equal(api.connection('a', 'one').settled, false)
  assert.equal(timers.size, 1)
  expire()
  assert.equal(api.connection('a', 'one').settled_by, 'deadline')
  assert.equal(timers.size, 0)
})
test('a lost event is recovered by status and an absent resume retires the card', async () => {
  const { api } = setup(async () => ({ ...op, seq: 3, targets: [{ ...target, state: 'connected' }] }))
  api.restoreConnection('a', 'one', op, undefined)
  await api.checkConnection(api.connection('a', 'one'))
  const current = api.connection('a', 'one')
  assert.equal(current.targets[0].state, 'connected')
  api.restoreConnection('a', 'one', null, current)
  assert.equal(api.connection('a', 'one').settled, true)
})
test('SSH MCP OAuth relays one callback only for the correct state, bot and flow', async () => {
  const { api } = load('../src/main/authorization.ts', { electron: { shell: {} }, 'node:http': http })
  const calls: any[] = []
  const conn = {
    bot: { id: 'remote', transport: { kind: 'ssh' } },
    request: async (method: string, params: any) => {
      calls.push({ method, params })
      return { ok: true, session_id: 'flow', auth_url: 'https://example.invalid/authorize?state=opaque' }
    }
  }
  for (const link of [
    'http://example.org',
    'https://user:password@example.org/',
    'javascript:void(0)',
    'file:///test'
  ])
    assert.throws(() => api.safeAuthorization(link))
  try {
    await api.startMcp(conn, 'test')
    const redirect = calls[0].params.client_redirect_uri
    assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+\/callback$/)
    api.endMcp('remote', 'test', 'stale', true)
    assert.equal((await fetch(redirect + '?state=wrong&code=x')).status, 400)
    assert.equal(calls.length, 1)
    const result = await fetch(redirect + '?state=opaque&code=private-code')
    assert.equal(result.status, 200)
    assert.ok(!(await result.text()).includes('private-code'))
    assert.equal(calls[1].method, 'mcp.servers.oauth.callback')
    assert.equal(calls[1].params.session_id, 'flow')
    assert.equal(calls[1].params.code, 'private-code')
    api.endMcp('remote', 'test', 'flow', false)
    assert.equal(calls.length, 2)
  } finally {
    api.disposeOAuth()
  }
})
