'use strict';

// One lease per actual Agent Inbox listener, not per row filter. Realtime
// evaluates RLS for the JWT but doesn't expose a unique socket ID to SQL.
// A legacy server may lack the RPC. Never downgrade on denial or outage.
function connectInbox(db, name, bindings, status, id = crypto.randomUUID()) {
  let closed = false, leased = false, stream, timer, pending, closing, lastGrant;
  async function request(release) {
    const rpc = db.rpc('gk_connection', {p_id:id, p_release:release});
    return await (rpc.abortSignal ? rpc.abortSignal(AbortSignal.timeout(10000)) : rpc);
  }
  async function remove() {
    const prev = stream;
    stream = null;
    if (prev) await db.removeChannel(prev);
  }
  async function refresh() {
    // Sleeping laptops and frozen tabs can miss renewals. Rejoin after a
    // possible lapse so SUBSCRIBED also reconciles the missing events.
    if (leased && Date.now() - lastGrant >= 70000) await remove();
    if (closed) return;
    const now = Date.now();
    const {data, error} = await request(false);
    const legacy = !leased && error?.code === 'PGRST202';
    if (!legacy) {
      if (error || typeof data !== 'boolean') throw Error('Canlı bağlantı izni doğrulanamadı.');
      if (!data) {
        const msg = 'Canlı bağlantı sınırı doldu. Bir paneli veya dinleyiciyi kapatıp tekrar dene.';
        throw Object.assign(Error(msg), {code:'INBOX_FULL', public:msg});
      }
      leased = true;
      lastGrant = now;
    }
    if (closed || stream) return;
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
