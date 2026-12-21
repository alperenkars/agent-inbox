// Run with Miniflare installed separately. No requests leave the local runtime.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { randomBytes, randomUUID } = require('node:crypto')
const { Miniflare, Response } = require('miniflare')

const config = JSON.parse(readFileSync(join(__dirname, 'wrangler.jsonc'), 'utf8'))
const script = readFileSync(join(__dirname, config.main), 'utf8')
const target = 'https://relay.test'
const rpc = 'https://aaaaaaaaaaaaaaaaaaaa.supabase.co'
const key = 'sb_publishable_local'
const protocol = 'agent-inbox.v1'
const randomTicket = () => randomBytes(32).toString('hex')
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const profile = () => ({ room: randomUUID(), listener: randomUUID() })

function next(ws, type) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Missing ' + type)), type === 'close' ? 36_000 : 5000)
    ws.addEventListener(type, event => {
      clearTimeout(timer)
      resolve(event)
    }, { once: true })
  })
}

function fixture(t, fast = false) {
  const ledger = { stream: new Map(), wake: new Map() }
  const errors = []
  let calls = 0
  const runtime = new Miniflare({
    modules: true,
    script: fast ? script.replace('360_000', '2000').replace('120_000', '1700') : script,
    compatibilityDate: config.compatibility_date,
    bindings: { SUPABASE_URL: rpc, PUBLISHABLE_KEY: key },
    durableObjects: { ROOMS: { className: 'Room', useSQLite: true } },
    ratelimits: Object.fromEntries(config.ratelimits.map(({ name, simple }) => [name, { simple }])),
    async outboundService(request) {
      calls++
      try {
        const kind = request.url.endsWith('_stream') ? 'stream' : 'wake'
        assert.equal(request.url, rpc + '/rest/v1/rpc/gk_redeem_' + kind)
        assert.equal(request.method, 'POST')
        assert.equal(request.headers.get('apikey'), key)
        for (const field of ['Authorization', 'Cookie', 'Sec-WebSocket-Protocol']) {
          assert.equal(request.headers.get(field), null)
        }
        const body = await request.json()
        assert.deepEqual(Object.keys(body), ['p_ticket'])
        assert.match(body.p_ticket, /^[0-9a-f]{64}$/)
        const record = ledger[kind].get(body.p_ticket)
        ledger[kind].delete(body.p_ticket)
        if (record === 'unavailable') return new Response(null, { status: 500 })
        if (record === 'redirect') return Response.redirect('https://unexpected.test/')
        return Response.json(record ?? null)
      } catch (err) {
        errors.push(err)
        return new Response(null, { status: 500 })
      }
    },
  })
  const sockets = []
  t.after(async () => {
    for (const ws of sockets) if (ws.readyState === 1) ws.close()
    await runtime.dispose()
    assert.deepEqual(errors, [])
  })
  const request = (path, options) => runtime.dispatchFetch(target + path, options)
  const issue = (kind, data) => {
    const ticket = randomTicket()
    ledger[kind].set(ticket, data)
    return ticket
  }
  const listen = async (ticket, expected = 101) => {
    const res = await request('/listen', {
      headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': protocol + ', ticket.' + ticket },
    })
    assert.equal(res.status, expected)
    if (expected !== 101) return
    assert.equal(res.headers.get('Sec-WebSocket-Protocol'), protocol)
    const ws = res.webSocket
    ws.accept()
    sockets.push(ws)
    return ws
  }
  const wake = (ticket, body) => request('/wake', {
    method: 'POST', body, headers: { Authorization: 'Bearer ' + ticket },
  })
  return { request, issue, listen, wake, calls: () => calls }
}

test('health, malformed credentials and no message bodies', async t => {
  const { request, listen, wake, calls } = fixture(t)
  assert.deepEqual(await (await request('/health')).json(), { version: 1 })
  assert.equal((await request('/listen')).status, 426)
  assert.equal((await request('/listen?ticket=x')).status, 400)
  await listen('abc', 400)
  await listen(randomTicket() + ', third', 400)
  assert.equal((await wake('abc')).status, 401)
  assert.equal((await wake(randomTicket(), '{"text":"private"}')).status, 400)
  assert.equal(calls(), 0)
})

