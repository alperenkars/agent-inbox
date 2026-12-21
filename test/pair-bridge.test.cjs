'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {randomBytes} = require('node:crypto');
const {waitForPanel} = require('../src/pair-bridge.cjs');

const origin = 'https://alperenkars.github.io';
const challenge = randomBytes(16).toString('hex');
const code = randomBytes(32).toString('hex');
const pair = {code, challenge, handle:'test_user'};
const json = {'Content-Type':'application/json'};

async function fixture(t, accept, opts = {}) {
  const controller = new AbortController();
  const ready = Promise.withResolvers();
  const done = waitForPanel('codex', challenge, accept, {
    timeoutMs:5000, port:0, signal:controller.signal, onListening:ready.resolve, ...opts
  });
  done.catch(ready.reject);
  t.after(() => controller.abort());
  const port = await ready.promise;
  const request = (method, path, headers = {}, data) => new Promise((resolve, reject) => {
    const req = http.request({
      host:'127.0.0.1', port, method, path, headers:{origin,...headers}, agent:false
    }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({status:res.statusCode, headers:res.headers, body}));
    });
    req.on('error', reject);
    if (Array.isArray(data)) {
      for (const chunk of data) req.write(chunk);
      req.end();
    } else req.end(data);
  });
  const send = data => request('POST','/pair',json,JSON.stringify(data));
  return {port, request, send, done, controller};
}

test('a custom network returns its exact ref before a device sends the pairing code',async t=>{
  const networkRef='a'.repeat(20);
  const {request,controller,done}=await fixture(t,assert.fail,{networkRef});
  const ready=await request('GET','/ready');
  assert.deepEqual(JSON.parse(ready.body),{agent:'codex',challenge,networkRef});
  controller.abort();
  await assert.rejects(done);
});

test('only the hosted panel can read readiness or preflight a pairing', async t => {
  const {request} = await fixture(t, assert.fail);
  const ready = await request('GET','/ready');
  assert.equal(ready.status,200);
  assert.deepEqual(JSON.parse(ready.body),{agent:'codex',challenge});
  assert.equal(ready.headers['cache-control'],'no-store');
  assert.equal(ready.headers['access-control-allow-origin'],origin);
  assert.equal(ready.headers['access-control-allow-credentials'],undefined);
  for (const [path, method] of [['/ready','GET'],['/pair','POST']]) {
    const r = await request('OPTIONS',path,{
      'Access-Control-Request-Method':method,
      'Access-Control-Request-Private-Network':'true',
      'Access-Control-Request-Headers':'content-type'
    });
    assert.equal(r.status,204);
    assert.equal(r.headers['access-control-allow-origin'],origin);
    assert.equal(r.headers['access-control-allow-methods'],method);
    assert.equal(r.headers['access-control-allow-private-network'],'true');
    assert.equal(r.headers['access-control-allow-headers'],'Content-Type');
  }
  for (const headers of [{origin:'null'},{origin:origin+'.example.org'},{origin:''},
    {host:'localhost'},{host:'127.0.0.1:1'},{'Sec-Fetch-Mode':'navigate'},
    {cookie:'unexpected'},{authorization:'Bearer fake'}]) {
    for (const method of ['GET','POST','OPTIONS']) {
      const r = await request(method,method === 'GET' ? '/ready' : '/pair',headers);
      assert.equal(r.status,403);
      assert.equal(r.headers['access-control-allow-origin'],undefined);
      assert.equal(r.body.includes(challenge),false);
    }
  }
  assert.equal((await request('OPTIONS','/pair',{'Access-Control-Request-Method':'PUT'})).status,403);
  assert.equal((await request('OPTIONS','/pair',{'Access-Control-Request-Headers':'Authorization'})).status,403);
  assert.equal((await request('GET','/ready?secret=1')).status,404);
  assert.equal((await request('GET','/pair')).status,405);
});

