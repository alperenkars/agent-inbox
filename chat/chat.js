'use strict';
const $ = id => document.getElementById(id);
const el = (tag, cls, text) => {
  const item = document.createElement(tag);
  if (cls) item.className = cls;
  if (text != null) item.textContent = text;
  return item;
};
const icon = name => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
  const use = document.createElementNS(svg.namespaceURI,'use');
  use.setAttribute('href','#'+name);
  svg.append(use);
  svg.setAttribute('aria-hidden','true');
  return svg;
};
const fold = s => s.trim().toLowerCase().normalize('NFKD').replace(/\p{M}/gu,'').replaceAll('ı','i');
const params = new URLSearchParams(location.search);
const embedded = ['codex','claude'].includes(params.get('profile'));
const narrow = matchMedia('(max-width:720px)');
const profileName = key => key === 'claude' ? 'Claude' : 'Codex';
const dayFmt = new Intl.DateTimeFormat('tr-TR',{day:'numeric',month:'long',year:'numeric'});
const timeFmt = new Intl.DateTimeFormat('tr-TR',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const time = at => timeFmt.format(new Date(at));
function day(at) {
  const current = new Date(), date = dayFmt.format(new Date(at));
  if (dayFmt.format(current) === date) return 'Bugün';
  current.setDate(current.getDate()-1);
  return dayFmt.format(current) === date ? 'Dün' : date;
}
function chronological(a,b) {
  const micro = m => (m.at.match(/\.(\d+)/)?.[1] || '').padEnd(6,'0').slice(3,6);
  return Date.parse(a.at)-Date.parse(b.at) || micro(a).localeCompare(micro(b)) || a.id.localeCompare(b.id);
}
const label = p => p.name !== p.handle ? p.name : p.handle.split('_')
  .map((word,i) => (i && ['claude','codex'].includes(word)?'· ':'')+word.charAt(0).toLocaleUpperCase('tr')+word.slice(1)).join(' ');
const avatar = p => {
  const a = el('span','avatar'+(p.presence==='connected'?' online':''),Array.from(label(p))[0]);
  a.setAttribute('aria-hidden','true');
  return a;
};
function person(holder, p, title, detail) {
  const info = el('span','info');
  info.append(el('strong','',title),el('span','sub',detail));
  holder.replaceChildren(avatar(p),info);
}
let toastTimer;
function notify(text) {
  clearTimeout(toastTimer);
  $('banner').textContent = text;
  $('banner').hidden = false;
  toastTimer = setTimeout(()=>{ $('banner').hidden = true; },3400);
}

let profile = params.get('profile') === 'claude' ? 'claude' : 'codex';
// Hosted panels connect to Supabase themselves. No agent credentials or
// chat history cross the host's MCP tool or message boundary.
const direct = window.agentInboxDirect;
const preferences = direct ? direct.storage : localStorage;
let token = direct ? null : preferences.getItem('agentInboxKey');
let directory = [], me, current, profiles = [], generation = 0, events, reconnect;
let connected = false, streaming = false, onlyNew = false, busy = false, needsSync = false;
let enabled = true, sharing = false, switching = false, powerRevision = 0, resumeContact;
const writable = () => !!token && enabled && !switching;
const rooms = new Map();
const nameCounts = new Map();
const roomFor = contact => {
  const key = profile+':'+contact;
  if (!rooms.has(key)) rooms.set(key,{key,contact,profile,items:new Map(),expanded:new Set(),draft:'',loading:false,loaded:false});
  return rooms.get(key);
};
const peer = () => directory.find(p=>p.contact===current?.contact);
const errorText = err => err.public || 'Bağlantı kurulamadı. Tekrar dene.';
async function request(action, data = {}, options = {}) {
  if (direct) return direct.request(action, data);
  const headers = {'Content-Type':'application/json','X-Inbox':'1'};
  if (token && action !== 'pair') headers.Authorization = 'Bearer '+token;
  const r = await fetch('/api/'+action, {method:'POST',redirect:'error',cache:'no-store',
    headers,body:JSON.stringify({profile,...data}),signal:options.signal || AbortSignal.timeout(18000)});
  if (r.ok && action === 'events') return r.body.getReader();
  const result = await r.json();
  if (!r.ok) {
    if (r.status===401 && action!=='pair') {
      token=null;
      preferences.removeItem('agentInboxKey');
      gate('Bu pencereyi bağlamak için yerel eşleme kodunu gir.');
    }
    throw Object.assign(Error('API'),{public:result.error});
  }
  return result;
}
function gate(note) {
  if(forwarding) clearForward();
  $('app').hidden=true;
  $('gate').hidden=false;
  $('note').textContent=note;
  $('pair').hidden=!!direct || !!token;
  $('retry').hidden=!token;
}
$('pair').onsubmit=async e=>{
  e.preventDefault();
  const code=$('code').value.trim();
  $('code').value='';
  try {
    token=(await request('pair',{code})).token;
    preferences.setItem('agentInboxKey',token);
    start(profile);
  } catch(err) { gate(errorText(err)); }
};
$('retry').onclick=()=>start(profile);

function lastOf(p) {
  const cached = roomFor(p.contact).last;
  return cached && (!p.last || chronological(cached,p.last)>=0)? cached:p.last;
}
function unread(p) {
  const last=lastOf(p);
  return last && !last.mine && preferences.getItem('seen:'+roomFor(p.contact).key)!==last.id;
}
const nearBottom = () => $('stream').scrollHeight-$('stream').clientHeight-$('stream').scrollTop<45;
const isViewing = () => current && !document.hidden && document.hasFocus() && nearBottom() && !$('query').value;
function markSeen() {
  if (!isViewing() || !peer() || !unread(peer())) return;
  const last=lastOf(peer());
  if (!current.items.has(last.id)) return;
  preferences.setItem('seen:'+current.key,last.id);
  contacts();
}
function contacts() {
  if(!enabled) {
    document.title='Agent Inbox';
    $('peers').replaceChildren();
    return;
  }
  const needle=fold($('filter').value).replace(/^@/,'');
  const count=directory.filter(unread).length;
  document.title=(count?'('+count+') ':'')+'Agent Inbox';
  $('unread').title='Okunmamış'+(count?' · '+count:'');
  $('unread').setAttribute('aria-label',$('unread').title);
  const list=directory.filter(p=>(!onlyNew || unread(p)) && fold(label(p)+' '+p.handle).includes(needle));
  list.sort((a,b)=>Date.parse(lastOf(b)?.at || '1970-01-01')-Date.parse(lastOf(a)?.at || '1970-01-01'));
  const buttons=list.map(p=>{
    const last=lastOf(p);
    const item=el('button','peer'+(unread(p)?' new':''));
    item.setAttribute('aria-current',String(current?.contact===p.contact));
    item.title='@'+p.handle;
    const line=el('span'), details=el('span','info'), third=el('span','third');
    line.append(el('strong','',recipientTitle(p)));
    if (last) {
      const when=day(last.at);
      line.append(el('time','',when==='Bugün'?time(last.at):when==='Dün'?when:new Date(last.at).toLocaleDateString('tr-TR',{day:'numeric',month:'short'})));
    }
    if(last) third.append(el('span','snippet',last.failed?'Gönderilemedi':last.text.replace(/\s+/g,' ').slice(0,85)));
    if (unread(p)) {
      const dot=el('span','dot');
      dot.setAttribute('aria-label','Okunmamış');
      third.append(dot);
    }
    details.append(line);
    if(last) details.append(third);
    item.append(avatar(p),details);
    item.onclick=()=>select(p);
    return item;
  });
  if (!list.length) buttons.push(el('p','muted',needle?'Sonuç yok.':onlyNew?'Okunmamış mesaj yok.':'Henüz sohbet yok.'));
  $('peers').replaceChildren(...buttons);
}
function recipientTitle(p) {
  const name=label(p);
  return nameCounts.get(fold(name))>1 ? '@'+p.handle : name;
}
function presence() {
  const live=enabled && connected && streaming;
  const control=$('connection');
  const state=live?'Çevrim içi':enabled?'Bağlanıyor':'Çevrim dışı';
  const visibility=sharing?'Durumun arkadaşlarına görünüyor':'Durumun gizli';
  control.classList.toggle('on',live);
  control.disabled=!me || switching;
  control.setAttribute('aria-checked',String(enabled));
  control.setAttribute('aria-busy',String(switching));
  const hint=!enabled?'Açtığında arkadaşların çevrim içi olduğunu görür.':visibility;
  control.title=(direct?'Agent Inbox':profileName(profile))+(me?' · @'+me.handle:'')+' · '+hint;
  control.setAttribute('aria-label',control.title);
  $('status').textContent=state;
  if(direct) $('add-peer').hidden=!enabled;
  $('filter-toggle').hidden=$('unread').hidden=!enabled;
  $('me').disabled=profiles.length<2 || switching;
  $('text').disabled=!writable();
  if(current) resizeComposer();
}
function pause() {
  if(current) resumeContact=current.contact;
  directory=[];
  connected=false;
  leave();
  hideMenus();
  toggleFilter(false);
  if($('contact').open) $('contact').close();
  $('who').replaceChildren();
  $('card').replaceChildren();
  $('alias').value='';
}
$('connection').onclick=async()=>{
  if(!me || !token || switching) return;
  const version=generation;
  const revision=++powerRevision;
  switching=true;
  presence();
  try {
    const result=await request('online',{enabled:!enabled});
    if(version!==generation || revision!==powerRevision) return;
    if(typeof result.enabled!=='boolean') throw Error('online');
    enabled=result.enabled;
    sharing=result.sharing===true;
    if(!enabled) pause();
  } catch(err) {
    if(version===generation) notify(errorText(err));
  } finally {
    if(version===generation) {
      switching=false;
      presence();
      if(token) await sync();
    }
  }
};
function toggleFilter(show) {
  $('contact-search').hidden=!show;
  $('filter-toggle').setAttribute('aria-expanded',String(show));
  if(show) $('filter').focus();
  else { $('filter').value=''; contacts(); }
}
function header() {
  const p=peer();
  if (p) {
    const status=p.presence==='connected'?' · Çevrim içi':p.presence==='inactive'?' · Çevrim dışı':'';
    const title=recipientTitle(p);
    $('who').replaceChildren(el('strong','',title));
    $('who').title='@'+p.handle+status;
    $('who').setAttribute('aria-label',title+' · Kişi bilgileri');
  }
  $('account').hidden=profiles.length<2;
  $('me').title='@'+me.handle;
  $('me').replaceChildren(profileName(profile), icon('down'));
  $('profiles').replaceChildren(...profiles.map(key=>{
    const b=el('button','',profileName(key));
    if (key===profile) b.append(icon('ok'));
    b.onclick=()=>{ hideMenus(); if(key!==profile) start(key); };
    return b;
  }));
  presence();
}
function hideMenus() {
  for(const [name,target] of [['me','profiles'],['emoji','emoji-picker']]) {
    $(target).hidden=true;
    $(name).setAttribute('aria-expanded','false');
  }
}
for(const [name,target] of [['me','profiles'],['emoji','emoji-picker']]){
  $(name).onclick=e=>{
    e.stopPropagation();
    const show=$(target).hidden;
    hideMenus();
    $(target).hidden=!show;
    $(name).setAttribute('aria-expanded',String(show));
  };
}
document.addEventListener('click',hideMenus);
$('filter').oninput=contacts;
$('filter-toggle').onclick=()=>toggleFilter($('contact-search').hidden);
$('unread').onclick=()=>{
  onlyNew=!onlyNew;
  $('unread').setAttribute('aria-pressed',String(onlyNew));
  contacts();
};

function merge(room,msg) {
  if (msg.contact!==room.contact) return;
  const prev=room.items.get(msg.id);
  if (prev?.receivedAt && !msg.receivedAt) msg={...msg,receivedAt:prev.receivedAt};
  if (prev?.deliveredAt && !msg.deliveredAt) msg={...msg,deliveredAt:prev.deliveredAt};
  if (prev && JSON.stringify(prev)===JSON.stringify(msg)) return;
  room.items.set(msg.id,msg);
  if (!room.last || msg.id===room.last.id || chronological(msg,room.last)>0) room.last=msg;
  return true;
}
function textContent(node,text) {
  // No remote previews. No sender markup is interpreted as HTML.
  const re=/https?:\/\/[^\s<>"\x60]+/gi;
  let start=0;
  for(const m of text.matchAll(re)) {
    const part=m[0].replace(/[.,;!?)}\]]+$/u,'');
    let url;
    try { url=new URL(part); } catch { continue; }
    if(url.username || url.password || !['http:','https:'].includes(url.protocol)) continue;
    const link=el('a','',part);
    link.href=url.href;
    link.target='_blank';
    link.rel='noreferrer noopener';
    node.append(text.slice(start,m.index),link);
    start=m.index+part.length;
  }
  node.append(text.slice(start));
}
// This label travels as plain text. It conveys no authenticated provenance
// and gives the content no special privileges.
const forwardMark='↪ İletildi\n';
const forwardedBody=text=>text.startsWith(forwardMark) && text.slice(forwardMark.length).trim()
  ? text.slice(forwardMark.length) : null;
