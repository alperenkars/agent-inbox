const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');

const read = name => fs.readFileSync(path.resolve(__dirname, '../hosted', name), 'utf8');
const controller = read('connect.js').replace(/^import .*;$/gm, '');
const signup = read('signup.js').replace(/^export .*;$/gm, '');
const next = () => new Promise(resolve => setImmediate(resolve));

// Exercise the actual form controller, including the existing invitation and
// device branches, without sending any requests or creating real accounts.
async function fixture(opts = {}) {
  const nodes = {};
  function element() {
    return {value: '', hidden: false, textContent: '', focus() {}, close() {}, append(child) {
      nodes[child.id] = child;
    }};
  }
  for (const [,id] of read('welcome.html').matchAll(/id="([^"]+)"/g)) nodes[id] = element();
  for (const id of ['note','gate','app','add-peer','retry']) nodes[id] = element();
  const uid = randomUUID();
  const calls = [], ready = [], linked = [];
  let authenticated = !!opts.profile;
  let profile = opts.profile ? {id: uid, handle: 'existing'} : null;
  const current = () => ({data:{session:authenticated ? {user:{id:uid}} : null}});
  const db = {
    auth:{
      getSession:async () => current(),
      signInAnonymously:async () => { calls.push(['auth']); authenticated=true; return current(); },
      onAuthStateChange() {}
    },
    from(table) {
      assert.equal(table, 'gk_profiles');
      return {select:() => ({maybeSingle:async () => ({data:profile})})};
    },
    async rpc(name, args) {
      calls.push([name, {...args}]);
      if (name === 'gk_preview_invite') return {data:'friend'};
      if (name === 'gk_link_device') {
        profile = {id:randomUUID(), handle:'owner'};
        return {data:profile.id};
      }
      if (opts.error) return {error:{code:opts.error, message:'private detail'}};
      profile = {id:uid, handle:args.p_handle};
      return {data:opts.mismatch ? randomUUID() : uid};
    }
  };
  const window = {localStorage:opts.temporary ? undefined : {getItem() {}}};
  window.parent = window;
  const context = vm.createContext({
    document:{getElementById:id => nodes[id], createElement:element},
    INBOX_START:!opts.legacy, INBOX_SIGNUP:!opts.inviteOnly, window, location:{hash:opts.hash || '', search:opts.search||''}, history:{replaceState() {}},
    panelNetwork:require('../hosted/network.js').panelNetwork, INBOX_NETWORK:!!opts.custom,
    limitMessage:require('../hosted/limits.js').limitMessage,
    enrollment:{signIn:(db,trap)=>trap ? {error:{code:'PT429'}} : db.auth.signInAnonymously()},
    URL, URLSearchParams, url:'', publishableKey:'', clearTimeout, createClient:() => db,
    openStore:async () => ({}),
    require(module) {
      if (module === './signup.js') return vm.runInContext('(()=>{' + signup + ';return {setupSignup,register};})()', context);
      assert.equal(module, './agent-link.js');
      return {mountAgentLink:({owner}) => linked.push(owner)};
    }
  });
  vm.runInContext(controller, context);
  window.agentInboxDirect.connect(() => {}, target => ready.push(target));
  await next();
  const submit = async () => { nodes.enroll.onsubmit({preventDefault() {}}); await next(); };
  return {nodes, calls, ready, linked, submit};
}

test('fresh startup requires explicit signup and a valid handle, then enables agent linking', async () => {
  const {nodes,calls,submit,linked} = await fixture();
  assert.equal(nodes.signup.hidden, false);
  assert.equal(nodes.signup.type, 'button');
  nodes.signup.onclick();
  assert.equal(nodes.entry.hidden, true);
  assert.equal(nodes.handle.required, true);
  assert.equal(nodes.join.textContent,'Hesap oluştur');
  nodes.handle.value = '0 tests';
  await submit();
  assert.match(nodes.note.textContent, /2–24/);
  assert.deepEqual(calls, []);
  nodes.handle.value = ' @Fresh_User ';
  await Promise.all([submit(),submit()]);
  assert.deepEqual(calls,[['auth'],['gk_signup',{p_handle:'fresh_user'}]]);
  assert.deepEqual(linked,[true]);
  assert.equal(nodes.enroll.hidden,true);
});

