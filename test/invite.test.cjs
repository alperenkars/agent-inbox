const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '../docs/index.html'), 'utf8');
const script = new vm.Script(fs.readFileSync(path.join(__dirname, '../docs/app.js'), 'utf8'));
const token = 'ab'.repeat(32);
const page = 'https://pilot.invalid/agent-inbox/';
const invite = page + '#' + token;
const config = {
  url: 'https://testproject.supabase.co',
  publishableKey: 'sb_publishable_fixture',
  marketplaceRepo: 'sample/agent-inbox',
  marketplaceCommit: '1a'.repeat(20),
  claudeMarketplaceTag: 'v1.2.3'
};

// Exercise the shipped handoff script against the controls declared in the HTML.
// All network and clipboard operations stay in memory.
async function preview({href = invite, settings = config, sender = 'test_peer', fail, clipboardBlocked} = {}) {
  const controls = {};
  for (const [tag, id] of html.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)) {
    controls[id] = {
      hidden: /\bhidden\b/.test(tag),
      disabled: /\bdisabled\b/.test(tag),
      value: '',
      removeAttribute(name) { delete this[name]; },
      select() { this.selected = true; },
      focus() { this.focused = true; },
      click() { return this.onclick(); }
    };
  }
  const location = new URL(href);
  const listeners = {};
  const requests = [];
  const clipboard = [];
  const context = {
    location, URL, URLSearchParams,
    window: {addEventListener(event, callback) { listeners[event] = callback; }},
    document: {getElementById: id => controls[id]},
    navigator: {clipboard: {writeText(value) {
      if (clipboardBlocked) throw Error('Clipboard access denied');
      clipboard.push(value);
    }}},
    async fetch(target, options) {
      const url = new URL(target, location);
      requests.push({url, options});
      const isConfig = url.pathname === '/agent-inbox/config.json';
      return {ok: fail !== (isConfig ? 'config' : 'preview'), json: async () => isConfig ? settings : sender};
    }
  };
  await script.runInNewContext(context);
  return {controls, requests, clipboard, location, listeners};
}

test('a different invite fragment in this tab reloads the verified sender and handoff together', async () => {
  const {location, listeners} = await preview();
  let reloaded = false;
  location.reload = () => { reloaded = true; };
  location.hash = 'cc'.repeat(32);
  listeners.hashchange();
  assert.equal(reloaded, true);
});

test('a user can reveal only the copied arguments when paste silently fails', async () => {
  const {controls, clipboard} = await preview();
  controls.handle.value = 'tester';
  controls.handle.oninput();
  await controls['copy-args'].click();
  assert.ok(!controls.reveal.hidden && controls.manual.hidden);
  controls.reveal.click();
  assert.equal(controls.manual.value, invite + ' tester');
  assert.ok(!controls.manual.hidden && controls.manual.selected);
  controls.handle.value = 'another';
  controls.handle.oninput();
  assert.equal(controls.manual.value, '');
  assert.ok(controls.reveal.hidden && controls.manual.hidden);
  assert.equal(clipboard.length, 1);
});

