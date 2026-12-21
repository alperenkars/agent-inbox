'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {settings}=require('../src/device.cjs');
const {publicUrl}=require('../scripts/build-connector.cjs');
const root=path.resolve(__dirname,'..','dist');
const hosted=path.join(root,'hosted/index.html');
const start=path.join(root,'start/index.html');
const pkg=path.join(root,'connector/package/package.json');

test('starter publishes a reachable agent dialog and keeps the local bridge out of the signed-out MCP shell',
  {skip:![hosted,start,pkg].every(f=>fs.existsSync(f))},()=>{
  const html=fs.readFileSync(start,'utf8');
  const other=fs.readFileSync(hosted,'utf8');
  assert(html.indexOf('<dialog id="sharing"')>0);
  assert(html.indexOf('<dialog id="sharing"')<html.indexOf('<section id="gate"'));
  assert(html.includes(publicUrl));
  assert(html.match(/connect-src [^"]+ http:\/\/127\.0\.0\.1:43189;/));
  assert(!other.includes('127.0.0.1:43189'));
  const spec=JSON.parse(fs.readFileSync(pkg,'utf8'));
  assert.equal(spec.scripts,undefined);
  assert.equal(spec.dependencies,undefined);
  assert.equal(spec.bin['agent-inbox'],'runner.cjs');
  const code=fs.readFileSync(path.join(path.dirname(pkg),'runner.cjs'),'utf8');
  assert(!/sb_secret_[A-Za-z0-9_-]{8,}|\/Users\/|-----BEGIN [A-Z ]*PRIVATE KEY/.test(html+code));
});

test('clients accept direct invitations and classic invitations only on pinned paths',async t=>{
  const base='https://alperenkars.github.io/agent-inbox/';
  const token='0'.repeat(64);
  let fetches=0;
  t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(String(url),base+'config.json');
    fetches++;
    return Response.json({url:'https://fixture.supabase.co',publishableKey:'sb_publishable_fixture'});
  });
  const attempt=url=>settings('join',[url,'test_user'],'unused-path-for-test',()=>({}),()=>{});
  for(const slug of ['inbox/','start/',''])assert.equal((await attempt(base+slug+'#'+token)).handle,'test_user');
  for(const url of [base+'start/?via=x#'+token,base+'other/#'+token,base+'#'+token+'a','https://example.org/#'+token]){
    await assert.rejects(attempt(url),/Geçersiz davet/);
  }
  assert.equal(fetches,3);
});
