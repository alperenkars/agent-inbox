'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {connectInbox}=require('../src/connection.cjs');
const shared=require('../docs/config.json');

test('rolling upgrade requires a lease and never falls back to a raw socket',async()=>{
  const states=[];
  let raw=0;
  const db={supabaseUrl:shared.url,channel(){raw++;},async rpc(name){
    return name==='gk_connection'?{data:true}:{error:{code:'PGRST202'}};
  }};
  const sub=connectInbox(db,'unused',[],s=>states.push(s),'fixture');
  await sub.ready;
  assert.deepEqual(states,['SUBSCRIBED']);
  await sub.close();
  db.rpc=async()=>({error:{code:'PGRST202'}});
  await assert.rejects(connectInbox(db,'unused',[],()=>{},'fixture').ready);
  assert.equal(raw,0);
});

test('shared relay sends one-use tickets, reconciles only on sync and never opens a raw channel', async t=>{
  const calls=[],sockets=[],states=[];
  let tick, now=0;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'setInterval',fn=>{tick=fn;return {unref(){}};});
  const native=globalThis.WebSocket;
  t.after(()=>{globalThis.WebSocket=native;});
  globalThis.WebSocket=class {
    constructor(url,protocols){this.url=url;this.protocols=protocols;sockets.push(this);}
    send(data){this.sent=data;}
    close(){this.closed=true;this.onclose();}
  };
  let ticket='a'.repeat(64),raw=0;
  const db={supabaseUrl:shared.url+'/',channel(){raw++;},async rpc(name,args){
    calls.push([name,args]);
    return {data:name==='gk_stream_ticket'?ticket:true};
  }};
  const sub=connectInbox(db,'unused',[],s=>states.push(s),'fixture');
  await sub.ready;
  assert.deepEqual(calls.map(c=>c[0]),['gk_connection','gk_stream_ticket']);
  const first=sockets[0];
  assert.equal(first.url,shared.relayUrl+'/listen');
  assert.deepEqual(first.protocols,['agent-inbox.v1','ticket.'+ticket]);
  first.onopen();
  first.onmessage({data:'ignored'});
  first.onmessage({data:'sync'});
  assert.deepEqual(states,['SUBSCRIBED','SUBSCRIBED']);
  ticket='b'.repeat(64);
  for (let i=0;i<8;i++) {now+=35000; await tick();}
  assert.equal(first.sent,ticket);
  first.onclose(); ticket='invalid'; now+=35000; await tick();
  assert.equal(sockets.length,1);
  assert.equal(states.at(-1),'CHANNEL_ERROR');
  ticket='c'.repeat(64); now+=35000; await tick();
  assert.equal(sockets.length,2);
  first.onmessage({data:'sync'});
  assert.equal(states.at(-1),'CHANNEL_ERROR');
  await sub.close();
  assert.ok(sockets[1].closed);
  assert.equal(raw,0);
  assert.equal(calls.at(-1)[1].p_release,true);
});

test('only the server can choose database cursors, which are stopped on lease release',async t=>{
  let tick,revision=0,closed=false;
  const states=[];
  t.mock.method(globalThis,'setTimeout',fn=>{tick=fn;return {unref(){}};});
  const db={supabaseUrl:shared.url,async rpc(name,args){
    if (name==='gk_connection'){closed=args.p_release;return {data:true};}
    if (name==='gk_stream_ticket') return {data:'poll'};
    assert.equal(name,'gk_stream_revision');
    assert.ok(!closed);
    return {data:revision};
  }};
  const sub=connectInbox(db,'unused',[],s=>states.push(s),'fixture');
  await sub.ready;
  assert.deepEqual(states,['SUBSCRIBED']);
  await tick();
  assert.equal(states.length,1);
  revision=1;await tick();
  assert.equal(states.length,2);
  await sub.close();
  assert.ok(closed);
  revision=2;await tick();
  assert.equal(states.length,2);
});
