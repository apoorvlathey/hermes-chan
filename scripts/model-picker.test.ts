/** Regression checks for stalled catalogues and chat transport isolation.
 * Run: pnpm exec tsx --test scripts/model-picker.test.ts */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

function load(file: string, mocks: Record<string, unknown>) {
  const timers = new Map<number, () => void>()
  let next = 0
  const exports = {}
  const code = ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText
  vm.runInNewContext(code, {
    exports,
    require: (id: string) => {
      assert.ok(id in mocks, `unexpected dependency: ${id}`)
      return mocks[id]
    },
    crypto, document: { hasFocus: () => true },
    localStorage: { getItem: () => null, setItem: () => {} },
    console: { warn: () => {} },
    window: { setTimeout: (cb: () => void) => { const id = ++next; timers.set(id, cb); return id } },
    setTimeout: (cb: () => void) => { const id = ++next; timers.set(id, cb); return id },
    clearTimeout: (id: number) => timers.delete(id)
  }, { filename: file })
  return { api: exports as any, expire: () => { for (const [id, cb] of [...timers]) { timers.delete(id); cb() } }, timers }
}

const payload = (name = 'test-model') => ({ model: name, provider: 'test', providers: [
  { slug: 'test', name: 'Test', authenticated: true, models: [name] }
] })
const deferred = () => {
  let resolve!: (v: any) => void
  const promise = new Promise<any>(r => { resolve = r })
  return { promise, resolve }
}
function models(request: (...args: any[]) => Promise<any>) {
  return load('../src/renderer/src/models.ts', {
    react: { useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot() },
    './bridge': { hermes: { request, desktopModelPrefs: async () => ({}) } },
    './store': { getState: () => ({}), patchThreadPublic: () => {} }
  })
}

test('a stalled catalogue leaves loading, exposes retry, and ignores a late reply', async () => {
  const stalled = deferred()
  let calls = 0
  const { api, expire, timers } = models(async () => ++calls === 1 ? stalled.promise : payload('retry-model'))
  const first = api.loadModelOptions('bot')
  await api.loadModelOptions('bot')
  assert.equal(calls, 1, 'duplicate opens share the in-flight request')
  expire()
  await first
  assert.equal(api.useModels().loading.bot, false)
  assert.match(api.useModels().errors.bot, /too long/)
  await api.loadModelOptions('bot', undefined, true)
  assert.equal(api.useModels().options.bot.model, 'retry-model')
  assert.equal(api.useModels().errors.bot, undefined)
  stalled.resolve(payload('late-model'))
  await Promise.resolve()
  assert.equal(api.useModels().options.bot.model, 'retry-model')
  await api.loadModelOptions('bot')
  assert.equal(calls, 2, 'a fresh cached list loads immediately on reopen')
  assert.equal(timers.size, 0)
})

test('provider filter changes supersede an in-flight request', async () => {
  const first = deferred()
  const second = deferred()
  let calls = 0
  const { api } = models(async (_bot, _method, params) => {
    calls++
    return params.explicit_only ? first.promise : second.promise
  })
  const old = api.loadModelOptions('bot')
  api.setShowAll('bot', true)
  assert.equal(calls, 2)
  second.resolve(payload('all-providers'))
  await new Promise(r => setImmediate(r))
  first.resolve(payload('old-filter'))
  await old
  assert.equal(api.useModels().options.bot.model, 'all-providers')
  assert.equal(api.useModels().loading.bot, false)
})

test('refresh failure keeps the last successful list available', async () => {
  let fail = false
  const { api } = models(async () => {
    if (fail) throw new Error('offline')
    return payload()
  })
  await api.loadModelOptions('bot')
  fail = true
  await api.loadModelOptions('bot', undefined, true)
  assert.equal(api.useModels().options.bot.model, 'test-model')
  assert.equal(api.useModels().errors.bot, 'offline')
  assert.equal(api.useModels().loading.bot, false)
})

