'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID,createHash}=require('node:crypto');
const {signIn,resetIntent}=require('../src/enrollment.cjs');
const {limitMessage}=require('../hosted/limits.js');

test('timed signup uses a server ticket only and fails closed on throttle, malformed or unavailable checks',async()=>{
  const ticket=randomUUID();
  let response={data:ticket}, calls=[];
  const db={rpc:async name=>{calls.push(name);return response;},
    auth:{signInAnonymously:async args=>{calls.push(args);return {data:{session:{}}};}}};
  await signIn(db,'filled');
  assert.deepEqual(calls,[]);
  await signIn(db,'',async ms=>calls.push(ms));
  assert.deepEqual(calls,['gk_begin_enrollment',850,{options:{data:{gk_ticket:ticket}}}]);
  for(response of [{data:'x'},{error:{code:'PT429'}},{error:{code:'NETWORK_ERROR'}}]) {
    calls=[];
    assert.ok((await signIn(db)).error);
    assert.deepEqual(calls,['gk_begin_enrollment']);
  }
});

test('only allowlisted rate-limit feedback reaches the panel',()=>{
  for(const [message,re] of [['Minute message limit reached',/dakika/],['Daily message limit reached',/Günlük/],
    ['Contact limit reached',/Rehber/],['Signup paused',/duraklatıldı/],['Network limit reached',/kotası/]]) {
    assert.match(limitMessage({code:'PT429',message}),re);
  }
  assert.doesNotMatch(limitMessage({code:'PT429',message:'secret'}),/secret/);
});

test('new enrollment requests bind to a credential digest and never send that credential to Auth',async()=>{
  const code='a'.repeat(64), ticket=randomUUID();
  const digest=createHash('sha256').update(code).digest('hex');
  const calls=[];
  const db={rpc:async (name,body)=>{calls.push([name,body]);return {data:ticket};},
    auth:{signInAnonymously:async args=>{calls.push(args);return {data:{session:{}}};}}};
  for(const kind of ['device','invite']) {
    await signIn(db,'',ms=>calls.push(ms),{kind,code});
    assert.deepEqual(calls.splice(0),[['gk_begin_verified_enrollment',{p_kind:kind,p_digest:digest}],
      850,{options:{data:{gk_ticket:ticket}}}]);
  }
  for(const intent of [null,{kind:'invalid',code},{kind:'invite',code:'bad'}]) {
    assert.ok((await signIn(db,'',undefined,intent)).error);
  }
  assert.deepEqual(calls,[]);
});

test('only a missing verified RPC falls back to the 011 ticket flow',async()=>{
  const intent={kind:'device',code:'c'.repeat(64)},ticket=randomUUID();
  for(const code of ['42501','PT429','PGRST202','NETWORK_ERROR']) {
    const calls=[];
    const db={rpc:async name=>{
      calls.push(name);
      return name==='gk_begin_enrollment'?{data:ticket}:{error:{code}};
    },auth:{signInAnonymously:async args=>calls.push(args)}};
    await signIn(db,'',()=>{},intent);
    const expected=['gk_begin_verified_enrollment'];
    if(code==='PGRST202') expected.push('gk_begin_enrollment',{options:{data:{gk_ticket:ticket}}});
    assert.deepEqual(calls,expected);
  }
});

test('a stale intent releases only its own unregistered local anonymous session',async()=>{
  const id=randomUUID();
  for(const issue of ['registered','read error','changed','different','permanent','throttle','expired']) {
    let calls=0,reset=false;
    const db={auth:{
      async getSession(){
        calls++;
        const same=issue!=='different' && (issue!=='changed'||calls===1);
        return {data:{session:{user:{id:same?id:randomUUID(),is_anonymous:issue!=='permanent'}}}};
      },
      async signOut(opts){assert.deepEqual(opts,{scope:'local'});reset=true;return {};}
    },from(name){
      assert.equal(name,'gk_profiles');
      return {select:()=>({maybeSingle:async()=>({error:issue==='read error',data:issue==='registered'?{id}:null})})};
    }};
    const result=await resetIntent(db,{code:issue==='throttle'?'PT429':'PT409'},id);
    assert.equal(reset,issue==='expired',issue);
    assert.equal(result,reset);
  }
});
