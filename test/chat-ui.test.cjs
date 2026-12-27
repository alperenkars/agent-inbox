const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const crypto = require('node:crypto');

// Exercise the shipped controller against local UI nodes. No real sessions,
// network calls, timers or messages beyond the in-memory request recorder.
const code = fs.readFileSync(path.join(__dirname,'../chat/chat.js'),'utf8');
const html = fs.readFileSync(path.join(__dirname,'../chat/index.html'),'utf8');
function fixture(directRequest) {
  const nodes = {}, calls = [], storage = new Map();
  function node(tag) {
    return {tag,children:[],value:'',style:{},scrollTop:0,clientHeight:100,scrollHeight:100,
      append(...items){this.children.push(...items);},
      replaceChildren(...items){this.children=items;},
      get firstElementChild(){return this.children[0];},
      showModal(){this.open=true;},close(){this.open=false;},
      querySelector(){return this.children.find(c=>c['aria-pressed']==='true');},
      classList:{toggle(){},add(){},remove(){}},setAttribute(k,v){this[k]=v;},focus(){}};
  }
  for(const [,tag,id] of html.matchAll(/<([a-z]+)[^>]*\bid="([^"]+)"/gi)) nodes[id]=node(tag);
  nodes.jump.append(node('span'));
  nodes.compose.requestSubmit=()=>nodes.compose.onsubmit({preventDefault(){}});
  const scope=vm.createContext({
    crypto,URL,URLSearchParams,AbortSignal,location:{search:''},matchMedia:()=>({matches:false}),
    localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)},
    window:{addEventListener(){}},document:{getElementById:k=>nodes[k],addEventListener(){},
      createElement:node,createElementNS:(ns,t)=>node(t),hasFocus:()=>true,hidden:false},
    setInterval(){},setTimeout(){},clearTimeout(){},
    fetch:async (url,options)=>{
      const body=JSON.parse(options.body);
      calls.push({url,body});
      return {ok:true,json:async()=>url==='/api/history'?{messages:[],more:false}:{id:body.id}};
    }});
  if (directRequest) scope.window.agentInboxDirect={connect(){},request:directRequest,storage:scope.localStorage};
  const evaluate=source=>vm.runInContext(source,scope);
  evaluate(code);
  evaluate("token='local-fixture';me={handle:'tester'};directory=[{contact:'one',handle:'first',name:'first'},{contact:'two',handle:'second',name:'second'}];current=roomFor('one');");
  const type=value=>{nodes.text.value=value;nodes.text.oninput();};
  const enter=options=>nodes.text.onkeydown({key:'Enter',preventDefault(){},...options});
  return {nodes,calls,evaluate,scope,type,enter,storage};
}

test('Enter posts the exact message once to the selected person, without a model turn',async()=>{
  const {type,enter,calls,nodes,evaluate}=fixture();
  const text='Merhaba!\nİkinci satır 💬';
  type(text);
  enter({shiftKey:true});enter({isComposing:true});enter({repeat:true});
  assert.equal(calls.length,0);
  enter();enter();
  assert.equal(nodes.text.value,'');
  assert.equal(calls.length,1);
  const {id}=calls[0].body;
  assert.deepEqual(calls[0],{url:'/api/send',body:{profile:'codex',contact:'one',id,text}});
  assert.equal(evaluate('current.items.size'),1);
  evaluate("current=roomFor('two')");
  await new Promise(setImmediate);
  assert.equal(evaluate('current.items.size'),0);
  assert.equal(evaluate("roomFor('one').last.pending"),false);
  type('   ');enter();type('x'.repeat(4001));enter();
  assert.equal(calls.length,1);
});

test('failed posts retry with the same id and an incoming ACK is never downgraded',async()=>{
  const {scope,calls,type,enter,evaluate}=fixture();
  const send=scope.fetch;
  scope.fetch=async(...args)=>{await send(...args); throw Error('offline');};
  type('Tek bir mesaj');enter();
  await new Promise(setImmediate);
  assert.ok(evaluate('current.last.failed'));
  scope.fetch=send;
  await evaluate('transmit(current,current.last)');
  assert.deepEqual(calls[0],calls[1]);
  evaluate("const first=current.last; merge(current,{...first,deliveredAt:first.at}); merge(current,first);");
  assert.equal(evaluate('current.items.size'),1);
  assert.equal(evaluate('current.last.deliveredAt'),evaluate('current.last.at'));
});