test('sidebar and catalogue reads cannot queue or cancel chat requests', async () => {
  const clients: FakeGateway[] = []
  class FakeGateway {
    killed = false
    calls: { method: string; timeout?: number }[] = []
    constructor(_options: unknown) { clients.push(this) }
    on() {}
    start() {}
    drain() {}
    kill() { this.killed = true }
    request(method: string, _params: unknown, timeout?: number) {
      this.calls.push({ method, timeout })
      return ['model.options', 'session.list'].includes(method) ? new Promise(() => {}) : Promise.resolve({ ok: true })
    }
  }
  const { api, expire } = load('../src/main/bots.ts', {
    electron: { app: { getVersion: () => 'test' } },
    '../../vendor/hermes-shared/node/gateway-client': { GatewayClient: FakeGateway },
    './transport': { connectGateway: () => {}, resetHost: async () => {} }
  })
  const bot = new api.BotConnection({ id: 'test', transport: { kind: 'local', profile: 'default' } }, {
    status: () => {}, event: () => {}, request: () => {}
  })
  const catalogue = bot.request('model.options')
  const sidebar = assert.rejects(bot.request('session.list'), /too long/)
  await bot.request('profiles.list')
  await bot.request('profiles.get_asset')
  const refused = assert.rejects(catalogue, /too long/)
  for (const method of ['session.create', 'prompt.submit', 'session.interrupt']) {
    assert.equal((await bot.request(method)).ok, true)
  }
  assert.equal(clients.length, 3)
  assert.deepEqual(clients[2].calls.map(c => c.method), ['session.list', 'profiles.list', 'profiles.get_asset'])
  assert.deepEqual(clients[0].calls.map(c => c.method), ['session.create', 'prompt.submit', 'session.interrupt'])
  assert.ok(clients[0].calls.every(c => c.timeout === undefined), 'chat keeps the default deadline')
  assert.deepEqual(clients[1].calls, [{ method: 'model.options', timeout: 20_000 }])
  expire()
  await Promise.all([refused, sidebar])
  assert.equal(clients[2].killed, true)
  assert.equal(clients[1].killed, true)
  assert.equal(clients[0].killed, false)
  assert.equal((await bot.request('prompt.submit')).ok, true)
  bot.stop()
  assert.equal(clients[0].killed, true)
})


const tick = () => new Promise(resolve => setImmediate(resolve))

function chatStore(request: (...args: any[]) => Promise<any>, recentSessions: () => Promise<any[]>) {
  const store = load('../src/renderer/src/store.ts', {
    react: {}, './bridge': { hermes: { request, recentSessions } },
    './models': {
      createParamsFor: () => ({ params: {} }), applyFastAfterCreate: async () => {},
      fencedMutate: (...args: any[]) => request('bot', 'session.mutate', args)
    },
    './slash': { parseSlash: () => null }, './transcript': {}
  })
  store.api.getState().config = { bots: [{ id: 'bot', transport: { profile: 'default' } }], hiddenSources: ['cron'] }
  return store
}

test('late create and lost acknowledgement preserve both chats and the original submission identity', async () => {
  const created = deferred()
  const sends: any[] = []
  const { api } = chatStore(async (_, method, params) => {
    if (method === 'session.create') return created.promise
    assert.equal(method, 'prompt.submit')
    sends.push(params)
    if (sends.length === 1) throw new Error('request timed out after 120s: prompt.submit')
    return { status: 'started' }
  }, async () => [])
  api.newChat('bot')
  const sent = api.send('first')
  assert.equal(api.visibleSessions()[0].title, 'first')
  api.newChat('bot')
  const second = api.focusedKey()
  created.resolve({ session_id: 'one' })
  await sent
  assert.equal(api.focusedKey(), second)
  assert.equal(api.visibleSessions().length, 2)
  assert.equal(sends.length, 2)
  assert.ok(sends[0].submission_id)
  assert.deepEqual(sends[0], sends[1])
})

test('refresh bursts coalesce, stale history preserves pins, and a failed live feed keeps recent chats', async () => {
  const history = deferred()
  let calls = 0
  const { api, expire, timers } = chatStore(async (_, method) => {
    if (method === 'profiles.list') return { profiles: [{ name: 'default' }] }
    if (method === 'session.mutate') return {}
    if (calls > 1) throw new Error('live unavailable')
    return { sessions: [{ id: 'live', message_count: 1 }, { id: 'routine', source: 'cron', message_count: 1 }] }
  }, async () => ++calls === 1 ? history.promise : [{ id: 'old', pinned: true, message_count: 1 }])
  const row = { id: 'old', key: 'bot:old', resumeId: 'old', botId: 'bot', pinned: false, messageCount: 1 }
  api.getState().sessions.bot = [row]
  api.scheduleRefresh('bot')
  expire()
  await tick()
  for (let i = 0; i < 10; i++) api.scheduleRefresh('bot')
  await api.setPinned(row, true)
  assert.equal(timers.size, 0)
  history.resolve([{ id: 'old', pinned: false, message_count: 1 }])
  await tick()
  assert.equal(api.pinnedSessions()[0].id, 'old')
  assert.equal(timers.size, 1)
  expire()
  await tick()
  assert.equal(calls, 2)
  assert.equal(api.visibleSessions().length, 1)
  assert.equal(api.visibleSessions()[0].id, 'live')
})
