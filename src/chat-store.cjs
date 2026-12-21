const {connectInbox} = require('./connection.cjs');
// A local chat client for an already enrolled profile. Only the agent's
// receiver consumes pending events and writes gk_ack.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const lockfile = require('proper-lockfile');
const {createClient} = require('@supabase/supabase-js');
const {addressBook} = require('./contacts.cjs');
const {setVisibility} = require('./directory.cjs');
const {uuid, envelope, validateBody} = require('./envelope.cjs');

const fields = 'id,contact,sender,sender_handle,recipient,kind,body,link,created_at,delivered_at';
const pageSize = 60;
const handle = /^[a-z][a-z0-9_]{1,23}$/;
const isId = value => typeof value === 'string' && uuid.test(value);
const isTime = value => typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
  Number.isFinite(Date.parse(value));

// Same files and refresh lock as the CLI. Supabase keys, access tokens and
// user IDs stay inside this module, never in a browser response or URL.
function authOptions(root, configPath) {
  const file = key => path.join(root, 'auth-' + crypto.createHash('sha256').update(key).digest('hex'));
  const storage = {
    getItem(key) {
      try { return fs.readFileSync(file(key), 'utf8'); }
      catch (err) { if (err.code === 'ENOENT') return null; throw err; }
    },
    setItem(key, value) {
      const dest = file(key), tmp = dest + '.' + crypto.randomUUID();
      fs.writeFileSync(tmp, value, {mode:0o600, flag:'wx'});
      try { fs.renameSync(tmp, dest); }
      finally { fs.rmSync(tmp, {force:true}); }
    },
    removeItem(key) { fs.rmSync(file(key), {force:true}); }
  };
  async function lock(name, timeout, fn) {
    const release = await lockfile.lock(configPath, {
      lockfilePath:path.join(root, 'auth.lock'), retries:{retries:50, minTimeout:75, maxTimeout:300}
    });
    try { return await fn(); }
    finally { await release(); }
  }
  return {storage, lock, persistSession:true, autoRefreshToken:true, detectSessionInUrl:false};
}

function messageOf(row, me) {
  if (!row || !isId(row.contact) || !isId(row.id) || !isTime(row.created_at) ||
      (row.delivered_at != null && !isTime(row.delivered_at)) ||
      !isId(row.sender) || !isId(row.recipient) || row.sender === row.recipient ||
      (row.sender !== me && row.recipient !== me) ||
      !['link', 'text'].includes(row.kind)) return null;
  try {
    const {event:id, kind, body, link} = envelope(row);
    return {id, contact:row.contact, kind, text:body ?? link, mine:row.sender === me,
      at:row.created_at, deliveredAt:row.delivered_at ?? null};
  } catch { return null; }
}

async function data(query) {
  const {data:result, error} = await query;
  if (!error) return result;
  switch (error.message) {
    case 'Accepted friendship required': throw Error('Önce arkadaşlık davetini kabul edin.');
    case 'Recipient needs a text-capable client': throw Error('Bu kişi henüz metin alamıyor. Bir bağlantı gönderebilirsin.');
    case 'Message ID conflict': throw Error('Bu ileti kimliği farklı bir mesaj için kullanılmış.');
    default: throw Error('Mesaj hizmetine ulaşılamadı. Tekrar dene.');
  }
}

