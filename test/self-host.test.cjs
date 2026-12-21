'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const shared = require('../docs/config.json');
const {configureNetwork,installSQL} = require('../src/self-host.cjs');
const {parseNetwork} = require('../src/network.cjs');
const {panelNetwork} = require('../hosted/network.js');
const {setupURL} = require('../src/setup.cjs');

const ref = 'abcdefghijklmnopqrst';
const url = 'https://' + ref + '.supabase.co';
const key = 'sb_publishable_' + 'Z'.repeat(32);
const id = ref + '.' + key;
const network = parseNetwork(id, shared.url);
const configName = path.join('/fixture','.agent-inbox','connect',ref,'network.txt');

function fixture({values = [url+'/',key,'','',''], auth = true, schema = true} = {}) {
  const files = new Map(), logs = [], opened = [], requests = [], copied = [];
  const options = {
    home:'/fixture', mkdir() {},
    read: name => files.get(name) ?? null,
    write: (name,contents) => files.set(name,contents),
    copy: sql => { copied.push(sql); return true; },
    log: message => logs.push(message),
    open: (address,noOpen) => opened.push([address,noOpen]),
    questions: {
      ask: async (prompt,masked) => {
        if (prompt.includes('Publishable')) assert.equal(masked,true);
        assert(values.length, 'Unexpected wizard prompt');
        return values.shift();
      }, close() {}
    },
    request: async (address,opts) => {
      requests.push(address);
      assert.equal(opts.headers.apikey,key);
      assert.equal(opts.redirect,'error');
      if (address === url + '/auth/v1/settings') {
        return Response.json({external:{anonymous_users:auth}, disable_signup:!auth});
      }
      assert.equal(address,url+'/rest/v1/rpc/gk_network_version');
      const result = schema ? Response.json(1) : Response.json({code:'PGRST202'},{status:404});
      if (schema) auth = true;
      schema = true;
      return result;
    }
  };
  return {files,logs,opened,requests,copied,options,run: argv => configureNetwork(argv,options)};
}

test('fresh network verifies Auth and SQL before saving, then resumes without Supabase or shared profile access', async () => {
  const f = fixture({schema:false,auth:false});
  const out = await f.run(['self-host','codex','--no-open']);
  assert.deepEqual(out,{network,argv:['codex','--no-open']});
  assert.equal(f.requests.length,6);
  assert.deepEqual(f.opened,['sql/new','auth/providers'].map(p => ['https://supabase.com/dashboard/project/'+ref+'/'+p,true]));
  assert.deepEqual(f.copied,[installSQL()]);
  assert.equal(f.files.get(configName),id);
  assert.equal(f.files.get(path.join(path.dirname(configName),'install.sql')),installSQL()+'\n');
  assert(!f.logs.join('').includes(key));
  for (const cmd of [['status','codex'],['worker','claude'],['ack','example'],['desktop']]) {
    assert.deepEqual(await f.run(['--network',ref,...cmd]),{network,argv:cmd});
  }
  assert.equal(f.requests.length,6);
  assert.equal((await f.run(['status','codex'])).network.url,shared.url);
  assert.equal(f.files.size,2);
});

test('an invite recipient uses the same project without running migrations, a second project remains isolated',async () => {
  const f=fixture();
  const command=['monitor','--pair','ab'.repeat(16)];
  assert.deepEqual(await f.run(['--network',id,...command]),{network,argv:command});
  assert.deepEqual([...f.files],[[configName,id]]);
  assert.equal(f.requests.length,2);
  assert.equal(f.copied.length+f.opened.length,0);
  await assert.rejects(f.run(['--network','b'.repeat(20),'status','codex']),/bulunamadı/);
  await assert.rejects(f.run(['--network',id+'z',...command]),/farklı/);
  f.files.set(configName,'b'.repeat(20)+'.'+key);
  await assert.rejects(f.run(['--network',ref,...command]),/farklı/);
  assert.equal(f.requests.length,2);
});