test('one-use RPC tickets, no redirects and upstream errors', async t => {
  const { issue, wake, listen } = fixture(t)
  const identity = profile()
  const ticket = issue('stream', identity)
  await listen(ticket)
  await listen(ticket, 401)
  await listen(issue('stream', { room: 'bad' }), 401)
  await listen(issue('stream', 'unavailable'), 503)
  await listen(issue('stream', 'redirect'), 503)
  const once = issue('wake', [identity.room])
  assert.equal((await wake(once)).status, 204)
  assert.equal((await wake(once)).status, 401)
  assert.equal((await wake(issue('wake', []))).status, 401)
  assert.equal((await wake(issue('wake', Array.from({ length: 3 }, randomUUID)))).status, 401)
})

test('concurrent connections with a single listener share three physical slots', async t => {
  const { issue, listen, wake } = fixture(t)
  const identity = profile()
  const active = await Promise.all([1, 2, 3].map(() => listen(issue('stream', identity))))
  await listen(issue('stream', { ...identity, listener: randomUUID() }), 429)
  const second = profile()
  const secondSocket = await listen(issue('stream', second))
  const unrelated = await listen(issue('stream', profile()))
  const isolated = []
  unrelated.addEventListener('message', event => isolated.push(event.data))
  const signals = [...active, secondSocket].map(ws => next(ws, 'message'))
  assert.equal((await wake(issue('wake', [identity.room, second.room]), '{}')).status, 204)
  assert.deepEqual((await Promise.all(signals)).map(ev => ev.data), Array(4).fill('sync'))
  const closed = next(active[0], 'close')
  active[0].close()
  await closed
  await listen(issue('stream', identity))
  assert.deepEqual(isolated, [])
})

test('invalid, binary and early refresh frames immediately close without RPC', async t => {
  const { issue, listen, calls } = fixture(t)
  for (const message of ['hello', new Uint8Array(64), randomTicket()]) {
    const ws = await listen(issue('stream', profile()))
    const before = calls()
    const closed = next(ws, 'close')
    ws.send(message)
    assert.equal((await closed).code, 1008)
    assert.equal(calls(), before)
  }
})

test('alarm expires idle sockets, revalidates room and listener, allows legitimate renewal', async t => {
  const { issue, listen, wake } = fixture(t, true)
  const identity = profile()
  const open = () => listen(issue('stream', identity))
  const [idle, active, changed] = await Promise.all([open(), open(), open()])
  const expiredSignals = []
  idle.addEventListener('message', e => expiredSignals.push(e.data))
  const rejected = next(changed, 'close')
  await wait(950)
  changed.send(issue('stream', { ...identity, listener: randomUUID() }))
  active.send(issue('stream', identity))
  assert.equal((await rejected).code, 1008)
  await wait(1250)
  const sync = next(active, 'message')
  assert.equal((await wake(issue('wake', [identity.room]))).status, 204)
  assert.equal((await sync).data, 'sync')
  assert.deepEqual(expiredSignals, [])
  await open()
  await open()
  await listen(issue('stream', identity), 429)
})

test('invalid stream ticket flood is rate limited before RPC', async t => {
  const { listen, calls } = fixture(t)
  const limit = config.ratelimits.find(r => r.name === 'LISTEN_LIMIT').simple.limit
  for (let i = 0; i < limit; i++) await listen(randomTicket(), 401)
  await listen(randomTicket(), 429)
  assert.equal(calls(), limit)
})

test('idle socket expires on the first alarm', async t => {
  const { issue, listen } = fixture(t, true)
  const idle = await listen(issue('stream', profile()))
  // workerd can complete the idle connection's close handshake only on hibernation.
  assert.equal((await next(idle, 'close')).code, 1008)
})
