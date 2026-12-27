// The authenticated Supabase client belongs to the host. This store uses
// only the profile's own RLS-scoped reads, RPCs and Realtime channel.
import envelopeModule from '../src/envelope.cjs';
import connections from '../src/connection.cjs';
import {limitMessage} from './limits.js';

const {uuid, envelope, validateBody} = envelopeModule;
const fields = 'id,contact,sender,sender_handle,recipient,kind,body,link,created_at,delivered_at';
const pageSize = 60;
const isId = x => typeof x === 'string' && uuid.test(x);
const isHandle = x => typeof x === 'string' && /^[a-z][a-z0-9_]{1,23}$/.test(x);
const isTime = x => typeof x === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(x) &&
  Number.isFinite(Date.parse(x));
const issue = message => Object.assign(Error(message), {public:message});

async function data(query) {
  const {data:result, error} = await query;
  if (!error) return result;
  if (limitMessage(error)) throw issue(limitMessage(error));
  switch (error.message) {
    case 'Accepted friendship required': throw issue('Önce arkadaşlık davetini kabul edin.');
    case 'Recipient needs a text-capable client': throw issue('Bu kişi henüz metin alamıyor. Bir bağlantı gönderebilirsin.');
    case 'Message ID conflict': throw issue('Bu ileti kimliği farklı bir mesaj için kullanılmış.');
    default: throw issue('Mesaj hizmetine ulaşılamadı. Tekrar dene.');
  }
}

function messageOf(row, me) {
  if (!isId(row?.id) || !isId(row.contact) || !isTime(row.created_at) ||
      (row.received_at != null && !isTime(row.received_at)) ||
      (row.delivered_at != null && !isTime(row.delivered_at)) ||
      !isId(row.sender) || !isId(row.recipient) || row.sender === row.recipient ||
      (row.sender !== me && row.recipient !== me) ||
      !['link', 'text'].includes(row.kind)) return null;
  try {
    const {event:id, kind, body, link} = envelope(row);
    return {id, contact:row.contact, kind, text:body ?? link, mine:row.sender === me,
      at:row.created_at, receivedAt:row.received_at ?? row.delivered_at ?? null, deliveredAt:row.delivered_at ?? null};
  } catch { return null; }
}

function displayName(value) {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) {
    throw issue('Geçersiz kişi adı.');
  }
  const name = value.normalize('NFC').trim().replace(/\s+/gu,' ');
  if (name && (!name.normalize('NFKD').replace(/\p{M}/gu,'') || [...name].length > 64 ||
               name.startsWith('@') || isId(name))) {
    throw issue('Ad 1–64 karakter olmalı. @kullanıcı ve bağlantı kimlikleri ayrılmıştır.');
  }
  return name;
}

