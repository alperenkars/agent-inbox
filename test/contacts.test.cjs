const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {randomUUID} = require('node:crypto');
const {setImmediate: nextTurn} = require('node:timers/promises');
const {addressBook, resolveContact} = require('../src/contacts.cjs');
const {contactCommand, receiverStatus, setVisibility, doctor} = require('../src/directory.cjs');

test('connection check never emits friend names, messages, presence, or a receipt', async () => {
  for (const state of ['SUBSCRIBED','CHANNEL_ERROR']) {
    const me = randomUUID();
    const calls = [];
    const db = {
      async rpc(name) {
        calls.push(name);
        if (name === 'gk_connection') return {data:true};
        return {data:[{relationship:'accepted',handle:'private'},{relationship:'incoming'}]};
      },
      channel() { return this; },
      on(event, filter, cb) {
        assert.equal(filter.filter,'recipient=eq.'+me);
        cb({new:{id:randomUUID(),body:'private'}});
        return this;
      },
      subscribe(cb) { cb(state); },
      async removeChannel() {calls.push('closed');}
    };
    assert.deepEqual(await doctor(db,me),{directory:'available',accepted:1,realtime:state});
    assert.deepEqual(calls,['gk_directory','gk_connection','closed','gk_connection']);
  }
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-inbox-contacts-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const user = randomUUID();
  const peers = ['first', 'second', 'third'].map(handle => ({handle, contact:randomUUID()}));
  const book = addressBook(root, user);
  const db = {rpc: async method => {
    assert.equal(method, 'gk_friends');
    return {data:peers};
  }};
  const command = (name, ...args) => contactCommand(db, root, user, name, args);
  return {root, user, book, peers, db, command};
}

test('Turkish names match whole words across case, accents and Unicode composition', async t => {
  const {book, peers, command} = fixture(t);
  await command('contact-save', '@first', '  C\u0327etin   Işık  ');
  const [entry] = book.list([peers[0]]);
  assert.equal(entry.name, 'Çetin Işık');
  for (const spelling of ['CETIN ISIK', 'çetİn  ışık', 'Çetin Işık', '@FIRST', entry.contact]) {
    assert.deepEqual(await command('resolve', spelling), entry);
  }
  await assert.rejects(command('resolve', 'Çet'));
  await assert.rejects(command('resolve', '@cetin'));
  await assert.rejects(command('resolve', ''));
});

test('ambiguity blocks sends, while @handle or the contact UUID resolves explicitly', async t => {
  const {book, peers, command} = fixture(t);
  await command('contact-save', '@first', 'Çetin');
  await command('contact-save', '@second', 'Cetin');
  await assert.rejects(command('resolve', 'çetin'), /@first, @second/);
  await assert.rejects(command('send', 'çetin', 'https://example.org'), /@first, @second/);
  assert.equal((await command('resolve', '@second')).contact, peers[1].contact);
  assert.equal((await command('resolve', peers[0].contact)).handle, 'first');
  await command('contact-save', '@second', 'Third');
  assert.throws(() => resolveContact(book.list(peers), 'third'), /@second, @third/);
  assert.equal((await command('resolve', '@third')).contact, peers[2].contact);
});

test('a revoked alias cannot silently redirect a message to another accepted friend', async t => {
  const {peers, command} = fixture(t);
  await command('contact-save', '@first', 'Çetin');
  peers.shift();
  const replacement = {handle:'cetin', contact:randomUUID()};
  peers.push(replacement);
  await assert.rejects(command('resolve', 'CETIN'), /Eski rehber/);
  await assert.rejects(command('send', 'Çetin', 'https://example.org'), /Eski rehber/);
  assert.equal((await command('resolve', '@cetin')).contact, replacement.contact);
  assert.equal((await command('resolve', replacement.contact)).handle, 'cetin');
  assert.equal((await command('resolve', 'Second')).handle, 'second');
});

test('an invalid import is atomic even when its first entry is valid', async t => {
  const {book, peers} = fixture(t);
  const saved = {handle:'second', name:'Existing'};
  await book.update(peers, [saved]);
  const baseline = book.list(peers);
  const first = {handle:'first', name:'New'};
  const pending = {handle:'pending', contact:randomUUID(), relationship:'incoming'};
  const all = [...peers, pending];
  for (const invalid of [
    null, {handle:'@first', name:'Duplicate'}, {handle:'second', name:'Overwrite'},
    {handle:'third', name:'Other', contact:peers[0].contact},
    {handle:'third', name:'Other', contact:'malformed'},
    {handle:'missing', name:'Unknown'}, {handle:'pending', name:'Pending'},
    {handle:'third', name:'@reserved'}, {handle:'third', name:randomUUID()},
    {handle:'third', name:'\u0300'}, {handle:'third', name:'\n'}, {handle:'third', name:'x\u202ey'},
    {handle:'third', name:'🤖'.repeat(65)}
  ]) {
    await assert.rejects(book.update(all, [first, invalid]));
    assert.deepEqual(book.list(peers), baseline);
  }
  for (const invalid of [[], {}, Array(1001).fill(first)]) {
    await assert.rejects(book.update(all, invalid));
  }
  for (const relationship of ['incoming', 'outgoing']) {
    const peer = {...pending, relationship};
    assert.throws(() => resolveContact([peer], peer.contact));
    assert.throws(() => resolveContact([peer], '@pending'));
  }
  await book.update(peers, [{...saved, contact:peers[1].contact}]);
  assert.deepEqual(book.list(peers), baseline);
});

test('concurrent saves merge independently, conflicting imports cannot overwrite each other', async t => {
  const {root, user, book} = fixture(t);
  const peers = Array.from({length:8}, (_, i) => ({contact:randomUUID(), handle:'peer' + i}));
  await Promise.all(peers.map(({handle}, i) =>
    addressBook(root, user).update(peers, [{handle, name:'Person ' + i}])));
  assert.deepEqual(book.list(peers).map(p => p.name), peers.map((_, i) => 'Person ' + i));

  const peer = {contact:randomUUID(), handle:'race'};
  const writes = await Promise.allSettled(['One', 'Two'].map(name =>
    addressBook(root, user).update([peer], [{...peer, name}])));
  assert.equal(writes.filter(write => write.status === 'fulfilled').length, 1);
  assert.match(writes.find(write => write.status === 'rejected').reason.message, /çakışma/);
  assert.ok(['One', 'Two'].includes(book.list([peer])[0].name));
  const [file] = fs.readdirSync(root);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(root, file)).mode & 0o777, 0o600);
});

