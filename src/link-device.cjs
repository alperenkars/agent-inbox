'use strict';
const {uuid} = require('./envelope.cjs');
const enrollment = require('./enrollment.cjs');

const isId = value => typeof value === 'string' && uuid.test(value);
const isHandle = value => typeof value === 'string' && /^[a-z][a-z0-9_]{1,23}$/.test(value);
const pairing = new WeakSet();
const sessionError = 'Cihaz oturumu doğrulanamadı.';
const profileError = 'Cihazın hesap bağlantısı doğrulanamadı.';
const mismatch = 'Cihaz kayıtlı hesapla eşleşmiyor.';

// Auth and RPC failures can contain the request body or session credentials.
// Only pass local, fixed messages to the command's error handler.
async function request(run, message) {
  try {
    const result = await run();
    if (result && !result.error && result.data !== undefined) return result.data;
  } catch {}
  throw Error(message);
}

async function authId(db, code) {
  let data = await request(() => db.auth.getSession(), sessionError);
  if (code && data?.session === null) {
    data = await request(() => enrollment.signIn(db,'',undefined,{kind:'device',code}), sessionError);
  }
  const id = data?.session?.user?.id;
  if (!isId(id)) throw Error(sessionError);
  return id;
}

async function profile(db, deviceId) {
  // The RLS policy resolves the owner. Filtering by the Auth UID would hide
  // that row on a secondary device. Never select a profile by caller input.
  const row = await request(() => db.from('gk_profiles').select('id,handle').maybeSingle(), profileError);
  if (await authId(db) !== deviceId) throw Error(mismatch);
  if (row === null) return null;
  if (!isId(row?.id) || !isHandle(row.handle)) throw Error(profileError);
  return {id:row.id, deviceId, handle:row.handle};
}

async function verifyDevice(db, cfg) {
  if (!isId(cfg?.id) || !isId(cfg.deviceId) || !isHandle(cfg.handle)) throw Error(mismatch);
  const deviceId = await authId(db);
  if (deviceId !== cfg.deviceId) throw Error(mismatch);
  const current = await profile(db, deviceId);
  if (!current || current.id !== cfg.id || current.handle !== cfg.handle) throw Error(mismatch);
  return current;
}

async function linkDevice(db, code, {expectedHandle} = {}) {
  if (typeof code !== 'string' || !/^[a-f0-9]{64}$/.test(code)) throw Error('Geçersiz cihaz kodu.');
  if (expectedHandle !== undefined) {
    if (typeof expectedHandle !== 'string' || !/^@?[a-z][a-z0-9_]{1,23}$/i.test(expectedHandle)) {
      throw Error('Geçersiz kullanıcı adı.');
    }
    expectedHandle = expectedHandle.replace(/^@/, '').toLowerCase();
  }
  if (pairing.has(db)) throw Error('Cihaz bağlantısı zaten başlatıldı.');
  pairing.add(db);
  try {
    const deviceId = await authId(db, code);
    const current = await profile(db, deviceId);
    if (current) {
      // A previous attempt may have committed before saving its result.
      // Recover only a deliberately named, already linked secondary device.
      if (current.id !== deviceId && current.handle === expectedHandle) return current;
      throw Error('Bu cihaz zaten bir hesaba bağlı.');
    }
    const owner = await request(async () => {
      const result = await db.rpc('gk_link_device', {p_code:code});
      await enrollment.resetIntent(db, result.error, deviceId);
      return result;
    }, 'Cihaz bağlanamadı. Kodu ve bağlantıyı kontrol et.');
    if (!isId(owner) || owner === deviceId) throw Error(profileError);
    const linked = await profile(db, deviceId);
    if (!linked || linked.id !== owner ||
        (expectedHandle !== undefined && linked.handle !== expectedHandle)) throw Error(mismatch);
    return linked;
  } finally {
    pairing.delete(db);
  }
}

module.exports = {linkDevice, verifyDevice};
