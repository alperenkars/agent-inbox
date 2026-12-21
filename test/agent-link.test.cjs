const {test} = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {mountAgentLink} = require('../hosted/agent-link.js');
const packageUrl = 'https://alperenkars.github.io/agent-inbox/npm/agent-inbox-0.8.0-beta.1.tgz';
const code = 'bd'.repeat(32);

// No real Supabase account, local server, clipboard, or agent used.
function fixture(options = {}) {
  const nodes = {}, clipboard = [], timers = new Map(), requests = [], rpc = [];
  let challenge, pagehide;
  const win = {
    crypto,
    addEventListener(event, fn) { if (event === 'pagehide') pagehide = fn; },
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    navigator: {clipboard: {writeText(value) {
      challenge = value.match(/--pair ([a-f0-9]{32})\b/)[1];
      if (options.denied) throw Error();
      clipboard.push(value);
    }}},
    async fetch(url, request) {
      requests.push({url, ...request});
      const ready = {challenge, agent: options.slot || 'codex'};
      const data = request.method === 'GET'
        ? {...ready, ...options.ready} : options.result ?? {ok: true};
      return {ok: true, async json() { return data; }};
    }
  };
  const doc = {
    defaultView: win,
    getElementById(id) { return nodes[id]; },
    createElement() {
      return {
        ownerDocument: doc, textContent: '', setAttribute(k, v) { this[k] = v; },
        append(...children) { for (const child of children) nodes[child.id] = child; },
        after(child) { this.next = nodes[child.id] = child; },
        showModal() { this.open = true; },
        close() { this.open = false; this.onclose?.(); },
        select() { this.selected = true; }, focus() {}
      };
    }
  };
  doc.body = doc.createElement();
  const dialog = doc.createElement();
  nodes['make-invite'] = doc.createElement();
  const db = {async rpc(name) { rpc.push(name); return options.rpc?.() ?? {data: code}; }};
  mountAgentLink({db, profile: {handle: 'test_user'}, owner: options.owner ?? true,
    dialog, slot: options.slot, packageUrl: options.packageUrl ?? packageUrl, initial: options.initial, network: options.network});
  assert.equal(nodes['make-invite'].next, nodes['link-agent']);
  const click = id => nodes[id].onclick();
  const tick = ms => {
    const timer = [...timers].find(([, delay]) => ms === delay)?.[0];
    assert.ok(timer);
    timers.delete(timer);
    return timer();
  };
  if (!nodes['agent-link'].open) click('link-agent');
  return {nodes, rpc, requests, clipboard, timers, tick, click, pagehide,
    copy: () => click('agent-copy'), get challenge() { return challenge; }};
}

test('setup launched from GitHub requests consent before loopback, never copies a code', async () => {
  const challenge='ad'.repeat(16);
  for (const slot of ['codex','claude']) {
    const f=fixture({initial:'setup='+challenge,slot,ready:{challenge}});
    assert.equal(f.nodes['agent-copy'].textContent,'Bu cihazı bağla');
    assert.equal(f.rpc.length+f.requests.length+f.clipboard.length,0);
    await f.copy();
    assert.equal(f.clipboard.length,0);
    assert.equal(f.requests.length,2);
    assert.equal(f.nodes['agent-note'].textContent,'Hesap eşlendi.');
  }
  const bad=fixture({initial:'setup='+challenge,ready:{challenge:'ca'.repeat(16)}});
  await bad.copy();
  assert.equal(bad.rpc.length,0);
  bad.click('agent-close');
  bad.click('link-agent');
  assert.equal(bad.nodes['agent-choices'].hidden,false);
  assert.equal(bad.nodes['agent-copy'].textContent,'Kurulum isteğini kopyala');
});

test('the authorized action shares only a challenge and sends the code directly to the local installer', async () => {
  const f = fixture();
  assert.equal(f.nodes['agent-codex']['aria-pressed'], 'true');
  assert.equal(f.nodes['agent-source'].textContent, packageUrl);
  assert.match(f.nodes['agent-info'].textContent, /npm/);
  assert.equal(f.requests.length + f.rpc.length + f.clipboard.length, 0);
  await Promise.all([f.copy(), f.copy()]);
  assert.equal(f.clipboard.length, 1);
  assert.ok(f.clipboard[0].endsWith('npx --yes ' + packageUrl + ' codex --pair ' + f.challenge));
  assert.ok(!f.clipboard[0].includes(code));
  assert.deepEqual(f.rpc, ['gk_new_device_code']);
  assert.deepEqual(f.requests.map(r => [r.method, r.url]), [
    ['GET', 'http://127.0.0.1:43189/ready'], ['POST', 'http://127.0.0.1:43189/pair']
  ]);
  for (const req of f.requests) {
    assert.equal(req.redirect, 'error');
    assert.equal(req.credentials, 'omit');
    assert.equal(req.cache, 'no-store');
  }
  assert.equal(f.requests[0].body, undefined);
  assert.deepEqual(JSON.parse(f.requests[1].body), {challenge: f.challenge, code, handle: 'test_user'});
  assert.equal(f.nodes['agent-note'].textContent, 'Hesap eşlendi.');
  assert.equal(f.timers.size, 0);
});

