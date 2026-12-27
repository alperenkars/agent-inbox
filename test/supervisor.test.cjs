'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {EventEmitter}=require('node:events');
const {spawnSync}=require('node:child_process');
const {supervise,running,setLogin}=require('../src/supervisor.cjs');

function fixture(t,agent='codex',ref='') {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'inbox-home-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const root=path.join(home,'.agent-inbox','connect',ref,agent);
  fs.mkdirSync(root,{recursive:true,mode:0o700});
  const write=(file,data)=>fs.writeFileSync(path.join(root,file),data,{mode:0o600});
  write('profile.json','{"handle":"test-profile"}');
  write('runner.cjs','// agent-inbox-bundle fixture');
  const network={ref,publishableKey:'not-in-arguments'};
  const launches=[],signals=[];
  let clock=0,step,child;
  const runtime={
    now:()=>clock,
    async wait(ms) {
      clock+=ms;
      if(clock>600000) throw Error('Unbounded loop');
      await step(clock,child);
    },
    start(executable,argv,options) {
      assert.equal(executable,process.execPath);
      assert.equal(options.cwd,root);
      assert.equal(options.shell,undefined);
      assert.equal(options.detached,undefined);
      launches.push({argv,at:clock});
      child=new EventEmitter();
      child.kill=signal=>{signals.push(signal); child.emit('exit',null,signal);};
      return child;
    }
  };
  return {home,root,agent,network,launches,signals,write,
    run(fn,mode='worker') {step=fn;return supervise(root,agent,network,mode,runtime);},
    stop() {write('stop','stop');},
    login(enabled,extra={}) {return setLogin(root,agent,network,enabled,
      {platform:'darwin',home,node:path.join(home,'Node & <bin>','node'),...extra});}
  };
}

test('one supervisor survives worker crashes with backoff and respects a persisted stop',async t=>{
  const f=fixture(t);
  const previous=process.listenerCount('SIGTERM');
  await f.run(async(time,child)=>{
    if(time===1000) {
      assert.ok(await running(f.root));
      const second=fixtureRuntime();
      await supervise(f.root,f.agent,f.network,'worker',second);
      child.emit('exit',1);
    }
    if(time===4000) child.emit('error',Error('spawn failed'));
    if(time===9000) f.stop();
  });
  assert.deepEqual(f.launches.map(r=>r.at),[0,3000,8000]);
  assert.deepEqual(f.signals,['SIGTERM']);
  assert.equal(await running(f.root),false);
  assert.equal(process.listenerCount('SIGTERM'),previous);
  await supervise(f.root,f.agent,f.network,'worker',fixtureRuntime());
});

function fixtureRuntime() {
  return {start(){assert.fail('Unexpected child');},wait(){assert.fail('Unexpected retry');}};
}

test('supervisor leaves an active listener alone and respects stop during backoff',async t=>{
  const f=fixture(t,'claude','a'.repeat(20));
  const lock=path.join(f.root,'listener.lock');
  fs.mkdirSync(lock);
  await f.run((time,child)=>{
    if(time===2000) {
      assert.equal(f.launches.length,0);
      fs.rmdirSync(lock);
    }
    if(time===3000) child.emit('exit',1);
    if(time===4000) f.stop();
  },'inbox');
  assert.deepEqual(f.launches,[{at:2000,argv:[path.join(f.root,'runner.cjs'),'--network',f.network.ref,'inbox','claude']}]);
  assert.deepEqual(f.signals,[]);
});

test('watchdog replaces a hung receiver, gives it time to close and stops on unpair',async t=>{
  const f=fixture(t);
  await f.run((time,child)=>{
    if(f.launches.length===1) child.kill=signal=>{
      f.signals.push([signal,time]);
      if (signal==='SIGKILL') child.emit('exit',null,signal);
    };
    if(f.launches.length===2) fs.rmSync(path.join(f.root,'profile.json'),{force:true});
  });
  assert.deepEqual(f.signals,[['SIGTERM',120000],['SIGKILL',130000],'SIGTERM']);
  assert.equal(f.launches.length,2);
  await supervise(f.root,f.agent,f.network,'worker',fixtureRuntime());
});

test('healthy heartbeats keep a receiver alive and reset retries after a transient failure',async t=>{
  const f=fixture(t);
  await f.run((time,child)=>{
    f.write('state.json',JSON.stringify({state:'SUBSCRIBED',time}));
    if(time===1000||time===180000) child.emit('exit',1);
    if(time===183000) f.stop();
  });
  assert.deepEqual(f.launches.map(r=>r.at),[0,3000,182000]);
  assert.deepEqual(f.signals,['SIGTERM']);
});

test('missing pairing, invalid role and unsafe network never spawn a child',async t=>{
  const f=fixture(t);
  await assert.rejects(supervise(f.root,f.agent,{ref:'../other'},'worker',fixtureRuntime()));
  await assert.rejects(supervise(f.root,f.agent,f.network,'monitor',fixtureRuntime()));
  fs.unlinkSync(path.join(f.root,'profile.json'));
  await supervise(f.root,f.agent,f.network,'inbox',fixtureRuntime());
});

test('only opt-in creates a scoped login item, with no shell, credentials or Claude model',{skip:process.platform==='win32'},t=>{
  for(const agent of ['codex','claude']){
    const f=fixture(t,agent,agent==='codex'?'':'a'.repeat(20));
    const file=f.login(false);
    assert.ok(!fs.existsSync(file));
    assert.throws(()=>f.login(true,{platform:'linux'}),/macOS/);
    assert.ok(!fs.existsSync(file));
    assert.equal(f.login(true),file);
    const plist=fs.readFileSync(file,'utf8');
    if(process.platform!=='win32') assert.equal(fs.statSync(file).mode&0o777,0o600);
    assert.ok(plist.includes('Node &amp; &lt;bin&gt;'));
    assert.match(plist,/<key>RunAtLoad<\/key><true\/>/);
    assert.doesNotMatch(plist,/KeepAlive|not-in-arguments|test-profile|--pair|\/bin\/sh/);
    if(agent==='claude') {
      assert.ok(plist.includes('<string>'+f.network.ref+'</string>'));
      assert.match(plist,/<string>supervise-inbox<\/string>\s*<string>claude<\/string>/);
    } else {
      assert.doesNotMatch(plist,/--network/);
      assert.match(plist,/<string>supervise<\/string>\s*<string>codex<\/string>/);
    }
    if(process.platform==='darwin') {
      const result=spawnSync('/usr/bin/plutil',['-lint',file],{encoding:'utf8'});
      assert.equal(result.status,0,result.stdout);
    }
    f.stop();
    assert.equal(f.login(true),file);
    assert.ok(fs.existsSync(path.join(f.root,'stop')));
    f.login(false);
    assert.ok(!fs.existsSync(file));
  }
});

test('login item fails closed on filename conflicts and missing pairing',{skip:process.platform==='win32'},t=>{
  const f=fixture(t);
  const file=f.login(true);
  fs.writeFileSync(file,'foreign plist');
  for(const option of [true,false]) assert.throws(()=>f.login(option),/farklı/);
  assert.equal(fs.readFileSync(file,'utf8'),'foreign plist');
  fs.unlinkSync(file);
  fs.unlinkSync(path.join(f.root,'profile.json'));
  assert.throws(()=>f.login(true),/eşleştir/);
  assert.ok(!fs.existsSync(file));
});
