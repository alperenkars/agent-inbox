const fs=require('node:fs');
const path=require('node:path');
const {spawn}=require('node:child_process');
const invitePage='https://alperenkars.github.io/agent-inbox/';
function healthy(root){
  const file=path.join(root,'receiver-health.json');
  if(!fs.existsSync(file))return false;
  const h=JSON.parse(fs.readFileSync(file,'utf8'));
  return h.status==='SUBSCRIBED' && Date.now()-h.time<20000;
}
async function settings(command,args,file,read,write){
  if(command!=='setup' && command!=='identity' && command!=='join'){
    if(!fs.existsSync(file))throw Error('Önce daveti kabul et veya hesabı hazırla.');
    return read(file);
  }
  if(command==='join'){
    const link=new URL(args[0]);
    if(![invitePage,invitePage+'inbox/',invitePage+'start/'].includes(link.href.split('#')[0]) || !/^#[a-f0-9]{64}$/.test(link.hash))throw Error('Geçersiz davet.');
  }
  const response=await fetch(new URL('config.json',invitePage),{signal:AbortSignal.timeout(10000),redirect:'error'});
  if(!response.ok)throw Error('Pilot yapılandırması henüz yayımlanmadı.');
  const pub=await response.json();
  if(!/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(pub.url)||!pub.publishableKey?.startsWith('sb_publishable_'))throw Error('Yayın yapılandırması hazır değil.');
  const prev=fs.existsSync(file)?read(file):{};
  const handle=prev.handle || (command==='join'?args[1]:args[0]);
  if(!/^[a-z][a-z0-9_]{1,23}$/.test(handle||''))throw Error('2–24 karakterlik kullanıcı adı gerekli.');
  if(prev.url && prev.url!==pub.url)throw Error('Bu cihaz farklı bir projeye bağlı.');
  const cfg={...prev,url:pub.url,key:pub.publishableKey,handle};
  write(file,cfg);return cfg;
}
async function startReceiver(root){
  if(healthy(root))return 'subscribed';
  fs.rmSync(path.join(root,'receiver.stop'),{force:true});
  const log=fs.openSync(path.join(root,'receiver.log'),'a',0o600);
  const bundled=process.versions.bun && /(?:\$bunfs|~BUN)/i.test(process.argv[1]);
  const argv=bundled?['watch']:[process.argv[1],'watch'];
  const child=spawn(process.execPath,argv,{detached:true,windowsHide:true,stdio:['ignore',log,log]});
  child.unref();fs.closeSync(log);
  for(let i=0;i<30;i++){await new Promise(r=>setTimeout(r,500));if(healthy(root))return 'subscribed';}
  throw Error('Alıcı aboneliği henüz doğrulanamadı. status ile kontrol edin.');
}
module.exports={invitePage,healthy,startReceiver,settings};