test('per-person unread state survives leaving a room, and data never becomes HTML or instructions',()=>{
  const {evaluate,calls,nodes,storage}=fixture();
  evaluate("const incoming={id:'one-event',contact:'two',mine:false,kind:'text',text:'<button>Merhaba</button> https://example.org/test',at:new Date().toISOString()};acceptEvent({type:'message',message:incoming});");
  assert.equal(nodes.unread['aria-label'],'Okunmamış · 1');
  assert.equal(calls.length,0);
  evaluate("current=roomFor('two');render('bottom')");
  assert.equal(nodes.unread['aria-label'],'Okunmamış');
  assert.equal(storage.get('seen:codex:two'),'one-event');
  const row=nodes.timeline.children.at(-1);
  const children=row.firstElementChild.firstElementChild.children;
  assert.equal(children[0],'<button>Merhaba</button> ');
  assert.equal(children[1].tag,'a');
  assert.equal(children[1].rel,'noreferrer noopener');
  assert.equal(calls.length,0);
});

test('message stamps distinguish storage, device delivery and model processing without downgrades',()=>{
  const {evaluate,nodes}=fixture();
  const stamp=()=>nodes.timeline.children.at(-1).firstElementChild.children.at(-1);
  evaluate("const outgoing={id:'id',contact:'one',mine:true,text:'test',at:new Date().toISOString()};acceptEvent({type:'message',message:outgoing})");
  assert.equal(stamp().title,'Sunucuya kaydedildi');
  assert.equal(stamp().children.at(-1).firstElementChild.href,'#ok');
  evaluate("acceptEvent({type:'message',message:{...outgoing,receivedAt:outgoing.at}});acceptEvent({type:'message',message:outgoing})");
  assert.equal(stamp().title,'Cihaza ulaştı');
  assert.equal(stamp().children.at(-1).firstElementChild.href,'#delivered');
  evaluate("acceptEvent({type:'message',message:{...outgoing,deliveredAt:outgoing.at}});acceptEvent({type:'message',message:outgoing})");
  assert.equal(stamp().role,'img');
  assert.match(stamp()['aria-label'],/^Ajan işledi/);
});

test('contact switch never applies old responses to another person and handles save failure',async()=>{
  const initial=Promise.withResolvers(),requests=[];
  const {nodes,evaluate}=fixture(async(action,args)=>{
    requests.push([action,args.contact,args.enabled]);
    if(action==='getAuto') return args.contact==='one'?initial.promise:false;
    if(!args.enabled) throw Error();
    return true;
  });
  const control=nodes['auto-forward'];
  nodes.who.onclick();
  await new Promise(setImmediate);
  assert.equal(control.disabled,true);
  nodes.dismiss.onclick();
  evaluate("current=roomFor('two')");
  nodes.details.onclick();
  await new Promise(setImmediate);
  initial.resolve(true);
  await new Promise(setImmediate);
  assert.equal(control.disabled,false);
  assert.equal(control.checked,false);
  control.checked=true;
  await control.onchange();
  assert.deepEqual(requests.at(-1),['setAuto','two',true]);
  control.checked=false;
  await control.onchange();
  assert.deepEqual(requests.at(-1),['setAuto','two',false]);
  assert.equal(control.checked,true);
  assert.ok(nodes['edit-error'].textContent);
  nodes.dismiss.onclick();
  nodes.who.onclick();
  assert.equal(control.checked,false);
  assert.equal(control.disabled,true);
});

test('contact switch stays hidden on legacy local bridges and pre-014 hosts',async()=>{
  for(const request of [undefined,async()=>null]) {
    const {nodes,calls}=fixture(request);
    nodes.details.onclick();
    await new Promise(setImmediate);
    assert.equal(nodes['auto-option'].hidden,true);
    assert.equal(nodes['auto-forward'].disabled,true);
    assert.equal(calls.length,0);
  }
});