test('malformed input cannot trigger any redemption', async t => {
  let attempts = 0;
  const {request,send} = await fixture(t, () => { attempts++; });
  for (const input of [null,[],true,{}, {...pair,extra:true}, {...pair,code:code.slice(1)},
    {...pair,code:'C'.repeat(64)}, {...pair,code:[code]}, {...pair,challenge:undefined},
    {...pair,handle:'Upper'}, {...pair,handle:'@user'}, {...pair,handle:'t'},
    {...pair,handle:'a'.repeat(25)}, {...pair,handle:['other']}]) {
    assert.equal((await send(input)).status,400);
  }
  const raw = JSON.stringify(pair);
  const post = (headers,data) => request('POST','/pair',headers,data);
  assert.equal((await send({...pair,challenge:'1'.repeat(32)})).status,403);
  assert.equal((await post({},raw)).status,415);
  assert.equal((await post({'Content-Type':'text/plain'},raw)).status,415);
  assert.equal((await post({...json,'Content-Encoding':'gzip'},raw)).status,415);
  assert.equal((await post(json,'{"handle":"duplicate",'+raw.slice(1))).status,400);
  assert.equal((await post(json,'{')).status,400);
  assert.equal((await post(json,Buffer.from([0xff]))).status,400);
  assert.equal((await post(json,' '.repeat(513))).status,413);
  assert.equal((await post(json,[raw, ' '.repeat(513)])).status,413);
  assert.equal(attempts,0);
});

test('invalid codes are retryable and successful pairing returns private data only to the caller', async t => {
  const calls = [];
  const privateResult = {message:'not for the browser'};
  const {request,send,done} = await fixture(t, async (value,handle) => {
    calls.push({value,handle});
    if (calls.length === 1) throw Error(value);
    return privateResult;
  });
  const invalid = 'd'.repeat(64);
  const failed = await send({...pair,code:invalid});
  assert.equal(failed.status,422);
  assert.deepEqual(JSON.parse(failed.body),{ok:false});
  const ok = await request('POST','/pair',{'Content-Type':'application/json; charset=utf-8'},
    JSON.stringify(pair).padEnd(512,' '));
  assert.equal(ok.status,200);
  assert.deepEqual(JSON.parse(ok.body),{ok:true});
  assert.equal(ok.headers['access-control-allow-origin'],origin);
  assert.equal(await done,privateResult);
  assert.deepEqual(calls,[{value:invalid,handle:pair.handle},{value:code,handle:pair.handle}]);
  await assert.rejects(request('GET','/ready'),{code:'ECONNREFUSED'});
});

test('only one simultaneous redemption can run', async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let attempts = 0;
  const {done,send} = await fixture(t, async () => {
    attempts++;
    started.resolve();
    return release.promise;
  });
  const first = send(pair);
  await started.promise;
  assert.equal((await send(pair)).status,409);
  release.resolve('accepted');
  assert.equal((await first).status,200);
  assert.equal(await done,'accepted');
  assert.equal(attempts,1);
});

test('cancellation closes pending requests and a late result cannot reopen the bridge', async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const {controller,done,send,request} = await fixture(t, () => {
    started.resolve();
    return release.promise;
  });
  const disconnected = assert.rejects(send(pair),{code:'ECONNRESET'});
  await started.promise;
  controller.abort();
  await assert.rejects(done,{name:'AbortError'});
  await disconnected;
  release.resolve('ignored');
  await assert.rejects(request('GET','/ready'),{code:'ECONNREFUSED'});
});

test('abort, timeout, occupied port and invalid startup options close cleanly', async t => {
  const f = await fixture(t, assert.fail);
  await assert.rejects(waitForPanel('claude',challenge,assert.fail,{port:f.port}),{code:'EADDRINUSE'});
  f.controller.abort();
  await assert.rejects(f.done,{name:'AbortError'});
  await assert.rejects(f.request('GET','/ready'),{code:'ECONNREFUSED'});
  await assert.rejects(waitForPanel('claude',challenge,assert.fail,{port:0,signal:f.controller.signal}),
    {name:'AbortError'});
  const timed = await fixture(t, assert.fail,{timeoutMs:80});
  await assert.rejects(timed.done,{code:'ETIMEDOUT'});
  await assert.rejects(timed.request('GET','/ready'),{code:'ECONNREFUSED'});
  await assert.rejects(waitForPanel('other',challenge,assert.fail),/Geçersiz/);
  await assert.rejects(waitForPanel('codex',challenge.slice(1),assert.fail),/Geçersiz/);
  await assert.rejects(waitForPanel('codex',challenge,assert.fail,{port:-1}),/Geçersiz/);
  await assert.rejects(waitForPanel('codex',challenge,assert.fail,{timeoutMs:Infinity}),/Geçersiz/);
});