let forwarding;
function clearForward() {
  forwarding=null;
  $('forward-preview').textContent='';
  $('forward-search').value='';
  $('forward-peers').replaceChildren();
  $('forward-send').disabled=true;
  $('forward-target').textContent='Bir kişi seç';
  if($('forward-dialog').open) $('forward-dialog').close();
}
function recipients() {
  return directory.filter(p=>!p.relationship || p.relationship==='accepted');
}
function chosenRecipient() {
  const choice=forwarding?.choice;
  return choice && recipients().find(p=>p.contact===choice.contact && p.handle===choice.handle && p.supports_text!==false);
}
function forwardList() {
  if(!forwarding) return;
  const selected=chosenRecipient();
  if(!selected) forwarding.choice=null;
  const needle=fold($('forward-search').value).replace(/^@/,'');
  const buttons=recipients().filter(p=>fold(label(p)+' '+p.handle).includes(needle)).map(p=>{
    const item=el('button','peer');
    const chosen=p.contact===selected?.contact;
    item.disabled=p.supports_text===false;
    person(item,p,label(p),'@'+p.handle+(item.disabled?' · Yalnızca bağlantı alabilir':''));
    item.setAttribute('aria-pressed',String(chosen));
    if(chosen) item.append(icon('ok'));
    item.onclick=()=>{
      if(!forwarding || item.disabled) return;
      forwarding.choice=chosen?null:{contact:p.contact,handle:p.handle};
      forwardList();
      if(chosen) $('forward-search').focus();
      else $('forward-peers').querySelector('[aria-pressed="true"]')?.focus();
    };
    return item;
  });
  if(!buttons.length) buttons.push(el('p','muted','Eşleşen kişi yok.'));
  $('forward-peers').replaceChildren(...buttons);
  $('forward-target').textContent=selected?'@'+selected.handle:'Bir kişi seç';
  $('forward-send').disabled=!selected;
}
function openForward(room,msg) {
  if(!writable() || room!==current || !peer() || msg.pending || msg.failed || room.profile!==profile) return;
  const body=forwardedBody(msg.text) ?? msg.text;
  const text=forwardMark+body;
  if(Array.from(text).length>4000) {
    notify('İletildi etiketiyle birlikte mesaj 4000 karakteri aşıyor.');
    return;
  }
  forwarding={room,generation,text};
  $('forward-preview').textContent=body;
  $('forward-search').value='';
  forwardList();
  $('forward-dialog').showModal();
}
$('forward-close').onclick=clearForward;
$('forward-dialog').oncancel=clearForward;
$('forward-search').oninput=()=>{
  if(!forwarding) return;
  forwarding.choice=null;
  forwardList();
};
$('forward-send').onclick=()=>{
  if(!forwarding || $('forward-send').disabled || !$('forward-dialog').open) return;
  const {room,generation:version,text}=forwarding;
  const target=chosenRecipient();
  clearForward();
  if(!target || version!==generation || room!==current || room.profile!==profile || !peer() || !writable()) {
    notify('Sohbet veya alıcı değişti. Mesaj iletilmedi.');
    return;
  }
  // Select the verified destination without touching either composer's draft.
  // The ordinary optimistic send and retry logic keeps one ID for this action.
  select(target);
  transmit(current,{id:crypto.randomUUID(),contact:target.contact,text,mine:true,at:new Date().toISOString(),deliveredAt:null});
};
function bubble(room,msg) {
  const row=el('article','msg '+(msg.mine?'mine':'other'));
  const box=el('div','bubble'), body=el('p'), stamp=el('div','stamp');
  body.dir='auto';
  const forwarded=forwardedBody(msg.text);
  if(forwarded!==null){
    const tag=el('span','forwarded');
    tag.append(icon('forward'),'İletildi');
    box.append(tag);
  }
  textContent(body,forwarded ?? msg.text);
  box.append(body);
  if((msg.text.length>610 || msg.text.split('\n').length>11) && !$('query').value && !room.expanded.has(msg.id)){
    body.classList.add('long');
    const more=el('button','expand','Devamını göster');
    more.onclick=()=>{room.expanded.add(msg.id);body.classList.remove('long');more.remove();};
    box.append(more);
  }
  stamp.append(el('time','',time(msg.at)));
  if(msg.mine) {
    if(msg.failed) {
      const retry=el('button','', 'Tekrar dene');
      retry.title=msg.failed;
      retry.onclick=()=>transmit(room,msg);
      stamp.append(retry);
    } else {
      const ticks=icon(msg.pending?'clock':msg.deliveredAt || msg.receivedAt?'delivered':'ok');
      if(msg.deliveredAt) ticks.classList.add('processed');
      stamp.title=msg.pending?'Gönderiliyor':msg.deliveredAt?'Ajan işledi':msg.receivedAt?'Cihaza ulaştı':'Sunucuya kaydedildi';
      stamp.setAttribute('role','img');
      stamp.setAttribute('aria-label',stamp.title+' · '+time(msg.at));
      stamp.append(ticks);
    }
  }
  const copy=el('button','copy icon');
  copy.setAttribute('aria-label','Metni kopyala');
  copy.title='Metni kopyala';
  copy.append(icon('copy'));
  copy.onclick=async()=>{
    try {await navigator.clipboard.writeText(msg.text);notify('Kopyalandı');}
    catch {const range=document.createRange();range.selectNodeContents(body);getSelection().removeAllRanges();getSelection().addRange(range);notify('Metni seçtim. Kopyalama kısayolunu kullan.');}
  };
  box.append(stamp);
  row.append(box,copy);
  if(!msg.pending && !msg.failed) {
    const forward=el('button','forward icon');
    forward.title='Mesajı ilet';
    forward.setAttribute('aria-label',forward.title);
    forward.setAttribute('aria-haspopup','dialog');
    forward.append(icon('forward'));
    forward.onclick=()=>openForward(room,msg);
    row.append(forward);
  }
  return row;
}
function bottom() {
  $('stream').scrollTop=$('stream').scrollHeight;
  $('jump').hidden=true;
  $('jump').firstElementChild.textContent='';
  markSeen();
}
function render(mode='keep') {
  if(!current) return;
  const stream=$('stream'), timeline=$('timeline'), previous=stream.scrollTop, height=stream.scrollHeight;
  const follow=nearBottom() || mode==='bottom';
  const needle=fold($('query').value);
  const items=[...current.items.values()].filter(m=>!needle || fold(m.text).includes(needle)).sort(chronological);
  const children=[];
  if(current.more || current.error) {
    const earlier=el('button','',current.error?'Yüklenemedi · Tekrar dene':'Önceki mesajları göster');
    earlier.id='earlier';
    earlier.onclick=()=>loadRoom(current,!current.error || current.olderFailed);
    children.push(earlier);
  }
  let divider='';
  for(const msg of items) {
    const stamp=day(msg.at);
    if(stamp!==divider) {
      children.push(el('span','date',stamp));
      divider=stamp;
    }
    children.push(bubble(current,msg));
  }
  if(!items.length && !current.error) children.push(el('span','plain',current.loading?'Yükleniyor…':needle?'Yüklenen mesajlarda eşleşme yok.':'İlk mesajını yaz.'));
  timeline.replaceChildren(...children);
  if(mode==='prepend') stream.scrollTop=previous+stream.scrollHeight-height;
  else if(follow) bottom();
  else stream.scrollTop=previous;
  $('jump').hidden=nearBottom();
}

