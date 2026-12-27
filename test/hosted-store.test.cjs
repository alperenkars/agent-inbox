const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {PostgrestClient} = require('@supabase/postgrest-js');

// Use the real Supabase query builder with in-memory fetch and channels.
// These tests require no secrets, user profiles, sockets or agent sessions.
function fixture(t) {
  const me = randomUUID(), friend = randomUUID(), contact = randomUUID();
  const peer = {contact, handle:'efe', relationship:'accepted', presence:'connected', supports_text:true};
  const pending = {...peer, contact:randomUUID(), handle:'other', relationship:'incoming'};
  const row = {id:randomUUID(), contact, sender:friend, sender_handle:'efe', recipient:me,
    kind:'text', body:'Hey 👋\nBugün?', created_at:'2026-12-20T09:00:00.112233+00:00', delivered_at:null};
  const profile = {id:me, handle:'owner'};
  const storage = new Map();
  const calls = [], events = [], channels = [];
  const state = {peers:[peer,pending], rows:[row], profile, removed:0, auto:new Set()};
  const client = new PostgrestClient('https://example.invalid', {fetch:async (input, init) => {
    const url = new URL(input);
    const params = Object.fromEntries(url.searchParams);
    calls.push({name:url.pathname,params});
    assert.equal(init.method,'GET');
    if (url.pathname === '/gk_profiles') {
      assert.deepEqual(params,{select:'id,handle',id:'eq.' + me});
      return Response.json(state.profile);
    }
    if (state.legacy && params.select.includes('received_at')) {
      return Response.json({code:'42703',message:'Column missing'},{status:400});
    }
    if (url.pathname === '/gk_contacts') return Response.json([{id:contact,gk_events:state.rows.slice(0,1)}]);
    assert.equal(url.pathname, '/gk_events');
    assert.equal(params.contact,'eq.'+contact);
    assert.equal(params['gk_contacts.accepted'],'eq.true');
    assert.equal(params.order,'created_at.desc,id.desc');
    assert.equal(params.limit,'61');
    const beforeId = params.or?.match(/id\.lt\.([a-f\d-]+)\)\)$/)?.[1];
    const start = beforeId ? state.rows.findIndex(r => r.id === beforeId) + 1 : 0;
    return Response.json(state.rows.slice(start,start + 61));
  }});
  const db = {
    from:table => client.from(table),
    auth:{
      async getSession() { return {data:{session:{user:{id:me}}}}; },
      onAuthStateChange(fn) {
        state.auth = fn;
        return {data:{subscription:{unsubscribe() { state.auth = null; }}}};
      }
    },
    async rpc(name,params) {
      if (name === 'gk_connection') {
        state.leaseCalls ??= [];
        state.leaseCalls.push(params);
        return state.lease?.(params) || {data:true};
      }
      calls.push({name,params});
      if (name === 'gk_directory') return {data:state.peers};
      if (name === 'gk_enable_text') return state.enable || {data:null};
      if (name === 'gk_heartbeat' || name === 'gk_visibility') {
        return state.presence?.(name,params) || {data:null};
      }
      if (name === 'gk_receive') return state.receive?.(params) || {data:params.p_ids.length};
      if (name === 'gk_auto_contacts') return state.legacy ? {error:{code:'PGRST202'}} : {data:[...state.auto]};
      if (name === 'gk_set_auto') {
        if (params.p_contact !== contact) return {error:{code:'42501'}};
        if (params.p_enabled) state.auto.add(contact);
        else state.auto.delete(contact);
        return {data:params.p_enabled};
      }
      assert.ok(['gk_send','gk_send_text'].includes(name),'panel cannot acknowledge model processing');
      return state.reply || {data:params.p_id};
    },
    channel() {
      const channel = {
        bindings:[],
        on(kind, binding, fn) {
          assert.equal(kind,'postgres_changes');
          this.bindings.push({...binding,fn});
        },
        subscribe(fn) { this.status = fn; }
      };
      channels.push(channel);
      return channel;
    },
    async removeChannel(channel) {
      assert.ok(channels.includes(channel));
      state.removed++;
    }
  };
  async function open(options = {}) {
    const {openStore} = await import('../hosted/store.js');
    const store = await openStore(db,{
      onChange:event => events.push(event),
      storage:{getItem:k => storage.get(k),setItem:(k,v) => storage.set(k,v)}, ...options
    });
    t.after(() => store.close());
    return store;
  }
  return {me,contact,peer,pending,row,db,open,calls,events,storage,state,channels};
}

