'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {createClient} = require('@supabase/supabase-js');
const {linkDevice, verifyDevice} = require('../src/link-device.cjs');

const code = '0123456789abcdef'.repeat(4);
function fixture() {
  const deviceId = randomUUID();
  const owner = {id:randomUUID(), handle:'test_user'};
  const cfg = {...owner, deviceId};
  const session = {user:{id:deviceId}, access_token:'private-session'};
  const state = {session:null, profile:null, calls:[], signups:0};
  const db = {
    auth:{
      async getSession() { return {data:{session:state.session}}; },
      async signInAnonymously() {
        state.signups++;
        state.session = session;
        return {data:{session}};
      }
    },
    from(table) {
      return {select(columns) {
        return {async maybeSingle() {
          state.calls.push([table, columns]);
          return {data:state.profile};
        }};
      }};
    },
    async rpc(name, args) {
      if (['gk_begin_enrollment','gk_begin_verified_enrollment'].includes(name)) return {error:{code:'PGRST202'}};
      state.calls.push([name, args]);
      state.profile = owner;
      return {data:owner.id};
    }
  };
  return {db, cfg, session, owner, state};
}

test('fresh pairing separates Auth UID from profile ID and verifies both on restart', async () => {
  const {db, cfg, state} = fixture();
  assert.deepEqual(await linkDevice(db, code, {expectedHandle:'@Test_User'}), cfg);
  assert.deepEqual(state.calls, [
    ['gk_profiles','id,handle'], ['gk_link_device',{p_code:code}], ['gk_profiles','id,handle']
  ]);
  assert.deepEqual(await verifyDevice(db, {...cfg, key:'private'}), cfg);
  assert.equal(state.signups, 1);
});

test('unpaired existing session is reused, overlapping calls cannot sign up twice', async () => {
  const {db, cfg, session, state} = fixture();
  state.session = session;
  const first = linkDevice(db, code);
  await assert.rejects(linkDevice(db, code), /başlatıldı/);
  assert.deepEqual(await first, cfg);
  assert.equal(state.signups, 0);
});

test('invalid inputs and failed session lookups never create a session or redeem a code', async () => {
  const {db, state} = fixture();
  for (const invalid of [null, [code], code.toUpperCase(), code+'\n', code.slice(1), '#'+code]) {
    await assert.rejects(linkDevice(db, invalid), /Geçersiz cihaz kodu/);
  }
  for (const expectedHandle of [null, ['test_user'], '', 'bad username', 'a']) {
    await assert.rejects(linkDevice(db, code, {expectedHandle}), /Geçersiz kullanıcı adı/);
  }
  for (const response of [{data:{}}, {data:{session:{}}}, {data:{session:null}, error:Error(code)}]) {
    db.auth.getSession = async () => response;
    await assert.rejects(linkDevice(db, code), /oturumu doğrulanamadı/);
  }
  assert.equal(state.signups, 0);
  assert.deepEqual(state.calls, []);
});

test('an owner profile or a different linked profile never gets replaced', async () => {
  const {db, owner, session, state} = fixture();
  state.session = session;
  state.profile = {...owner,id:session.user.id};
  await assert.rejects(linkDevice(db, code, {expectedHandle:owner.handle}), /zaten/);
  state.profile = owner;
  await assert.rejects(linkDevice(db, code), /zaten/);
  await assert.rejects(linkDevice(db, code, {expectedHandle:'other'}), /zaten/);
  assert.ok(state.calls.every(([name]) => name === 'gk_profiles'));
});

test('a lost reply can recover the named device without replaying the consumed code', async () => {
  const {db, cfg, owner, state} = fixture();
  let attempts = 0;
  db.rpc = async name => {
    if(['gk_begin_enrollment','gk_begin_verified_enrollment'].includes(name))return {error:{code:'PGRST202'}};
    attempts++;
    state.profile = owner;
    throw Error('private-session ' + code);
  };
  await assert.rejects(linkDevice(db, code), err =>
    !err.stack.includes(code) && !err.stack.includes('private-session') && !err.cause);
  assert.deepEqual(await linkDevice(db, code, {expectedHandle:owner.handle}), cfg);
  assert.equal(attempts, 1);
  assert.equal(state.signups, 1);
});

