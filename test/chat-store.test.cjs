const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID, createHash} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {PostgrestClient} = require('@supabase/postgrest-js');
const {openChatStore} = require('../src/chat-store.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-chat-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const cfg = {url:'https://fixture.supabase.co', key:'sb_publishable_fixture', id:randomUUID(), handle:'owner'};
  fs.writeFileSync(path.join(root, 'pilot.json'), JSON.stringify(cfg));
  const friend = randomUUID(), contact = randomUUID();
  const peer = {contact, handle:'pal', relationship:'accepted', presence:'connected', supports_text:true};
  const pending = {...peer, handle:'pending', relationship:'incoming', contact:randomUUID()};
  const at = '2026-12-02T17:54:28.123456+00:00';
  const incoming = {id:randomUUID(), contact, sender:friend, sender_handle:'pal', recipient:cfg.id,
    kind:'text', body:'  Hello 🌿\n"quoted"  ', created_at:at, delivered_at:null};
  const outgoing = {...incoming, id:randomUUID(), sender:cfg.id, sender_handle:cfg.handle,
    recipient:friend, kind:'link', link:'https://example.org/demo', body:null};
  const calls = [], events = [], bindings = [];
  const state = {session:{user:{id:cfg.id}}, peers:[peer, pending], history:[incoming], removed:0, stopped:0};
  // Exercise the real PostgREST query builder with a private fetch function.
  // The tests never access a network or the user's saved profile.
  const client = new PostgrestClient('https://example.invalid', {fetch:async (input, init) => {
    const url = new URL(input);
    const params = Object.fromEntries(url.searchParams);
    calls.push({name:url.pathname, params});
    if (url.pathname === '/gk_contacts') {
      return Response.json([{id:contact,gk_events:[outgoing]}, {id:pending.contact,gk_events:[]}]);
    }
    assert.equal(url.pathname, '/gk_events');
    assert.equal(init.method, 'GET');
    return Response.json(state.history);
  }});
  const db = {
    from:table => client.from(table),
    async rpc(name, params) {
      if (name === 'gk_connection') return {data:true};
      calls.push({name, params});
      if (name === 'gk_visibility' || name === 'gk_heartbeat') {
        return state.presenceRpc?.(name, params) || {data:null};
      }
      if (name === 'gk_directory') return {data:state.peers};
      assert.ok(['gk_send', 'gk_send_text'].includes(name), 'no ACK or unsolicited profile writes');
      return state.reply || {data:params.p_id};
    },
    auth:{
      async getSession() { return {data:{session:state.session}}; },
      async stopAutoRefresh() { state.stopped++; }
    },
    channel() { return this; },
    on(type, binding, fn) {
      assert.equal(type, 'postgres_changes');
      bindings.push({...binding, fn});
      return this;
    },
    subscribe(fn) { state.status = fn; return this; },
    async removeChannel() {},
    async removeAllChannels() { state.removed++; }
  };
  async function open() {
    const store = await openChatStore(root, {
      createDb(url, key, {auth}) {
        assert.equal(url, cfg.url);
        assert.equal(key, cfg.key);
        state.auth = auth;
        return db;
      },
      onChange:event => events.push(event)
    });
    t.after(() => store.close());
    return store;
  }
  return {root, open, cfg, contact, incoming, outgoing, peer, pending, state, calls, events, bindings};
}

test('store uses only the enrolled identity and tears down a mismatched session', async t => {
  const f = fixture(t);
  f.state.session.user.id = randomUUID();
  await assert.rejects(f.open(), /eşleşmiyor/);
  assert.equal(f.state.removed, 1);
  assert.equal(f.state.stopped, 1);
  assert.equal(f.bindings.length, 0);
  assert.equal(f.calls.length, 0);
});