async function openChatStore(root, {onChange = () => {}, createDb = createClient} = {}) {
  const configPath = path.join(root, 'pilot.json');
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch {}
  if (!isId(cfg?.id) || !handle.test(cfg.handle || '') ||
      !/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(cfg.url || '') ||
      !/^sb_publishable_[A-Za-z0-9_-]+$/.test(cfg.key || '')) {
    throw Error('Bu cihazda kayıtlı bir agent-inbox profili gerekli.');
  }
  const db = createDb(cfg.url, cfg.key, {auth:authOptions(root, configPath)});
  const me = cfg.id;
  const book = addressBook(root, me);
  const paused = path.join(root, 'inbox-paused');
  const sharing = path.join(root, 'share-presence-' + me);
  const enabled = () => !fs.existsSync(paused);
  const settings = () => ({enabled:enabled(), sharing:enabled() && fs.existsSync(sharing)});
  let connected = false, closed = false, channel, poll, beat, signature, checking = false;
  let changes = Promise.resolve(), revision = 0, beating = false;
  const sync = () => { if (!closed) onChange({type:'sync'}); };
  function active() { if (closed) throw Error('Oturum kapandı.'); }
  function requireOnline() {
    active();
    if (!enabled()) throw Error('Gelen kutusu çevrimdışı. Önce çevrimiçi ol.');
  }

  // Pause locally before touching the network. Serialize the RPCs so a
  // slow enable can never undo a later pause from another window.
  async function online(value) {
    active();
    if (typeof value !== 'boolean') throw Error('Geçersiz bağlantı seçimi.');
    if (!value) {
      if (enabled()) fs.writeFileSync(paused, 'off', {flag:'wx', mode:0o600});
      void disconnect().catch(() => {});
      sync();
    }
    const request = ++revision;
    const change = changes.then(async () => {
      if (!value) {
        // setVisibility clears the local opt-in before the RPC. If the
        // server is unreachable its existing heartbeat expires on its own.
        await setVisibility(db, root, me, 'off').catch(() => {});
      } else if (!closed && request === revision) {
        const prior = settings();
        try {
          await setVisibility(db, root, me, 'on');
          if (request !== revision || closed) return settings();
          await data(db.rpc('gk_heartbeat'));
          if (request === revision && !closed) {
            await connect();
            if (request === revision && !closed) fs.rmSync(paused, {force:true});
          }
        } catch (error) {
          if (!prior.sharing) await setVisibility(db, root, me, 'off').catch(() => {});
          throw error;
        }
        if (request === revision) sync();
      }
      return settings();
    });
    changes = change.catch(() => {});
    return change;
  }

  async function heartbeat() {
    if (closed || beating || !connected || !settings().sharing) return;
    beating = true;
    try { await data(db.rpc('gk_heartbeat')); }
    catch { /* Retry at the next connected interval. */ }
    finally { beating = false; }
  }

  async function directory() {
    const rows = await data(db.rpc('gk_directory'));
    return book.list(rows.filter(p => p.relationship === 'accepted' && isId(p.contact) &&
      handle.test(p.handle || '')).map(({contact, handle, presence, supports_text}) => ({
        contact, handle, presence:['connected', 'inactive'].includes(presence) ? presence : 'unknown',
        supports_text:supports_text === true
      })));
  }

  async function snapshot() {
    active();
    const state = () => ({me:{handle:cfg.handle}, connected, ...settings(), peers:[]});
    if (!enabled()) return state();
    // A single embedded limit gives one newest message per accepted contact,
    // including quiet conversations outside a global last-N message window.
    const nested = {referencedTable:'gk_events', ascending:false};
    const [contacts, rows] = await Promise.all([
      directory(),
      data(db.from('gk_contacts').select('id,gk_events(' + fields + ')')
        .eq('accepted', true).in('gk_events.kind', ['text','link'])
        .order('created_at', nested).order('id', nested).limit(1, nested))
    ]);
    if (!enabled()) return state();
    signature = JSON.stringify(contacts);
    const latest = new Map(rows.map(row => [row.id, messageOf(row.gk_events?.[0], me)]));
    return {...state(), peers:contacts.map(p => {
      const last = latest.get(p.contact);
      return {...p, last:last?.contact === p.contact ? last : null};
    })};
  }

  async function history(contact, before, beforeId) {
    active();
    if (!enabled()) return {messages:[], more:false};
    if (!isId(contact)) throw Error('Geçersiz kişi.');
    const query = db.from('gk_events').select(fields + ',gk_contacts!inner(accepted)')
      .eq('gk_contacts.accepted', true).eq('contact', contact).in('kind', ['text','link'])
      .order('created_at', {ascending:false}).order('id', {ascending:false}).limit(pageSize + 1);
    if (before != null || beforeId != null) {
      // Keep Postgres microseconds and break ties by UUID. Only validated
      // scalars can enter PostgREST's raw filter language.
      if (!isTime(before) || !isId(beforeId)) throw Error('Geçersiz geçmiş konumu.');
      query.or('created_at.lt.' + before + ',and(created_at.eq.' + before + ',id.lt.' + beforeId + ')');
    }
    const rows = await data(query);
    if (!enabled()) return {messages:[], more:false};
    const messages = rows.slice(0, pageSize).reverse().map(row => messageOf(row, me))
      .filter(m => m && m.contact === contact);
    return {messages, more:rows.length > pageSize};
  }

  async function send(contact, id, text) {
    requireOnline();
    if (!isId(contact) || !isId(id)) throw Error('Geçersiz kişi veya ileti kimliği.');
    validateBody(text);
    let link;
    if (/^https?:\/\/\S+$/i.test(text)) {
      try { link = new URL(text); } catch { throw Error('Geçersiz bağlantı.'); }
      if (link.username || link.password || link.href.length > 2048) throw Error('Geçersiz bağlantı.');
    }
    // The RPC checks accepted membership atomically and enforces idempotency.
    // No extra trip to resolve a name, load a directory or wake an agent.
    const result = await data(db.rpc(link ? 'gk_send' : 'gk_send_text', {
      p_id:id, p_contact:contact, ...(link ? {p_link:link.href} : {p_body:text})
    }));
    if (result !== id.toLowerCase()) throw Error('Sunucudan eşleşen ileti kimliği alınamadı.');
    return {id:result};
  }

  async function rename(contact, name) {
    requireOnline();
    if (!isId(contact) || typeof name !== 'string') throw Error('Geçersiz kişi adı.');
    const peers = await directory();
    requireOnline();
    const peer = peers.find(p => p.contact === contact);
    if (!peer) throw Error('Kişi artık rehberinde değil.');
    const result = await book.update(peers, [{contact, handle:peer.handle, name}], {
      replace:true, clear:!name.trim()
    });
    sync();
    return result;
  }

  async function close() {
    if (closed) return;
    closed = true;
    clearInterval(poll);
    clearInterval(beat);
    try { await disconnect(); await db.removeAllChannels(); }
    finally { await db.auth.stopAutoRefresh(); }
  }

  function changed({new:row}) {
    if (closed || !row || !enabled()) return;
    if (row.kind === 'accepted') return sync();
    const message = messageOf(row, me);
    if (message) onChange({type:'message', message});
  }
  // Presence lives in a private table. Refresh via the authorized directory
  // RPC rather than joining a separate public presence channel.
  async function checkDirectory() {
    if (checking || closed || !enabled()) return;
    checking = true;
    try {
      const next = JSON.stringify(await directory());
      if (enabled() && (next !== signature || !connected)) {
        signature = next;
        sync();
      }
    } catch {
      // An offline client will attempt the same refresh on the next tick.
    } finally { checking = false; }
  }

  async function disconnect() {
    const prev = channel;
    channel = null;
    connected = false;
    await prev?.close();
  }
  async function connect() {
    if (channel) return channel.ready;
    const filters = [];
    for (const column of ['sender', 'recipient']) {
      for (const event of ['INSERT','UPDATE']) {
        filters.push([{event, filter:column + '=eq.' + me}, changed]);
      }
    }
    const current = channel = connectInbox(db, 'chat-' + crypto.randomUUID(), filters, state => {
      connected = state === 'SUBSCRIBED';
      if (closed || !enabled()) return;
      if (connected) void heartbeat();
      sync();
    });
    try { await current.ready; }
    catch (error) {
      if (channel === current) channel = null;
      throw error;
    }
  }
  try {
    const {session} = await data(db.auth.getSession());
    if (session?.user?.id !== me) throw Error('Kayıtlı profil ile oturum eşleşmiyor.');
    if (enabled()) await connect();
    beat = setInterval(heartbeat, 35000);
    beat.unref();
    poll = setInterval(checkDirectory, 30000);
    poll.unref();
    return {snapshot, history, send, rename, online, close};
  } catch (error) {
    await close();
    throw error;
  }
}
module.exports = {openChatStore};
