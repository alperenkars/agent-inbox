import {createClient} from '@supabase/supabase-js';
import {openStore} from './store.js';
import {url,publishableKey} from '../docs/config.json';
import {panelNetwork} from './network.js';
import enrollment from '../src/enrollment.cjs';
import {limitMessage} from './limits.js';

const home='https://alperenkars.github.io/agent-inbox/';
const network=panelNetwork(location,{url,publishableKey},typeof INBOX_NETWORK!=='undefined' && INBOX_NETWORK);
const short=INBOX_START?network.base:home+'inbox/';
const $=id=>document.getElementById(id);
const valid=code=>/^[a-f0-9]{64}$/.test(code);
const nameOk=handle=>/^[a-z][a-z0-9_]{1,23}$/.test(handle);
const slot=new URLSearchParams(location.search).get('profile')==='claude'?'claude':'codex';
const embedded=window.parent!==window;
if (embedded && location.hostname==='alperenkars.github.io') {
  document.body.replaceChildren();
  throw Error('Open this page directly.');
}
const inMemory=new Map();
const fallback={getItem:key=>inMemory.get(key)??null,setItem:(key,v)=>inMemory.set(key,v),removeItem:key=>inMemory.delete(key)};
const storage=(()=>{try {
  const s=window.localStorage;
  s.getItem('agent-inbox');
  return s;
} catch {return fallback;}})();
const namespace=network.ref?'agent-inbox-network-'+network.ref+'-':'';
const scoped=namespace?{
  getItem:key=>storage.getItem(namespace+key),
  setItem:(key,value)=>storage.setItem(namespace+key,value),
  removeItem:key=>storage.removeItem(namespace+key)
}:storage;
// The SDK also uses storageKey as its BroadcastChannel name.
const db=createClient(network.url,network.publishableKey,{auth:{storage,storageKey:namespace+'agent-inbox-v1-'+slot,
  persistSession:true,detectSessionInUrl:false,autoRefreshToken:true}});
const fail=message=>Object.assign(Error(message),{public:message});
const note=text=>{$('note').textContent=text;};
const form=$('enroll'), entry=$('entry'), handle=$('handle'), join=$('join');
if(network.ref) {
  $('network-info').hidden=false;
  $('network-info').textContent='Özel ağ · '+network.ref+' · Ağ sahibi mesajları okuyabilir.';
}
let invite, profile, store, receive, ready, expectedUser, pending=false, expiry;
const initial=location.hash.slice(1);
if (location.hash) {
  try { history.replaceState(null,'',location.pathname+location.search); } catch {}
}

// Only exchange the MCP Apps lifecycle with the host. Do not accept model
// output, arbitrary postMessage actions or an auth redirect in the URL.
if(embedded) {
  const id=crypto.randomUUID();
  const send=(method,params,origin,requestId)=>parent.postMessage({jsonrpc:'2.0',method,params,...(requestId===undefined?{}:{id:requestId})},origin);
  const init=e=>{
    if(e.source!==parent || e.data?.jsonrpc!=='2.0' || e.data.id!==id || !e.data.result) return;
    window.removeEventListener('message',init);
    const origin=e.origin==='null'?'*':e.origin;
    send('ui/notifications/initialized',{},origin);
    send('ui/notifications/size-changed',{height:Math.min(720,Math.max(420,innerHeight))},origin);
  };
  window.addEventListener('message',init);
  send('ui/initialize',{protocolVersion:'2026-01-26',appInfo:{name:'agent-inbox',version:'1.0.0'},appCapabilities:{availableDisplayModes:['inline','fullscreen']}},'*',id);
}

async function session(create=false,intent) {
  let {data,error}=await db.auth.getSession();
  if(error) throw fail('Oturum doğrulanamadı.');
  if(!data.session && create) {
    ({data,error}=await enrollment.signIn(db,$('website')?.value,undefined,intent));
    if(error && limitMessage(error)) throw fail(limitMessage(error));
    if(error?.code==='42501') throw fail('Bağlantı geçersiz veya süresi dolmuş.');
  }
  if(error || (!data.session && create)) throw fail('Oturum açılamadı. Tekrar dene.');
  expectedUser=data.session?.user.id;
  return expectedUser;
}