test('expired codes do not expose RPC details or prevent a fresh attempt', async () => {
  const {db, cfg, state} = fixture();
  const normal = db.rpc;
  db.rpc = async name => ['gk_begin_enrollment','gk_begin_verified_enrollment'].includes(name)?normal(name):({error:{message:code}});
  await assert.rejects(linkDevice(db, code), err => !err.stack.includes(code));
  db.rpc = normal;
  assert.deepEqual(await linkDevice(db, 'a'.repeat(64)), cfg);
  assert.equal(state.signups, 1);
});

test('pairing rejects malformed, switched or stale identities after the RPC', async () => {
  for (const issue of ['wrong owner','wrong handle','missing','account changed','bad rpc','malformed']) {
    const {db, owner, state} = fixture();
    db.rpc = async name => {
      if(['gk_begin_enrollment','gk_begin_verified_enrollment'].includes(name)) return {error:{code:'PGRST202'}};
      state.profile = {...owner};
      if (issue === 'wrong owner') state.profile.id = randomUUID();
      if (issue === 'wrong handle') state.profile.handle = 'different_handle';
      if (issue === 'missing') state.profile = null;
      if (issue === 'malformed') state.profile.handle = 123;
      if (issue === 'account changed') state.session = {user:{id:randomUUID()}};
      return {data:issue === 'bad rpc' ? null : owner.id};
    };
    await assert.rejects(linkDevice(db, code, {expectedHandle:owner.handle}),
      /eşleşmiyor|doğrulanamadı/, issue);
  }
});

test('restart rejects missing or revoked sessions and stale profile mappings without relinking', async () => {
  const {db, cfg, owner, session, state} = fixture();
  await assert.rejects(verifyDevice(db, cfg), /oturumu doğrulanamadı/);
  state.session = session;
  await assert.rejects(verifyDevice(db, cfg), /eşleşmiyor/);
  state.profile = owner;
  for (const patch of [{id:randomUUID()}, {deviceId:randomUUID()}, {deviceId:undefined}, {handle:'wrong'}]) {
    await assert.rejects(verifyDevice(db, {...cfg, ...patch}), /eşleşmiyor/);
  }
  assert.equal(state.signups, 0);
  assert.ok(state.calls.every(([name]) => name === 'gk_profiles'));
});

test('Supabase SDK reopens a paired session from isolated storage and sees revocation', async t => {
  const {cfg, owner, session} = fixture();
  const values = new Map();
  const storage = {
    setItem:(key, value) => values.set(key, value),
    getItem:key => values.get(key) ?? null,
    removeItem:key => values.delete(key)
  };
  let linked = false, signups = 0, redemptions = 0;
  const ticket=randomUUID();
  async function fetch(url, options) {
    const {pathname, search} = new URL(url);
    assert.equal(search.includes(code), false);
    if (pathname === '/rest/v1/rpc/gk_begin_verified_enrollment') {
      assert.deepEqual(JSON.parse(options.body), {p_kind:'device',
        p_digest:require('node:crypto').createHash('sha256').update(code).digest('hex')});
      return Response.json(ticket);
    }
    if (pathname === '/auth/v1/signup') {
      assert.deepEqual(JSON.parse(options.body).data,{gk_ticket:ticket});
      signups++;
      return Response.json({...session, expires_in:3600, refresh_token:'fake-refresh'});
    }
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer ' + session.access_token);
    if (pathname === '/rest/v1/gk_profiles') return Response.json(linked ? [owner] : []);
    assert.equal(pathname, '/rest/v1/rpc/gk_link_device');
    assert.deepEqual(JSON.parse(options.body), {p_code:code});
    linked = true;
    redemptions++;
    return Response.json(owner.id);
  }
  function client() {
    const db = createClient('https://fixture.supabase.co', 'sb_publishable_fixture', {
      global:{fetch}, auth:{storage, persistSession:true, autoRefreshToken:false, detectSessionInUrl:false}
    });
    t.after(() => db.auth.stopAutoRefresh());
    return db;
  }
  assert.deepEqual(await linkDevice(client(), code), cfg);
  assert.ok(!Array.from(values.values()).join('').includes(code));
  const resumed = client();
  assert.deepEqual(await verifyDevice(resumed, cfg), cfg);
  linked = false;
  await assert.rejects(verifyDevice(resumed, cfg), /eşleşmiyor/);
  assert.equal(signups, 1);
  assert.equal(redemptions, 1);
});
