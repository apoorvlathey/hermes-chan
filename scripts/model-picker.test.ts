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
    localStorage: { getItem: () => null, setItem: () => {} },
    console: { warn: () => {} },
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

test('catalogue loading and timeout cannot queue or cancel chat requests', async () => {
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
      return method === 'model.options' ? new Promise(() => {}) : Promise.resolve({ ok: true })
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
  const refused = assert.rejects(catalogue, /too long/)
  for (const method of ['session.create', 'prompt.submit', 'session.interrupt']) {
    assert.equal((await bot.request(method)).ok, true)
  }
  assert.equal(clients.length, 2)
  assert.deepEqual(clients[0].calls.map(c => c.method), ['session.create', 'prompt.submit', 'session.interrupt'])
  assert.ok(clients[0].calls.every(c => c.timeout === undefined), 'chat keeps the default deadline')
  assert.deepEqual(clients[1].calls, [{ method: 'model.options', timeout: 20_000 }])
  expire()
  await refused
  assert.equal(clients[1].killed, true)
  assert.equal(clients[0].killed, false)
  assert.equal((await bot.request('prompt.submit')).ok, true)
  bot.stop()
  assert.equal(clients[0].killed, true)
})