export async function openStore(db, {onChange = () => {}, storage, userId, namespace = ''} = {}) {
  const me = userId ?? (await data(db.auth.getSession())).session?.user?.id;
  if (!isId(me)) throw issue('Oturum açman gerekiyor.');
  const profile = await data(db.from('gk_profiles').select('id,handle').eq('id', me).single());
  if (profile?.id !== me || !isHandle(profile.handle)) throw issue('Kayıtlı profil ile oturum eşleşmiyor.');

  // A sandboxed app frame can deny Web Storage access. Keep preferences
  // scoped to the frame in that case. Never persist tokens or messages here.
  if (storage === undefined) {
    try { storage = globalThis.localStorage; } catch {}
  }
  const prefix = 'agent-inbox:' + me + ':';
  const modeKey = prefix + 'mode';
  const scratch = new Map();
  function read(key) {
    if (scratch.has(key)) return scratch.get(key);
    try { return storage?.getItem(key); } catch { return null; }
  }
  function write(key, value) {
    try {
      if (storage) {
        storage.setItem(key, value);
        scratch.delete(key);
        return;
      }
    } catch {}
    scratch.set(key, value);
  }
  let mode = read(modeKey);
  let closed = false, connected = false, channel, timer, authListener;
  let revision = 0, changes = Promise.resolve(), beating = false;
  const heads = new Map();
  const enabled = () => !closed && mode !== 'off';
  const settings = () => ({enabled:enabled(), sharing:enabled() && mode === 'on'});
  const sync = () => { if (!closed) onChange({type:'sync'}); };
  function active() {
    if (closed) throw issue('Oturum kapandı.');
  }
  function requireOnline() {
    active();
    if (!enabled()) throw issue('Gelen kutusu çevrimdışı. Önce çevrimiçi ol.');
  }

  // A panel acknowledges only the inbound rows it has actually obtained.
  // The model receipt stays exclusively with the receiver.
  let receipts = true, receiving = false, receiptTimer, failures = 0;
  const waiting = new Set(), confirmed = new Set();
  function clearReceipts() {
    clearTimeout(receiptTimer);
    receiptTimer = null;
    waiting.clear();
    failures = 0;
  }
  function scheduleReceipts() {
    if (!receipts || !enabled() || receiving || receiptTimer || !waiting.size) return;
    receiptTimer = setTimeout(flushReceipts, [45,1000,5000][failures]);
    receiptTimer.unref?.();
  }
  async function flushReceipts() {
    receiptTimer = null;
    if (!enabled() || !receipts) return;
    const ids = Array.from(waiting).slice(0,100);
    if (!ids.length) return;
    const version = revision;
    receiving = true;
    try {
      const response = db.rpc('gk_receive',{p_ids:ids});
      const {error,data} = await (response.abortSignal ? response.abortSignal(AbortSignal.timeout(10000)) : response);
      if (error?.code === 'PGRST202') {
        receipts = false;
        return clearReceipts();
      }
      if (error || !Number.isSafeInteger(data) || data < 0 || data > ids.length) throw issue('Teslim doğrulanamadı.');
      failures = 0;
      for (const id of ids) {
        waiting.delete(id);
        confirmed.add(id);
        if (confirmed.size > 512) confirmed.delete(confirmed.values().next().value);
      }
    } catch {
      // Retry transient errors twice. The next ordinary snapshot can pick
      // up remaining rows, without a failure-triggered resync loop.
      if (version === revision && ++failures > 2) clearReceipts();
    } finally {
      receiving = false;
      scheduleReceipts();
    }
  }
  function received(message) {
    if (!receipts || !enabled() || !message || message.mine || confirmed.has(message.id)) return;
    if (message.receivedAt) waiting.delete(message.id);
    else {
      waiting.add(message.id);
      scheduleReceipts();
    }
  }
  async function messageRows(build) {
    if (!receipts) return data(build(fields));
    const result = await build(fields + ',received_at');
    if (['42703','PGRST204'].includes(result.error?.code)) {
      // Older networks don't have device receipts yet.
      receipts = false;
      clearReceipts();
      if (!enabled()) return [];
      return data(build(fields));
    }
    return data(result);
  }
  async function getAuto(contact) {
    requireOnline();
    if (!isId(contact)) throw issue('Geçersiz kişi.');
    const result = await db.rpc('gk_auto_contacts');
    if (result.error?.code === 'PGRST202') return null;
    const contacts = await data(result);
    requireOnline();
    if (!Array.isArray(contacts) || !contacts.every(isId)) throw issue('Ayar alınamadı.');
    return contacts.includes(contact);
  }
  async function setAuto(contact, value) {
    requireOnline();
    if (!isId(contact) || typeof value !== 'boolean') throw issue('Geçersiz seçim.');
    const result = await data(db.rpc('gk_set_auto',{p_contact:contact,p_enabled:value}));
    if (result !== value) throw issue('Ayar doğrulanamadı.');
    return result;
  }

  async function directory() {
    const rows = await data(db.rpc('gk_directory'));
    return rows.filter(p => p.relationship === 'accepted' && isId(p.contact) && isHandle(p.handle))
      .map(({contact, handle, presence, supports_text}) => {
        let name;
        try { name = displayName(read(prefix + contact) || ''); } catch {}
        return {contact, handle, name:name || handle,
          presence:['connected','inactive'].includes(presence) ? presence : 'unknown',
          supports_text:supports_text === true};
      }).sort((a,b) => a.name.localeCompare(b.name,'tr') || a.handle.localeCompare(b.handle));
  }

  async function snapshot() {
    active();
    const state = () => ({me:{handle:profile.handle}, connected, ...settings(), peers:[]});
    if (!enabled()) return state();
    const version = revision;
    const nested = {referencedTable:'gk_events', ascending:false};
    const [peers, rows] = await Promise.all([
      directory(),
      messageRows(columns => db.from('gk_contacts').select('id,gk_events(' + columns + ')')
        .eq('accepted',true).in('gk_events.kind',['text','link'])
        .order('created_at',nested).order('id',nested).limit(1,nested))
    ]);
    if (!enabled() || version !== revision) return state();
    const latest = new Map(rows.map(row => [row.id, messageOf(row.gk_events?.[0],me)]));
    return {...state(), peers:peers.map(peer => {
      const last = latest.get(peer.contact);
      if (last?.contact === peer.contact) received(last);
      return {...peer, last:last?.contact === peer.contact ? last : null};
    })};
  }

  async function history(contact, before, beforeId) {
    active();
    const empty = {messages:[], more:false};
    if (!enabled()) return empty;
    if (!isId(contact)) throw issue('Geçersiz kişi.');
    const version = revision;
    const latest = before == null && beforeId == null;
    const previous = latest && heads.get(contact);
    const messages = [];
    let more;
    // After a missed burst, the previous page head may be more than one
    // page away. Bridge that gap, without advancing the head on a failed read.
    do {
      const rows = await messageRows(columns => {
        const query = db.from('gk_events').select(columns + ',gk_contacts!inner(accepted)')
        .eq('gk_contacts.accepted',true).eq('contact',contact).in('kind',['text','link'])
        .order('created_at',{ascending:false}).order('id',{ascending:false}).limit(pageSize + 1);
        if (before != null || beforeId != null) {
          if (!isTime(before) || !isId(beforeId)) throw issue('Geçersiz geçmiş konumu.');
          query.or('created_at.lt.' + before + ',and(created_at.eq.' + before + ',id.lt.' + beforeId + ')');
        }
        return query;
      });
      if (!enabled() || version !== revision) return empty;
      more = rows.length > pageSize;
      const page = rows.slice(0,pageSize);
      for (const row of page) {
        const message = messageOf(row,me);
        if (message?.contact === contact) {
          received(message);
          messages.push(message);
        }
      }
      if (!previous || !more || page.some(row => row.id === previous)) break;
      const tail = page.at(-1);
      if (tail.id === beforeId || !isId(tail.id) || !isTime(tail.created_at)) {
        throw issue('Geçersiz geçmiş konumu.');
      }
      before = tail.created_at;
      beforeId = tail.id;
    } while (true);
    if (latest && messages.length) heads.set(contact, messages[0].id);
    return {messages:messages.reverse(), more};
  }

  async function send(contact, text, id) {
    requireOnline();
    if (!isId(contact) || !isId(id)) throw issue('Geçersiz kişi veya ileti kimliği.');
    try { validateBody(text); } catch (err) { throw issue(err.message); }
    let link;
    if (/^https?:\/\/\S+$/i.test(text)) {
      try { link = new URL(text); } catch { throw issue('Geçersiz bağlantı.'); }
      if (link.username || link.password || link.href.length > 2048) throw issue('Geçersiz bağlantı.');
    }
    const result = await data(db.rpc(link ? 'gk_send' : 'gk_send_text', {
      p_id:id, p_contact:contact, ...(link ? {p_link:link.href} : {p_body:text})
    }));
    if (result !== id.toLowerCase()) throw issue('Sunucudan eşleşen ileti kimliği alınamadı.');
    return {id:result};
  }

  async function alias(contact, value) {
    requireOnline();
    if (!isId(contact)) throw issue('Geçersiz kişi.');
    const name = displayName(value);
    const peers = await directory();
    requireOnline();
    if (!peers.some(p => p.contact === contact)) throw issue('Kişi artık rehberinde değil.');
    write(prefix + contact, name);
    sync();
    return {updated:1};
  }

  async function heartbeat() {
    if (beating || !connected || !settings().sharing) return;
    beating = true;
    try { await data(db.rpc('gk_heartbeat')); } catch {} finally { beating = false; }
  }

  function changed({new:row}) {
    if (!enabled() || !row || (row.sender !== me && row.recipient !== me)) return;
    if (row.kind === 'accepted') return sync();
    const message = messageOf(row, me);
    received(message);
    if (message) onChange({type:'message', message});
  }

  // A reload replaces the same tab without waiting for its old WebSocket
  // to close. Reclaim that tab's lease only on reload, not a duplicated tab.
  function listenerId() {
    const key = namespace + prefix + 'listener';
    let id = crypto.randomUUID();
    try {
      const prev = globalThis.sessionStorage.getItem(key);
      if (isId(prev) && globalThis.performance?.getEntriesByType?.('navigation')?.[0]?.type === 'reload')
        id = prev;
      globalThis.sessionStorage.setItem(key,id);
    } catch {}
    return id;
  }
  async function connect() {
    if (!enabled()) return;
    if (channel) return channel.ready;
    const bindings = [];
    for (const column of ['sender','recipient']) {
      for (const event of ['INSERT','UPDATE']) {
        bindings.push([{event, filter:column + '=eq.' + me}, changed]);
      }
    }
    const current = channel = connections.connectInbox(db, 'inbox-' + crypto.randomUUID(), bindings, state => {
      if (!enabled() || channel !== current) return;
      connected = state === 'SUBSCRIBED';
      if (connected) void heartbeat();
      sync();
    }, listenerId());
    try { await current.ready; }
    catch (error) {
      if (channel === current) channel = null;
      throw error;
    }
  }
  async function disconnect() {
    clearReceipts();
    const old = channel;
    channel = null;
    connected = false;
    if (old) await old.close();
  }
  function setMode(value) {
    mode = value;
    write(modeKey,value);
    if (!enabled()) void disconnect().catch(() => {});
    sync();
  }
  async function online(value) {
    active();
    if (typeof value !== 'boolean') throw issue('Geçersiz bağlantı seçimi.');
    const request = ++revision;
    if (!value) setMode('off');
    const visibility = enabled => data(db.rpc('gk_visibility',{p_enabled:enabled}));
    const change = changes.then(async () => {
      if (!value) {
        // Stop all local reads immediately even when the remote is unreachable.
        await visibility(false).catch(() => {});
      } else if (!closed && request === revision) {
        try {
          await visibility(true);
          if (!closed && request === revision) await data(db.rpc('gk_heartbeat'));
          if (!closed && request === revision) {
            setMode('on');
            try { await connect(); }
            catch (error) {
              if (!closed && request === revision) setMode('off');
              throw error;
            }
          }
        } catch (error) {
          if (!closed && !settings().sharing) await visibility(false).catch(() => {});
          throw error;
        }
      }
      return settings();
    });
    changes = change.catch(() => {});
    return change;
  }

  function changedStorage(event) {
    if (closed || (event.key && !event.key.startsWith(namespace + prefix))) return;
    if (!event.key || event.key === namespace + modeKey) {
      revision++;
      mode = read(modeKey);
      if (!enabled()) void disconnect().catch(() => {});
      else void connect().catch(() => sync());
    }
    sync();
  }

  async function close() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    authListener?.unsubscribe();
    globalThis.removeEventListener?.('storage',changedStorage);
    await disconnect();
  }

  try {
    if (!userId && db.auth.onAuthStateChange) {
      authListener = db.auth.onAuthStateChange((event,session) => {
        if (event === 'SIGNED_OUT' || session?.user?.id !== me) {
          void close().catch(() => {});
          onChange({type:'sync'});
        }
      }).data.subscription;
    }
    await data(db.rpc('gk_enable_text'));
    active();
    await connect();
    active();
    timer = setInterval(heartbeat,35000);
    timer.unref?.();
    globalThis.addEventListener?.('storage',changedStorage);
    return {snapshot, history, send, alias, rename:alias, online, getAuto, setAuto, close};
  } catch (error) {
    await close();
    throw error;
  }
}
