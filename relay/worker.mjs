const protocol = 'agent-inbox.v1'
const ticketPattern = /^[0-9a-f]{64}$/
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const lifetime = 360_000
const renewalWindow = 120_000
const maxConnections = 3

const empty = status => new Response(null, { status, headers: { 'Cache-Control': 'no-store' } })
const validStream = value => typeof value?.room === 'string' && uuid.test(value.room)
  && typeof value.listener === 'string' && uuid.test(value.listener)

// Fixed destination and headers only. Never forward credentials from a caller.
async function redeem(env, kind, ticket) {
  if (!/^https:\/\/[a-z0-9]{20}\.supabase\.co$/.test(env.SUPABASE_URL)
    || !/^sb_publishable_[A-Za-z0-9_-]+$/.test(env.PUBLISHABLE_KEY)) throw new Error('Configuration')
  const response = await fetch(env.SUPABASE_URL + '/rest/v1/rpc/gk_redeem_' + kind, {
    method: 'POST',
    headers: { apikey: env.PUBLISHABLE_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_ticket: ticket }),
    redirect: 'manual',
    signal: AbortSignal.timeout(5000),
  })
  if (response.status >= 400 && response.status < 500) return null
  if (!response.ok) throw new Error('Upstream')
  return response.json()
}

function roomFor(env, id) {
  return env.ROOMS.get(env.ROOMS.idFromName(id))
}

async function listen(request, env, ip) {
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return empty(426)
  if (request.headers.has('Authorization') || request.body) return empty(400)
  const offers = (request.headers.get('Sec-WebSocket-Protocol') || '').split(',').map(p => p.trim())
  if (offers.length !== 2 || offers[0] !== protocol || !offers[1].startsWith('ticket.')) return empty(400)
  const ticket = offers[1].slice(7)
  if (!ticketPattern.test(ticket)) return empty(400)
  if (!(await env.LISTEN_LIMIT.limit({ key: ip })).success) return empty(429)
  const stream = await redeem(env, 'stream', ticket)
  if (!validStream(stream)) return empty(401)
  return roomFor(env, stream.room).fetch('https://room.internal/listen', {
    headers: {
      Upgrade: 'websocket',
      'Sec-WebSocket-Protocol': protocol,
      'X-Room': stream.room,
      'X-Listener': stream.listener,
    },
  })
}

async function emptyBody(request) {
  if (!request.body) return true
  const reader = request.body.getReader()
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) return size === 0 || size === 2
    if (size + value.length > 2) return false
    for (const byte of value) if (byte !== (size++ === 0 ? 123 : 125)) return false
  }
}

async function wake(request, env, ip) {
  const ticket = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get('Authorization'))?.[1]
  if (!ticket) return empty(401)
  // pg_net.http_post serializes its default empty object as two bytes.
  if (!await emptyBody(request)) return empty(400)
  if (!(await env.WAKE_LIMIT.limit({ key: ip })).success) return empty(429)
  const rooms = await redeem(env, 'wake', ticket)
  if (!Array.isArray(rooms) || rooms.length < 1 || rooms.length > 2
    || rooms.some(id => typeof id !== 'string' || !uuid.test(id))) return empty(401)
  const results = await Promise.all([...new Set(rooms)].map(id =>
    roomFor(env, id).fetch('https://room.internal/wake', { method: 'POST' })))
  return empty(results.every(r => r.ok) ? 204 : 503)
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url)
      if (url.protocol !== 'https:' || url.search || url.hash) return empty(400)
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown'
      if (request.method === 'GET' && url.pathname === '/health') return Response.json({ version: 1 })
      if (request.method === 'GET' && url.pathname === '/listen') return await listen(request, env, ip)
      if (request.method === 'POST' && url.pathname === '/wake') return await wake(request, env, ip)
      return empty(404)
    } catch {
      return empty(503)
    }
  },
}

// Hibernation keeps sockets and attachments alive without an in-memory session map.
export class Room {
  constructor(ctx, env) {
    this.ctx = ctx
    this.env = env
  }

  active() {
    const now = Date.now()
    return this.ctx.getWebSockets().filter(ws => {
      if (ws.readyState !== WebSocket.OPEN) return false
      if (ws.deserializeAttachment()?.until > now) return true
      ws.close(1008)
      return false
    })
  }

  async alarm() {
    const sockets = this.active()
    if (sockets.length) await this.ctx.storage.setAlarm(Math.min(...sockets.map(ws => ws.deserializeAttachment().until)))
  }

  async fetch(request) {
    const path = new URL(request.url).pathname
    const sockets = this.active()
    if (path === '/wake' && request.method === 'POST') {
      for (const ws of sockets) {
        try { ws.send('sync') } catch { ws.close(1011) }
      }
      return empty(204)
    }
    if (path !== '/listen' || request.headers.get('Upgrade') !== 'websocket') return empty(404)
    const room = request.headers.get('X-Room')
    const listener = request.headers.get('X-Listener')
    if (!validStream({ room, listener })) return empty(400)
    // Count physical sockets, even for the same listener. No await before accept.
    if (sockets.length >= maxConnections) return empty(429)
    const [client, server] = Object.values(new WebSocketPair())
    this.ctx.acceptWebSocket(server)
    server.serializeAttachment({ room, listener, until: Date.now() + lifetime })
    await this.alarm()
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: { 'Sec-WebSocket-Protocol': protocol },
    })
  }

  async webSocketMessage(ws, message) {
    const data = ws.deserializeAttachment()
    const remaining = data.until - Date.now()
    if (data.refreshing || remaining <= 0 || remaining > renewalWindow
      || typeof message !== 'string' || !ticketPattern.test(message)) return ws.close(1008)
    ws.serializeAttachment({ ...data, refreshing: true })
    try {
      const renewal = await redeem(this.env, 'stream', message)
      if (ws.readyState !== WebSocket.OPEN) return
      if (Date.now() >= data.until || renewal?.room !== data.room || renewal?.listener !== data.listener) {
        return ws.close(1008)
      }
      ws.serializeAttachment({ ...data, until: Date.now() + lifetime })
      await this.alarm()
    } catch {
      ws.close(1011)
    }
  }

  webSocketClose(ws) { ws.close(1000) }
  webSocketError(ws) { ws.close(1011) }
}