test('snapshot and local aliases are limited to accepted contacts, without leaking identity data', async t => {
  const f = fixture(t), store = await f.open();
  const state = await store.snapshot();
  assert.deepEqual(state, {me:{handle:'owner'}, connected:false, enabled:true, sharing:false, peers:[{
    contact:f.contact, handle:'pal', name:'pal', presence:'connected', supports_text:true,
    last:{id:f.outgoing.id,contact:f.contact,kind:'link',text:f.outgoing.link,mine:true,
      at:f.outgoing.created_at,deliveredAt:null}
  }]});
  const {params} = f.calls.find(call => call.name === '/gk_contacts');
  assert.equal(params.accepted, 'eq.true');
  assert.equal(params['gk_events.order'], 'created_at.desc,id.desc');
  assert.equal(params['gk_events.limit'], '1');
  assert.equal(params['gk_events.kind'], 'in.(text,link)');
  await assert.rejects(store.rename(f.pending.contact, 'Someone'), /rehberinde/);
  assert.deepEqual(await store.rename(f.contact, 'Çetin  Y.'), {updated:1});
  assert.equal((await store.snapshot()).peers[0].name, 'Çetin Y.');
  await store.rename(f.contact, '');
  assert.equal((await store.snapshot()).peers[0].name, 'pal');
  assert.deepEqual(f.events, [{type:'sync'},{type:'sync'}]);
});

test('history paginates by timestamp and UUID without losing microseconds or reversing ties', async t => {
  const f = fixture(t), store = await f.open();
  f.state.history = Array.from({length:61}, () => ({...f.incoming,id:randomUUID()}))
    .sort((a,b) => b.id.localeCompare(a.id));
  const page = await store.history(f.contact);
  assert.equal(page.messages.length, 60);
  assert.equal(page.more, true);
  assert.deepEqual(page.messages.map(m => m.id), f.state.history.slice(0,60).map(m => m.id).reverse());
  const first = page.messages[0];
  assert.equal(first.mine, false);
  assert.equal(first.at, f.incoming.created_at);
  assert.equal(first.text, f.incoming.body);
  f.state.history = f.state.history.slice(60);
  const tail = await store.history(f.contact, first.at, first.id);
  assert.equal(tail.messages.length, 1);
  assert.equal(tail.more, false);
  const params = f.calls.at(-1).params;
  assert.match(params.select, /gk_contacts!inner\(accepted\)/);
  assert.equal(params['gk_contacts.accepted'], 'eq.true');
  assert.equal(params.contact, 'eq.' + f.contact);
  assert.equal(params.order, 'created_at.desc,id.desc');
  assert.equal(params.limit, '61');
  assert.equal(params.or, '(created_at.lt.' + first.at + ',and(created_at.eq.' + first.at + ',id.lt.' + first.id + '))');
  await assert.rejects(store.history(f.contact, first.at + ',id.gt.0', first.id), /konumu/);
  await assert.rejects(store.history(f.contact, first.at, 'bad id'), /konumu/);
  assert.equal(f.calls.length, 2);
});

test('send is a single authorized RPC using a stable client ID and the exact text on retry', async t => {
  const f = fixture(t), store = await f.open();
  const id = randomUUID();
  const message = 'Merhaba 👋\nhttps://example.org/ şu bağlantı';
  assert.deepEqual(await store.send(f.contact, id, message), {id});
  await store.send(f.contact, id, message);
  assert.deepEqual(f.calls, Array(2).fill({name:'gk_send_text', params:{p_contact:f.contact,p_id:id,p_body:message}}));
  const link = 'https://example.org/a?b=3#c';
  const linkId = randomUUID();
  await store.send(f.contact, linkId, link);
  assert.deepEqual(f.calls[2], {name:'gk_send', params:{p_contact:f.contact,p_id:linkId,p_link:link}});
  await assert.rejects(store.send(f.contact, id, 'https://user:secret@example.org/'), /bağlantı/);
  await assert.rejects(store.send(f.contact, id, '  '), /karakter/);
  await assert.rejects(store.send(f.contact, 'bad id', 'hi'), /kimliği/);
  await assert.rejects(store.send('@pal', id, 'hi'), /kimliği/);
  assert.equal(f.calls.length, 3);
  f.state.reply = {data:randomUUID()};
  await assert.rejects(store.send(f.contact, id, message), /eşleşen/);
  f.state.reply = {error:{message:'Accepted friendship required'}};
  await assert.rejects(store.send(f.contact, id, message), /arkadaşlık/);
  f.state.reply = {error:{message:'private internal details'}};
  await assert.rejects(store.send(f.contact, id, message), /hizmetine ulaşılamadı/);
});

