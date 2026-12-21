const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const lockfile = require('proper-lockfile');
const { uuid } = require('./envelope.cjs');

function nameKey(name) {
  // Users often write "Cetin" for "Çetin". Collisions always require a handle.
  return name.trim().normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '')
    .replaceAll('ı', 'i').replace(/\s+/gu, ' ');
}

function displayName(value) {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) {
    throw Error('Geçersiz kişi adı.');
  }
  const name = value.normalize('NFC').trim().replace(/\s+/gu, ' ');
  if (!nameKey(name) || [...name].length > 64 || name.startsWith('@') || uuid.test(name)) {
    throw Error('Ad 1–64 karakter olmalı. @kullanıcı ve bağlantı kimlikleri ayrılmıştır.');
  }
  return name;
}

function resolveContact(peers, input) {
  const value = input?.trim();
  if (!value) throw Error('Bir ad veya @kullanıcı seç.');
  const accepted = peers.filter(p => !p.relationship || p.relationship === 'accepted');
  let matches;
  if (value.startsWith('@')) {
    matches = accepted.filter(p => p.handle === value.slice(1).toLowerCase());
  } else if (uuid.test(value)) {
    matches = accepted.filter(p => p.contact === value.toLowerCase());
  } else {
    const key = nameKey(value);
    matches = accepted.filter(p => nameKey(p.handle) === key || (p.name && nameKey(p.name) === key));
  }
  if (!matches.length) throw Error('Bu adla kabul edilmiş arkadaşlık bulunamadı.');
  if (matches.length > 1) {
    throw Error('Kimi kastediyorsun? ' + matches.map(p => '@' + p.handle).sort().join(', '));
  }
  return matches[0];
}

function addressBook(root, userId) {
  if (!uuid.test(userId)) throw Error('Geçersiz profil.');
  const file = path.join(root, 'contacts-' + userId + '.json');
  function read() {
    if (!fs.existsSync(file)) return {};
    const entries = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!entries || Array.isArray(entries) || typeof entries !== 'object') throw Error('Geçersiz rehber dosyası.');
    for (const [id, name] of Object.entries(entries)) {
      if (!uuid.test(id) || displayName(name) !== name) throw Error('Geçersiz rehber kaydı.');
    }
    return entries;
  }
  function list(peers) {
    const names = read();
    return peers.map(p => ({...p, name: names[p.contact] || p.handle}))
      .sort((a,b) => a.name.localeCompare(b.name, 'tr') || a.handle.localeCompare(b.handle));
  }

  function resolve(friends, input) {
    const value = input?.trim();
    const names = read();
    const match = resolveContact(friends.map(p => ({...p, name:names[p.contact] || p.handle})), value);
    if (value.startsWith('@') || uuid.test(value)) return match;
    // A former friend's nickname must never silently redirect to another account.
    const current = new Set(friends.map(p => p.contact));
    const key = nameKey(value);
    if (Object.entries(names).some(([id, name]) => !current.has(id) && nameKey(name) === key)) {
      throw Error('Eski rehber kaydıyla çakışıyor. Tam @kullanıcı adını seç.');
    }
    return match;
  }

  async function update(peers, entries, {clear = false, replace = false} = {}) {
    if (!Array.isArray(entries) || !entries.length || entries.length > 1000) {
      throw Error('1–1000 kişi içeren bir liste gerekli.');
    }
    const changes = new Map();
    for (const item of entries) {
      if (!item || typeof item.handle !== 'string' || !/^@?[a-z][a-z0-9_]{1,23}$/i.test(item.handle)) {
        throw Error('Kayıt için tam @kullanıcı adı gerekli.');
      }
      const peer = resolveContact(peers, '@' + item.handle.replace(/^@/, ''));
      if (!uuid.test(peer.contact) || (item.contact !== undefined && peer.contact !== item.contact)) {
        throw Error('Kişi kimliği bu arkadaşlıkla eşleşmiyor.');
      }
      if (changes.has(peer.contact)) throw Error('Aynı kişi listede birden fazla kez geçiyor.');
      changes.set(peer.contact, clear ? null : displayName(item.name));
    }

    // Lock the stable directory, not the file replaced by the atomic rename.
    const unlock = await lockfile.lock(root, {lockfilePath:file + '.lock', retries:{retries:15,minTimeout:20,maxTimeout:250}});
    try {
      const names = read();
      for (const [id, name] of changes) {
        if (!replace && names[id] && names[id] !== name) {
          throw Error('Kayıtlı adla çakışma var. Önce kişiyi yeniden adlandır.');
        }
        if (clear) delete names[id];
        else names[id] = name;
      }
      const temp = file + '.' + crypto.randomUUID();
      try {
        fs.writeFileSync(temp, JSON.stringify(names), {mode:0o600, flag:'wx'});
        fs.renameSync(temp, file);
      } finally {
        fs.rmSync(temp, {force:true});
      }
      return {updated:changes.size};
    } finally {
      await unlock();
    }
  }
  return {list, resolve, update};
}

module.exports = {addressBook, nameKey, resolveContact};
