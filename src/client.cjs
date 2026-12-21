const {connectInbox} = require('./connection.cjs');
const { createClient } = require('@supabase/supabase-js');
const lockfile = require('proper-lockfile');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {watchClaude} = require('./claude.cjs');
const {paused,pauseGate} = require('./pause.cjs');
const ROOT = process.env.AGENT_INBOX_DIR || path.join(os.homedir(), '.agent-inbox');
const configPath = path.join(ROOT, 'pilot.json');
const [command,...args] = process.argv.slice(2);
const {uuid,insertedEvent} = require('./envelope.cjs');
const {contactCommands, contactCommand, receiverStatus, setVisibility, doctor} = require('./directory.cjs');
function check(ok,msg) { if(!ok) throw Error(msg); }
function read(file) { return JSON.parse(fs.readFileSync(file,'utf8')); }
function write(file,value) {
  const tmp = file+'.'+crypto.randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(value), {mode:0o600,flag:'wx'});
  fs.renameSync(tmp,file);
}
function storageFile(key) {
  return path.join(ROOT,'auth-'+crypto.createHash('sha256').update(key).digest('hex'));
}
const storage = {
  getItem(k){const f=storageFile(k);return fs.existsSync(f)?fs.readFileSync(f,'utf8'):null;},
  setItem(k,v){const f=storageFile(k),t=f+'.'+crypto.randomUUID();fs.writeFileSync(t,v,{mode:0o600});fs.renameSync(t,f);},
  removeItem(k){fs.rmSync(storageFile(k),{force:true});}
};
async function authLock(name,timeout,fn) {
  const release=await lockfile.lock(configPath,{lockfilePath:path.join(ROOT,'auth.lock'),retries:{retries:50,minTimeout:75,maxTimeout:300}});
  try{return await fn();}finally{await release();}
}
async function data(op) {
  const {data,error}=await op;
  if(error) throw Error(error.message);
  return data;
}
const {codex,createCodexReceiver}=require('./codex.cjs');
const {deliverPending}=require('./pending.cjs');
const {invitePage,healthy,startReceiver,settings}=require('./device.cjs');
async function watch(db,me,onConnection){
  // proper-lockfile tracks held locks by target, independently of lockfilePath.
  const release=await lockfile.lock(ROOT,{lockfilePath:path.join(ROOT,'receiver.lock'),stale:20000});
  let closing=false,running=null,again=false,connection='CONNECTING';
  let stop;
  const stopped=new Promise(resolve=>{stop=resolve;});
  for(const signal of ['SIGINT','SIGTERM'])process.once(signal,stop);
  function heartbeat(){write(path.join(ROOT,'receiver-health.json'),{time:Date.now(),status:connection});if(fs.existsSync(path.join(ROOT,'receiver.stop')))stop();}
  const beat=setInterval(heartbeat,3000);
  const pushed=new Set();
  const receiver=createCodexReceiver(ROOT), acknowledged=new Set();
  const gate=pauseGate(ROOT,()=>drain('resume'));
  const blocked=()=>closing||gate.blocked();
  async function publishReceipt(row,reason){
    const started=Date.now();
    const receipt=await receiver.deliver(row);
    check(receipt.event===row.id && receipt.turn,'Invalid Codex receipt');
    const processed=Date.now();
    await data(db.rpc('gk_ack',{p_id:row.id}));
    if(acknowledged.size>=512)acknowledged.delete(acknowledged.values().next().value);
    acknowledged.add(row.id);
    const via=pushed.delete(row.id)?'realtime':reason;
    console.log(JSON.stringify({via,kind:row.kind,...receipt,agentMs:processed-started,ackMs:Date.now()-processed}));
  }
  async function drain(reason,instant){
    if(blocked())return;
    if(running){again=true;return running;}
    running=(async()=>{
      do{
        again=false;
        if(instant) {
          const row=instant;
          instant=null;
          try { await publishReceipt(row,reason); }
          catch(error){ console.error(row.id,error.message); }
        }else await deliverPending(db,me,blocked,row=>publishReceipt(row,reason));
      }while(again&&!blocked());
    })().catch(e=>console.error('Sync:',e.message)).finally(()=>{running=null;});
    return running;
  }
  const sub=connectInbox(db,'inbox-'+me,[
    [{event:'INSERT',filter:'recipient=eq.'+me},payload=>{
      if(blocked())return;
      const id=payload.new?.id;
      if(acknowledged.has(id))return;
      if(uuid.test(id)){
        if(pushed.size>=1000)pushed.delete(pushed.values().next().value);
        pushed.add(id);
        console.log('REALTIME_INSERT',id);
      }
      drain('event-reconcile',insertedEvent(payload,me));
    }]
  ],s=>{connection=s;onConnection(s);heartbeat();console.log('Realtime:',s);if(s==='SUBSCRIBED')drain('reconnect');});
  let timer;
  try {
    await sub.ready;
    // Catch missed notifications on reconnect or publication misconfiguration.
    timer=setInterval(()=>drain('reconcile'),30000);
    await drain('startup');
    await stopped;
  } finally {
    clearInterval(beat);connection='STOPPED';heartbeat();
    closing=true;gate.close();clearInterval(timer);
    try {await sub.close();if(running)await running;await receiver.close();}
    finally {await release();}
  }
}
async function main(){
  check(contactCommands.has(command) || ['doctor','visibility','receipt','claude-join','claude-listen','claude-ack','identity','setup','join','whoami','device-code','unlink-devices','invite','invite-link','accept','events','watch','start','stop','status','friends','version'].includes(command),
    'Commands: setup <handle> | join <invite-url> <handle> | whoami | device-code | unlink-devices | invite-link | contacts [search] | contact-save @handle <name> | contact-import | contact-export | contact-clear @handle | resolve <name> | visibility on|off | friends | send <name> <url> [id] | send-text <name> [id] | receipt <id> | events | start | stop | status | doctor | version');
  fs.mkdirSync(ROOT,{recursive:true,mode:0o700});
  if(command==='version'){console.log('agent-inbox '+require('../package.json').version);return;}
  if(['send','send-text'].includes(command))check(!paused(ROOT),'Gelen kutusu çevrimdışı.');
  if(command==='status'&&paused(ROOT)){console.log('paused');return;}
  if(command==='status'){console.log(healthy(ROOT)?'subscribed':'not subscribed');return;}
  if(command==='stop'){fs.writeFileSync(path.join(ROOT,'receiver.stop'),'stop',{mode:0o600});console.log('Stop requested.');return;}
  if(command==='watch' && fs.existsSync(path.join(ROOT,'receiver.stop')))return;
  const cfg=await settings(command==='claude-join'?'join':command,args,configPath,read,write);
  const db=createClient(cfg.url,cfg.key,{auth:{storage,lock:authLock,persistSession:true,
    autoRefreshToken:['watch','claude-listen'].includes(command),detectSessionInUrl:false}});
  try{
    let session=(await data(db.auth.getSession())).session;
    const enrollment=require('./enrollment.cjs');
    const joining=command==='join'||command==='claude-join';
    const token=joining?new URL(args[0]).hash.slice(1):undefined;
    if(!session && (joining||command==='identity'||command==='setup') && !cfg.id) {
      const intent=joining?{kind:'invite',code:token}:undefined;
      session=(await data(enrollment.signIn(db,'',undefined,intent))).session;
    }
    check(session,'No saved session; run setup on this device.');
    const me=session.user.id;
    check(!cfg.id || cfg.id===me,"Local identity changed; restore the original device session.");
    if(command==='identity'){
      write(configPath,{...cfg,id:me});console.log(JSON.stringify({device:me,handle:cfg.handle}));
    }else if(joining){
      const result=await db.rpc('gk_claim_invite',{p_token:token,p_handle:cfg.handle});
      if(await enrollment.resetIntent(db,result.error,me)) throw Error('Bağlantı değişti. Yeniden dene.');
      const contact=await data(result);
      write(configPath,{...cfg,id:me});
      if(command==='claude-join'){
        write(path.join(ROOT,'claude-enrolled.json'),{id:me});
        console.log(JSON.stringify({accepted:true,contact}));
      }
      else console.log(JSON.stringify({accepted:true,contact,thread:await codex(ROOT,'init'),receiver:await startReceiver(ROOT)}));
    }else if(command==='setup'){
      const owner=await data(db.from('gk_profiles').select('handle').eq('id',me).maybeSingle());
      check(owner?.handle===cfg.handle,'Proje yöneticisi önce bu cihazın başlangıç profilini tanımlamalı.');
      write(configPath,{...cfg,id:me});
      console.log(JSON.stringify({handle:cfg.handle,friendCode:me,thread:await codex(ROOT,'init'),receiver:await startReceiver(ROOT)}));
    }else if(command==='whoami')console.log(JSON.stringify({handle:cfg.handle,friendCode:me}));
    else if(command==='device-code'){
      check(args.length===0,'Expected device-code without arguments.');
      const code=await data(db.rpc('gk_new_device_code'));
      check(/^[a-f0-9]{64}$/.test(code),'Invalid code');
      console.log(code);
    }else if(command==='unlink-devices'){
      check(args.length===0,'Expected unlink-devices without arguments.');
      console.log(JSON.stringify({revoked:await data(db.rpc('gk_unlink_devices'))}));
    }else if(command==='invite-link'){
      const page=new URL(invitePage);check(page.protocol==='https:' && !page.search && !page.hash && !page.username && !page.password,'Use the deployed HTTPS invitation page.');
      page.hash=await data(db.rpc('gk_make_invite'));
      console.log(page.href);
    }else if(command==='claude-listen' || command==='watch'){
      const presence = receiverStatus(db, ROOT, me);
      try {
        if(command==='watch') await watch(db,me,presence.changed);
        else await watchClaude(db,me,ROOT,presence.changed);
      } finally { presence.close(); }
    }else if(contactCommands.has(command)){
      const result = await contactCommand(db,ROOT,me,command,args);
      if(result !== undefined) console.log(JSON.stringify(result));
    }else if(command==='doctor'){
      console.log(JSON.stringify(await doctor(db,me)));
    }else if(command==='visibility'){
      console.log(JSON.stringify(await setVisibility(db,ROOT,me,args[0])));
    }else if(command==='receipt'){
      check(uuid.test(args[0]),'Geçersiz ileti kimliği.');
      const result = await data(db.from('gk_events').select('id,kind,created_at,delivered_at')
        .eq('sender',me).eq('id',args[0]).single());
      console.log(JSON.stringify({...result,status:result.delivered_at?'acknowledged':'stored'}));
    }
    else if(command==='claude-ack'){
      check(uuid.test(args[0]),'Expected a message UUID.');
      await data(db.rpc('gk_ack',{p_id:args[0]}));
      console.log('acknowledged',args[0]);
    }
    else if(command==='start')console.log(await startReceiver(ROOT));
    else if(command==='friends')console.log(JSON.stringify(await data(db.rpc('gk_friends'))));
    else if(command==='events'){
      const rows=await data(db.from('gk_events').select('*').order('created_at',{ascending:false}).limit(30));
      console.log(JSON.stringify(rows.map(({id,kind,sender_handle,recipient,contact,link,body,created_at,delivered_at}) =>
        ({id,kind,sender_handle,recipient,contact,link,body,created_at,delivered_at})),null,2));
    }else{
      check(uuid.test(args[0]),'Expected a UUID.');
      if(command==='invite') console.log('contact',await data(db.rpc('gk_invite',{p_recipient:args[0]})));
      if(command==='accept') console.log('accepted',await data(db.rpc('gk_accept',{p_contact:args[0]})));
    }
  }finally{await db.auth.stopAutoRefresh();await db.removeAllChannels();}
}
main().then(()=>process.exit(0)).catch(e=>{console.error(e.message);process.exit(1);});