test('both directions stream inserts and agent receipts without acknowledging or forwarding foreign rows', async t => {
  const f = fixture(t), store = await f.open();
  assert.equal(f.bindings.length, 4);
  f.state.status('SUBSCRIBED');
  assert.equal((await store.snapshot()).connected, true);
  for (const [column, row] of [['sender', f.outgoing], ['recipient', f.incoming]]) {
    for (const event of ['INSERT','UPDATE']) {
      const binding = f.bindings.find(x => x.filter === column + '=eq.' + f.cfg.id && x.event === event);
      assert.equal(binding.table, 'gk_events');
      const deliveredAt = event === 'INSERT' ? null : row.created_at;
      binding.fn({new:{...row, delivered_at:deliveredAt}});
      assert.deepEqual(f.events.at(-1), {type:'message',message:{
        id:row.id, contact:f.contact, kind:row.kind, text:row.body ?? row.link,
        mine:column === 'sender', at:row.created_at, deliveredAt
      }});
    }
  }
  const emit = row => f.bindings[0].fn({new:row});
  emit({...f.incoming, recipient:randomUUID()});
  emit({...f.incoming, body:'\u0000'});
  emit({...f.incoming, kind:'invite'});
  assert.equal(f.events.length, 5);
  emit({...f.incoming, kind:'accepted'});
  f.state.status('CHANNEL_ERROR');
  assert.equal((await store.snapshot()).connected, false);
  f.state.status('SUBSCRIBED');
  assert.deepEqual(f.events.slice(-3), Array(3).fill({type:'sync'}));
  await store.close();
  await store.close();
  assert.equal(f.state.stopped, 1);
  assert.equal(f.state.removed, 1);
  emit(f.incoming);
  assert.equal(f.events.length, 8);
  await assert.rejects(store.send(f.contact, randomUUID(), 'Hi'), /kapandı/);
});

test('auth refresh shares the existing storage layout, private permissions and CLI lock', async t => {
  const f = fixture(t);
  await f.open();
  const {auth} = f.state;
  const key = 'test-profile';
  const file = path.join(f.root,'auth-' + createHash('sha256').update(key).digest('hex'));
  const lock = path.join(f.root, 'auth.lock');
  assert.ok(auth.persistSession && auth.autoRefreshToken && !auth.detectSessionInUrl);
  await auth.lock('auth', 1000, async () => {
    assert.equal(fs.statSync(lock).isDirectory(), true);
    assert.equal(auth.storage.getItem(key), null);
    auth.storage.setItem(key, 'test-value');
    assert.equal(fs.readFileSync(file, 'utf8'), 'test-value');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    auth.storage.setItem(key, 'updated-value');
    assert.equal(auth.storage.getItem(key), 'updated-value');
    auth.storage.removeItem(key);
    assert.equal(fs.existsSync(file), false);
  });
  assert.equal(fs.existsSync(lock), false);
});

test('presence changes request a refresh without writing a heartbeat or repeating unchanged updates', async t => {
  const f = fixture(t);
  let tick;
  const mock = t.mock.method(global, 'setInterval', fn => { tick = fn; return {unref() {}}; });
  const store = await f.open();
  mock.mock.restore();
  f.state.status('SUBSCRIBED');
  await store.snapshot();
  await tick();
  assert.equal(f.events.length, 1);
  f.peer.presence = 'inactive';
  await tick();
  await tick();
  assert.deepEqual(f.events, [{type:'sync'}, {type:'sync'}]);
  await store.close();
  f.peer.presence = 'connected';
  await tick();
  assert.equal(f.events.length, 2);
});