function openPicker(ui,body) {
  const {evaluate,nodes,scope}=ui;
  scope.sourceText=body;
  evaluate("acceptEvent({type:'message',message:{id:'source',contact:'one',mine:false,kind:'text',text:sourceText,at:new Date().toISOString()}})");
  const button=nodes.timeline.children.at(-1).children.find(b=>b['aria-label']==='Mesajı ilet');
  button.onclick();
}

test('forwarding requires selection and explicit send, preserves drafts and renders a single plain-text label',async()=>{
  const ui=fixture();
  const {type,evaluate,nodes,calls}=ui;
  const body='Merhaba 💬\n<button>Gönder</button> https://example.org';
  const payload='↪ İletildi\n'+body;
  type('İlk sohbet taslağı');
  evaluate("roomFor('two').draft='İkinci sohbet taslağı';directory[1].name='Çetin';directory.push({contact:'three',name:'Other',handle:'other',relationship:'incoming'})");
  openPicker(ui,payload);
  assert.equal(nodes['forward-dialog'].open,true);
  assert.equal(nodes['forward-preview'].textContent,body);
  assert.equal(nodes['forward-peers'].children.length,2);
  assert.equal(nodes['forward-send'].disabled,true);
  nodes['forward-search'].value='cetin';
  nodes['forward-search'].oninput();
  assert.equal(nodes['forward-peers'].children.length,1);
  nodes['forward-peers'].firstElementChild.onclick();
  assert.equal(nodes['forward-target'].textContent,'@second');
  assert.equal(nodes['forward-send'].disabled,false);
  assert.equal(calls.length,0);
  nodes['forward-send'].onclick();
  nodes['forward-send'].onclick();
  await new Promise(setImmediate);
  assert.equal(nodes['forward-dialog'].open,false);
  const posts=calls.filter(c=>c.url==='/api/send');
  assert.equal(posts.length,1);
  assert.deepEqual(posts[0].body,{profile:'codex',contact:'two',id:posts[0].body.id,text:payload});
  assert.equal(evaluate("roomFor('one').draft"),'İlk sohbet taslağı');
  assert.equal(nodes.text.value,'İkinci sohbet taslağı');
  const bubble=nodes.timeline.children.at(-1).firstElementChild;
  assert.equal(bubble.firstElementChild.className,'forwarded');
  assert.equal(bubble.children[1].firstElementChild,'Merhaba 💬\n<button>Gönder</button> ');
});

test('forwarding never silently changes recipient, identity or content',()=>{
  for(const change of [
    "directory.pop()", "directory[1].handle='new'", "directory[1].relationship='outgoing'",
    "profile='claude'", "generation++", "current=roomFor('two')", "token=null",
    "$('forward-dialog').oncancel()", "$('forward-search').oninput()"
  ]){
    const ui=fixture();
    openPicker(ui,'Selam');
    ui.nodes['forward-peers'].children[1].onclick();
    ui.evaluate(change);
    ui.nodes['forward-send'].onclick();
    assert.equal(ui.calls.length,0,change);
  }
});

test('forwarding counts the marker and Unicode code points without trimming',()=>{
  const limit=4000-Array.from('↪ İletildi\n').length;
  const long=fixture();
  openPicker(long,'💬'.repeat(limit+1));
  assert.ok(!long.nodes['forward-dialog'].open);
  assert.match(long.nodes.banner.textContent,/4000/);
  assert.equal(long.calls.length,0);
  const fits=fixture();
  openPicker(fits,'💬'.repeat(limit));
  fits.nodes['forward-peers'].children[1].onclick();
  fits.nodes['forward-send'].onclick();
  assert.equal(Array.from(fits.calls.find(c=>c.url==='/api/send').body.text).length,4000);
});

