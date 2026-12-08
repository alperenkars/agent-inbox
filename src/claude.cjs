const path = require('node:path');
const lockfile = require('proper-lockfile');

async function watchClaude(db, userId, root) {
  // One inbox session owns this profile. Unacknowledged rows survive restarts.
  const unlock = await lockfile.lock(root, {lockfilePath: path.join(root, 'monitor.lock'), stale: 20000});
  const emitted = new Map();
  let active, changed, stopping = false;
  async function reconcile() {
    if (stopping) return;
    changed = true;
    if (active) return active;
    active = (async () => {
      while (changed && !stopping) {
        changed = false;
        const {data, error} = await db.from('gk_events')
          .select('id,sender_handle,kind,link').eq('recipient', userId)
          .is('delivered_at', null).order('created_at').order('id').limit(25);
        if (error) throw error;
        const pending = new Set(data.map(row => row.id));
        for (const id of emitted.keys()) if (!pending.has(id)) emitted.delete(id);
        for (const row of data) {
          if (Date.now() - (emitted.get(row.id) || 0) < 120000) continue;
          console.log(JSON.stringify({event:row.id, from:row.sender_handle, kind:row.kind, link:row.link}));
          emitted.set(row.id, Date.now());
        }
      }
    })().catch(error => console.error('Inbox sync:', error.message)).finally(() => { active = null; });
    return active;
  }
  let stop;
  const stopped = new Promise(resolve => { stop = resolve; });
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal, stop);
  const channel = db.channel('claude-inbox-' + userId)
    .on('postgres_changes', {event:'INSERT', schema:'public', table:'gk_events', filter:'recipient=eq.'+userId}, reconcile)
    .subscribe(state => { if (state === 'SUBSCRIBED') reconcile(); });
  const timer = setInterval(reconcile, 15000);
  try { await reconcile(); await stopped; }
  finally {
    stopping = true;
    clearInterval(timer);
    await active;
    await db.removeChannel(channel);
    await unlock();
  }
}
module.exports = {watchClaude};
