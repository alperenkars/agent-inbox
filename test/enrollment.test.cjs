'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {signIn}=require('../src/enrollment.cjs');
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