test('hosted profile is RLS scoped before enabling text or joining the changefeed', async t => {
  const f = fixture(t);
  f.state.profile = {id:randomUUID(),handle:'wrong'};
  await assert.rejects(f.open(),/eşleşmiyor/);
  assert.equal(f.channels.length,0);
  assert.equal(f.calls.length,1);
  f.state.profile = {id:f.me,handle:'owner'};
  f.db.auth = null;
  const store = await f.open({userId:f.me});
  assert.equal(f.calls.at(-1).name,'gk_enable_text');
  const state = await store.snapshot();
  assert.deepEqual(state.me,{handle:'owner'});
  assert.equal(state.sharing,false);
  assert.equal(state.enabled,true);
  assert.equal(state.peers.length,1);
  assert.equal(state.peers[0].last.text,f.row.body);
  assert.ok(!JSON.stringify(state).includes(f.me));
  assert.ok(!JSON.stringify(state).includes(f.row.sender));
  assert.equal(f.calls.at(-1).params['gk_events.limit'],'1');
});

test('hosted aliases are accepted-only and private to this account', async t => {
  const f = fixture(t), store = await f.open();
  await assert.rejects(store.alias(f.pending.contact,'Unknown'),/rehberinde/);
  for (const name of ['@efe','x\u202ey','x'.repeat(65),f.contact]) {
    await assert.rejects(store.alias(f.contact,name),e => !!e.public);
  }
  assert.deepEqual(await store.alias(f.contact,'Efe  Ç.'),{updated:1});
  assert.equal((await store.snapshot()).peers[0].name,'Efe Ç.');
  assert.deepEqual([...f.storage], [['agent-inbox:' + f.me + ':' + f.contact,'Efe Ç.']]);
  await store.rename(f.contact,'');
  assert.equal((await store.snapshot()).peers[0].name,'efe');
  assert.deepEqual(f.events,[{type:'sync'},{type:'sync'}]);
});

test('hosted send uses one authorized RPC per attempt with a stable ID and no model or ack', async t => {
  const f = fixture(t), store = await f.open(), id = randomUUID();
  f.calls.length = 0;
  for (let i=0; i<2; i++) assert.deepEqual(await store.send(f.contact,f.row.body,id),{id});
  assert.deepEqual(f.calls,Array(2).fill({name:'gk_send_text',params:{
    p_contact:f.contact,p_body:f.row.body,p_id:id
  }}));
  const linkId = randomUUID();
  await store.send(f.contact,'https://example.org',linkId);
  assert.deepEqual(f.calls.at(-1),{name:'gk_send',params:{
    p_contact:f.contact,p_link:'https://example.org/',p_id:linkId
  }});
  for (const body of ['','\u0000x','https://user:password@example.org/','x'.repeat(4001)]) {
    await assert.rejects(store.send(f.contact,body,id),e => !!e.public);
  }
  await assert.rejects(store.send('wrong',f.row.body,id),/kimliği/);
  assert.equal(f.calls.length,3);
  f.state.reply = {error:{message:'Message ID conflict'}};
  await assert.rejects(store.send(f.contact,f.row.body,id),/farklı/);
  f.state.reply = {error:{message:'private details'}};
  await assert.rejects(store.send(f.contact,f.row.body,id),e => e.public && !e.public.includes('private'));
  f.state.reply = {data:randomUUID()};
  await assert.rejects(store.send(f.contact,f.row.body,id),/eşleşen/);
});

