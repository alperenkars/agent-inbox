const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {PassThrough, Writable} = require('node:stream');
const processes = require('node:child_process');

const rootDir = path.join(__dirname,'../src/codex.cjs');
const row = () => ({id:randomUUID(), contact:randomUUID(), sender_handle:'test_peer',
  kind:'text', body:'Yerel gelen kutusu', link:null});

// The transport must hand the writer back before reusing the same process.
// A queued turn belongs to the other host and need not emit notifications.
function fixture(t, release) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'inbox-writer-'));
  const tid=randomUUID();
  fs.writeFileSync(path.join(root,'thread-id'),tid);
  const history=[], actions=[];
  let launches=0, shutdowns=0, writer=false, external=false;
  t.mock.method(processes,'spawn',(binary,args)=>{
    assert.ok(args.includes('thread_unload_delay_secs=0'));
    launches++;
    const child=new EventEmitter();
    child.stdout=new PassThrough();
    const send=obj=>child.stdout.write(JSON.stringify(obj)+'\n');
    child.stdin=new Writable({
      write(chunk, encoding, done) {
        const {method,id,params}=JSON.parse(chunk);
        let result={}, error;
        if(method==='thread/resume') {
          assert.equal(writer,false);
          if(external)error={message:'already has an active writer'};
          else writer=true;
        } else if(method==='thread/turns/list'){
          result={data:history};
        } else if(method==='thread/queue/list'){
          result={data:[]};
        } else if(method==='thread/queue/add'||method==='turn/start'){
          actions.push({method,effort:params.effort,...(params.model ? {model:params.model} : {})});
          const item={id:randomUUID(),status:'inProgress',items:[{type:'userMessage',content:params.input}]};
          history.unshift(item);
          const finish=()=>{
            item.items.push({type:'agentMessage',text:'ALINDI '+params.clientUserMessageId});
            item.status='completed';
            if(!external)send({method:'turn/completed',params:{threadId:tid,turn:{id:item.id,status:'completed'}}});
          };
          if(external)finish();
          else setImmediate(finish);
        } else if(method==='thread/unsubscribe'){
          assert.equal(params.threadId,tid);
          if(!writer)result={status:'notLoaded'};
          else if(release==='unsupported')error={message:'Method not found'};
          else {
            result={status:'unsubscribed'};
            setImmediate(()=>{
              if(release==='ok')writer=false;
              send({method:'thread/closed',params:{threadId:release==='ok'?tid:randomUUID()}});
            });
          }
        }
        if(id)send({id,result,error});
        done();
      },
      final(done) {writer=false;shutdowns++;child.stdout.end();child.emit('close');done();}
    });
    return child;
  });
  delete require.cache[require.resolve(rootDir)];
  const inbox=require(rootDir).createCodexReceiver(root);
  t.after(async()=>{
    await inbox.close();
    fs.rmSync(root,{recursive:true,force:true});
    delete require.cache[require.resolve(rootDir)];
  });
  return {inbox,actions,external:()=>{external=true;},stats:()=>({launches,shutdowns})};
}

test('receiver reuses an unloaded server across replay and desktop writer takeover',async t=>{
  const previous=process.env.AGENT_INBOX_RECEIPT_MODEL;
  process.env.AGENT_INBOX_RECEIPT_MODEL='receipt-test';
  t.after(()=>{ if(previous===undefined) delete process.env.AGENT_INBOX_RECEIPT_MODEL;
               else process.env.AGENT_INBOX_RECEIPT_MODEL=previous; });
  const {inbox,external,actions,stats}=fixture(t,'ok');
  const message=row();
  const first=await inbox.deliver(message);
  assert.deepEqual(await inbox.deliver(message),first);
  external();
  await inbox.deliver(row());
  await inbox.close();
  assert.deepEqual(stats(),{launches:1,shutdowns:1});
  assert.deepEqual(actions,[{method:'turn/start',effort:'low',model:'receipt-test'},{method:'thread/queue/add',effort:undefined}]);
  await assert.rejects(inbox.deliver(row()),/kapalı/);
});

for(const status of ['unsupported','wrong-thread']) {
  test('receiver discards a writer without a confirmed unload: '+status,async t=>{
    const {inbox,stats}=fixture(t,status);
    await Promise.all([inbox.deliver(row()),inbox.deliver(row())]);
    await inbox.close();
    assert.deepEqual(stats(),{launches:2,shutdowns:2});
  });
}