test('Claude defaults to Monitor and clipboard fallback exposes only the safe prompt', async () => {
  const f = fixture({slot: 'claude', denied: true, ready: {challenge: 'mismatch'}});
  assert.equal(f.nodes['agent-claude']['aria-pressed'], 'true');
  await f.copy();
  const area = f.nodes['agent-manual'];
  assert.equal(area.selected, true);
  assert.ok(area.value.includes('npx --yes ' + packageUrl + ' monitor --pair ' + f.challenge));
  assert.match(area.value, /Monitor.*1800000/);
  assert.match(area.value, /ALINDI <UUID>/);
  assert.match(area.value, /runner\.cjs ack <UUID>/);
  assert.ok(!area.value.includes(code));
  f.click('agent-close');
  assert.equal(area.value, '');
  assert.equal(f.timers.size + f.rpc.length, 0);
});

test('wrong agent or challenge never issues a code, countdown expires and retry uses a new challenge', async () => {
  const opts = {ready: {challenge: 'no'}};
  const f = fixture(opts);
  await f.copy();
  const first = f.challenge;
  opts.ready = {agent: 'claude'};
  await f.tick(1500);
  assert.equal(f.requests.length, 2);
  assert.equal(f.rpc.length, 0);
  await f.tick(300000);
  assert.equal(f.timers.size, 0);
  f.click('agent-claude');
  await f.copy();
  assert.notEqual(f.challenge, first);
  assert.deepEqual(f.rpc, ['gk_new_device_code']);
  assert.equal(f.timers.size, 0);
});

test('a secondary profile or an untrusted package can never authorize setup', async () => {
  for (const opts of [{owner: false}, {packageUrl: packageUrl + ';id'},
    {packageUrl: packageUrl + '?other'}, {packageUrl: 'https://example.org/pkg.tgz'}]) {
    const f = fixture(opts);
    if (!opts.owner && !opts.packageUrl) assert.match(f.nodes['agent-info'].textContent, /İlk cihazından/);
    assert.equal(f.nodes['agent-copy'].hidden, true);
    await f.copy();
    assert.equal(f.requests.length + f.rpc.length + f.clipboard.length, 0);
  }
});

test('closing or navigating while the code is being issued prevents a late POST', async () => {
  for (const event of ['close', 'pagehide']) {
    let resolve;
    const f = fixture({rpc: () => new Promise(r => { resolve = r; })});
    const done = f.copy();
    await new Promise(setImmediate);
    if (event === 'close') f.nodes['agent-link'].close();
    else f.pagehide();
    resolve({data: code});
    await done;
    assert.equal(f.requests.length, 1);
    assert.ok(f.requests[0].signal.aborted);
    assert.equal(f.timers.size, 0);
  }
});

test('invalid codes and unsuccessful responses fail without exposing the code, then allow retry', async () => {
  for (const opts of [{rpc: () => ({data: 'no'})}, {result: {ok: 'true'}}]) {
    const f = fixture(opts);
    await f.copy();
    assert.equal(f.requests.length, opts.rpc ? 1 : 2);
    assert.equal(f.nodes['agent-copy'].disabled, false);
    assert.equal(f.nodes['agent-note'].textContent, 'Bağlantı kurulamadı.');
    assert.equal(f.timers.size, 0);
  }
});

test('a denied loopback permission ends the attempt without issuing a code',async () => {
  const f=fixture();
  const win=f.nodes['agent-copy'].ownerDocument.defaultView;
  win.navigator.permissions={query:async()=>({state:'denied'})};
  win.fetch=async()=>{throw Error('permission denied');};
  await f.copy();
  assert.match(f.nodes['agent-note'].textContent,/Yerel bağlantı izni kapalı/);
  assert.equal(f.nodes['agent-copy'].disabled,false);
  assert.equal(f.rpc.length,0);
  assert.equal(f.timers.size,0);
});

test('private network prompts select only that network and reject a matching challenge from any other network',async()=>{
  const ref='abcdefghijklmnopqrst';
  const network={id:ref+'.sb_publishable_'+'z'.repeat(30)};
  for (const slot of ['codex','claude']) {
    const f=fixture({slot,network,ready:{networkRef:ref}});
    await f.copy();
    const prompt=f.clipboard[0];
    assert(prompt.includes(' --network '+network.id+' '+(slot==='claude'?'monitor':'codex')+' --pair '));
    if(slot==='claude')assert(prompt.includes('/connect/'+ref+'/claude/runner.cjs --network '+ref+' ack <UUID>'));
    assert(!prompt.includes(code));
    assert.deepEqual(f.rpc,['gk_new_device_code']);
    for(const bad of [undefined,'z'.repeat(20)]) {
      const mismatch=fixture({slot,network,ready:{networkRef:bad}});
      await mismatch.copy();
      assert.equal(mismatch.rpc.length,0);
      mismatch.click('agent-close');
    }
  }
  assert.throws(()=>fixture({network:{id:network.id+';bad'}}),/geçersiz/);
});