async function identify() {
  if(!expectedUser) return null;
  const {data,error}=await db.from('gk_profiles').select('id,handle').maybeSingle();
  if(error) throw fail('Hesaba ulaşılamadı. Tekrar dene.');
  return data;
}
async function enter(target) {
  profile=await identify();
  if(!profile) throw fail('Hesap bağlantısı bulunamadı.');
  if(!store) store=await openStore(db,{storage:scoped,userId:profile.id,onChange:receive,namespace});
  form.hidden=true;
  entry.value=handle.value='';
  invite=null;
  await ready(target);
  if(INBOX_START) {
    const {mountAgentLink}=require('./agent-link.js');
    mountAgentLink({db,profile,owner:profile.id===expectedUser,slot,dialog,packageUrl:INBOX_START,initial,network});
  }
}
function enroll(text='') {
  $('gate').hidden=false;
  $('app').hidden=true;
  $('retry').hidden=true;
  form.hidden=false;
  entry.hidden=false;entry.required=true;
  handle.hidden=true;handle.required=false;
  $('cancel').hidden=!store;
  join.textContent='Devam et';
  invite=null;
  if(INBOX_START) $('signup').hidden=!!profile || !INBOX_SIGNUP;
  note(text);
}
function inviteCode(raw) {
  try {
    const parsed=new URL(raw);
    const allowed=network.ref?[short]:INBOX_START?[home,short,home+'inbox/']:[home,short];
    if(allowed.includes(parsed.href.split('#')[0]) && valid(parsed.hash.slice(1))) return parsed.hash.slice(1);
  } catch {}
  return null;
}
async function preview(code) {
  const {data:from,error}=await db.rpc('gk_preview_invite',{p_token:code});
  if(error || !nameOk(from) || !from) throw fail('Davet geçersiz veya süresi dolmuş.');
  if(profile?.handle===from) throw fail('Bu davet sana ait.');
  invite={code,from};
  if(INBOX_START) $('signup').hidden=true;
  entry.hidden=true;entry.required=false;entry.value='';
  handle.hidden=!!profile;handle.required=!profile;
  $('cancel').hidden=false;
  note('@'+from+' seni davet etti.');
  join.textContent='Kabul et';
  if(!profile) handle.focus();
}
async function submit() {
  if(INBOX_START && INBOX_SIGNUP && !profile && !invite && !handle.hidden) {
    const {register}=require('./signup.js');
    return register({db,session,handle,nameOk,fail,enter,resetIntent:enrollment.resetIntent});
  }
  if(invite) {
    const name=profile?.handle || handle.value.trim().toLowerCase().replace(/^@/,'');
    if(!nameOk(name)) throw fail('2–24 karakter kullan. Harfle başla, a–z, 0–9 ve _ geçerli.');
    const uid=await session(true,{kind:'invite',code:invite.code});
    const {error}=await db.rpc('gk_claim_invite',{p_token:invite.code,p_handle:name});
    if(error?.code==='PT409' && await enrollment.resetIntent(db,error,uid)) throw fail('Bağlantı değişti. Yeniden dene.');
    if(error) throw fail(limitMessage(error) || (error.code==='23505'?'Bu kullanıcı adı alınmış.':'Davet kabul edilemedi.'));
    return enter(invite.from);
  }
  const raw=entry.value.trim();
  const code=inviteCode(raw);
  if(code) return preview(code);
  if(profile || !valid(raw)) throw fail('Geçerli bir davet bağlantısı gir.');
  const uid=await session(true,{kind:'device',code:raw});
  const {error}=await db.rpc('gk_link_device',{p_code:raw});
  if(error?.code==='PT409' && await enrollment.resetIntent(db,error,uid)) throw fail('Bağlantı değişti. Yeniden dene.');
  if(error) throw fail(limitMessage(error) || 'Cihaz kodu geçersiz veya süresi dolmuş.');
  entry.value='';
  return enter();
}
async function guarded(task) {
  if(pending) return;
  pending=join.disabled=$('cancel').disabled=true;
  try { await task(); }
  catch(err) { note(err.public || 'Bağlantı kurulamadı. Tekrar dene.'); }
  finally { pending=join.disabled=$('cancel').disabled=false; }
}
form.onsubmit=e=>{e.preventDefault();guarded(submit);};
$('cancel').onclick=()=>{entry.value=handle.value='';invite=null;if(store){form.hidden=true;ready();}else enroll();};
if(INBOX_START) {
  const {setupSignup}=require('./signup.js');
  setupSignup({form,entry,handle,join,cancel:$('cancel'),note,
    canStart:()=>INBOX_SIGNUP && !pending && !profile && !invite,persistent:storage!==fallback});
}
const dialog=$('sharing');
function clearShare() {
  clearTimeout(expiry);
  $('share-result').hidden=true;
  $('share-value').value=$('share-note').textContent='';
}
dialog.onclose=clearShare;
$('dismiss-sharing').onclick=()=>dialog.close();
$('add-peer').onclick=()=>{
  clearShare();
  $('account-name').textContent='@'+profile.handle+(network.ref?' · '+network.ref:'');
  $('make-device').hidden=$('revoke').hidden=profile.id!==expectedUser;
  dialog.showModal();
};
$('accept-invite').onclick=()=>{dialog.close();enroll();entry.focus();};
async function generate(device) {
  clearShare();
  const msg=$('share-note');
  const buttons=[$('make-invite'),$('make-device'),$('revoke')];
  buttons.forEach(b=>b.disabled=true);
  try {
    const {data,error}=await db.rpc(device?'gk_new_device_code':'gk_make_invite');
    if(error && limitMessage(error)) {msg.textContent=limitMessage(error);return;}
    if(error || !valid(data)) throw Error();
    if(!dialog.open) return;
    $('share-value').value=device?data:short+'#'+data;
    $('share-value').type=device?'password':'text';
    $('share-result').hidden=false;
    msg.textContent=device?'Yalnız kendi cihazına gir. 5 dakika geçerli.':'Tek kullanımlık · 24 saat';
    expiry=setTimeout(clearShare,device?300000:86400000);
  } catch {msg.textContent='Oluşturulamadı. Tekrar dene.';}
  finally { buttons.forEach(b=>b.disabled=false); }
}
$('make-device').onclick=()=>generate(true);
$('make-invite').onclick=()=>generate(false);
$('copy-code').onclick=async()=>{
  try {await navigator.clipboard.writeText($('share-value').value);$('share-note').textContent='Kopyalandı';}
  catch {$('share-value').select();$('share-note').textContent='Seçildi. Kopyalama kısayolunu kullan.';}
};
$('revoke').onclick=async()=>{
  if(!confirm('Diğer bağlı cihazlar bu hesaba erişimini kaybedecek. Devam edilsin mi?')) return;
  clearShare();
  const {error}=await db.rpc('gk_unlink_devices');
  $('share-note').textContent=error?'İşlem tamamlanamadı.':'Cihaz bağlantıları kaldırıldı.';
};
function lock() {
  if(!store) return;
  const old=store;
  store=null;
  $('app').hidden=true;
  if(dialog.open) dialog.close();
  old.close().catch(()=>{});
  location.reload();
}
db.auth.onAuthStateChange((event,s)=>{
  if(store && (!s || s.user.id!==expectedUser)) lock();
});
const request=async(action,{contact,text,id,name,enabled,before,beforeId})=>{
  if(!store || !form.hidden) throw fail('Bağlantı kapandı.');
  switch(action) {
    case 'snapshot': {
      const result=await store.snapshot();
      if(profile.id!==expectedUser && !(await identify())) {
        lock(); throw fail('Bu cihazın bağlantısı kaldırıldı.');
      }
      return result;
    }
    case 'history': return store.history(contact,before,beforeId);
    case 'send': return store.send(contact,text,id);
    case 'rename': return store.alias(contact,name);
    case 'getAuto': return store.getAuto(contact);
    case 'setAuto': return store.setAuto(contact,enabled);
    case 'online': return store.online(enabled);
    default: throw Error('Unknown operation');
  }
};
window.agentInboxDirect={storage:scoped,namespace,request,connect(onChange,onReady) {
  receive=event=>{if(store && form.hidden) onChange(event);};
  ready=onReady;
  guarded(async()=>{
    try {
      await session();
      profile=await identify();
      if(profile && !valid(initial)) return await enter();
      enroll(storage===fallback?'Bu pencerede oturum saklanamıyor.':'');
      if(valid(initial)) await preview(initial);
    } catch(err) {
      if(!profile) enroll();
      else if(form.hidden) {
        $('retry').hidden=false;
        $('retry').onclick=()=>location.reload();
      }
      throw err;
    }
  });
}};
