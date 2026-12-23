// Run after pnpm build using Node.
// All traffic terminates on loopback, with isolated userData and no real CLI.
const { _electron } = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { once } = require('node:events')
const { WebSocketServer } = require('ws')

async function test() {
  const home = fs.mkdtempSync('/tmp/hermeschan-test-')
  // The dashboard and its owner-only ticket socket are isolated from the real gateway.
  const control = require('node:net').createServer(s => s.once('data', () => {
    s.end(JSON.stringify({ ok: true, result: { profile_id: home, ticket: 'fixture' } }) + '\n')
  }))
  control.listen(path.join(home, 'gateway.sock'))
  await once(control, 'listening')
  const pages = []
  const recent = Array.from({ length: 34 }, (_, i) => ({ row_id: i + 300, role: 'assistant', content: 'Recent ' + i }))
  const dashboard = require('node:http').createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    if (url.pathname !== '/api/sessions/other/messages') return res.end(JSON.stringify({ sessions: [], total: 0 }))
    assert.equal(req.headers['x-hermes-gateway-ticket'], 'fixture')
    assert.equal(url.searchParams.get('include_compacted'), 'true')
    assert.equal(url.searchParams.get('order'), 'latest')
    // Older gateways use numeric offsets, with no has_more or next_cursor.
    assert.equal(url.searchParams.has('before_cursor'), false)
    const offset = Number(url.searchParams.get('offset'))
    pages.push(offset)
    const older = Array.from({ length: 30 }, (_, i) => ({ id: i + 10, role: 'user', content: 'Archived ' + i }))
    // A new reply shifts the offset by one. Archived 0 must appear only once.
    const rows = offset ? [{ id: 1, role: 'user', content: 'Original question' }, older[0]] : [
      ...Array.from({ length: 35 }, (_, i) => ({ id: i + 100, role: 'user', display_kind: 'hidden' })),
      ...older, { id: 99, role: 'user', display_kind: 'hidden', content: 'private handoff' },
      ...recent.map(m => ({ ...m, id: m.row_id }))
    ]
    res.end(JSON.stringify({ session_id: 'other', profile: url.searchParams.get('profile') || 'default', messages: rows,
      pagination: { order: 'latest', offset, limit: 100, returned: rows.length } }))
  })
  dashboard.listen(0, '127.0.0.1')
  await once(dashboard, 'listening')
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const host = '127.0.0.1:' + server.address().port
  const hermes = path.join(home, 'hermes')
  const endpoint = { profile_id: home, instance_id: 'test', api_origin: 'http://127.0.0.1:' + dashboard.address().port }
  const attach = { state: 'ready', url: 'ws://' + host, protocols: [], endpoint }
  fs.writeFileSync(hermes, "#!/bin/sh\necho '" + JSON.stringify(attach) + "'\n", { mode: 0o700 })
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({ googleApproval: { botId: 'test', host: 'fixture', owner: 'fixture' }, bots: [{ id: 'test', transport: { kind: 'local', profile: 'default', hermes } }, { id:'second',transport:{kind:'local',profile:'studio',hermes} }] })
  )
  let app, page, socket, pending
  let resumePrompts = [],
    resumeRequests = []
  const messages = [{ role: 'user', content: 'hello' }]
  const frames = []
  const incoming = []
  const send = (frame) => socket.send(JSON.stringify({ jsonrpc: '2.0', ...frame }))
  const event = (type, payload, session_id = 'chat') =>
    send({ method: 'event', params: { type, session_id, payload } })
  const target = {
    name: 'gmail',
    kind: 'connector',
    action: 'reconnect',
    state: 'initiated',
    connect_url: 'https://accounts.example.invalid/login?token=private-marker'
  }
  const card = (id, t = target) => ({
    op_id: id,
    seq: 1,
    deadline_at: Date.now() / 1000 + 600,
    timeout_seconds: 600,
    targets: [t],
    tool_call_id: 'tool'
  })
  const owner = { type: 'session', session_id: 'chat' }
  const request = (op) => event('connection.request', (pending = op))
  const update = (patch) =>
    event('connection.update', (pending = { ...pending, seq: pending.seq + 1, owner, ...patch }))
  const waitFor = async (fn) => {
    for (let i = 0; i < 150; i++) {
      if (fn()) return
      await new Promise((r) => setTimeout(r, 50))
    }
    throw Error(String(fn))
  }
  server.on('connection', (s) => {
    s.on('message', (bytes) => {
      const rpc = JSON.parse(bytes)
      frames.push(rpc)
      const { method, id, params } = rpc
      if (!method || !id) return
      let result = {}
      if (method === 'commands.catalog') result = {
        pairs: [['/reload-mcp', 'Reload servers'], ['/reload', 'Reload environment']],
        commands: { '/reload-mcp': { desktop: 'advanced' }, '/reload': { desktop: 'terminal' } },
        canon: { '/reload_mcp': '/reload-mcp' }
      }
      if (method === 'reload.mcp') {
        const attempt = frames.filter(f => f.method === method).length
        if (attempt === 4) return s.send(JSON.stringify({ jsonrpc: '2.0', id,
          error: { code: -32000, message: 'private-marker', data: { reason: 'mcp_servers_unavailable' } } }))
        result = { status: 'reloaded', ...(attempt === 1 ? { session: 'busy' }
          : attempt === 2 ? { unavailable: ['demo'] } : { message: 'No server changes', session: 'unchanged' }) }
      }
      if (method === 'runtime.describe') result = { capabilities: {}, session_create: { sources: ['gui', 'tui'], parameters: ['source', 'request_id', 'title'] } }
      if (method === 'session.create') {
        socket = s
        const n = frames.filter(f => f.method === method).length
        result = params.title === 'Bot Chat'
          ? { session_id: 'studio-chat', stored_session_id: 'studio-root', messages: [] }
          : { session_id: 'manual-' + n, stored_session_id: 'root-' + n, messages: [] }
      }
      if (method === 'profiles.list')
        result = { profiles: [{ name: 'default', canonical_session: { id: 'chat', resume_id: 'chat' } },{name:'studio',display_name:'Studio'}] }
      if (method === 'session.list')
        result = {
          sessions: [...incoming, { id: 'other', title: 'Other chat', message_count: 2, source: 'gui', last_active: 1 }]
        }
      if (method === 'session.resume')
        result = {
          session_id: params.session_id,
          messages: params.session_id === 'chat' ? messages : recent,
          running: true,
          revision: 1,
          execution_generation: 1,
          prompts: params.session_id === 'chat' ? resumePrompts : [],
          open_requests: params.session_id === 'chat' ? resumeRequests : [],
          pending_connection: params.session_id === 'chat' && pending?.op_id !== 'account' ? pending : null
        }
      if (method === 'connectors.catalog') result = { connectors: [{ slug: 'gmail', name: 'Gmail' }] }
      if (method === 'connectors.accounts') result = { accounts: [] }
      if (method === 'connectors.list') result = { connectors: [] }
      if (method === 'mcp.servers.list')
        result = {
          servers: [{ name: 'demo', source: 'config', transport: 'http', url: 'https://example.invalid/' }]
        }
      if (method === 'mcp.servers.oauth.start')
        result = { ok: true, session_id: 'flow', auth_url: 'https://example.invalid/login?state=sample' }
      if (method === 'mcp.servers.oauth.poll') result = { ok: true, status: 'pending' }
      if (method === 'connectors.operation.status') result = pending || {}
      if (method === 'connectors.connect')
        result = pending = { ...pending, seq: pending.seq + 1, targets: [target] }
      if (method === 'connection.respond') result = { status: 'ok', settled: false }
      if (method === 'session.resume') socket = s
      s.send(JSON.stringify({ jsonrpc: '2.0', id, result }))
    })
  })
  try {
    app = await _electron.launch({
      executablePath: require('electron'),
      colorScheme: null, // Exercise nativeTheme without Playwright's light mode override.
      args: ['.'],
      env: { ...process.env, HERMESCHAN_DEMO: '0', HERMESCHAN_HOME: home }
    })
    await app.evaluate(({ shell, ipcMain }) => {
      ipcMain.removeHandler('setup:scan-local')
      ipcMain.handle('setup:scan-local', () => ({ ok: true, profiles: ['default', 'studio'] }))
      ipcMain.removeHandler('setup:ssh-hosts')
      ipcMain.handle('setup:ssh-hosts', () => [])
      global.opens = []
      shell.openExternal = async (url) => {
        global.opens.push(url)
      }
    })
    page = await app.firstWindow()
    page.setDefaultTimeout(5000)
    page.on('pageerror', (err) => console.error(err.message))
    const button = (name) => page.getByRole('button', { name, exact: true })
    const visible = (text) => page.getByText(text, { exact: false }).first().waitFor()
    const calls = (method) => frames.filter((f) => f.method === method)
    await waitFor(() => calls('session.resume').length)
    // Fake only the private owner channel, never contact a real Google account.
    await app.evaluate(({ ipcMain, BrowserWindow }) => {
      global.decisions = []
      ipcMain.removeHandler('google:answer')
      ipcMain.handle('google:answer', (e, ids, allow) => {
        global.decisions.push([ids, allow])
        e.sender.send('google:pending', [])
      })
      const cards = ['a', 'b'].map(id => ({
        id, product: 'gmail', tool: 'update_message_labels', args: { messageId: id, removeLabelIds: ['INBOX'] },
        question: 'Allow once for this email?', message: 'Fixture receipt ' + id
      }))
      BrowserWindow.getAllWindows()[0].webContents.send('google:pending', cards)
    })
    await visible('Fixture receipt b')
    assert.equal(await button('Always allow').count(), 0)
    await button('Allow all 2 once').click()
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('google:pending', [{
        id: 'c', product: 'calendar', tool: 'create_event', args: { summary: 'Sample' },
        question: 'Allow this event?', message: 'Sample event'
      }])
    })
    await visible('Allow this event?')
    await button('Deny').click()
    await button('Deny').waitFor({state: 'hidden'})
    assert.deepEqual(await app.evaluate(() => global.decisions), [[['a','b'],true],[['c'],false]])
    assert.deepEqual(await app.evaluate(() => global.opens), [])
    console.log('Google approval cards passed')
    // A document may arrive inside a plain text fence, without a Markdown language hint.
    const start = 'Intro\n\n```text\n# Document\n'
    const body = 'Paragraph with wrapped text. '.repeat(180)
    event('message.start', {})
    event('message.delta', { text: start })
    const pre = page.locator('.msg.streaming .code-block pre')
    await pre.waitFor()
    const shortHeight = await pre.evaluate(el => el.clientHeight)
    const streamingBlock = page.locator('.msg.streaming .code-block')
    assert.equal(await streamingBlock.getByRole('button', { name: 'Expand' }).count(), 0)
    // A press scales the busy tile while stream updates rerender the sidebar.
    // It must never start a horizontal reorder animation.
    const busyTile = page.locator('.bot-tile.busy').first()
    await busyTile.hover()
    await page.mouse.down()
    await page.waitForFunction(() => {
      const tile = document.querySelector('.bot-tile.busy:active')
      return tile && tile.getBoundingClientRect().width < tile.offsetWidth * 0.97
    })
    event('message.delta', { text: body })
    await pre.filter({ hasText: 'Paragraph' }).waitFor()
    const sliding = await busyTile.evaluate(el => el.getAnimations().some(animation =>
      animation.effect.getKeyframes().some(frame => frame.transform?.includes('translateX'))))
    await page.mouse.up()
    assert.equal(sliding, false, 'Pressing a streaming bot should not move its tile')
    const capped = el => el.scrollHeight > el.clientHeight &&
      el.clientHeight <= Math.ceil(7 * parseFloat(getComputedStyle(el).lineHeight) + 24)
    assert(await pre.evaluate(capped), 'Open text fence should scroll while streaming')
    assert(shortHeight < await pre.evaluate(el => el.clientHeight))
    const atBottom = el => el.scrollHeight > el.clientHeight && el.scrollHeight - el.clientHeight - el.scrollTop <= 1
    await page.locator('.msg.streaming .more-above:not(.more-below) pre').waitFor()
    assert(await pre.evaluate(atBottom))
    const copy = page.locator('.msg.streaming .code-copy')
    const copyOffset = el => el.getBoundingClientRect().top - el.closest('.code-block').getBoundingClientRect().top
    const top = await copy.evaluate(copyOffset)
    await pre.evaluate(el => { el.scrollTop = 0 })
    await page.locator('.msg.streaming .more-below pre').waitFor()
    assert(Math.abs(await copy.evaluate(copyOffset) - top) < 1)
    await streamingBlock.getByRole('button', { name: 'Expand' }).click()
    const fullyVisible = el => el.scrollHeight === el.clientHeight && el.clientHeight > 200
    assert(await pre.evaluate(fullyVisible))
    event('message.delta', { text: '\nMore text' })
    await pre.filter({ hasText: 'More text' }).waitFor()
    assert(await pre.evaluate(fullyVisible))
    await streamingBlock.getByRole('button', { name: 'Collapse' }).click()
    assert(await pre.evaluate(capped))
    const languages = ['', 'plaintext', 'md', 'markdown', 'js', 'python', 'unknown-language']
    assert(await pre.evaluate(atBottom))
    let reply = start + body + '\nMore text'
    const append = text => {
      reply += text
      event('message.delta', { text })
    }
    append('\n```')
    await page.locator('.msg.streaming .more-below:not(.more-above) pre').waitFor()
    assert.equal(await pre.evaluate(el => el.scrollTop), 0)
    await pre.evaluate(el => { el.scrollTop = 40 })
    for (const [i, lang] of languages.entries()) {
      const fence = lang === 'md' ? '~~~' : '```'
      append('\n\n' + fence + lang + '\n' + 'print(42)\n'.repeat(20))
      const current = pre.nth(i + 1)
      await current.waitFor()
      assert(await current.evaluate(atBottom), lang + ' should follow the stream')
      append('last line\n')
      await current.filter({ hasText: 'last line' }).waitFor()
      assert(await current.evaluate(atBottom))
      append(fence + '\n\nAfter block ' + i)
      await visible('After block ' + i)
      assert.equal(await current.evaluate(el => el.scrollTop), 0)
      assert.equal(await pre.first().evaluate(el => el.scrollTop), 40)
    }
    messages.push({ role: 'assistant', content: reply })
    event('message.complete', { text: reply })
    const blocks = page.locator('.msg.bot:not(.streaming) .code-block pre')
    await blocks.nth(languages.length).waitFor()
    await blocks.locator('code.language-python .hljs-number').first().waitFor()
    for (const block of await blocks.all()) assert(await block.evaluate(capped))
    // Restoring the completed reply animates the whole message by 6px.
    // Wait for that transform to settle before measuring sticky positions.
    await visible('default is thinking')
    const first = page.locator('.msg.bot .code-block').first()
    await first.evaluate(el => Promise.all(el.closest('.msg').getAnimations().map(animation => animation.finished)))
    await first.getByRole('button', { name: 'Expand' }).click()
    await first.getByRole('button', { name: 'Collapse' }).waitFor()
    const headerPosition = (block, offset) => {
      const scroller = block.closest('.scroller')
      const top = scroller.getBoundingClientRect().top
      scroller.scrollTop += block.getBoundingClientRect().top - top + offset
      return block.querySelector('.code-head').getBoundingClientRect().top - top
    }
    assert(Math.abs(await first.evaluate(headerPosition, 250)) < 1)
    await first.locator('.code-copy').click({ trial: true })
    const height = await first.evaluate(el => el.offsetHeight)
    assert(await first.evaluate(headerPosition, height + 20) < -30)
    assert(Math.abs(await first.evaluate(headerPosition, 300)) < 1)
    await first.getByRole('button', { name: 'Collapse' }).click()
    assert(await blocks.first().evaluate(capped))
    assert(await first.evaluate(el => el.getBoundingClientRect().top >= el.closest('.scroller').getBoundingClientRect().top - 1))
    const python = page.locator('.code-block').filter({ has: page.locator('code.language-python') })
    await python.getByRole('button', { name: 'Expand' }).click()
    assert(await python.locator('pre').evaluate(fullyVisible))
    assert(await blocks.first().evaluate(capped))
    await python.getByRole('button', { name: 'Collapse' }).click()
    assert(await python.locator('pre').evaluate(capped))
    // Pick the actual Electron menu item without touching the system clipboard.
    await page.evaluate(() => {
      navigator.clipboard.writeText = async text => { window.copiedMessage = text }
    })
    await app.evaluate(({ Menu }) => {
      global.originalPopup = Menu.prototype.popup
      Menu.prototype.popup = function (options) {
        this.items.find(item => item.label === 'Copy Message')?.click()
        options.callback()
      }
    })
    await python.locator('pre').click({ button: 'right' })
    await page.waitForFunction(expected => window.copiedMessage === expected, reply)
    await page.locator('.msg.user .bubble-text').first().click({ button: 'right' })
    await page.waitForFunction(() => window.copiedMessage === 'hello')
    await app.evaluate(({ Menu }) => { Menu.prototype.popup = global.originalPopup })
    messages.pop()
    console.log('Streaming document flow passed')

    // Exercise both the menu path and literal text, even during a running turn.
    const composer = page.locator('.composer-row textarea')
    const reloadCard = page.locator('.mcp-reload')
    const typeReload = async text => {
      await composer.fill(text)
      await composer.press('Enter')
    }
    await composer.fill('/reload')
    await page.locator('.slash-name').filter({ hasText: /^\/reload mcp$/ }).click()
    await reloadCard.getByText('Cancel').click()
    assert.equal(calls('reload.mcp').length, 0)
    for (const spelling of ['/reload_mcp', '/reload-mcp', '/reload mcp']) {
      const count = calls('reload.mcp').length
      await typeReload(spelling)
      await button('Reload once').waitFor()
      assert.equal(calls('reload.mcp').length, count)
      await button('Reload once').click()
      await visible(count === 0 ? 'Reopen it' : count === 1 ? 'Unavailable servers' : 'No server changes')
      assert.equal(calls('reload.mcp').length, count + 1)
      assert.deepEqual(calls('reload.mcp').at(-1).params, { session_id: 'chat', confirm: true })
      await reloadCard.getByText('Dismiss').click()
    }
    await typeReload('/reload mcp now')
    await reloadCard.getByRole('alert').waitFor()
    assert.equal(calls('reload.mcp').length, 4)
    assert(!(await reloadCard.innerText()).includes('private-marker'))
    await reloadCard.getByText('Dismiss').click()
    for (const method of ['prompt.submit', 'slash.exec', 'command.dispatch']) assert.equal(calls(method).length, 0)
    console.log('MCP reload flow passed')

    event('connection.update', { ...card('op1'), owner, settled: false })
    request(card('op1'))
    await visible('Reconnect in browser')
    assert.deepEqual(await app.evaluate(() => global.opens), [])
    assert(!(await page.content()).includes('private-marker'))
    await button('Reconnect in browser ↗').click()
    assert.deepEqual(await app.evaluate(() => global.opens), [target.connect_url])
    await button('Check status').click()
    await waitFor(() => calls('connectors.operation.wake').length)
    assert.deepEqual(calls('connectors.operation.wake')[0].params, { owner, op_id: 'op1' })
    update({ targets: [{ ...target, state: 'expired' }] })
    await button('Retry').click()
    await visible('Reconnect in browser')
    await page.getByText('Other chat', { exact: true }).first().click()
    await waitFor(() => calls('session.resume').some((f) => f.params.session_id === 'other'))
    await page.locator('.connection-card').waitFor({ state: 'hidden' })
    const chat = page.locator('.chat-history .scroller')
    const recentStart = page.getByText('Recent 0', { exact: true })
    await recentStart.waitFor()
    await recentStart.evaluate(el => Promise.all(el.closest('.msg').getAnimations().map(a => a.finished)))
    assert.deepEqual(pages, [])
    const position = await chat.evaluate(el => {
      el.scrollTop = 4
      return el.querySelector('.msg.bot p').getBoundingClientRect().top
    })
    await visible('Archived 29')
    assert.equal(await recentStart.count(), 1)
    assert(Math.abs(await recentStart.evaluate(el => el.getBoundingClientRect().top) - position) < 2)
    assert.equal(await page.getByText('private handoff').count(), 0)
    await chat.evaluate(el => { el.scrollTop = 0 })
    await visible('Original question')
    assert.deepEqual(pages, [0, 100])
    assert.equal(await page.getByText('Archived 0', { exact: true }).count(), 1)
    assert.equal(await chat.locator('.older-history').count(), 0)
    assert.match(await chat.locator('.msg').first().innerText(), /Original question/)
    console.log('Compacted history flow passed')
    event('connection.update', { ...pending, owner: { type: 'session', session_id: 'other' } })
    assert.equal(await page.locator('.connection-card').count(), 0)
    await page.locator('.bot-tile').first().click()
    await visible('Reconnect in browser')
    const count = calls('session.resume').length
    socket.terminate()
    await waitFor(() => calls('session.resume').length > count)
    await visible('Reconnect in browser')
    await page.reload()
    await visible('Reconnect in browser')
    await button('Skip').click()
    await waitFor(() => calls('connection.respond').length)
    assert.deepEqual(calls('connection.respond')[0].params, {
      owner,
      op_id: 'op1',
      result: { targets: [{ name: 'gmail', status: 'skipped' }] }
    })
    update({ settled: true, settled_by: 'interrupt' })
    await visible('Cancelled')
    event('connection.request', card('op1'))
    await visible('Cancelled')
    request(card('blocked', { ...target, connect_url: 'javascript:alert(1)' }))
    await visible('Unsafe authorization link blocked')
    assert.equal(await button('Reconnect in browser ↗').count(), 0)
    request(
      card('op2', {
        name: 'local-server',
        kind: 'mcp',
        action: 'install',
        state: 'pending',
        launch: { kind: 'stdio', target: 'fake-command' },
        required_env: [{ name: 'API_KEY', secret: true, required: true }]
      })
    )
    await visible('fake-command')
    await page.getByPlaceholder('API_KEY').fill('synthetic-secret')
    await button('Install').click()
    await waitFor(() => calls('connection.respond').length === 2)
    assert.deepEqual(calls('connection.respond')[1].params.result.targets, [
      { name: 'local-server', status: 'approved', env: { API_KEY: 'synthetic-secret' } }
    ])
    assert.equal(await page.getByPlaceholder('API_KEY').inputValue(), '')
    update({ settled: true, settled_by: 'all_resolved' })
    request({ ...card('op3'), deadline_at: Date.now() / 1000 + 0.5 })
    await visible('Timed out')
    request(card('op4'))
    await button('Cancel and continue').click()
    await waitFor(() => calls('connection.respond').length === 3)
    assert.equal(calls('connection.respond').at(-1).params.result.settled_by, 'continue')
    update({ settled: true, settled_by: 'continue' })
    await visible('Continued')
    request(card('complete'))
    update({
      targets: [{ ...target, state: 'connected', resolved: true }],
      settled: true,
      settled_by: 'all_resolved'
    })
    await visible('Reconnect · Connected')
    pending = undefined
    event('approval.request', {
      prompt_id: 'user1',
      execution_generation: 2,
      choices: ['once', 'deny'],
      command: 'fake command'
    })
    await button('Deny').click()
    await waitFor(() => calls('approval.respond').length)
    assert.deepEqual(calls('approval.respond')[0].params, {
      session_id: 'chat',
      execution_generation: 2,
      prompt_id: 'user1',
      choice: 'deny'
    })
    send({
      method: 'secret',
      id: 'server:1',
      params: { session_id: 'chat', env_var: 'TEST_SECRET', prompt: 'Test' }
    })
    await button('Decline').click()
    await waitFor(() => frames.some((f) => f.id === 'server:1' && f.result?.value === ''))
    send({
      method: 'clarify',
      id: 'server:2',
      params: {
        session_id: 'chat',
        questions: [
          { qid: 'q1', question: 'First' },
          { qid: 'q2', question: 'Second' }
        ]
      }
    })
    await page.getByPlaceholder('Type an answer').first().fill('one')
    await page.getByPlaceholder('Type an answer').last().fill('two')
    await page.locator('.prompt-fields').getByRole('button', { name: 'Reply' }).click()
    await waitFor(() => frames.some((f) => f.id === 'server:2'))
    assert.deepEqual(frames.find((f) => f.id === 'server:2').result, { answers: { q1: 'one', q2: 'two' } })
    await page.locator('textarea').first().focus()
    const settingsWindow = app.waitForEvent('window', { timeout: 5000 })
    await page.keyboard.press('Meta+Comma')
    const settings = await settingsWindow
    settings.setDefaultTimeout(5000)
    await settings.getByText('Dark', {exact:true}).click()
    await page.waitForFunction(() => matchMedia('(prefers-color-scheme: dark)').matches)
    await settings.getByText('Light', {exact:true}).click()
    await page.waitForFunction(() => !matchMedia('(prefers-color-scheme: dark)').matches)
    const autoPin = settings.getByRole('switch', { name: 'Auto-pin new chats' })
    assert.equal(await autoPin.isChecked(), false)
    await autoPin.click()
    await settings.locator('input[role=switch]:checked:enabled').first().waitFor()
    await settings.getByRole('switch', {name:'Notify me of new replies'}).click()
    await settings.locator('input[role=switch]:disabled').last().waitFor()
    await settings.getByRole('button', { name: 'Manage Bots…' }).click()
    await page.locator('.su-bar-title', { hasText: 'Bots' }).waitFor()
    await button('Cancel').click()
    await page.locator('.su-bar-title').waitFor({ state: 'hidden' })
    await settings.close()
    const reopening = app.waitForEvent('window', { timeout: 5000 })
    await app.evaluate(({Menu}) => {
      const item = Menu.getApplicationMenu().items[0].submenu.items.find(i => i.label === 'Settings…')
      item.click()
    })
    const reopened = await reopening
    await reopened.getByText('Appearance').waitFor({timeout:5000})
    assert.equal(await reopened.getByRole('switch', { name: 'Auto-pin new chats' }).isChecked(), true)
    assert.equal(await reopened.getByRole('radio',{name:'Light'}).isChecked(),true)
    assert.equal(await reopened.getByRole('switch',{name:'Show message previews'}).isDisabled(),true)
    await reopened.getByText('System', {exact:true}).click()
    await reopened.locator('input[type=radio]:checked:enabled').waitFor()
    assert.equal(await app.evaluate(({nativeTheme})=>nativeTheme.themeSource),'system')
    reopened.setDefaultTimeout(5000)
    const option = name => reopened.getByRole('button',{name,exact:true})
    await reopened.getByRole('button',{name:/Studio/}).click()
    await reopened.getByLabel('Name',{exact:true}).fill('New studio')
    await reopened.evaluate(() => { window.confirm = () => false })
    await option('Global').click()
    assert.equal(await reopened.getByLabel('Name',{exact:true}).inputValue(),'New studio')
    await option('Save').click()
    await waitFor(()=>calls('profiles.configure').length)
    assert.equal(calls('profiles.configure')[0].params.name,'studio')
    await reopened.getByText('Saved. New chats use the changes.').waitFor({timeout:5000})
    await option('Global').click()
    await reopened.getByText('Appearance').waitFor({timeout:5000})
    await page.bringToFront()
    await page.locator('.chat-avatar-btn').click()
    await reopened.getByRole('region', { name: 'default settings' }).waitFor({timeout:5000})
    assert.equal(app.windows().length,2)
    await option('Connections').click()
    await option('Sign in').click()
    await reopened.getByText('Open in browser',{exact:false}).waitFor({timeout:5000})
    await option('Cancel').click()
    await waitFor(() => calls('mcp.servers.oauth.cancel').length)
    assert.deepEqual(calls('mcp.servers.oauth.cancel')[0].params, {
      profile: 'default',
      name: 'demo',
      session_id: 'flow'
    })
    pending = card('account')
    await option('Connect').click()
    await waitFor(() => calls('connectors.connect').length === 2)
    assert.deepEqual(calls('connectors.connect').at(-1).params, {
      owner: { type: 'account' },
      profile: 'default',
      connectors: ['gmail']
    })
    await reopened.locator('.connection-settings .connection-card').waitFor({timeout:5000})
    assert.equal(await app.evaluate(() => global.opens.length), 1)
    resumePrompts = [
      {
        kind: 'clarify',
        prompt_id: 'restored',
        execution_generation: 3,
        question: 'Choose one',
        choices: ['Red', 'Blue']
      }
    ]
    resumeRequests = [
      {
        id: 'server:3',
        method: 'approval',
        params: {
          session_id: 'chat',
          request_id: 'gate',
          kind: 'network',
          host: 'example.invalid',
          choices: ['once', 'deny'],
          risk: 'Read external content'
        }
      }
    ]
    await page.bringToFront()
    await page.reload()
    await visible('Choose one')
    await visible('Network · example.invalid')
    await button('Deny').click()
    await waitFor(() => frames.some((f) => f.id === 'server:3' && f.result?.choice === 'deny'))
    await page.getByLabel('Blue').check()
    await page.locator('.prompt-fields').getByRole('button', { name: 'Reply' }).click()
    await waitFor(() => calls('clarify.respond').length)
    assert.deepEqual(calls('clarify.respond')[0].params, {
      session_id: 'chat',
      prompt_id: 'restored',
      execution_generation: 3,
      answer: 'Blue'
    })
    await reopened.reload()
    await page.locator('.chat-avatar-btn').click()
    await option('Connections').click()
    await reopened.locator('.connection-settings .connection-card').waitFor({timeout:5000})
    assert.equal(calls('connectors.connect').length, 2)
    assert.equal(
      await reopened.evaluate(() => JSON.stringify([localStorage, sessionStorage]).includes('private-marker')),
      false
    )
    console.log('Connection flow passed')
    await reopened.close()
    await page.bringToFront()
    await page.locator('.bot-tile').filter({ hasText: 'Studio' }).click()
    await composer.fill('My first studio message')
    await composer.press('Enter')
    await waitFor(() => calls('prompt.submit').length)
    assert.equal(calls('session.create').at(-1).params.title, 'Bot Chat')
    assert.equal(calls('prompt.submit').at(-1).params.session_id, 'studio-chat')
    await visible('My first studio message')
    await visible('Studio is thinking')
    event('message.delta', { text: 'Studio typing' }, 'studio-chat')
    await visible('Studio typing')
    const targetId = 'local-' + '01234567'.repeat(8)
    event('message.complete', { text: 'Studio replied. Open @session:studio/' + targetId + ' and paste:' }, 'studio-chat')
    await visible('Studio replied')
    await visible('My first studio message')
    assert.equal(calls('prompt.submit').length, 1)
    console.log('First Bot Chat flow passed')

    const link = page.locator('.msg.bot .session-link').last()
    await link.waitFor()
    assert.equal(await link.getAttribute('title'), targetId)
    assert(!(await page.locator('.msg.bot').last().innerText()).includes('/local-'))
    await link.click()
    await waitFor(() => calls('session.resume').some(f => f.params.session_id === targetId))
    assert(!calls('session.resume').some(f => f.params.session_id === 'studio'))
    await visible('Recent 0')
    console.log('Session link navigation passed')

    const pins = () => calls('session.mutate').filter(f => f.params.operation === 'sidebar')
    const pinned = page.locator('.pinned-section .session')
    const startChat = async text => {
      await page.locator('.new-chat').click()
      await composer.fill(text)
      await composer.press('Enter')
      await waitFor(() => calls('prompt.submit').some(f => f.params.text === text))
    }
    incoming.push({ id: 'worker', title: 'Automated workstream', message_count: 1, source: 'workstream', last_active: 2 })
    event('sessions.changed', {})
    await page.getByText('Automated workstream', { exact: true }).first().waitFor()
    await composer.fill('Follow up in existing chat')
    await composer.press('Enter')
    await waitFor(() => calls('prompt.submit').some(f => f.params.text === 'Follow up in existing chat'))
    assert.equal(pins().length, 0)
    for (const [index, text] of ['First manual chat', 'Second manual chat'].entries()) {
      await startChat(text)
      await waitFor(() => pins().length === index + 1)
      assert.equal(pins()[index].params.session_id, calls('prompt.submit').at(-1).params.session_id)
      assert.deepEqual(pins()[index].params.payload, { pinned: true })
      assert.match(await pinned.first().innerText(), new RegExp(text))
    }
    assert.match(await pinned.nth(1).innerText(), /First manual chat/)
    const opening = app.waitForEvent('window', { timeout: 5000 })
    await page.keyboard.press('Meta+Comma')
    const globalSettings = await opening
    globalSettings.setDefaultTimeout(5000)
    await globalSettings.getByRole('switch', { name: 'Auto-pin new chats' }).click()
    await globalSettings.locator('input[role=switch]:enabled:not(:checked)').first().waitFor()
    await globalSettings.close()
    await page.bringToFront()
    await startChat('Unpinned manual chat')
    await page.locator('.session').filter({ hasText: 'Unpinned manual chat' }).waitFor()
    assert.equal(await pinned.count(), 2)
    assert.equal(pins().length, 2)
    console.log('Auto-pin flow passed')
  } catch (e) {
    console.error(
      frames.map((f) => f.method),
      await page
        ?.locator('body')
        .innerText()
        .catch(() => '')
    )
    throw e
  } finally {
    await app?.close()
    for (const ws of server.clients) ws.terminate()
    server.close()
    control.close()
    dashboard.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
}
test().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
