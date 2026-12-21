const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
// Keep these exclusions in sync with gk_send_text. CR, LF and TAB are valid.
const unsafeCharacters = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u;

function validateBody(body) {
  if (typeof body !== 'string' || !body.trim() || [...body].length > 4000) {
    throw Error('İleti 1–4000 karakter içermeli ve yalnızca boşluktan oluşmamalı.');
  }
  if (unsafeCharacters.test(body)) throw Error('İleti geçersiz bir kontrol karakteri içeriyor.');
  return body;
}

// Emit just the fields the receiving agent needs. Older rows have no body column.
function envelope(row) {
  if (!uuid.test(row.id) || typeof row.sender_handle !== 'string' || !/^[a-z][a-z0-9_]{1,23}$/.test(row.sender_handle)) {
    throw Error('Geçersiz ileti.');
  }
  const message = {event: row.id, from: row.sender_handle, kind: row.kind};
  if (row.kind === 'text') {
    if (row.link != null) throw Error('Metin iletisinde ayrı bağlantı alanı olamaz.');
    return {...message, body: validateBody(row.body)};
  }
  if (row.kind === 'link') {
    const url = new URL(row.link);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.href.length > 2048) {
      throw Error('Geçersiz bağlantı.');
    }
    return {...message, link: url.href};
  }
  if (row.kind === 'invite' || row.kind === 'accepted') return {...message, link: null};
  throw Error('Bilinmeyen ileti türü.');
}

// Keep one physical record per line, including on Unicode-aware line readers.
function jsonLine(value) {
  return JSON.stringify(value).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
}

// An authenticated INSERT can skip a second database read. Reject partial
// changefeeds and let the ordinary pending query recover them instead.
function insertedEvent(payload,me) {
  const row=payload?.new;
  if(payload?.eventType!=='INSERT' || !row || row.recipient!==me ||
     row.delivered_at!==null || !uuid.test(row.contact) || !uuid.test(row.sender) || row.sender===me) return null;
  try { envelope(row); return row; } catch { return null; }
}
module.exports = {uuid, validateBody, envelope, jsonLine, insertedEvent};