test('names belong to both the local profile and the current friendship, and can be cleared', async t => {
  const {root, peers, book, command} = fixture(t);
  const other = addressBook(root, randomUUID());
  await command('contact-save', '@first', 'Çetin');
  await other.update(peers, [{handle:'first', name:'Different'}]);
  assert.equal(other.list([peers[0]])[0].name, 'Different');
  const exported = await command('contact-export');
  assert.deepEqual(exported.find(p => p.handle === 'first'), {...peers[0], name:'Çetin'});
  const replacement = {handle:'first', contact:randomUUID()};
  assert.equal(book.list([replacement])[0].name, 'first');
  await command('contact-clear', '@first');
  assert.equal(book.list([peers[0]])[0].name, 'first');
  assert.equal(other.list([peers[0]])[0].name, 'Different');
  assert.throws(() => addressBook(root, '../invalid'));
});

test('directory can search pending contacts but can send only to currently accepted friends', async t => {
  const {command, db, peers} = fixture(t);
  const incoming = {...peers[2], relationship:'incoming', presence:'unknown', last_sent:null};
  db.rpc = async method => {
    if (method === 'gk_directory') return {data:[incoming, {...peers[1], relationship:'accepted'}]};
    assert.equal(method, 'gk_friends');
    return {data:[peers[1]]};
  };
  assert.deepEqual(await command('contacts', '@thi'), [{...incoming, name:'third'}]);
  await assert.rejects(command('send', '@third', 'https://example.org'), /arkadaşlık bulunamadı/);
  await assert.rejects(command('contact-save', '@third', 'Çetin'), /arkadaşlık bulunamadı/);
});

test('only a missing directory RPC falls back to accepted friends with unknown presence', async t => {
  const {command, peers, db} = fixture(t);
  const [peer] = peers;
  await command('contact-save', '@first', 'Çetin');
  for (const code of ['PGRST202', '42883']) {
    db.rpc = async method => method === 'gk_directory' ? {error:{code}} : {data:[peer]};
    assert.deepEqual(await command('contacts', 'ceti'), [{
      ...peer, name:'Çetin', presence:'unknown', supports_text:false, relationship:'accepted', last_sent:null
    }]);
  }
  db.rpc = async method => {
    assert.equal(method, 'gk_directory');
    return {error:{code:'42501', message:'denied'}};
  };
  await assert.rejects(command('contacts'), /denied/);
});

test('sharing is private by default, scoped to a profile, and disabled locally even on network failure', async t => {
  const {root, user} = fixture(t);
  const calls = [];
  const db = {rpc: async (method, args) => {
    calls.push([method, args]);
    if (method === 'gk_visibility' && !args.p_enabled) return {error:{message:'offline'}};
    return {data:null};
  }};
  const status = receiverStatus(db, root, user);
  const other = receiverStatus(db, root, randomUUID());
  t.after(() => { status.close(); other.close(); });
  status.changed('SUBSCRIBED');
  await nextTurn();
  assert.deepEqual(calls.map(([name]) => name), ['gk_enable_text']);
  await assert.rejects(setVisibility(db, root, user, 'invalid'));
  await setVisibility(db, root, user, 'on');
  other.changed('SUBSCRIBED');
  await nextTurn();
  assert.deepEqual(calls.slice(1), [['gk_visibility', {p_enabled:true}], ['gk_enable_text', undefined]]);
  status.changed('SUBSCRIBED');
  await nextTurn();
  assert.equal(calls.at(-1)[0], 'gk_heartbeat');
  await assert.rejects(setVisibility(db, root, user, 'off'), /offline/);
  status.changed('SUBSCRIBED');
  await nextTurn();
  assert.equal(calls.filter(([name]) => name === 'gk_heartbeat').length, 1);
});

test('a failed visibility opt-in on an older server does not start heartbeats after reconnect', async t => {
  const {root, user} = fixture(t);
  const calls = [];
  const db = {rpc: async method => {
    calls.push(method);
    return {error:{code:'PGRST202', message:'Function missing'}};
  }};
  const status = receiverStatus(db, root, user);
  t.after(() => status.close());
  status.changed('SUBSCRIBED');
  await nextTurn();
  await assert.rejects(setVisibility(db, root, user, 'on'), /sunucu güncellemesi/);
  status.changed('CLOSED');
  status.changed('SUBSCRIBED');
  await nextTurn();
  assert.deepEqual(calls, ['gk_enable_text', 'gk_visibility', 'gk_enable_text']);
});