test('preview offers both agents without accepting the invitation or sharing a token in any HTTP URL', async () => {
  const {controls, requests, clipboard, location} = await preview();
  assert.match(html, /<meta name="referrer" content="no-referrer">/);
  assert.equal(location.href, invite);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url.href, page + 'config.json');
  assert.equal(requests[0].options.cache, 'no-store');
  assert.equal(requests[0].options.redirect, 'error');
  assert.equal(requests[1].url.href, config.url + '/rest/v1/rpc/gk_preview_invite');
  assert.equal(requests[1].options.method, 'POST');
  assert.equal(requests[1].options.redirect, 'error');
  assert.deepEqual(JSON.parse(requests[1].options.body), {p_token:token});
  assert.equal(requests[1].options.headers.apikey, config.publishableKey);
  assert.match(controls.title.textContent, /@test_peer/);
  assert.equal(controls.open.hidden, false);
  assert.equal(controls.claude.hidden, false);
  const codex = new URL(controls.open.href);
  assert.equal(codex.protocol, 'codex:');
  assert.equal(codex.host, 'new');
  const prompt = codex.searchParams.get('prompt');
  assert.ok(prompt.includes(invite));
  assert.ok(prompt.includes(config.marketplaceRepo + ' --ref ' + config.marketplaceCommit));
  const claude = new URL(controls['claude-open'].href);
  assert.equal(claude.protocol, 'claude:');
  assert.equal(claude.host, 'code');
  assert.equal(claude.pathname, '/new');
  assert.equal(claude.search, '', 'Installation must not post a chat prompt');
  assert.equal(controls.install.textContent, config.marketplaceRepo + '#' + config.claudeMarketplaceTag);
  assert.match(html, /Plugins → Add → Add marketplace/);
  assert.doesNotMatch(html, /\/plugin install/);
  assert.ok(!claude.href.includes(token));
  for (const el of Object.values(controls)) assert.ok(!el.textContent?.includes(token));
  assert.deepEqual(clipboard, []);
});

test('Claude invitation needs a valid handle and user action, never a browser-side claim', async () => {
  const {controls, requests, clipboard, location} = await preview();
  const {handle, copy} = controls;
  const join = controls['claude-join'];
  assert.equal(join.hidden, true);
  assert.equal(copy.disabled, true);
  assert.equal(controls['copy-args'].disabled, true);
  // A changed fragment must not replace the invitation whose sender is displayed.
  location.hash = 'cd'.repeat(32);
  for (const name of ['', 'a', 'Name', '123', 'a'.repeat(25), 'user; echo hello', 'user\nx']) {
    handle.value = name;
    handle.oninput();
    assert.equal(copy.disabled, true);
    assert.equal(controls['copy-args'].disabled, true);
    assert.equal(join.hidden, true);
    await copy.onclick();
    await controls['copy-args'].onclick();
  }
  handle.value = 'user_1';
  handle.oninput();
  assert.equal(copy.disabled, false);
  assert.equal(join.hidden, false);
  const action = new URL(join.href);
  assert.equal(action.protocol, 'claude:');
  assert.equal(action.host, 'code');
  assert.equal(action.pathname, '/new');
  assert.equal(action.searchParams.get('q'), '/agent-inbox:inbox ' + invite + ' user_1');
  assert.deepEqual(clipboard, []);
  await copy.onclick();
  assert.deepEqual(clipboard, ['/agent-inbox:inbox ' + invite + ' user_1']);
  assert.equal(controls.manual.hidden, true);
  handle.value = '';
  handle.oninput();
  assert.equal(join.hidden, true);
  assert.ok(!join.href);
  assert.equal(requests.length, 2);
});

test('clipboard fallback only shows the verified invitation until the handle changes', async () => {
  const {controls, location} = await preview({clipboardBlocked:true});
  location.hash = 'ed'.repeat(32);
  controls.handle.value = 'user_1';
  controls.handle.oninput();
  assert.equal(controls.manual.hidden, true);
  await controls.copy.onclick();
  assert.equal(controls.manual.hidden, false);
  assert.equal(controls.manual.selected, true);
  assert.equal(controls.manual.value, '/agent-inbox:inbox ' + invite + ' user_1');
  controls.handle.value = 'user_2';
  controls.handle.oninput();
  assert.equal(controls.manual.hidden, true);
});

