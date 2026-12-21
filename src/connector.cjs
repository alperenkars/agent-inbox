'use strict';
// Explicit launcher. No package lifecycle scripts, shell commands, plugin changes,
// machine-wide configuration, or access to other Agent Inbox auth directories.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {randomUUID, createHash} = require('node:crypto');
const {spawn} = require('node:child_process');
const {setTimeout:sleep} = require('node:timers/promises');
const {createClient} = require('@supabase/supabase-js');
const lockfile = require('proper-lockfile');
const {configureNetwork,installSQL} = require('./self-host.cjs');
const {linkDevice,verifyDevice} = require('./link-device.cjs');
const {waitForPanel} = require('./pair-bridge.cjs');
const {codex,createCodexReceiver} = require('./codex.cjs');
const {checkClaude,receiveClaude} = require('./claude-print.cjs');
const {watchClaude} = require('./claude.cjs');
const {connectInbox} = require('./connection.cjs');
const {deliverPending} = require('./pending.cjs');
const {uuid} = require('./envelope.cjs');
const {setupURL,selectAgent,show} = require('./setup.cjs');

function fail(text) { throw Object.assign(new Error(text),{public:true}); }
function mkdir(dir) {
  fs.mkdirSync(dir,{mode:0o700,recursive:true});
  const stat=fs.lstatSync(dir);
  if(!stat.isDirectory() || process.getuid && (stat.uid!==process.getuid() || stat.mode&0o077))
    fail('Agent Inbox dizini yalnızca sana ait olmalı.');
}
function write(file,bytes) {
  const tmp=file+'.'+randomUUID();
  fs.writeFileSync(tmp,bytes,{flag:'wx',mode:0o600});
  fs.renameSync(tmp,file);
}
function read(file) {
  try {return fs.readFileSync(file,'utf8');}
  catch(e){if(e.code!=='ENOENT')throw e;return null;}
}
function profileDir(agent,network) {
  if(!['claude','codex'].includes(agent))fail('Ajan olarak codex ya da claude seç.');
  const parent=path.join(os.homedir(),'.agent-inbox');
  const base=path.join(parent,'connect');
  const dir=network.ref ? path.join(base,network.ref) : base;
  const root=path.join(dir,agent);
  for(const target of new Set([parent,base,dir,root]))mkdir(target);
  return root;
}
function client(root,{url,publishableKey}) {
  const pathFor=k=>path.join(root,'auth-'+createHash('sha256').update(k).digest('hex'));
  const storage={
    getItem:k=>read(pathFor(k)),setItem:(k,v)=>write(pathFor(k),v),
    removeItem:k=>fs.rmSync(pathFor(k),{force:true})
  };
  // A simultaneous receipt command must not rotate the monitor's refresh token twice.
  const lock=async(name,timeout,run)=>{
    const release=await lockfile.lock(path.join(root,'session'),{realpath:false,retries:{retries:50,minTimeout:75,maxTimeout:300}});
    try {return await run();} finally {await release();}
  };
  return createClient(url,publishableKey,{auth:{storage,lock,detectSessionInUrl:false,
    persistSession:true,autoRefreshToken:true}});
}
async function inputCode() {
  if(!process.stdin.isTTY) {
    let input='';
    for await(const b of process.stdin) {
      input+=b;
      if(input.length>68)fail('Cihaz kodu geçersiz.');
    }
    return input.trim();
  }
  process.stderr.write('Agent Inbox  ›  +  ›  Kendi cihazımı bağla. Kodu yapıştır ve Enter’a bas.\n');
  const input=process.stdin;
  const raw=input.isRaw;
  input.setRawMode(true);
  try {
    return await new Promise((resolve,reject)=>{
      let value='';
      const onData=buf=>{
        for (const c of buf.toString()) {
          if(c==='\r'||c==='\n')return resolve(value.trim());
          if(c==='\x03'||c==='\x04'||value.length>68)return reject(Error('Cancelled'));
          if(c==='\x7f')value=value.slice(0,-1);
          else value+=c;
        }
      };
      input.on('data',onData);
      input.once('pause',()=>input.off('data',onData));
      input.resume();
    });
  } finally {input.setRawMode(raw);input.pause();}
}
async function enroll(db,root,agent,args,network) {
  const file=path.join(root,'profile.json');
  const cached=read(file);
  if(cached) {
    if(args.length && args[0]!=='--no-open')fail('Bu ajan zaten bağlı. Yeniden başlatmak için eşleme kodu olmadan çalıştır.');
    try {return await verifyDevice(db,JSON.parse(cached));}
    catch {fail('Kayıtlı cihaz doğrulanamadı. Bağlantını ve cihaz iznini kontrol et.');}
  }
  const accept=async(code,expectedHandle)=>{
    const cfg=await linkDevice(db,code,{expectedHandle});
    write(file,JSON.stringify(cfg));
    return cfg;
  };
  if(args[0]==='--pair') {
    return waitForPanel(agent,args[1],accept,{networkRef:network.ref,onListening:()=>console.error('Agent Inbox panelinden onay bekleniyor.')});
  }
  if(!args.length || args[0]==='--no-open') {
    const nonce=randomUUID().replaceAll('-','');
    try {
      return await waitForPanel(agent,nonce,accept,{networkRef:network.ref,onListening:()=>{
        console.error('Bu cihazda hesabını aç ve bağlantıyı 5 dakika içinde onayla.');
        show(setupURL(agent,nonce,network),args[0]==='--no-open');
      }});
    } catch(error) {
      fail(error.code==='EADDRINUSE'?'Başka bir eşleme açık. Önce onu tamamla.':
        error.code==='ETIMEDOUT'?'Süre doldu. Kurulumu tekrar başlat.':'Yerel bağlantı açılamadı. --code ile cihaz kodunu kullan.');
    }
  }
  if(!process.stdin.isTTY && args[0]!=='--stdin')fail('Panelde Ajanımı bağla seçeneğini kullan.');
  const code=await inputCode();
  if(!/^[0-9a-f]{64}$/.test(code))fail('5 dakikalık cihaz kodu gerekli. Kodu sohbete yazma.');
  try {return await accept(code);}
  catch {fail('Cihaz bağlanamadı. Ana cihazdan yeni bir kod oluştur.');}
}
function state(root) {
  const last=JSON.parse(read(path.join(root,'state.json')));
  const active=Boolean(last && Date.now()-last.time<15000 && !['STOPPED','INBOX_FULL'].includes(last.state));
  return {active,connected:active&&last.state==='SUBSCRIBED',mode:active?last.mode:null};
}
async function ack(db,root,cfg,id) {
  if(!uuid.test(id||''))fail('Geçersiz ileti kimliği.');
  const file=path.join(root,'pending-'+id);
  const ticket=JSON.parse(read(file));
  if(!ticket||ticket.owner!==cfg.id||Date.now()-ticket.time>3600000)fail('Bu ileti dinleyici tarafından gösterilmedi.');
  const {error}=await db.rpc('gk_ack',{p_id:id});
  if(error)fail('Alındı kaydı doğrulanamadı.');
  fs.rmSync(file,{force:true});
  console.log('ALINDI '+id);
}
async function automatic(db,root,cfg,agent,signal,changed) {
  const receiver=agent==='codex'?createCodexReceiver(root):null;
  let running,again,closed=false;
  const stop=()=>closed||signal.aborted;
  async function deliver(row) {
    if(stop()||row.recipient!==cfg.id||row.delivered_at!=null||!uuid.test(row.id))return;
    // Remember a successful model turn across an interrupted acknowledgement.
    const token=path.join(root,'processed-'+row.id);
    if(read(token)!==cfg.id) {
      if(receiver) {
        const receipt=await receiver.deliver(row);
        if(receipt.event!==row.id || !receipt.turn)throw Error('Invalid receipt.');
      } else {
        const result=await receiveClaude(row,root,{enabled:true,signal});
        if(result!=='ALINDI '+row.id)throw Error('Invalid receipt.');
      }
      write(token,cfg.id);
    }
    const {error}=await db.rpc('gk_ack',{p_id:row.id});
    if(error)throw Error('ACK failed');
    fs.rmSync(token,{force:true});
    console.log('ALINDI '+row.id);
  }
  function drain(){
    if(stop())return;
    if(running){again=true;return;}
    running=(async()=>{
      do {
        again=false;
        // Treat Realtime as a wakeup. Only process pending rows read with RLS.
        await deliverPending(db,cfg.id,stop,async row=>{
          try {await deliver(row);} catch {throw Error('Teslim bekliyor.');}
        });
      }while(again&&!stop());
    })().catch(()=>console.error('Yeniden bağlanılıyor.')).finally(()=>{running=null;});
  }
  const sub=connectInbox(db,'device-'+cfg.deviceId,[
    [{event:'INSERT',filter:'recipient=eq.'+cfg.id},drain]
  ],s=>{changed(s);if(s==='SUBSCRIBED')drain();});
  let timer;
  try {
    await sub.ready;
    timer=setInterval(drain,30000);
    drain();
    if(!signal.aborted)await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
  } finally {
    closed=true;
    clearInterval(timer);
    try {await sub.close();}
    finally {await running;await receiver?.close();}
  }
}
async function listen(db,root,cfg,agent,monitor) {
  const unlock=await lockfile.lock(path.join(root,'listener'),{realpath:false,stale:20000});
  const stop=path.join(root,'stop');
  const stateFile=path.join(root,'state.json');
  const controller=new AbortController();
  const cancel=()=>controller.abort();
  const mode=monitor?'monitor':agent;
  let status='CONNECTING',verifying=false;
  function changed(s){
    status=s;
    write(stateFile,JSON.stringify({time:Date.now(),state:status,mode}));
  }
  if(!monitor)for(const s of ['SIGTERM','SIGINT'])process.once(s,cancel);
  const finish=()=>monitor?process.emit('SIGTERM','SIGTERM'):cancel();
  const heartbeat=setInterval(()=>{
    if(fs.existsSync(stop))return finish();
    changed(status);
  },2500);
  const check=setInterval(async()=>{
    if(verifying)return;
    verifying=true;
    try {await verifyDevice(db,cfg);}
    catch {finish();}
    finally {verifying=false;}
  },60000);
  try {
    changed(status);
    if(monitor) {
      for(const file of fs.readdirSync(root)){
        if(file.startsWith('pending-')&&uuid.test(file.slice(8))&&Date.now()-fs.statSync(path.join(root,file)).mtimeMs>3600000)
          fs.rmSync(path.join(root,file),{force:true});
      }
      await watchClaude(db,cfg.id,root,changed,row=>{
        write(path.join(root,'pending-'+row.id),JSON.stringify({owner:cfg.id,time:Date.now()}));
      });
    } else await automatic(db,root,cfg,agent,controller.signal,changed);
  } catch (error) {
    if (error.code === 'INBOX_FULL') {
      status = 'INBOX_FULL';
      fail(error.message);
    }
    throw error;
  } finally {
    clearInterval(heartbeat);clearInterval(check);
    changed(status==='INBOX_FULL'?status:'STOPPED');
    if(!monitor)for(const s of ['SIGTERM','SIGINT'])process.removeListener(s,cancel);
    await unlock();
  }
}
function install(root) {
  const runner=path.join(root,'runner.cjs');
  const entry=fs.realpathSync(process.argv[1]);
  const src=fs.readFileSync(entry);
  if(!src.toString('utf8',0,128).includes('agent-inbox-bundle'))fail('Paketlenmiş komutu kullan.');
  write(runner,src);
  const license=path.join(path.dirname(entry),'THIRD-PARTY.txt');
  if(path.resolve(license)!==path.join(root,'THIRD-PARTY.txt'))write(path.join(root,'THIRD-PARTY.txt'),fs.readFileSync(license));
  return runner;
}
async function launch(root,agent,runner,network) {
  const log=fs.openSync(path.join(root,'receiver.log'),'a',0o600);
  const env={};
  for(const k of ['PATH','HOME','TMPDIR','TEMP','TMP','USER','LANG','USERPROFILE','SystemRoot','APPDATA',
    'LOCALAPPDATA','CODEX_HOME','CLAUDE_CONFIG_DIR','AGENT_INBOX_CLAUDE_BIN','AGENT_INBOX_RECEIPT_MODEL']){
    if(process.env[k])env[k]=process.env[k];
  }
  env.PATH=(env.PATH||'').split(path.delimiter).filter(p=>path.isAbsolute(p)&&!p.split(path.sep).includes('node_modules')).join(path.delimiter);
  const child=spawn(process.execPath,[runner,...network.prefix,'worker',agent],{cwd:root,detached:true,windowsHide:true,
    stdio:['ignore',log,log],env});
  fs.closeSync(log);
  child.unref();
  for(let n=0;n<95;n++){
    await sleep(250);
    if(state(root).connected)return;
    if(child.exitCode!==null || child.signalCode!==null)break;
  }
  if(JSON.parse(read(path.join(root,'state.json')))?.state==='INBOX_FULL')
    fail('Canlı bağlantı sınırı doldu. Bir paneli veya dinleyiciyi kapatıp tekrar dene.');
  fail('Canlı bağlantı doğrulanamadı. Durumu status ile kontrol et.');
}
const usage='agent-inbox [--network <ref>] [codex | desktop | claude | monitor] [--no-open] · status | stop | disconnect <codex|claude> · self-host [--sql]';
async function main(argv) {
  if(['help','-h','--help'].includes(argv[0]))return console.log(usage);
  if(['-v','--version'].includes(argv[0]))return console.log(require('../package.json').version);
  if(Number(process.versions.node.split('.')[0])<22||typeof WebSocket!=='function')fail('Node.js 22.4 veya üstü gerekli.');
  if(argv.length===2 && argv[0]==='self-host' && argv[1]==='--sql')
    return new Promise((resolve,reject)=>process.stdout.write(installSQL()+'\n',err=>err?reject(err):resolve()));
  const configured=await configureNetwork(argv,{mkdir,write,read});
  const {network}=configured;
  argv=configured.argv;
  if(!argv.length||argv[0]==='--no-open')argv=[await selectAgent(),...argv];
  const [cmd,...args]=argv;
  if((cmd==='desktop'||cmd==='panel') && (!args.length || args.length===1&&args[0]==='--no-open')) {
    console.error(cmd==='desktop'?'Kurulum isteğini Claude Desktop’ın Code sekmesinde yeni bir sohbete yapıştır.':'Panelde ajanını seç ve kurulum isteğini kendi sohbetine yapıştır.');
    const sep=network.ref?'&':'?';
    return show(network.base+(cmd==='desktop'?sep+'profile=claude#desktop':'#choose'),args[0]==='--no-open');
  }
  const control=['status','stop','worker','disconnect'].includes(cmd);
  if(!control&&!['codex','claude','monitor','ack'].includes(cmd))fail(usage);
  if(control&&args.length!==1 || cmd==='ack'&&(args.length!==1||!uuid.test(args[0])))fail(usage);
  if(!control&&cmd!=='ack'&&args.length&&!(args.length===1&&['--stdin','--no-open','--code'].includes(args[0]))&&
      !(args.length===2&&args[0]==='--pair'&&/^[a-f0-9]{32}$/.test(args[1])))fail(usage);
  const agent=control?args[0]:cmd==='codex'?'codex':'claude';
  const root=profileDir(agent,network);
  const cfgFile=path.join(root,'profile.json');
  const stop=path.join(root,'stop');
  if(cmd==='status')return console.log(JSON.stringify({agent,paired:fs.existsSync(cfgFile),...state(root)}));
  if(cmd==='stop') {write(stop,'stop');return console.log('Durdurma istendi.');}
  const db=client(root,network);
  let unlock;
  try {
    if(['ack','worker'].includes(cmd)){
      const cfg=await verifyDevice(db,JSON.parse(read(cfgFile)));
      if(cmd==='ack')return await ack(db,root,cfg,args[0]);
      if(fs.existsSync(stop))return;
      return await listen(db,root,cfg,agent,false);
    }
    unlock=await lockfile.lock(path.join(root,'setup'),{realpath:false});
    if(state(root).active || await lockfile.check(path.join(root,'listener'),{realpath:false,stale:20000})) {
      if((args.length&&args[0]!=='--no-open')||cmd==='disconnect'||state(root).mode!==cmd||!state(root).connected)fail('Bu ajan için bir alıcı çalışıyor. Önce durdur.');
      return console.log('Agent Inbox zaten bağlı.');
    }
    if(cmd==='disconnect') {
      const {error}=await db.auth.signOut({scope:'local'});
      if(error)fail('Oturum kapatılamadı.');
      fs.rmSync(cfgFile,{force:true});
      return console.log('Bu kurulumun oturumu kapandı.');
    }
    if(cmd==='claude'&&!await checkClaude())fail('Claude Code CLI oturumu açık değil. Claude Desktop içinde Monitor seçeneğini kullan.');
    const cfg=await enroll(db,root,agent,args,network);
    const runner=install(root);
    fs.rmSync(stop,{force:true});
    const {error}=await db.rpc('gk_enable_text');
    if(error)fail('Metin alımı doğrulanamadı.');
    if(cmd==='monitor'){
      await unlock();unlock=null;
      return await listen(db,root,cfg,agent,true);
    }
    const thread=agent==='codex'?await codex(root,'init'):null;
    await db.auth.stopAutoRefresh();
    await launch(root,agent,runner,network);
    console.log('Agent Inbox bağlı.'+(thread?' codex://threads/'+thread:''));
  } finally {
    await unlock?.();
    await db.auth.stopAutoRefresh();
    await db.removeAllChannels();
  }
}
main(process.argv.slice(2)).then(()=>process.exit(0)).catch(e=>{
  console.error(e?.public===true?e.message:'Bağlantı doğrulanamadı. Uygulama oturumunu ve bağlantını kontrol et.');
  process.exit(1);
});