test('device receipts batch validated incoming messages once, independent of model processing', async t => {
  const f = fixture(t), store = await f.open();
  t.mock.timers.enable({apis:['setTimeout']});
  const emit = row => f.channels[0].bindings[0].fn({new:row});
  const receipts = () => f.calls.filter(c=>c.name==='gk_receive').map(c=>c.params.p_ids);
  const pending = Array.from({length:115},()=>({...f.row,id:randomUUID()}));
  f.state.rows = pending;
  await store.snapshot();
  await store.history(f.contact);
  for (const row of pending) emit(row);
  emit({...f.row,sender:f.me,recipient:f.row.sender});
  emit({...f.row,recipient:randomUUID()});
  emit({...f.row,received_at:f.row.created_at});
  emit({...f.row,delivered_at:f.row.created_at});
  emit({...f.row,received_at:'invalid'});
  emit({...f.row,body:'\u0000'});
  assert.deepEqual(receipts(),[]);
  for (let n=0;n<2;n++) {
    t.mock.timers.tick(100);
    await new Promise(setImmediate);
  }
  assert.deepEqual(receipts().map(ids=>ids.length),[100,15]);
  assert.deepEqual(receipts().flat(),pending.map(m=>m.id));
  await store.snapshot();
  await store.history(f.contact);
  emit(pending[90]);
  t.mock.timers.tick(1000);
  assert.equal(receipts().length,2);
  assert.equal(f.calls.some(c=>c.name==='gk_ack' || c.name==='gk_auto_contacts'),false);
});

test('temporary device receipt failure has bounded retries and pausing clears pending work',async t=>{
  const f=fixture(t),store=await f.open();
  t.mock.timers.enable({apis:['setTimeout']});
  let attempts=0;
  f.state.receive=()=>{attempts++;return {error:{code:'503'}};};
  await store.snapshot();
  for(let n=0;n<5;n++) {
    t.mock.timers.tick(10000);
    await new Promise(setImmediate);
  }
  assert.equal(attempts,3);
  await store.snapshot();
  await store.online(false);
  t.mock.timers.tick(10000);
  assert.equal(attempts,3);
});

test('older panels retain history and model ticks without device receipt RPCs',async t=>{
  const f=fixture(t),store=await f.open();
  t.mock.timers.enable({apis:['setTimeout']});
  f.state.legacy=true;
  assert.equal((await store.snapshot()).peers[0].last.text,f.row.body);
  f.row.delivered_at=f.row.created_at;
  const last=(await store.history(f.contact)).messages[0];
  assert.equal(last.receivedAt,last.deliveredAt);
  assert.equal(last.deliveredAt,f.row.delivered_at);
  assert.equal(await store.getAuto(f.contact),null);
  t.mock.timers.tick(1000);
  assert.equal(f.calls.filter(c=>c.params?.select?.includes('received_at')).length,1);
  assert.equal(f.calls.some(c=>c.name==='gk_receive'),false);
});

test('automatic model forwarding is explicit, per contact and unavailable offline',async t=>{
  const f=fixture(t),store=await f.open();
  assert.equal(await store.getAuto(f.contact),false);
  await assert.rejects(store.setAuto(f.contact,'yes'),/seçim/);
  await assert.rejects(store.setAuto(f.pending.contact,true),/ulaşılamadı/);
  assert.equal(await store.setAuto(f.contact,true),true);
  assert.equal(await store.getAuto(f.contact),true);
  assert.equal(await store.getAuto(f.pending.contact),false);
  assert.equal(await store.setAuto(f.contact,false),false);
  assert.equal(await store.getAuto(f.contact),false);
  await store.online(false);
  await assert.rejects(store.setAuto(f.contact,true),/çevrimdışı/);
  await assert.rejects(store.getAuto(f.contact),/çevrimdışı/);
});

