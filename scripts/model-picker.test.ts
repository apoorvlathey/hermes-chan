/** Regression checks for stalled catalogues and chat transport isolation.
 * Run: pnpm exec tsx --test scripts/model-picker.test.ts */
import assert from 'node:assert/strict'
import { load } from './load-module'
import test from 'node:test'
import { isSilentReply } from '../src/renderer/src/transcript'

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

function chatStore(request: (...args: any[]) => Promise<any>, recentSessions: () => Promise<any[]>, storage?: Map<string, string>, history = { readHistory: async (..._args: any[]): Promise<any[]> => [] }, historyPage?: (...args: any[]) => Promise<any>) {
  let emit!: (event: any) => void
  let status!: (state: any) => void
  const config = { bots: [{ id: 'bot', transport: { profile: 'default' } }], hiddenSources: ['cron'] }
  const store = load('../src/renderer/src/store.ts', {
    react: {}, './bridge': { hermes: {
      request, historyPage, recentSessions, config: async () => config, statuses: async () => [],
      onEvent: (cb: typeof emit) => { emit = cb }, onOpenChat() {}, onRequest() {}, onStatus: (cb: typeof status) => { status = cb }
    } },
    './models': {
      noteFence() {}, loadModelOptions() {}, loadSessionModel() {}, createParamsFor: () => ({ params: {} }), applyFastAfterCreate: async () => {},
      fencedMutate: (...args: any[]) => request('bot', 'session.mutate', args)
    },
    './connections': load('../src/renderer/src/connections.ts', { './bridge': { hermes: { request } } }).api,
    './historyCache': { ...history, saveHistory() {}, pruneHistory() {} },
    './slash': load('../src/renderer/src/slash.ts', { './bridge': { hermes: { request } } }).api, './transcript': { isSilentReply }
  }, storage)
  store.api.getState().config = config
  return {
    ...store, emit: (event: any) => emit({ botId: 'bot', event }),
    status: (state: string) => status({ botId: 'bot', state })
  }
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

test('bot and chat dots follow assistant replies across live events and picker refreshes', async () => {
  let time = 0
  let reply: string | null = 'old'
  let running = false
  const { api, expire, emit } = chatStore(async (_, method) => {
    if (method === 'profiles.list') return { profiles: [{ name: 'default',
      canonical_session: { id: 'home', resolved_id: 'tip', last_active: time } }] }
    return { sessions: ['tip', 'chat'].map(id => ({
      id, message_count: time, last_active_at: time, last_reply: reply, running
    })) }
  }, async () => [])
  await api.boot()
  api.getState().view = null
  const refresh = async () => {
    time += 10
    api.scheduleRefresh('bot')
    expire()
    await tick()
  }
  const check = (bot: boolean, chat: boolean) => {
    assert.equal(api.botUnread(api.getState().bots.bot), bot)
    assert.equal(api.isUnread('bot:chat'), chat)
    assert.equal(api.unreadSessions().length, Number(chat))
  }
  await refresh()
  await refresh()
  check(false, false)
  running = true
  reply = 'tool progress'
  await refresh()
  check(false, false)
  running = false
  for (reply of [null, 'old', 'NO_REPLY']) {
    await refresh()
    check(false, false)
  }
  reply = 'new'
  await refresh()
  check(true, true)
  api.markAllRead()
  check(true, false)
  api.openBot('bot')
  api.getState().view = null
  check(false, false)
  const complete = (session_id: string, text: string, status = 'complete') =>
    emit({ type: 'message.complete', session_id, payload: { text, status } })
  complete('chat', '   ')
  complete('tip', '[SILENT]')
  complete('chat', 'failed', 'error')
  complete('chat', 'partial', 'interrupted')
  check(false, false)
  complete('chat', 'new')
  complete('tip', 'new')
  check(true, true)
  api.markAllRead()
  api.getState().view = { kind: 'session', key: 'bot:chat' }
  complete('chat', 'focused')
  api.getState().view = null
  reply = 'focused'
  await refresh()
  check(true, false)
})

test('sidebar restores pins before fetch, retains them offline and reconciles complete snapshots', async () => {
  const storage = new Map<string, string>()
  const rows = [
    { id: 'one', title: 'One', preview: 'private prompt', message_count: 2, pinned: true },
    { id: 'two', preview: 'Untitled preview', message_count: 4 }
  ]
  const request = async (_: string, method: string) => {
    if (method === 'profiles.list') return { profiles: [{ name: 'default', display_name: 'Atlas' }] }
    if (method === 'session.mutate') return {}
    return { sessions: rows.map(r => ({ ...r, last_reply: 'private reply', running: true })) }
  }
  const first = chatStore(request, async () => rows, storage)
  await first.api.boot()
  first.api.scheduleRefresh('bot')
  first.expire()
  await tick()
  await first.api.setPinned(first.api.visibleSessions()[0], true)
  assert.equal(first.api.pinnedSessions()[0].id, 'two')
  assert.doesNotMatch([...storage.values()].join(''), /private prompt|private reply/)

  const pending = deferred()
  const next = chatStore(request, () => pending.promise, storage)
  await next.api.boot()
  assert.equal(next.api.getState().bots.bot.name, 'Atlas')
  assert.equal(next.api.pinnedSessions().map((r: any) => r.id).join(','), 'two,one')
  assert.equal(next.api.pinnedSessions()[0].preview, 'Untitled preview')
  assert.equal(next.api.pinnedSessions()[0].running, false)
  next.api.scheduleRefresh('bot')
  next.expire()
  await tick()
  assert.equal(next.api.pinnedSessions().length, 2)
  pending.resolve(null)
  await tick()
  assert.equal(next.api.pinnedSessions().length, 2)

  const online = chatStore(async (_, method) => method === 'profiles.list' ? request(_, method) : { sessions: [] },
    async () => [{ ...rows[1], pinned: false }], storage)
  await online.api.boot()
  assert.equal(online.api.pinnedSessions().length, 2)
  online.api.scheduleRefresh('bot')
  online.expire()
  await tick()
  assert.equal(online.api.pinnedSessions().length, 0)
  assert.equal(online.api.visibleSessions().length, 1)
  const restarted = chatStore(request, async () => [], storage)
  await restarted.api.boot()
  assert.equal(restarted.api.visibleSessions()[0].id, 'two')
  assert.equal(restarted.api.pinnedSessions().length, 0)

  const other = chatStore(request, async () => [], storage)
  other.api.getState().config.bots[0].transport.profile = 'different'
  await other.api.boot()
  assert.equal(other.api.visibleSessions().length, 0)
  assert.ok(![...storage.keys()].some(key => key.startsWith('hermes-chan.sidebar.')))
})

test('selecting a cached chat during connection resumes its existing session once ready', async () => {
  const calls: string[] = []
  const store = chatStore(async (_, method, params) => {
    calls.push(method)
    assert.equal(params.session_id, 'tip')
    return { session_id: 'tip', messages: [], prompts: [] }
  }, async () => [])
  await store.api.boot()
  store.status('connecting')
  const row = { key: 'bot:old', botId: 'bot', id: 'old', resumeId: 'tip', title: 'Old' }
  store.api.openSession(row)
  await store.api.send('too early')
  assert.deepEqual(calls, [])
  store.status('ready')
  await tick()
  assert.deepEqual(calls, ['session.resume'])
  assert.equal(store.api.getState().threads[row.key].liveId, 'tip')
})

test('cached messages paint before resume, then fresh history replaces them without losing a live reply', async () => {
  const resume = deferred()
  const refresh = deferred()
  const { api, emit } = chatStore(async (_, method) => {
    if (method === 'session.resume') return resume.promise
    assert.equal(method, 'session.history')
    return refresh.promise
  }, async () => [], undefined, {
    readHistory: async () => [{ kind: 'assistant', id: 'i1', text: 'cached', ts: 1 }]
  })
  await api.boot()
  const row = { key: 'bot:old', id: 'old', botId: 'bot', resumeId: 'tip', title: 'Old' }
  const thread = () => api.getState().threads[row.key]
  api.openSession(row)
  await tick()
  assert.equal(thread().loading, true)
  assert.equal(thread().items[0].text, 'cached')
  const id = thread().items[0].id
  resume.resolve({ session_id: 'tip', messages: [
    { role: 'assistant', text: 'fresh', timestamp: 1 }, { role: 'assistant', text: 'later', timestamp: 2 }
  ] })
  await tick()
  assert.equal(thread().loading, false)
  assert.equal(thread().items[0].id, id)
  assert.equal(thread().items[0].text, 'fresh')
  assert.equal(thread().items.length, 2)
  api.newChat('bot')
  api.openSession(row)
  assert.equal(thread().loading, true)
  emit({ type: 'message.delta', session_id: 'tip', payload: { text: 'incoming' } })
  refresh.resolve({ messages: [] })
  await tick()
  assert.equal(thread().loading, false)
  assert.equal(thread().items.at(-1).text, 'incoming')
})

test('a slow local read never overwrites a live session, and a failed resume keeps the cached chat', async () => {
  const cache = deferred()
  const { api } = chatStore(async (_, method, params) => {
    if (params.session_id === 'two') throw new Error('Offline')
    return { session_id: 'one', messages: [{ role: 'assistant', text: 'live' }] }
  }, async () => [], undefined, { readHistory: () => cache.promise })
  await api.boot()
  for (const id of ['one', 'two']) api.openSession({ key: 'bot:' + id, id, botId: 'bot', resumeId: id })
  await tick()
  cache.resolve([{ kind: 'assistant', id: 'i1', text: 'cached' }])
  await tick()
  const threads = api.getState().threads
  assert.equal(threads['bot:one'].items[0].text, 'live')
  assert.equal(threads['bot:two'].items[0].text, 'cached')
  assert.equal(threads['bot:two'].loading, false)
  assert.equal(threads['bot:two'].error, 'Offline')
})

test('older history follows opaque cursors across overlap, retained turns and hidden pages without replacing a stream', async () => {
  const message = (row_id: number, text: string, compacted = false) => ({ row_id, role: 'assistant', text, compacted })
  const first = message(90, 'retained first')
  const last = message(5, 'recent')
  const pages = new Map<any, any>([
    [undefined, { messages: [last, message(6, 'incoming')], cursor: 'gap' }],
    ['gap', { messages: [first, message(1, 'repeated', true), message(2, 'repeated', true)], cursor: 'more' }],
    ['more', { messages: [], cursor: 'earliest' }],
    ['earliest', { messages: [message(3, 'original', true)], cursor: null }]
  ])
  const gate = deferred()
  const calls: unknown[] = []
  const { api, emit } = chatStore(async () => ({ session_id: 'tip', messages: [first, last] }),
    async () => [], undefined, undefined, async (bot, sid, cursor) => {
      assert.equal(bot, 'bot')
      assert.equal(sid, 'tip')
      calls.push(cursor)
      await gate.promise
      return pages.get(cursor)
    })
  await api.boot()
  const key = 'bot:root'
  api.openSession({ key, botId: 'bot', id: 'root', resumeId: 'tip' })
  await tick()
  const load = api.loadOlder(key)
  await api.loadOlder(key)
  emit({ type: 'message.delta', session_id: 'tip', payload: { text: 'incoming' } })
  gate.resolve(null)
  await load
  await api.loadOlder(key)
  await api.loadOlder(key)
  assert.deepEqual(calls, [undefined, 'gap', 'more', 'earliest'])
  const t = api.getState().threads[key]
  assert.deepEqual(Array.from(api.displayedItems(t), (m: any) => m.text),
    ['original', 'retained first', 'repeated', 'repeated', 'recent', 'incoming'])
  assert.equal(t.items.at(-1).streaming, true)
})

test('an interrupted page is discarded on session change and can be retried after an offline error', async () => {
  const gate = deferred()
  let tries = 0
  const { api } = chatStore(async (_, method, params) => ({
    session_id: params.session_id, messages: [{ row_id: 2, role: 'assistant', text: params.session_id }]
  }), async () => [], undefined, undefined, async () => {
    if (++tries === 1) return gate.promise
    if (tries === 2) throw Error('Offline')
    return { messages: [{ row_id: 1, role: 'assistant', text: 'original' }, { row_id: 2 }], cursor: null }
  })
  await api.boot()
  const open = (id: string) => api.openSession({ key: 'bot:' + id, botId: 'bot', id, resumeId: id })
  const thread = (id: string) => api.getState().threads['bot:' + id]
  open('one')
  await tick()
  const request = api.loadOlder('bot:one')
  open('two')
  gate.resolve({ messages: [{ row_id: 1, role: 'assistant', text: 'stale' }, { row_id: 2 }], cursor: null })
  await request
  for (const id of ['one', 'two']) assert.equal(api.displayedItems(thread(id)).length, 1)
  open('one')
  await tick()
  await api.loadOlder('bot:one')
  assert.equal(thread('one').older.status, 'failed')
  await api.loadOlder('bot:one')
  assert.equal(api.displayedItems(thread('one'))[0].text, 'original')
  assert.equal(thread('one').older.cursor, null)
})

test('a fully compacted snapshot with only a hidden handoff still exposes the first page', async () => {
  const { api } = chatStore(async () => ({
    session_id: 'tip', stored_messages: [{ archived_truncated: true }], messages: []
  }), async () => [], undefined, undefined, async () => ({
    messages: [{ row_id: 1, role: 'assistant', text: 'before compaction' }], cursor: null
  }))
  await api.boot()
  api.openSession({ key: 'bot:root', botId: 'bot', id: 'root', resumeId: 'tip' })
  await tick()
  await api.loadOlder('bot:root')
  assert.equal(api.displayedItems(api.getState().threads['bot:root'])[0].text, 'before compaction')
})

test('history accepts opaque cursors and legacy full pages, but rejects mismatched owners and offsets', async () => {
  const { api } = load('../src/main/bots.ts', {
    electron: {}, '../../vendor/hermes-shared/node/gateway-client': {}, './transport': {}
  })
  const bot = Object.create(api.BotConnection.prototype)
  bot.bot = { transport: { profile: 'studio' } }
  const page: any = { session_id: 'tip', profile: 'studio', messages: [{ id: 1, role: 'user', content: 'question' }],
    pagination: { order: 'latest', has_more: true, next_cursor: 'opaque+/=' } }
  let query: any
  bot.apiGet = async (_path: string, params: any) => { query = params; return page }
  const first = await bot.historyPage('tip')
  assert.equal(first.cursor, 'opaque+/=')
  page.pagination.has_more = false
  assert.equal((await bot.historyPage('tip', first.cursor)).cursor, null)
  assert.equal(query.before_cursor, first.cursor)
  assert.equal(query.offset, undefined)
  page.pagination = { order: 'latest', offset: 0, limit: 1, returned: 1 }
  assert.equal((await bot.historyPage('tip')).cursor, 1)
  await assert.rejects(bot.historyPage('tip', 1), /offset/)
  page.pagination.offset = 1
  page.pagination.returned = 0
  page.messages = []
  assert.equal((await bot.historyPage('tip', 1)).cursor, null)
  page.profile = 'default'
  await assert.rejects(bot.historyPage('tip', 1), /Invalid history page/)
})

test('MCP reload uses one native command for both gateway catalogs and never falls through without a catalog', async () => {
  for (const name of ['/reload', '/reload-mcp']) {
    const { api } = load('../src/renderer/src/slash.ts', { './bridge': { hermes: { request: async () => ({
      pairs: [[name, 'Reload']], commands: { [name]: { desktop: 'advanced' } }
    }) } } })
    const catalog = await api.loadCatalog('bot')
    assert.equal(catalog.offered.length, 1)
    assert.equal(catalog.offered[0].name, '/reload mcp')
    for (const alias of ['reload-mcp', 'reload_mcp']) assert.equal(api.matchCommands(catalog, alias)[0].name, '/reload mcp')
  }
  const pending = deferred()
  const calls: string[] = []
  const { api } = chatStore(async (_, method, params) => {
    calls.push(method)
    if (method === 'session.resume') return { session_id: params.session_id, messages: [], prompts: [] }
    assert.equal(method, 'reload.mcp')
    assert.equal(params.session_id, 'one')
    assert.equal(params.confirm, true)
    return pending.promise
  }, async () => [])
  await api.boot()
  const open = (id: string) => api.openSession({ key: 'bot:' + id, botId: 'bot', id, resumeId: id })
  open('one')
  await tick()
  await api.send('/reload_mcp')
  const first = api.confirmMcpReload('bot:one')
  await api.confirmMcpReload('bot:one')
  await api.send('/reload-mcp now')
  open('two')
  await tick()
  pending.resolve({ status: 'reloaded', message: 'Updated' })
  await first
  const threads = api.getState().threads
  assert.equal(threads['bot:one'].mcpReload.message, 'Updated')
  assert.equal(threads['bot:two'].mcpReload, undefined)
  await api.send('/reload mcp')
  await api.send('/reload mcp cancel')
  assert.equal(api.getState().threads['bot:two'].mcpReload, undefined)
  assert.deepEqual(calls, ['session.resume', 'reload.mcp', 'session.resume'])
})

test('a missing profile summary still opens the hidden Bot Chat at its current tip', async () => {
  const { api, expire } = chatStore(async (_, method, params) => {
    if (method === 'profiles.list') return { profiles: [{ name: 'default', canonical_session: null }] }
    if (method === 'session.list' && params.title === 'Bot Chat' && params.include_hidden)
      return { sessions: [{ id: 'home', resolved_id: 'tip', root_title: 'Bot Chat' }] }
    if (method === 'session.resume' && params.session_id === 'tip')
      return { session_id: 'tip', messages: [{ role: 'assistant', content: 'previous answer' }] }
    return { sessions: [] }
  }, async () => [])
  await api.boot()
  api.scheduleRefresh('bot')
  expire()
  await tick()
  assert.equal(api.focusedKey(), 'bot:home')
  assert.equal(api.getState().threads['bot:home'].items[0].text, 'previous answer')
})

test('the first Bot Chat send stays focused through creation, stale refresh, streaming and completion', async () => {
  const calls: any[] = []
  const stale = deferred()
  let refreshes = 0
  const { api, expire, emit } = chatStore(async (_, method, params) => {
    calls.push({ method, params })
    if (method === 'profiles.list') {
      if (++refreshes === 2) return stale.promise
      return { profiles: [{ name: 'default' }] }
    }
    if (method === 'session.create') return { session_id: 'tip', stored_session_id: 'root',
      messages: [{ role: 'assistant', content: 'existing history' }] }
    if (method === 'prompt.submit') return { status: 'started' }
    return { sessions: [] }
  }, async () => [])
  await api.boot()
  api.scheduleRefresh('bot')
  expire()
  await tick()
  api.scheduleRefresh('bot')
  expire()
  await api.send('hello')
  const focused = () => api.getState().threads[api.focusedKey()]
  assert.equal(api.focusedKey(), 'bot:root')
  assert.equal(focused().items[0].text, 'existing history')
  assert.equal(focused().items[1].text, 'hello')
  assert.equal(focused().thinking, true)
  assert.equal(calls.find(c => c.method === 'session.create').params.title, 'Bot Chat')
  assert.equal(calls.filter(c => c.method === 'prompt.submit').length, 1)
  assert.equal(calls.find(c => c.method === 'prompt.submit').params.session_id, 'tip')
  stale.resolve({ profiles: [{ name: 'default', canonical_session: null }] })
  await tick()
  emit({ type: 'message.delta', session_id: 'tip', payload: { text: 'typing' } })
  assert.equal(focused().items.at(-1).text, 'typing')
  emit({ type: 'message.complete', session_id: 'tip', payload: { text: 'answered' } })
  assert.equal(focused().items.at(-1).text, 'answered')
  assert.equal(focused().running, false)
})

test('session links resolve only on the originating host, including a sibling profile and its live tip', async () => {
  const calls: string[] = []
  const { api } = chatStore(async (bot, method, params) => {
    calls.push([bot, method, params.session_id].join(':'))
    return { session_id: params.session_id, messages: [] }
  }, async () => [])
  const state = api.getState()
  state.config.bots = [
    { id: 'mac', transport: { kind: 'local', profile: 'default' } },
    { id: 'other', transport: { kind: 'local', profile: 'other' } },
    { id: 'vps', transport: { kind: 'ssh', host: 'server', profile: 'default' } },
    { id: 'worker', transport: { kind: 'ssh', host: 'server', profile: 'worker' } }
  ]
  state.sessions.mac = [{ id: 'same', resumeId: 'wrong', botId: 'mac', key: 'mac:same' }]
  state.sessions.vps = [{ id: 'same', resumeId: 'tip', botId: 'vps', key: 'vps:same' }]
  api.openSessionRef('same', 'default', 'worker')
  api.openSessionRef('same', undefined, 'worker')
  api.openSessionRef('hidden', 'other', 'worker')
  assert.deepEqual(calls, ['vps:session.resume:tip', 'worker:session.resume:same'])
})
