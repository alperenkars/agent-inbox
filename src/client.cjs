const { createClient } = require('@supabase/supabase-js');
const lockfile = require('proper-lockfile');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {watchClaude} = require('./claude.cjs');
const ROOT = process.env.AGENT_INBOX_DIR || path.join(os.homedir(), '.agent-inbox');
const configPath = path.join(ROOT, 'pilot.json');
const [command,...args] = process.argv.slice(2);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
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
const {codex}=require('./codex.cjs');
const {invitePage,healthy,startReceiver,settings}=require('./device.cjs');
async function watch(db,me){
  // proper-lockfile tracks held locks by target, independently of lockfilePath.
  const release=await lockfile.lock(ROOT,{lockfilePath:path.join(ROOT,'receiver.lock'),stale:20000});
  let closing=false,running=null,again=false,connection='CONNECTING';
  let stop;
  const stopped=new Promise(resolve=>{stop=resolve;});
  for(const signal of ['SIGINT','SIGTERM'])process.once(signal,stop);
  function heartbeat(){write(path.join(ROOT,'receiver-health.json'),{time:Date.now(),status:connection});if(fs.existsSync(path.join(ROOT,'receiver.stop')))stop();}
  const beat=setInterval(heartbeat,3000);
  const pushed=new Set();
  async function drain(reason){
    if(closing)return;
    if(running){again=true;return running;}
    running=(async()=>{
      do{
        again=false;
        const rows=await data(db.from('gk_events').select('*').eq('recipient',me).is('delivered_at',null)
          .order('created_at').order('id').limit(25));
        for(const row of rows){
          if(closing)break;
          try{
            const receipt=await codex(ROOT,'deliver',row);
            check(receipt.event===row.id && receipt.turn,'Invalid Codex receipt');
            await data(db.rpc('gk_ack',{p_id:row.id}));
            const via=pushed.delete(row.id)?'realtime':reason;
            console.log(JSON.stringify({via,kind:row.kind,...receipt}));
          }catch(e){ console.error(row.id,e.message); }
        }
      }while(again&&!closing);
    })().catch(e=>console.error('Sync:',e.message)).finally(()=>{running=null;});
    return running;
  }
  const sub=db.channel('inbox-'+me)
    .on('postgres_changes',{event:'INSERT',schema:'public',table:'gk_events',filter:'recipient=eq.'+me},payload=>{
      const id=payload.new?.id;
      if(uuid.test(id)){pushed.add(id);console.log('REALTIME_INSERT',id);}
      drain('event-reconcile');
    })
    .subscribe((s)=>{connection=s;heartbeat();console.log('Realtime:',s);if(s==='SUBSCRIBED')drain('reconnect');});
  // Catch missed notifications on reconnect or publication misconfiguration.
  const timer=setInterval(()=>drain('reconcile'),30000);
  await drain('startup');
  await stopped;clearInterval(beat);connection='STOPPED';heartbeat();
  closing=true;clearInterval(timer);if(running)await running;
  await db.removeChannel(sub);await release();
}
async function main(){
  check(['claude-join','claude-listen','claude-ack','identity','setup','join','whoami','invite','invite-link','accept','send','events','watch','start','stop','status','friends','version'].includes(command),
    'Commands: setup <handle> | join <invite-url> <handle> | whoami | invite-link | friends | send <handle> <url> [message-id] | events | start | stop | status | version');
  fs.mkdirSync(ROOT,{recursive:true,mode:0o700});
  if(command==='version'){console.log('agent-inbox 0.6.0');return;}
  if(command==='status'){console.log(healthy(ROOT)?'subscribed':'not subscribed');return;}
  if(command==='stop'){fs.writeFileSync(path.join(ROOT,'receiver.stop'),'stop',{mode:0o600});console.log('Stop requested.');return;}
  const cfg=await settings(command==='claude-join'?'join':command,args,configPath,read,write);
  const db=createClient(cfg.url,cfg.key,{auth:{storage,lock:authLock,persistSession:true,
    autoRefreshToken:['watch','claude-listen'].includes(command),detectSessionInUrl:false}});
  try{
    let session=(await data(db.auth.getSession())).session;
    if(!session && (['identity','setup','join','claude-join'].includes(command)) && !cfg.id) session=(await data(db.auth.signInAnonymously())).session;
    check(session,'No saved session; run setup on this device.');
    const me=session.user.id;
    check(!cfg.id || cfg.id===me,"Local identity changed; restore the original device session.");
    if(command==='identity'){
      write(configPath,{...cfg,id:me});console.log(JSON.stringify({device:me,handle:cfg.handle}));
    }else if(command==='join'||command==='claude-join'){
      const token=new URL(args[0]).hash.slice(1);
      const contact=await data(db.rpc('gk_claim_invite',{p_token:token,p_handle:cfg.handle}));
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
    else if(command==='invite-link'){
      const page=new URL(invitePage);check(page.protocol==='https:' && !page.search && !page.hash && !page.username && !page.password,'Use the deployed HTTPS invitation page.');
      page.hash=await data(db.rpc('gk_make_invite'));
      console.log(page.href);
    }else if(command==='claude-listen') await watchClaude(db,me,ROOT);
    else if(command==='claude-ack'){
      check(uuid.test(args[0]),'Expected a message UUID.');
      await data(db.rpc('gk_ack',{p_id:args[0]}));
      console.log('acknowledged',args[0]);
    }
    else if(command==='start')console.log(await startReceiver(ROOT));
    else if(command==='friends')console.log(JSON.stringify(await data(db.rpc('gk_friends'))));
    else if(command==='watch') await watch(db,me);
    else if(command==='events'){
      const rows=await data(db.from('gk_events').select('id,kind,sender_handle,recipient,contact,link,created_at,delivered_at').order('created_at',{ascending:false}).limit(30));
      console.log(JSON.stringify(rows,null,2));
    }else{
      if(command!=='send')check(uuid.test(args[0]),'Expected a UUID.');
      if(command==='invite') console.log('contact',await data(db.rpc('gk_invite',{p_recipient:args[0]})));
      if(command==='accept') console.log('accepted',await data(db.rpc('gk_accept',{p_contact:args[0]})));
      if(command==='send'){
        const peers=await data(db.rpc('gk_friends'));
        const peer=peers.find(p=>p.contact===args[0]||p.handle===args[0]?.replace(/^@/,''));
        check(peer,'Bu adla kabul edilmiş arkadaşlık bulunamadı.');
        const u=new URL(args[1]);
        check(['https:','http:'].includes(u.protocol)&&!u.username&&!u.password&&u.href.length<=2048,'Invalid HTTP(S) link.');
        const id=args[2]||crypto.randomUUID();check(uuid.test(id),'Invalid message UUID.');
        console.log('message',id); await data(db.rpc('gk_send',{p_contact:peer.contact,p_link:u.href,p_id:id}));
        console.log('stored',id);
      }
    }
  }finally{await db.auth.stopAutoRefresh();await db.removeAllChannels();}
}
main().then(()=>process.exit(0)).catch(e=>{console.error(e.message);process.exit(1);});