test('hosted stream filters participants, refreshes accepted friends and emits receipts separately', async t => {
  const f = fixture(t), store = await f.open();
  const channel = f.channels[0];
  channel.status('SUBSCRIBED');
  assert.equal((await store.snapshot()).connected,true);
  assert.equal(f.calls.some(c => c.name === 'gk_heartbeat'),false);
  assert.equal(channel.bindings.length,4);
  for (const direction of ['sender','recipient']) {
    for (const event of ['INSERT','UPDATE']) {
      const binding = channel.bindings.find(b => b.filter === direction + '=eq.' + f.me && b.event === event);
      assert.equal(binding.table,'gk_events');
      const row = direction === 'sender' ?
        {...f.row,sender:f.me,sender_handle:'owner',recipient:f.row.sender} : {...f.row};
      if (event === 'UPDATE') row.delivered_at = row.created_at;
      binding.fn({new:row});
      assert.equal(f.events.at(-1).message.mine,direction === 'sender');
      assert.equal(f.events.at(-1).message.deliveredAt,row.delivered_at);
    }
  }
  const emit = row => channel.bindings[0].fn({new:row});
  emit({...f.row, recipient:randomUUID()});
  emit({...f.row, kind:'link',link:'javascript:void(0)'});
  emit({...f.row, body:'bad\u0000'});
  assert.equal(f.events.length,5);
  emit({...f.row,kind:'accepted'});
  assert.equal(f.events.at(-1).type,'sync');
  f.state.auth('SIGNED_OUT',null);
  assert.equal(f.state.auth,null);
  assert.equal(f.state.removed,1);
  emit(f.row);
  assert.equal(f.events.length,7);
  await assert.rejects(store.send(f.contact,'hey',randomUUID()),/kapandı/);
  await store.close();
  assert.equal(f.state.removed,1);
});

test('reconnect replays gaps longer than a page, preserving microseconds and stable ordering', async t => {
  const f = fixture(t), store = await f.open();
  const channel = f.channels[0];
  channel.status('SUBSCRIBED');
  const rows = Array.from({length:180}, () => ({...f.row,id:randomUUID()}))
    .sort((a,b) => b.id.localeCompare(a.id));
  f.state.rows = rows.slice(130);
  const initial = await store.history(f.contact);
  assert.equal(initial.messages.length,50);
  channel.status('CHANNEL_ERROR');
  f.state.rows = rows;
  channel.status('SUBSCRIBED');
  assert.deepEqual(f.events,[{type:'sync'},{type:'sync'},{type:'sync'}]);
  const catchup = await store.history(f.contact);
  assert.deepEqual(catchup.messages.map(m => m.id),rows.map(r => r.id).reverse());
  assert.equal(catchup.more,false);
  const head = await store.history(f.contact);
  assert.equal(head.more,true);
  assert.equal(head.messages.length,60);
  const first = head.messages[0];
  const older = await store.history(f.contact,first.at,first.id);
  assert.equal(older.messages.length,60);
  assert.equal(f.calls.at(-1).params.or,
    '(created_at.lt.' + first.at + ',and(created_at.eq.' + first.at + ',id.lt.' + first.id + '))');
  await assert.rejects(store.history(f.contact,first.at + ',id.lt.0',first.id),/konumu/);
  await assert.rejects(store.history(f.contact,first.at,'x'),/konumu/);
});

test('pausing stops the hosted feed, survives reload and fails closed on heartbeat errors', async t => {
  const f = fixture(t), store = await f.open();
  const old = f.channels[0];
  old.status('SUBSCRIBED');
  f.state.presence = () => ({error:{message:'offline'}});
  assert.deepEqual(await store.online(false),{enabled:false,sharing:false});
  assert.equal(f.state.removed,1);
  const count = f.calls.length;
  old.bindings[0].fn({new:f.row});
  assert.equal(f.events.at(-1).type,'sync');
  assert.deepEqual((await store.snapshot()).peers,[]);
  assert.deepEqual((await store.history(f.contact)).messages,[]);
  await assert.rejects(store.send(f.contact,'hey',randomUUID()),/çevrimdışı/);
  await assert.rejects(store.alias(f.contact,'name'),/çevrimdışı/);
  assert.equal(f.calls.length,count);
  await store.close();
  const next = await f.open();
  assert.equal((await next.snapshot()).enabled,false);
  assert.equal(f.channels.length,1);
  f.state.presence = name => name === 'gk_heartbeat' ? {error:{message:'offline'}} : null;
  await assert.rejects(next.online(true),/ulaşılamadı/);
  assert.equal((await next.snapshot()).enabled,false);
  assert.equal(f.calls.at(-1).params.p_enabled,false);
  f.state.presence = null;
  assert.deepEqual(await next.online(true),{enabled:true,sharing:true});
  assert.equal(f.channels.length,2);
  f.channels[1].status('SUBSCRIBED');
  assert.equal(f.calls.at(-1).name,'gk_heartbeat');
  old.bindings[0].fn({new:f.row});
  assert.equal(f.events.at(-1).type,'sync');
  f.channels[1].bindings[0].fn({new:f.row});
  assert.equal(f.events.at(-1).type,'message');
});