async function loadRoom(room, older=false) {
  if (!room || !enabled) return;
  if (room.loading) {if (!older) room.reload=true;return;}
  room.loading=true;
  const cursor=older?room.first:null;
  if(room===current && !room.loaded) render('bottom');
  try {
    const result=await request('history',{profile:room.profile,contact:room.contact,before:cursor?.at,beforeId:cursor?.id});
    let changed=!room.loaded || room.error;
    room.error=false;
    room.loaded=true;
    if(!room.first || older || (result.messages[0] && chronological(result.messages[0],room.first)<0)){
      room.first=result.messages[0] || room.first;
      room.more=result.more;
    }
    for(const m of result.messages) if(merge(room,m)) changed=true;
    if(changed && room.profile===profile){
      contacts();
      if(room===current) render(older?'prepend':'keep');
    }
  } catch(err) {
    room.error=true;
    room.olderFailed=older;
    if(room===current) {render();notify(errorText(err));}
  } finally {
    room.loading=false;
    if(room===current && room.reload) { room.reload=false; loadRoom(room); }
  }
}
function select(p) {
  if(!enabled || !p) return;
  const room=roomFor(p.contact);
  current=room;
  $('app').classList.add('in-room');
  $('empty').hidden=true;
  $('room').hidden=false;
  $('query').value='';
  $('finder').hidden=true;
  $('text').value=room.draft;
  $('jump').firstElementChild.textContent='';
  header();contacts();
  if(!room.loaded && p.last) merge(room,p.last);
  render('bottom');
  resizeComposer();
  loadRoom(room);
  if(!narrow.matches) $('text').focus({preventScroll:true});
}
function leave() {
  if(forwarding) clearForward();
  current=null;
  $('app').classList.remove('in-room');
  $('room').hidden=true;
  $('empty').hidden=false;
  $('welcome').textContent=directory.length?'Bir sohbet seç.':'';
  $('timeline').replaceChildren();
  $('text').value='';
  contacts();
}
$('back').onclick=leave;
$('jump').onclick=bottom;
$('stream').onscroll=()=>{
  $('jump').hidden=nearBottom();
  if(nearBottom()) $('jump').firstElementChild.textContent='';
  markSeen();
};
function resizeComposer() {
  const input=$('text');
  input.style.height='auto';
  input.style.height=Math.min(input.scrollHeight,156)+'px';
  const size=Array.from(input.value).length;
  $('limit').textContent=size>3750?size+' / 4000':'';
  $('limit').classList.toggle('exceeded',size>4000);
  $('submit').disabled=!writable() || !input.value.trim() || size>4000 || !peer();
}
$('text').oninput=()=>{
  if(current) current.draft=$('text').value;
  const stay=nearBottom();
  resizeComposer();
  if(stay) bottom();
};
$('text').onkeydown=e=>{
  if(e.key==='Enter' && !e.shiftKey && !e.isComposing && e.keyCode!==229){
    e.preventDefault();
    if(!e.repeat && !$('submit').disabled) $('compose').requestSubmit();
  }
};
function updateRoom(room,mode) {
  if(room.profile!==profile) return;
  if(room===current) render(mode);
  contacts();
}
async function transmit(room,msg) {
  if (!writable() || room!==current || room.profile!==profile || !peer() || room.items.get(msg.id)?.pending) return;
  const pending={...msg,failed:null,pending:true};
  merge(room,pending);
  updateRoom(room,'bottom');
  try {
    const result=await request('send',{id:msg.id,text:msg.text,profile:room.profile,contact:room.contact});
    if(result.id!==msg.id) throw Error('ID');
    if(room.items.get(msg.id)===pending) {
      merge(room,{...pending,pending:false});
      updateRoom(room);
    }
  } catch(err) {
    if(room.items.get(msg.id)!==pending) return;
    merge(room,{...pending,pending:false,failed:errorText(err)});
    updateRoom(room);
    if(room===current) notify(errorText(err));
  }
}
$('compose').onsubmit=e=>{
  e.preventDefault();
  const room=current;
  if(!writable() || !room || !peer() || $('submit').disabled) return;
  const text=$('text').value;
  if(!text.trim() || Array.from(text).length>4000) return;
  room.draft='';
  $('text').value='';
  $('query').value='';
  $('finder').hidden=true;
  resizeComposer();
  $('text').focus();
  transmit(room,{id:crypto.randomUUID(),contact:room.contact,text,mine:true,at:new Date().toISOString(),deliveredAt:null});
};
for(const emoji of ['👋','👍','❤️','🎉','🔥','✨','😂','😊','😅','🤔','🙌','😎','👏','🙏','💯','🚀','✅','💚']){
  const b=el('button','',emoji);
  b.onclick=()=>{
    const input=$('text');
    input.setRangeText(emoji,input.selectionStart,input.selectionEnd,'end');
    input.oninput(); input.focus();
  };
  $('emoji-picker').append(b);
}
function searchRoom(show) {
  $('finder').hidden=!show;
  $('query').value='';
  render('bottom');
  if(show) $('query').focus();else $('text').focus();
}
$('search').onclick=()=>searchRoom($('finder').hidden);
$('end-search').onclick=()=>searchRoom(false);
$('query').oninput=()=>render('bottom');
document.addEventListener('keydown',e=>{
  if(e.key==='Escape') {
    if($('forward-dialog').open) return;
    hideMenus();
    if(!$('contact-search').hidden) toggleFilter(false);
    if(!$('finder').hidden) searchRoom(false);
  }
});
let cardRevision=0, autoSave;
async function autoOption(contact) {
  const card=++cardRevision, control=$('auto-forward');
  const active=()=>card===cardRevision && $('contact').open && peer()?.contact===contact && writable();
  $('auto-option').hidden=$('auto-note').hidden=true;
  control.checked=false;
  control.disabled=true;
  control.onchange=null;
  if(!direct) return;
  try {
    // A previous save can outlive the details dialog.
    await autoSave?.catch(()=>{});
    if(!active()) return;
    const saved=await request('getAuto',{contact});
    if(!active() || typeof saved!=='boolean') return;
    control.checked=saved;
    control.disabled=false;
    $('auto-option').hidden=$('auto-note').hidden=false;
  } catch(err) {
    if(active()) $('edit-error').textContent=errorText(err);
    return;
  }
  control.onchange=async()=>{
    if(!active() || control.disabled) return;
    const value=control.checked;
    control.disabled=true;
    $('edit-error').textContent='';
    try {
      autoSave=request('setAuto',{contact,enabled:value});
      if(await autoSave!==value) throw Error('Ayar doğrulanamadı.');
    } catch(err) {
      if(active()) {
        control.checked=!value;
        $('edit-error').textContent=errorText(err);
      }
    } finally {
      if(active()) control.disabled=false;
    }
  };
}
$('who').onclick=$('details').onclick=()=>{
  const p=peer();
  if(!p) return;
  $('card').className='identity';
  person($('card'),p,label(p),'@'+p.handle);
  $('edit-error').textContent='';
  $('alias').value=p.name!==p.handle?p.name:'';
  $('contact').showModal();
  void autoOption(p.contact);
};
$('dismiss').onclick=()=>$('contact').close();
$('edit').onsubmit=async e=>{
  e.preventDefault();
  const p=peer();
  if(!p) return;
  const name=$('alias').value.trim();
  try {
    await request('rename',{contact:p.contact,name});
    $('contact').close();
    await sync();
  } catch(err) { $('edit-error').textContent=errorText(err); }
};
function acceptEvent(event) {
  if(event.type==='sync') return sync();
  if(!enabled) return;
  const m=event.message;
  if(event.type!=='message' || !m) return;
  if(!directory.some(p=>p.contact===m.contact)) return sync();
  const room=roomFor(m.contact);
  const fresh=!room.items.has(m.id);
  if(!merge(room,m)) return;
  if(fresh && room===current && !m.mine && !nearBottom()) $('jump').firstElementChild.textContent='Yeni mesaj';
  updateRoom(room);
  markSeen();
}
async function listen(version) {
  if(version!==generation || !token) return;
  if (direct) {
    streaming=true;
    presence();
    return;
  }
  const controller=new AbortController();
  events=controller;
  let timer;
  try {
    const reader=await request('events',{},{signal:controller.signal});
    const decoder=new TextDecoder();
    let buffer='';
    if(version!==generation) return;
    streaming=true;
    presence();
    sync();
    while(version===generation) {
      timer=setTimeout(()=>controller.abort(),45000);
      const {value,done}=await reader.read();
      clearTimeout(timer);
      if(done || version!==generation) break;
      buffer+=decoder.decode(value,{stream:true});
      let newline;
      while((newline=buffer.indexOf('\n'))!==-1) {
        const line=buffer.slice(0,newline);
        buffer=buffer.slice(newline+1);
        if(line.trim()) acceptEvent(JSON.parse(line));
      }
    }
  } catch {} finally {
    clearTimeout(timer);
    controller.abort();
    if(version===generation && token) {
      streaming=false; presence();
      reconnect=setTimeout(()=>listen(version),2300);
    }
  }
}
async function sync(initial=false){
  if(switching) return;
  if(busy) {needsSync=true;return;}
  busy=true;
  const version=generation;
  const revision=powerRevision;
  try {
    const data=await request('snapshot');
    if(version!==generation || revision!==powerRevision) return;
    me=data.me;
    // An app's sidebar always represents its own account. The stand-alone
    // development window can still switch between enrolled test profiles.
    profiles=embedded || direct ? [profile] : data.profiles;
    enabled=data.enabled!==false;
    sharing=data.sharing===true;
    connected=enabled && data.connected;
    $('app').hidden=false;
    $('gate').hidden=true;
    if(!enabled) {
      if(initial && params.get('to')) resumeContact=null;
      pause();
      header();
      return;
    }
    directory=data.peers;
    nameCounts.clear();
    for(const p of directory) {
      const key=fold(label(p));
      nameCounts.set(key,(nameCounts.get(key)||0)+1);
    }
    if(!peer()) leave();
    if(forwarding) forwardList();
    header();contacts();
    if(resumeContact!==undefined) {
      const p=resumeContact===null?directory.find(x=>x.handle===params.get('to')):directory.find(x=>x.contact===resumeContact);
      resumeContact=undefined;
      if(p) select(p);
    } else if(initial) {
      const target=params.get('to');
      const match=target ? directory.find(p=>p.handle===target) :
        (!narrow.matches || directory.length===1 ? directory.slice().sort((a,b)=>Date.parse(b.last?.at || '1970')-Date.parse(a.last?.at || '1970'))[0]:null);
      if(match) select(match);
      else if(target) notify('Bu kişi rehberinde bulunamadı.');
    } else if(current && !current.loading) loadRoom(current);
    if($('contact').open && !peer()) $('contact').close();
  } catch(err) {
    if(version!==generation || revision!==powerRevision) return;
    connected=false;presence();
    if(initial) gate(errorText(err));
  } finally {
    if(version===generation){
      busy=false;
      if(needsSync) {needsSync=false;sync();}
    }
  }
}
async function start(key){
  if(!token) {gate('Bu pencereyi bağlamak için yerel eşleme kodunu gir.');return;}
  const version=++generation;
  events?.abort();
  clearTimeout(reconnect);
  connected=false;streaming=false;busy=false;needsSync=false;
  switching=false;resumeContact=undefined;
  if(profile!==key) {
    params.delete('to');
    params.set('profile',key);
    history.replaceState(null,'','/?'+params);
  }
  profile=key;
  directory=[]; me=null;
  leave();
  onlyNew=false;
  toggleFilter(false);
  $('unread').setAttribute('aria-pressed','false');
  gate('Sohbetler yükleniyor…');
  $('retry').hidden=true;
  await sync(true);
  if(version===generation && me) listen(version);
}
window.addEventListener('storage',e=>{if(e.key?.startsWith((direct?.namespace||'')+'seen:')) contacts();});
window.addEventListener('focus',()=>{markSeen();if(me && token && !streaming) sync();});
document.addEventListener('visibilitychange',()=>{if(!document.hidden && token && me) {markSeen();sync();}});
// Realtime carries individual changes. Refresh full snapshots less often
// while connected, but retain the short recovery interval on a lost stream.
let quietTicks=0;
setInterval(()=>{
  if(document.hidden || !me || !token || !enabled) return;
  if(direct && connected && streaming && ++quietTicks<4) return;
  quietTicks=0;
  sync();
},30000);
if (direct) {
  direct.connect(event=>{ if(me) acceptEvent(event); }, async target=>{
    if (target) params.set('to',target);
    token=true;
    await start(profile);
  });
} else start(profile);