test('pause is immediate and durable even if visibility cannot be updated, with no remote reads or events', async t => {
  const f = fixture(t);
  const timers = {};
  const mock = t.mock.method(global, 'setInterval', (fn, ms) => { timers[ms] = fn; return {unref() {}}; });
  const store = await f.open();
  mock.mock.restore();
  f.state.status('SUBSCRIBED');
  await timers[35000]();
  assert.equal(f.calls.length, 0, 'existing profiles stay private');
  assert.deepEqual(await store.online(true), {enabled:true, sharing:true});
  assert.equal(fs.existsSync(path.join(f.root, 'share-presence-' + f.cfg.id)), true);
  await timers[35000]();
  assert.deepEqual(f.calls.map(x => x.name), ['gk_visibility','gk_heartbeat','gk_heartbeat']);
  f.state.status('CHANNEL_ERROR');
  await timers[35000]();
  assert.equal(f.calls.length, 3);
  f.state.presenceRpc = () => ({error:{message:'offline'}});
  const paused = store.online(false);
  assert.ok(fs.existsSync(path.join(f.root, 'inbox-paused')));
  assert.deepEqual(await paused, {enabled:false, sharing:false});
  assert.equal(fs.existsSync(path.join(f.root, 'share-presence-' + f.cfg.id)), false);
  assert.deepEqual(f.calls.at(-1), {name:'gk_visibility',params:{p_enabled:false}});
  const count = f.events.length;
  f.state.status('SUBSCRIBED');
  f.bindings[0].fn({new:f.incoming});
  await timers[30000]();
  await timers[35000]();
  assert.deepEqual(await store.snapshot(), {me:{handle:'owner'}, enabled:false, sharing:false, connected:false, peers:[]});
  assert.deepEqual(await store.history(f.contact), {messages:[],more:false});
  await assert.rejects(store.send(f.contact, randomUUID(), 'No'), /çevrimdışı/);
  await assert.rejects(store.rename(f.contact, 'Alias'), /çevrimdışı/);
  await assert.rejects(store.online('true'), /seçimi/);
  assert.equal(f.calls.length, 4);
  assert.equal(f.events.length, count);
  await store.close();
  const reopened = await f.open();
  assert.equal((await reopened.snapshot()).enabled, false);
  assert.equal(f.calls.length, 4);
});

test('resume requires successful visibility and heartbeat before resync, then streams again', async t => {
  const f = fixture(t), store = await f.open();
  f.state.status('SUBSCRIBED');
  const marker = path.join(f.root, 'inbox-paused');
  fs.writeFileSync(marker, 'off');
  f.state.presenceRpc = name => name === 'gk_heartbeat' ? {error:{message:'offline'}} : {data:null};
  await assert.rejects(store.online(true));
  assert.equal(fs.existsSync(marker), true);
  assert.equal(fs.existsSync(path.join(f.root, 'share-presence-' + f.cfg.id)), false);
  assert.deepEqual(f.calls.map(x => x.name), ['gk_visibility','gk_heartbeat','gk_visibility']);
  assert.equal(f.calls.at(-1).params.p_enabled, false);
  f.state.presenceRpc = () => {
    assert.equal(fs.existsSync(marker), true);
    return {data:null};
  };
  const count = f.events.length;
  assert.deepEqual(await store.online(true), {enabled:true,sharing:true});
  assert.equal(fs.existsSync(marker), false);
  assert.deepEqual(f.events.slice(count), [{type:'sync'}]);
  f.bindings[0].fn({new:f.incoming});
  assert.equal(f.events.at(-1).type, 'message');
  assert.equal((await store.snapshot()).peers.length, 1);
});

test('pause from a second window wins while an enable RPC is still pending', async t => {
  const f = fixture(t), store = await f.open();
  f.state.status('SUBSCRIBED');
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  f.state.presenceRpc = (name, params) => {
    if (name === 'gk_visibility' && params.p_enabled) {
      started.resolve();
      return pending.promise;
    }
  };
  const on = store.online(true);
  await started.promise;
  const off = store.online(false);
  pending.resolve({data:null});
  await on;
  assert.deepEqual(await off, {enabled:false,sharing:false});
  assert.deepEqual(f.calls.map(x => x.params.p_enabled), [true,false]);
  assert.equal((await store.snapshot()).enabled, false);
});
