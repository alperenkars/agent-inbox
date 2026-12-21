'use strict';
const shared = require('../docs/config.json');

// One lease per actual Agent Inbox listener, not per row filter. Realtime
// evaluates RLS for the JWT but doesn't expose a unique socket ID to SQL.
// A legacy server may lack the RPC. Never downgrade on denial or outage.
function connectInbox(db, name, bindings, status, id = crypto.randomUUID()) {
  const relay = db.supabaseUrl?.replace(/\/$/, '') === shared.url;
  let issuedAt;
  let closed = false, leased = false, stream, timer, pending, closing, lastGrant;
  async function request(release) {
    const rpc = db.rpc('gk_connection', {p_id:id, p_release:release});
    return await (rpc.abortSignal ? rpc.abortSignal(AbortSignal.timeout(10000)) : rpc);
  }
  async function remove() {
    const prev = stream;
    stream = null;
    if (prev && relay) prev.close();
    else if (prev) await db.removeChannel(prev);
  }
  // A project owner can explicitly select the database-only transport.
  // Only ask for a cursor while idle. A rejected ticket never enters this path.
  function watchRevision() {
    let next, revision, delay=2000;
    const cursor=stream={close(){clearTimeout(next);}};
    const active=()=>!closed && stream===cursor;
    async function check() {
      if (!active()) return;
      try {
        const rpc=db.rpc('gk_stream_revision',{p_id:id});
        const {data,error}=await (rpc.abortSignal ? rpc.abortSignal(AbortSignal.timeout(8000)) : rpc);
        if (!active()) return;
        if (error || !Number.isSafeInteger(data)) throw Error();
        if (data!==revision) {
          revision=data;
          delay=2000;
          status('SUBSCRIBED');
        } else delay=Math.min(12000,delay+1000);
      } catch {
        if (!active()) return;
        status('CHANNEL_ERROR');
        revision=undefined;
        delay=12000;
      }
      if (active()) {
        next=setTimeout(check,delay);
        next.unref?.();
      }
    }
    return check();
  }
  // The broker only reports changes. Fetch actual rows under the caller's RLS.
  // A dropped notification is also covered by each consumer's pending replay.
  async function signal() {
    if (stream && Date.now() - issuedAt < 275000) return;
    const rpc = db.rpc('gk_stream_ticket', {p_id:id});
    const {data, error} = await (rpc.abortSignal ? rpc.abortSignal(AbortSignal.timeout(10000)) : rpc);
    if (closed) return;
    // During the 011 -> 013 rollout we still require a valid gk_connection.
    // Without a ticket endpoint, reconcile on lease renewal only. Never
    // open direct sockets or treat a denial as a missing endpoint.
    if (error?.code === 'PGRST202' && !issuedAt) {
      status('SUBSCRIBED');
      return;
    }
    if (!error && data==='poll') {
      issuedAt=Date.now();
      if (stream?.send) await remove();
      if (!closed && !stream) await watchRevision();
      return;
    }
    if (error || typeof data !== 'string' || !/^[0-9a-f]{64}$/.test(data)) throw Error('Geçersiz bağlantı izni.');
    issuedAt = Date.now();
    if (stream?.send) return stream.send(data);
    if (stream) await remove();
    if (closed) return;
    const socket = stream = new WebSocket(shared.relayUrl + '/listen', ['agent-inbox.v1', 'ticket.' + data]);
    const active = () => !closed && stream === socket;
    socket.onopen = () => { if (active()) status('SUBSCRIBED'); };
    socket.onmessage = event => { if (active() && event.data === 'sync') status('SUBSCRIBED'); };
    socket.onerror = socket.onclose = () => {
      if (!active()) return;
      stream = null;
      status('CHANNEL_ERROR');
    };
  }
  async function refresh() {
    // Sleeping laptops and frozen tabs can miss renewals. Rejoin after a
    // possible lapse so SUBSCRIBED also reconciles the missing events.
    if (leased && Date.now() - lastGrant >= 70000) await remove();
    if (closed) return;
    const now = Date.now();
    const {data, error} = await request(false);
    const legacy = !relay && !leased && error?.code === 'PGRST202';
    if (!legacy) {
      if (error || typeof data !== 'boolean') throw Error('Canlı bağlantı izni doğrulanamadı.');
      if (!data) {
        const msg = 'Canlı bağlantı sınırı doldu. Bir paneli veya dinleyiciyi kapatıp tekrar dene.';
        throw Object.assign(Error(msg), {code:'INBOX_FULL', public:msg});
      }
      leased = true;
      lastGrant = now;
    }
    if (closed) return;
    if (relay) {
      try { await signal(); }
      catch { if (!closed) status('CHANNEL_ERROR'); await remove(); }
      return;
    }
    if (stream) return;
    const current = stream = db.channel(name);
    for (const [filter, handler] of bindings) {
      current.on('postgres_changes', {schema:'public', table:'gk_events', ...filter},
        payload => { if (!closed && stream === current) return handler(payload); });
    }
    current.subscribe(state => { if (!closed && stream === current) status(state); });
  }
  function tick() {
    if (closed || pending) return;
    pending = refresh().catch(async () => {
      if (closed) return;
      status('CHANNEL_ERROR');
      await remove().catch(() => {});
      // Reacquire on the next tick. SUBSCRIBED triggers pending/history replay.
    }).finally(() => { pending = null; });
    return pending;
  }
  function close() {
    if (closing) return closing;
    closed = true;
    clearInterval(timer);
    closing = (async () => {
      try { await remove(); }
      finally {
        // A claim still in flight must finish before releasing its slot.
        await pending?.catch(() => {});
        if (leased) await request(true).catch(() => {}); // Server expiry handles offline exits.
      }
    })();
    return closing;
  }
  pending = refresh();
  const ready = pending.then(() => {
    pending = null;
    if (closed) return;
    timer = setInterval(tick, 35000);
    timer.unref?.();
  }, async error => {
    await close().catch(() => {});
    throw error;
  });
  return {ready, close};
}

module.exports = {connectInbox};
