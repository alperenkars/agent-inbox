const {connectInbox} = require('./connection.cjs');
const path = require('node:path');
const lockfile = require('proper-lockfile');
const {pauseGate} = require('./pause.cjs');
const {envelope, jsonLine} = require('./envelope.cjs');
const {receive, pump, modelPump} = require('./delivery.cjs');

async function watchClaude(db, userId, root, onConnection = () => {}, beforeEmit = () => {}) {
  // One inbox session owns this profile. Unacknowledged rows survive restarts.
  const unlock = await lockfile.lock(root, {lockfilePath: path.join(root, 'monitor.lock'), stale: 20000});
  let stopping = false;
  const gate = pauseGate(root, () => reconcile());
  const blocked = () => stopping || gate.blocked();
  const report = () => console.error('Inbox sync failed. Retrying.');
  const models = modelPump(db, userId, blocked, async row => {
    const message = jsonLine(envelope(row));
    beforeEmit(row);
    console.log(message);
    return false; // Only an explicit acknowledgement completes delivery.
  }, report);
  const device = pump(async () => {
    await receive(db, userId, blocked);
    if (!blocked()) models.run();
  }, blocked, report);
  async function reconcile() {
    await device.run();
    await models.wait();
  }
  let stop;
  const stopped = new Promise(resolve => { stop = resolve; });
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal, stop);
  const channel = connectInbox(db, 'claude-inbox-' + userId, [
    [{event:'INSERT', filter:'recipient=eq.'+userId}, reconcile]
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
    await device.wait();
    await models.wait();
    try { await channel.close(); }
    finally { await unlock(); }
  }
}
module.exports = {watchClaude};
