'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {connectInbox} = require('../src/connection.cjs');

function fixture(t) {
  const state = {claims:[], channels:[], flags:[], received:[], removed:[]};
  t.mock.method(globalThis, 'setInterval', (callback, period) => {
    assert.equal(period, 35000);
    state.tick = callback;
    return {unref() {}};
  });
  const db = {
    async rpc(name, args) {
      assert.equal(name, 'gk_connection');
      state.claims.push(args);
      return state.next ? state.next(args) : {data:true};
    },
    channel() {
      const channel = {
        on(type, filter, handle) {
          assert.equal(type, 'postgres_changes');
          assert.equal(filter.table, 'gk_events');
          this.emit = handle;
        },
        subscribe(handle) { this.status = handle; handle('SUBSCRIBED'); }
      };
      state.channels.push(channel);
      return channel;
    },
    async removeChannel(channel) {
      state.removed.push(channel);
      channel.status('CLOSED');
    }
  };
  state.open = () => connectInbox(db, 'probe', [
    [{event:'INSERT',filter:'recipient=eq.example'}, row => state.received.push(row)]
  ], flag => state.flags.push(flag));
  return state;
}

test('no channel is opened on capacity refusal, RPC denial, malformed reply or network failure', async t => {
  const f = fixture(t);
  for (const result of [{data:false}, {error:{code:'42501'}}, {data:'true'}, null]) {
    f.next = () => { if (!result) throw Error('No network'); return result; };
    const channel = f.open();
    await assert.rejects(channel.ready, result?.data === false ? {code:'INBOX_FULL'} : Error);
    await channel.close();
    assert.equal(f.channels.length,0);
  }
  assert.equal(f.claims.length,4);
});

test('only a missing legacy RPC is compatible, no downgrade after a lease has succeeded', async t => {
  const f = fixture(t);
  f.next = () => ({error:{code:'PGRST202'}});
  const sub = f.open();
  await sub.ready;
  assert.equal(f.channels.length,1);
  f.next = null;
  await f.tick();
  f.next = () => ({error:{code:'PGRST202'}});
  await f.tick();
  assert.deepEqual(f.removed,[f.channels[0]]);
  await sub.close();
});

test('one grant is renewed, failed renewal disconnects, recovery rejoins, shutdown releases once', async t => {
  const f = fixture(t);
  const sub = f.open();
  await sub.ready;
  const first = f.channels[0];
  await f.tick();
  assert.equal(f.channels.length,1);
  first.emit('allowed');
  f.next = () => ({data:false});
  await f.tick();
  first.emit('stale');
  first.status('SUBSCRIBED');
  assert.deepEqual(f.received,['allowed']);
  assert.deepEqual(f.flags,['SUBSCRIBED','CHANNEL_ERROR']);
  f.next = null;
  await f.tick();
  f.channels[1].emit('resumed');
  assert.deepEqual(f.flags,['SUBSCRIBED','CHANNEL_ERROR','SUBSCRIBED']);
  assert.deepEqual(f.received,['allowed','resumed']);
  await Promise.all([sub.close(),sub.close()]);
  await f.tick();
  assert.deepEqual(f.removed,f.channels);
  assert.equal(new Set(f.claims.map(c => c.p_id)).size,1);
  assert.deepEqual(f.claims.map(c => c.p_release),[false,false,false,false,true]);
});

test('sleep longer than the lease forces a new subscription to backfill missed rows', async t => {
  const f = fixture(t);
  let now = 0;
  t.mock.method(Date,'now',() => now);
  const sub = f.open();
  await sub.ready;
  now = 95000;
  await f.tick();
  assert.deepEqual(f.removed,[f.channels[0]]);
  assert.equal(f.channels.length,2);
  await sub.close();
});

test('a late grant after cancellation gets released without ever opening a socket', async t => {
  const f = fixture(t), claim = Promise.withResolvers();
  f.next = args => args.p_release ? {data:true} : claim.promise;
  const sub = f.open();
  const closing = sub.close();
  claim.resolve({data:true});
  await Promise.all([sub.ready,closing]);
  assert.deepEqual(f.claims.map(c => c.p_release),[false,true]);
  assert.equal(f.channels.length,0);
});
