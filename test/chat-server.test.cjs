const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const http = require('node:http');
const {startChatServer,issuePair} = require('../src/chat-server.cjs');

async function fixture(t,both = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'chat-gateway-'));
  const stores = {};
  const calls = [];
  fs.writeFileSync(path.join(root,'index.html'),'<title>Inbox</title>');
  for (const name of ['chat.css','chat.js']) fs.writeFileSync(path.join(root,name),name);
  let server;
  t.after(async () => {
    await server?.close();
    fs.rmSync(root,{recursive:true,force:true});
  });
  server = await startChatServer({root,assets:root,port:0,both,openStore: async (dir,{onChange}) => {
    const handle = dir === root ? 'codex':'claude';
    const store = {
      onChange,
      async snapshot() { return {me:{handle,key:'secret'},connected:true,enabled:true,sharing:false,peers:[],privateKey:'secret'}; },
      async online(enabled) { calls.push([handle,'online',enabled]); return {enabled,sharing:enabled,key:'secret'}; },
      async history(...args) { calls.push([handle,'history',...args]); return {messages:[],more:false}; },
      async send(contact,id,text) { calls.push([handle,'send',contact,id,text]); return {id}; },
      async rename(...args) { calls.push([handle,'rename',...args]); return {updated:1}; },
      async close() { store.closed = true; }
    };
    stores[handle] = store;
    return store;
  }});
  const {url} = server;
  const read = file => fs.readFileSync(path.join(root,file),'utf8');
  const key = read('chat.key');
  const code = read('chat.pair');
  const headers = {Origin:url,'X-Inbox':'1','Content-Type':'application/json',Authorization:'Bearer '+key};
  const post = (route,body,extra = {}) => fetch(url+'/api/'+route,{
    method:'POST',headers:{...headers,...extra},body:JSON.stringify(body)
  });
  const pair = input => post('pair',{code:input},{Authorization:''});
  return {url,root,code,read,key,calls,stores,post,pair};
}

test('private key and one-use expiring pairing code, with rate limiting',async t => {
  const {root,key,code,pair,read} = await fixture(t);
  assert.match(key,/^[0-9a-f]{64}$/);
  assert.match(code,/^[0-9A-F]{12}$/);
  for (const name of ['chat.key','chat.pair']) {
    assert.equal(fs.statSync(path.join(root,name)).mode & 0o777,0o600);
  }
  assert.equal((await pair('other')).status,401);
  assert.deepEqual(await (await pair(code)).json(),{token:key});
  assert.equal((await pair(code)).status,401);
  assert.ok(!fs.existsSync(path.join(root,'chat.pair')));
  issuePair(root);
  fs.utimesSync(path.join(root,'chat.pair'),new Date(0),new Date(0));
  assert.equal((await pair(read('chat.pair'))).status,401);
  issuePair(root);
  assert.deepEqual(await (await pair(read('chat.pair').toLowerCase())).json(),{token:key});
  for (let i=0;i<6;i++) assert.equal((await pair('no')).status,401);
  assert.equal((await pair('no')).status,429);
});

test('only fixed local assets and same-origin requests, launcher verifies the serving process',async t => {
  const {url,key,post} = await fixture(t);
  const challenge = crypto.randomBytes(32).toString('hex');
  const proof = crypto.createHmac('sha256',key).update('agent-inbox:v1:'+challenge).digest('hex');
  const page = await fetch(url+'/?profile=codex&to=me',{headers:{'X-Inbox-Challenge':challenge}});
  assert.equal(page.headers.get('x-inbox-proof'),proof);
  assert.match(page.headers.get('content-security-policy'),/frame-ancestors 'none'/);
  assert.equal(page.headers.get('cache-control'),'no-store');
  assert.equal(await page.text(),'<title>Inbox</title>');
  assert.deepEqual(await (await post('proof',{challenge},{Authorization:''})).json(),{proof});
  assert.equal((await post('proof',{challenge:'invalid'})).status,400);
  for (const name of ['chat.css','chat.js']) assert.equal(await (await fetch(url+'/'+name)).text(),name);
  for (const name of ['chat.key','chat.pair','%2e%2e%2fchat.key','api/snapshot','src/client.cjs']) {
    assert.equal((await fetch(url+'/'+name)).status,404);
  }
  const badHost = await new Promise((resolve,reject) => {
    http.get(url,{headers:{Host:'localhost'}},res => {res.resume();resolve(res.statusCode);}).on('error',reject);
  });
  assert.equal(badHost,403);
  for (const override of [{Origin:'null'},{Origin:'https://test.invalid'},{'X-Inbox':''},{'Content-Type':'text/plain'}]) {
    const denied = await post('snapshot',{profile:'codex'},override);
    assert.equal(denied.status,403);
    assert.equal(denied.headers.get('access-control-allow-origin'),null);
  }
  for (const endpoint of ['snapshot','events','history','send','rename','online']) {
    assert.equal((await post(endpoint,{profile:'codex'},{Authorization:'Bearer unknown'})).status,401);
  }
});