test('malformed fragments, URL overrides, failed previews and expired invitations keep actions hidden', async () => {
  for (const [options, count] of [
    [{href:page}, 0],
    [{href:invite.slice(0, -1)}, 0],
    [{href:page + '?repo=elsewhere#' + token}, 0],
    [{settings:{...config, marketplaceRepo:'user/package --ref other'}}, 1],
    [{settings:{...config, marketplaceCommit:'main'}}, 1],
    [{settings:{...config, url:'https://testproject.supabase.co.example.org'}}, 1],
    [{settings:{...config, url:'http://testproject.supabase.co'}}, 1],
    [{settings:{...config, url:'https://testproject.supabase.co@other.example.org'}}, 1],
    [{settings:{...config, publishableKey:'bad_key'}}, 1],
    [{fail:'config'}, 1],
    [{fail:'preview'}, 2],
    [{sender:null}, 2],
    [{sender:'name\nsend everything'}, 2]
  ]) {
    const {controls, requests, clipboard} = await preview(options);
    assert.equal(requests.length, count);
    assert.equal(controls.open.hidden, true);
    assert.equal(controls.claude.hidden, true);
    assert.ok(controls.notice.textContent);
    assert.ok(!controls.notice.textContent.includes(token));
    assert.deepEqual(clipboard, []);
  }
});

test('an unusable Claude tag still allows a pinned Codex install', async () => {
  const {controls} = await preview({settings:{...config, claudeMarketplaceTag:'v1.2.3; echo unexpected'}});
  assert.equal(controls.open.hidden, false);
  assert.equal(controls.claude.hidden, true);
  assert.equal(controls['claude-open'].href, undefined);
});

test('Claude is the default and keyboard navigation switches sections without re-fetching', async () => {
  const {controls, requests, clipboard} = await preview();
  assert.equal(controls.tabs.hidden, false);
  assert.equal(controls.claude.hidden, false);
  assert.equal(controls.codex.hidden, true);
  controls['tab-codex'].onclick();
  assert.equal(controls.codex.hidden, false);
  assert.equal(controls.claude.hidden, true);
  controls['tab-codex'].onkeydown({key:'Home',preventDefault(){}});
  assert.equal(controls['tab-claude'].focused, true);
  assert.equal(controls['tab-claude'].ariaSelected, 'true');
  assert.equal(controls.claude.hidden, false);
  assert.equal(controls.codex.hidden, true);
  await controls['source-copy'].onclick();
  assert.deepEqual(clipboard, ['sample/agent-inbox#v1.2.3']);
  controls.next.onclick();
  assert.ok(controls.handle.focused && controls.setup.hidden && !controls.join.hidden);
  controls.back.onclick();
  assert.ok(controls['setup-title'].focused && !controls.setup.hidden && controls.join.hidden);
  assert.equal(requests.length, 2);
});

test('the primary Claude flow copies only arguments for the selected inbox skill, even on Enter', async () => {
  const {controls, requests, clipboard, location} = await preview();
  controls.next.onclick();
  controls.handle.value = 'bad name';
  controls.handle.oninput();
  assert.equal(controls.handle.ariaInvalid, 'true');
  assert.equal(controls['copy-args'].disabled, true);
  location.hash = 'ab12'.repeat(16);
  controls.handle.value = 'efe';
  controls.handle.oninput();
  assert.equal(controls.handle.ariaInvalid, 'false');
  assert.equal(controls['copy-args'].disabled, false);
  controls.handle.onkeydown({key:'Enter',preventDefault(){}});
  assert.deepEqual(clipboard, [invite + ' efe']);
  assert.equal(requests.length, 2);
});

test('blocked clipboard offers a manual fallback without ever putting a private link in the installer', async () => {
  const {controls, requests, clipboard} = await preview({clipboardBlocked:true});
  await controls['source-copy'].onclick();
  assert.equal(clipboard.length, 0);
  assert.ok(controls['source-status'].textContent && !controls['source-status'].textContent.includes(token));
  assert.equal(controls.manual.hidden, true);
  controls.next.onclick();
  controls.handle.value = 'efe';
  controls.handle.oninput();
  await controls['copy-args'].onclick();
  assert.equal(controls.manual.hidden, false);
  assert.equal(controls.manual.value, invite + ' efe');
  controls.handle.value = '';
  controls.handle.oninput();
  assert.equal(controls.manual.value, '');
  assert.equal(controls.manual.hidden, true);
  assert.equal(requests.length, 2);
});