test('a late enable response cannot undo a subsequent pause', async t => {
  const f = fixture(t), store = await f.open();
  const started = Promise.withResolvers(), pending = Promise.withResolvers();
  f.state.presence = (name,params) => {
    if (name === 'gk_visibility' && params.p_enabled) {
      started.resolve();
      return pending.promise;
    }
  };
  const first = store.online(true);
  await started.promise;
  const second = store.online(false);
  pending.resolve({data:null});
  await first;
  assert.equal((await second).enabled,false);
  assert.deepEqual(f.calls.slice(-2).map(c => c.params.p_enabled),[true,false]);
  assert.equal(f.channels.length,1);
});

test('a full listener budget refuses the panel before opening a socket', async t => {
  const f = fixture(t);
  f.state.lease = () => ({data:false});
  await assert.rejects(f.open(), {code:'INBOX_FULL'});
  assert.equal(f.channels.length,0);
  assert.equal(f.state.leaseCalls.length,1);
});

test('scoped storage signals release only the matching network listener', async t => {
  const f = fixture(t);
  let onStorage;
  const saved = Object.getOwnPropertyDescriptor(globalThis,'addEventListener');
  Object.defineProperty(globalThis,'addEventListener',{configurable:true, value(name,callback) {
    if (name === 'storage') onStorage = callback;
  }});
  t.after(() => {
    if (saved) Object.defineProperty(globalThis,'addEventListener',saved);
    else delete globalThis.addEventListener;
  });
  const namespace = 'private-one-';
  const store = await f.open({namespace});
  const key = 'agent-inbox:' + f.me + ':mode';
  f.storage.set(key,'off');
  onStorage({key:'private-two-' + key});
  assert.equal((await store.snapshot()).enabled,true);
  onStorage({key:namespace + key});
  assert.equal((await store.snapshot()).enabled,false);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.state.removed,1);
  assert.deepEqual(f.state.leaseCalls.map(p=>p.p_release),[false,true]);
});

test('reload reuses this network and tab lease, fresh navigation allocates another slot', async t => {
  const f = fixture(t);
  const backing = new Map(), namespace = 'private-one-';
  const key = namespace + 'agent-inbox:' + f.me + ':listener';
  const prev = randomUUID();
  backing.set(key,prev);
  const saved = Object.getOwnPropertyDescriptor(globalThis,'sessionStorage');
  Object.defineProperty(globalThis,'sessionStorage',{configurable:true, value:{
    getItem:k => backing.get(k), setItem:(k,v) => backing.set(k,v)
  }});
  t.after(() => {
    if (saved) Object.defineProperty(globalThis,'sessionStorage',saved);
    else delete globalThis.sessionStorage;
  });
  let type = 'reload';
  t.mock.method(globalThis.performance,'getEntriesByType',() => [{type}]);
  const reload = await f.open({namespace});
  assert.equal(f.state.leaseCalls[0].p_id,prev);
  await reload.close();
  type = 'navigate';
  await f.open({namespace});
  assert.notEqual(f.state.leaseCalls.at(-1).p_id,prev);
  assert.equal(f.state.leaseCalls.at(-1).p_id,backing.get(key));
});