test('routes only validated operations to the chosen profile and never serializes credentials', async t => {
  const {calls,post,stores} = await fixture(t);
  const profile = 'codex', contact = crypto.randomUUID(), id = crypto.randomUUID();
  const before = '2026-12-06T11:23:02.123456+00:00';
  const text = 'Sıradaki adım?\n🚀';
  assert.deepEqual(await (await post('snapshot',{profile})).json(),{
    me:{handle:'codex'},connected:true,enabled:true,sharing:false,peers:[],profiles:['codex','claude']
  });
  assert.equal((await post('snapshot',{profile:'__proto__'})).status,404);
  assert.equal((await post('send',{profile,contact,id,text:'a'.repeat(33000)})).status,413);
  for (const payload of [{profile,contact,id,text:' '},{profile,contact,text},{profile,contact:'who?',id,text}]) {
    assert.equal((await post('send',payload)).status,400);
  }
  assert.equal((await post('history',{profile,contact,beforeId:id})).status,400);
  assert.deepEqual(await (await post('send',{profile,contact,id,text})).json(),{id});
  await post('history',{profile:'claude',contact,before,beforeId:id});
  await post('rename',{profile,contact,name:'Alperen'});
  assert.deepEqual(calls,[
    ['codex','send',contact,id,text],['claude','history',contact,before,id],['codex','rename',contact,'Alperen']
  ]);
  stores.codex.send = async () => { throw Error('private session error'); };
  const failed = await post('send',{profile,contact,id,text});
  assert.equal(failed.status,502);
  assert.doesNotMatch(await failed.text(),/private session error/);
});

test('online requires an explicit boolean and only changes the chosen profile', async t => {
  const {post,calls} = await fixture(t);
  for (const enabled of [null,undefined,0,1,'true','false',{},[]]) {
    assert.equal((await post('online',{profile:'claude',enabled})).status,400);
  }
  assert.equal((await post('online',{profile:'other',enabled:true})).status,404);
  assert.deepEqual(await (await post('online',{profile:'claude',enabled:false})).json(),{enabled:false,sharing:false});
  assert.deepEqual(await (await post('online',{profile:'codex',enabled:true})).json(),{enabled:true,sharing:true});
  assert.deepEqual(calls,[['claude','online',false],['codex','online',true]]);
});

test('NDJSON messages and reconnect events stay scoped to the selected profile',{timeout:5000},async t => {
  const {post,stores} = await fixture(t);
  const result = await post('events',{profile:'claude'});
  const reader = result.body.getReader();
  assert.equal(result.status,200);
  assert.equal(Buffer.from((await reader.read()).value).toString(),'\n');
  stores.codex.onChange({type:'message',message:{text:'not for this profile'}});
  stores.claude.onChange({type:'sync'});
  const message = {text:'çok\nsatırlı',id:crypto.randomUUID()};
  stores.claude.onChange({type:'message',message});
  let data = '';
  while (data.split('\n').length < 3) data += Buffer.from((await reader.read()).value).toString();
  assert.deepEqual(data.trim().split('\n').map(JSON.parse),[{type:'sync'},{type:'message',message}]);
  await reader.cancel();
});

test('Claude is unavailable by default',async t => {
  const {post} = await fixture(t,false);
  assert.equal((await post('events',{profile:'claude'})).status,404);
  assert.deepEqual((await (await post('snapshot',{profile:'codex'})).json()).profiles,['codex']);
});