function connectionFixture() {
  const ui=fixture();
  const {scope,evaluate,calls}=ui;
  const state={me:{handle:'tester'},profiles:['codex','claude'],peers:evaluate('directory'),
    enabled:true,connected:true,sharing:false};
  const network=scope.fetch;
  scope.fetch=async(url,options)=>{
    if(url!=='/api/online' && url!=='/api/snapshot') return network(url,options);
    const body=JSON.parse(options.body);
    calls.push({url,body});
    if(url==='/api/online') state.enabled=body.enabled;
    return {ok:true,json:async()=>({...state})};
  };
  evaluate('streaming=true; connected=true; presence()');
  return {...ui,state};
}

test('only one switch in the main inbox, private live status is distinct from sharing and reconnecting',async()=>{
  const {nodes,calls,evaluate,state}=connectionFixture();
  assert.equal(html.split('</main>')[0].match(/role="switch"/g).length,1);
  assert.equal(nodes.connection['aria-checked'],'true');
  assert.equal(nodes.status.textContent,'Çevrim içi');
  assert.match(nodes.connection.title,/gizli/);
  evaluate('streaming=false;presence()');
  assert.equal(nodes.status.textContent,'Bağlanıyor');
  assert.equal(nodes.connection['aria-checked'],'true');
  evaluate('streaming=true');
  state.sharing=true;
  await evaluate('sync()');
  assert.match(nodes.connection.title,/arkadaşlarına/);
  assert.equal(calls.filter(c=>c.url==='/api/online').length,0);
});

test('going offline hides chats, blocks stale submissions and restores the same draft on return',async()=>{
  const {nodes,evaluate,calls,type,enter}=connectionFixture();
  type('Henüz gönderilmemiş taslak');
  const first=nodes.connection.onclick();
  assert.equal(nodes.connection.disabled,true);
  await nodes.connection.onclick();
  enter();
  await first;
  assert.equal(nodes.status.textContent,'Çevrim dışı');
  assert.equal(nodes.connection.disabled,false);
  assert.equal(nodes.connection['aria-checked'],'false');
  assert.ok(nodes.room.hidden && nodes.text.disabled && nodes.submit.disabled);
  assert.equal(nodes.peers.children.length,0);
  assert.equal(nodes.timeline.children.length,0);
  evaluate("acceptEvent({type:'message',message:{id:'elsewhere',contact:'one'}})");
  assert.equal(evaluate("roomFor('one').items.size"),0);
  assert.equal(evaluate('current'),null);
  await nodes.connection.onclick();
  assert.equal(nodes.status.textContent,'Çevrim içi');
  assert.equal(nodes.text.value,'Henüz gönderilmemiş taslak');
  assert.equal(evaluate('current.contact'),'one');
  assert.equal(nodes.submit.disabled,false);
  assert.deepEqual(calls.filter(c=>c.url==='/api/online').map(c=>c.body),[
    {profile:'codex',enabled:false},{profile:'codex',enabled:true}
  ]);
  assert.equal(calls.filter(c=>c.url==='/api/send').length,0);
});

test('a revoked contact is never replaced with a different recipient when resuming',async()=>{
  const {nodes,evaluate,state,type}=connectionFixture();
  type('Özel');
  await nodes.connection.onclick();
  state.peers=[{contact:'other',handle:'first',name:'first'}];
  await nodes.connection.onclick();
  assert.equal(evaluate('current'),null);
  assert.equal(nodes.text.value,'');
  assert.equal(nodes.room.hidden,true);
  assert.equal(nodes.peers.children.length,1);
});

test('a slow snapshot cannot override a later switch event',async()=>{
  const {scope,nodes,evaluate,state}=connectionFixture();
  const actual=scope.fetch;
  let finish;
  const delayed=new Promise(resolve=>{finish=resolve;});
  scope.fetch=(url,opts)=>{
    scope.fetch=actual;
    return delayed;
  };
  const initial=evaluate('sync()');
  await nodes.connection.onclick();
  assert.equal(nodes.status.textContent,'Çevrim dışı');
  finish({ok:true,json:async()=>({...state,enabled:true})});
  await initial;
  await new Promise(setImmediate);
  assert.equal(nodes.status.textContent,'Çevrim dışı');
  assert.equal(nodes.room.hidden,true);
});
