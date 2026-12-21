const {connectInbox} = require('./connection.cjs');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {addressBook, nameKey} = require('./contacts.cjs');
const {uuid, validateBody} = require('./envelope.cjs');

function missingFunction(error) {
  return error?.code === 'PGRST202' || error?.code === '42883';
}

async function rpc(db, method, args) {
  const {data, error} = await db.rpc(method, args);
  if (missingFunction(error)) throw Error('Bu işlem için sunucu güncellemesi gerekiyor.');
  if (error?.message === 'Recipient needs a text-capable client') {
    throw Error('Alıcının metin destekleyen bir gelen kutusunu açması gerekiyor.');
  }
  if (error) throw Error(error.message);
  return data;
}

function readInput(limit) {
  if (process.stdin.isTTY) throw Error('Standart girdiden içerik gerekli.');
  const bytes = fs.readFileSync(0);
  if (bytes.length > limit) throw Error('İçerik boyut sınırını aşıyor.');
  return new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(bytes);
}

async function loadDirectory(db) {
  const result = await db.rpc('gk_directory');
  if (!result.error) return {peers:result.data, legacy:false};
  if (!missingFunction(result.error)) throw Error(result.error.message);
  const friends = await rpc(db, 'gk_friends');
  const peers = friends.map(friend => ({...friend, relationship:'accepted', presence:'unknown', supports_text:false, last_sent:null}));
  return {peers, legacy:true};
}

// Probe the current profile without fetching any messages, registering new
// capabilities or changing presence. The test subscription never sends ACKs.
async function doctor(db, userId) {
  const {peers, legacy} = await loadDirectory(db);
  let timer, signal;
  const check = new Promise(resolve => { signal=resolve; });
  const channel = connectInbox(db, 'inbox-test-' + crypto.randomUUID(), [
    [{event:'INSERT', filter:'recipient=eq.'+userId}, () => {}]
  ], signal);
  try {
    await channel.ready;
    timer = setTimeout(() => signal('TIMED_OUT'), 12000);
    const realtime = await check;
    return {directory:legacy ? 'legacy' : 'available', accepted:peers.filter(p=>p.relationship==='accepted').length, realtime};
  } finally {
    clearTimeout(timer);
    await channel.close();
  }
}

function validateLink(input) {
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 2048) {
    throw Error('Geçerli bir HTTP(S) bağlantısı gerekli.');
  }
  return url.href;
}

async function contactCommand(db, root, userId, command, args) {
  const book = addressBook(root, userId);
  if (command === 'contacts') {
    const search = nameKey(args.join(' ')).replace(/^@/, '');
    const peers = book.list((await loadDirectory(db)).peers);
    return peers.filter(p => nameKey(p.name).includes(search) || p.handle.includes(search));
  }
  // Verify current consent on every operation. Local names confer no access.
  const friends = await rpc(db, 'gk_friends');
  if (command === 'contact-import') return book.update(friends, JSON.parse(readInput(512 * 1024)));
  if (command === 'contact-export') {
    return book.list(friends).map(({contact,handle,name}) => ({contact,handle,name}));
  }
  if (command === 'contact-save' || command === 'contact-clear') {
    const clear = command === 'contact-clear';
    if (args.length !== (clear ? 1 : 2)) throw Error('Tam kullanıcı adı ve tek bir ad gerekli.');
    return book.update(friends, [{handle:args[0],name:args[1]}], {clear,replace:true});
  }
  const peer = book.resolve(friends, args[0]);
  if (command === 'resolve') return peer;

  const isText = command === 'send-text';
  const required = isText ? 1 : 2;
  if (args.length < required || args.length > required + 1) throw Error('Beklenmeyen gönderim parametresi.');
  const id = args[required] ?? crypto.randomUUID();
  if (!uuid.test(id)) throw Error('Geçersiz ileti kimliği.');
  const payload = isText ? {p_body:validateBody(readInput(16000))} : {p_link:validateLink(args[1])};
  console.log('message', id);
  const result = await rpc(db, isText ? 'gk_send_text' : 'gk_send', {p_id:id,p_contact:peer.contact,...payload});
  if (result !== id.toLowerCase()) throw Error('Sunucudan eşleşen ileti kimliği alınamadı.');
  console.log('stored', id);
}

const contactCommands = new Set(['contacts','contact-save','contact-clear','contact-import',
  'contact-export','resolve','send','send-text']);

function visibilityFile(root, userId) {
  return path.join(root, 'share-presence-' + userId);
}

async function setVisibility(db, root, userId, mode) {
  if (!['on','off'].includes(mode)) throw Error('visibility on | off');
  const file = visibilityFile(root, userId);
  if (mode === 'off') fs.rmSync(file, {force:true});
  await rpc(db, 'gk_visibility', {p_enabled:mode === 'on'});
  if (mode === 'on') fs.writeFileSync(file, 'on', {mode:0o600});
  return {visibility:mode};
}

// A stale signal expires on the server. Sharing is off until the user opts in.
function receiverStatus(db, root, userId) {
  const {paused} = require('./pause.cjs');
  let enabled = false;
  let online = false;
  let syncing = false;
  async function sync() {
    if (!online || syncing) return;
    syncing = true;
    try {
      if (!enabled) {
        const {error} = await db.rpc('gk_enable_text');
        if (error && !missingFunction(error)) throw Error(error.message);
        // Older pilots support links only. Check again on the next connection.
        enabled = true;
      }
      if (online && !paused(root) && fs.existsSync(visibilityFile(root, userId))) await rpc(db, 'gk_heartbeat');
    } catch (error) {
      console.error('Receiver status:', error.message);
    } finally {
      syncing = false;
    }
  }
  const timer = setInterval(sync, 35000);
  timer.unref();
  return {
    changed(state) {
      online = state === 'SUBSCRIBED';
      if (!online) enabled = false;
      if (online) void sync();
    },
    close() { online = false; clearInterval(timer); }
  };
}

module.exports = {contactCommand, contactCommands, receiverStatus, setVisibility, doctor};
