const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createHash} = require('node:crypto');
const {options, receiverBlocked, verifyClient, startService} = require('../src/menu-service.cjs');

function profile(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'menu-tests-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('service requires an absolute receiver path and fails closed for modified executables', t=>{
  const dir=profile(t);
  const receiver=path.join(dir,'fixture');
  fs.writeFileSync(receiver,'fixture',{mode:0o700});
  const sha256=createHash('sha256').update('fixture').digest('hex');
  assert.deepEqual(options(['--both','--receiver',receiver,'--receiver-sha256',sha256]),
    {both:true,receiver,sha256});
  assert.throws(()=>options(['--receiver','./fixture']));
  assert.throws(()=>options(['--receiver-sha256',sha256]));
  assert.throws(()=>options(['--receiver',receiver,'--receiver-sha256','???']));
  verifyClient(receiver,sha256);
  fs.writeFileSync(receiver,'changed');
  assert.throws(()=>verifyClient(receiver,sha256),/checksum/);
});

test('one supervised worker owns a profile and respects an explicit stop across restarts', t=>{
  const dir=profile(t);
  const lock=path.join(dir,'receiver.lock');
  // Paused workers are still alive and must be able to resume.
  fs.writeFileSync(path.join(dir,'inbox-paused'),'off');
  assert.equal(receiverBlocked(dir),false);
  fs.mkdirSync(lock);
  assert.equal(receiverBlocked(dir),true);
  const stale = new Date(Date.now()-30000);
  fs.utimesSync(lock,stale,stale);
  assert.equal(receiverBlocked(dir),false);
  assert.ok(fs.existsSync(lock));
  fs.writeFileSync(path.join(dir,'receiver.stop'),'stop');
  assert.equal(receiverBlocked(dir),true);
});

test('service closes the local gateway only once',async t=>{
  const dir=profile(t);
  const old=process.env.AGENT_INBOX_DIR;
  process.env.AGENT_INBOX_DIR=dir;
  t.after(()=>{if(old==null) delete process.env.AGENT_INBOX_DIR;else process.env.AGENT_INBOX_DIR=old;});
  let count=0;
  const close=await startService({both:true},async({root,both,assets})=>{
    assert.equal(root,dir);
    assert.ok(both);
    assert.ok(fs.statSync(path.join(assets,'index.html')).isFile());
    return {close(){count++;}};
  });
  await Promise.all([close(),close()]);
  assert.equal(count,1);
});