test('wizard rejects private keys and foreign hosts without logging, writing or forwarding them',async () => {
  for(const pair of [[url,'sb_secret_'+'z'.repeat(30)],[url,'eyJ.fake.jwt'],[url,''],
    [url+'/redirect',key],[url+'.example.org',key],['http://localhost',key],[shared.url,shared.publishableKey]]) {
    const f=fixture({values:pair.slice()});
    await assert.rejects(f.run(['self-host']),e=>e.public && !e.message.includes(pair[0]));
    assert.equal(f.requests.length+f.copied.length+f.files.size,0);
    if(pair[1]) assert(!f.logs.join('').includes(pair[1]));
  }
  for(const bad of [undefined,'../../evil',id+';echo',id+'\n',ref+'.sb_secret_example',ref+'.'+key+'&x']) {
    const f=fixture();
    await assert.rejects(f.run(['--network',bad]),/geçersiz/);
    assert.equal(f.requests.length+f.files.size,0);
  }
});

test('a failed remote verification never stores a network or exposes returned errors',async () => {
  for (const request of [
    async()=>{throw Error('private')},
    async()=>Response.json({message:'private'},{status:401}),
    async()=>Response.json({message:'private'},{status:500}),
    async()=>Response.json({message:'private'},{status:404}),
    async()=>Response.json({external:{anonymous_users:false}})
  ]) {
    const f=fixture();
    f.options.request=request;
    await assert.rejects(f.run(['--network',id,'desktop']),e=>e.public && !e.message.includes('private'));
    assert.equal(f.files.size,0);
  }
});

test('the private page accepts only an explicit project and the shared page rejects override attempts',()=>{
  const code='ba'.repeat(32);
  const invite=new URL(network.base+'#'+code);
  assert.deepEqual(panelNetwork(invite,shared,true),network);
  assert.equal(panelNetwork({search:''},shared,false).ref,'');
  assert.throws(()=>panelNetwork(invite,shared,false));
  for(const search of ['', '?network='+id+'&network='+id, '?network=bad',
    '?network='+new URL(shared.url).hostname.split('.')[0]+'.'+shared.publishableKey]) {
    assert.throws(()=>panelNetwork({search},shared,true));
  }
  for(const slot of ['codex','claude']) {
    const nonce='ab'.repeat(16);
    const target=new URL(setupURL(slot,nonce,network));
    assert.equal(target.hash,'#setup='+nonce);
    assert.equal(target.searchParams.get('profile'),slot);
    assert.deepEqual(panelNetwork(target,shared,true),network);
  }
});

test('standalone install contains all migrations exactly once in a single transaction',()=>{
  const source=installSQL();
  const names=fs.readdirSync(path.resolve(__dirname,'../backend')).filter(n=>/^\d{3}_.+\.sql$/.test(n)).sort();
  assert.deepEqual([...source.matchAll(/^-- (\d{3}_.+\.sql)$/gm)].map(m=>m[1]),names);
  assert.equal(source.match(/^begin;$/gim).length,1);
  assert.equal(source.match(/^commit;$/gim).length,1);
  assert(source.endsWith('commit;'));
  assert(source.includes('gk_network_version()'));
  assert(source.indexOf('from auth.users')<source.indexOf('create table public.gk_profiles'));
  assert(!source.includes(shared.url) && !source.includes(shared.publishableKey));
});

test('wizard keeps Auth closed if schema verification fails',async()=>{
  const f=fixture({schema:false,auth:false});
  f.options.request=async (address)=>address.endsWith('/settings')
    ? Response.json({external:{anonymous_users:false}}) : Response.json({code:'PGRST202'},{status:404});
  await assert.rejects(f.run(['self-host','--no-open']),/SQL kurulumu/);
  assert.deepEqual(f.opened,[['https://supabase.com/dashboard/project/'+ref+'/sql/new',true]]);
  assert(!f.files.has(configName));
});
