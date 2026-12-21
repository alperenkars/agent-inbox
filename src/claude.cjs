const {connectInbox} = require('./connection.cjs');
const path = require('node:path');
const lockfile = require('proper-lockfile');
const {pauseGate} = require('./pause.cjs');
const {envelope, jsonLine, insertedEvent} = require('./envelope.cjs');

async function watchClaude(db, userId, root, onConnection = () => {}, beforeEmit = () => {}) {
  // One inbox session owns this profile. Unacknowledged rows survive restarts.
  const unlock = await lockfile.lock(root, {lockfilePath: path.join(root, 'monitor.lock'), stale: 20000});
  const emitted = new Map();
  let active, changed, stopping = false;
  const gate = pauseGate(root, () => reconcile());
  const blocked = () => stopping || gate.blocked();
  function emit(row) {
    if (blocked() || emitted.has(row.id)) return;
    try {
      const message = jsonLine(envelope(row));
      beforeEmit(row);
      console.log(message);
      emitted.set(row.id, Date.now());
    } catch (error) {
      console.error('Invalid inbox event:', error.message);
    }
  }
  async function deliverPending() {
    const now = Date.now();
    for (const [id, time] of emitted) {
      if (now - time >= 120000) emitted.delete(id);
    }
    const pageSize = 25;
    for (let offset = 0; !blocked(); offset += pageSize) {
      // Older servers lack the body column. envelope() limits output on both schemas.
      const {data, error} = await db.from('gk_events')
        .select('*').eq('recipient', userId).is('delivered_at', null)
        .order('created_at').order('id').range(offset, offset + pageSize - 1);
      if (error) throw error;
      if (blocked()) return;
      for (const row of data) emit(row);
      if (data.length < pageSize) return;
    }
  }
  async function reconcile() {
    if (blocked()) return;
    changed = true;
    if (active) return active;
    active = (async () => {
      while (changed && !blocked()) {
        changed = false;
        await deliverPending();
      }
    })().catch(error => console.error('Inbox sync:', error.message)).finally(() => { active = null; });
    return active;
  }
  let stop;
  const stopped = new Promise(resolve => { stop = resolve; });
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal, stop);
  const channel = connectInbox(db, 'claude-inbox-' + userId, [
    [{event:'INSERT', filter:'recipient=eq.'+userId}, payload => {
      if (blocked()) return;
      const row = insertedEvent(payload,userId);
      if (row) return emit(row);
      return reconcile();
    }]
  ], state => {
    if (stopping) return;
    onConnection(state);
    if (state === 'SUBSCRIBED') reconcile();
  });
  let timer;
  try {
    await channel.ready;
    timer = setInterval(reconcile, 15000);
    await reconcile();
    await stopped;
  }
  finally {
    stopping = true;
    gate.close();
    onConnection('CLOSED');
    clearInterval(timer);
    for (const signal of ['SIGINT','SIGTERM']) process.removeListener(signal, stop);
    await active;
    try { await channel.close(); }
    finally { await unlock(); }
  }
}
module.exports = {watchClaude};