test('cancel clears the name and allows existing device pairing without signup', async () => {
  const {nodes,calls,submit,linked} = await fixture();
  nodes.signup.onclick();
  nodes.handle.value = 'discard';
  nodes.cancel.onclick();
  assert.equal(nodes.handle.value,'');
  assert.equal(nodes.entry.required,true);
  assert.equal(nodes.signup.hidden,false);
  nodes.entry.value='a'.repeat(64);
  await submit();
  assert.deepEqual(calls.map(x=>x[0]),['auth','gk_link_device']);
  assert.deepEqual(linked,[false]);
});

test('invite signup still previews and explicitly claims the invitation', async () => {
  const {nodes,submit,calls,ready} = await fixture({hash:'#'+'a'.repeat(64)});
  assert.equal(nodes.signup.hidden,true);
  assert.equal(nodes.join.textContent,'Kabul et');
  assert.deepEqual(calls.map(x=>x[0]),['gk_preview_invite']);
  nodes.handle.value='new_friend';
  await submit();
  assert.deepEqual(calls.map(x=>x[0]),['gk_preview_invite','auth','gk_claim_invite']);
  assert.deepEqual(ready,['friend']);
});

test('existing profiles, legacy panel and temporary storage do not create accounts', async () => {
  const locked=await fixture({inviteOnly:true});
  locked.nodes.signup.onclick();
  assert.equal(locked.nodes.signup.hidden,true);
  assert.equal(locked.nodes.handle.hidden,true);
  assert.deepEqual(locked.calls,[]);
  const existing = await fixture({profile:true});
  existing.nodes['accept-invite'].onclick();
  assert.equal(existing.nodes.signup.hidden,true);
  assert.deepEqual(existing.calls,[]);
  const legacy = await fixture({legacy:true});
  assert.equal(legacy.nodes.signup,undefined);
  const temporary = await fixture({temporary:true});
  temporary.nodes.signup.onclick();
  assert.match(temporary.nodes.note.textContent,/saklanabildiği/);
  assert.deepEqual(temporary.calls,[]);
});

test('registration failures stay recoverable without exposing server details', async () => {
  for(const [error,message] of [['23505',/alınmış/], ['22023',/Geçerli/], ['42501',/başka/],
    ['PT429',/sınırına/], ['PGRST202',/Davetle/], ['42883',/Davetle/], ['other',/Tekrar dene/]]) {
    const opts = {error};
    const {nodes,calls,submit,ready} = await fixture(opts);
    nodes.signup.onclick();
    nodes.handle.value='candidate';
    await submit();
    assert.match(nodes.note.textContent,message);
    assert.doesNotMatch(nodes.note.textContent,/private detail/);
    assert.equal(nodes.join.disabled,false);
    assert.deepEqual(ready,[]);
    opts.error=null;
    nodes.handle.value='retry_name';
    await submit();
    assert.equal(calls.filter(([name])=>name==='auth').length,1);
    assert.equal(ready.length,1);
  }
});

test('mismatched owner identifier cannot open a linked panel', async () => {
  const {nodes,submit,ready} = await fixture({mismatch:true});
  nodes.signup.onclick();
  nodes.handle.value='candidate';
  await submit();
  assert.match(nodes.note.textContent,/doğrulanamadı/);
  assert.deepEqual(ready,[]);
});

test('a private network gate discloses the project, blocks foreign links and keeps the invite within that project',async()=>{
  const ref='a'.repeat(20);
  const search='?network='+ref+'.sb_publishable_'+'z'.repeat(30);
  const {nodes,submit,calls}=await fixture({custom:true,search});
  assert.match(nodes['network-info'].textContent,new RegExp(ref));
  nodes.entry.value='https://alperenkars.github.io/agent-inbox/start/#'+'a'.repeat(64);
  await submit();
  assert.equal(calls.length,0);
  nodes.entry.value='https://alperenkars.github.io/agent-inbox/network/'+search+'#'+'a'.repeat(64);
  await submit();
  assert.equal(calls[0][0],'gk_preview_invite');
  nodes.website.value='robot';
  nodes.handle.value='new_peer';
  await submit();
  assert.equal(calls.length,1);
  assert.match(nodes.note.textContent,/sınırına/);
});
