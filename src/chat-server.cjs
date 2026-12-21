// Loopback gateway for the embedded inbox. Only the store touches Supabase.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const {uuid, validateBody, jsonLine} = require('./envelope.cjs');

const HOST = '127.0.0.1';
const PORT = 43178;
const PAIR_TTL = 10 * 60 * 1000;
const BODY_LIMIT = 32 * 1024;
const staticFiles = new Map([
  ['/', ['index.html','text/html']],
  ['/chat.js', ['chat.js','text/javascript']],
  ['/chat.css', ['chat.css','text/css']]
]);
const routes = new Set(['/api/pair','/api/proof','/api/events','/api/snapshot','/api/history','/api/send','/api/rename','/api/online']);
const visibleErrors = new Set([
  'Önce arkadaşlık davetini kabul edin.',
  'Bu kişi henüz metin alamıyor. Bir bağlantı gönderebilirsin.',
  'Bu ileti kimliği farklı bir mesaj için kullanılmış.',
  'Geçersiz bağlantı.',
  'Geçersiz kişi adı.',
  'Gelen kutusu çevrimdışı. Önce çevrimiçi ol.',
  'Kişi artık rehberinde değil.',
  'Ad 1–64 karakter olmalı. @kullanıcı ve bağlantı kimlikleri ayrılmıştır.'
]);

function privateFile(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) || stat.uid !== process.getuid() || stat.size > 128) {
      throw Error('Güvensiz yerel erişim dosyası.');
    }
    return {value:fs.readFileSync(fd, 'utf8'),time:stat.mtimeMs};
  } finally { fs.closeSync(fd); }
}

function readKey(root) {
  const file = path.join(root, 'chat.key');
  try {
    fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), {flag:'wx',mode:0o600});
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const {value} = privateFile(file);
  if (!/^[a-f0-9]{64}$/.test(value)) throw Error('Geçersiz yerel erişim anahtarı.');
  return value;
}

function issuePair(root) {
  const file = path.join(root, 'chat.pair');
  const temp = file + '.' + crypto.randomUUID();
  fs.writeFileSync(temp,crypto.randomBytes(6).toString('hex').toUpperCase(),{flag:'wx',mode:0o600});
  fs.renameSync(temp,file);
}

function equal(a,b) {
  if (typeof a !== 'string') return false;
  const bytes = Buffer.from(a);
  return bytes.length === Buffer.byteLength(b) && crypto.timingSafeEqual(bytes,Buffer.from(b));
}

function acceptPair(root,code) {
  const file = path.join(root,'chat.pair');
  try {
    const {value,time} = privateFile(file);
    if (Date.now() - time > PAIR_TTL || !/^[A-F0-9]{12}$/.test(value) ||
        typeof code !== 'string' || !equal(code.trim().toUpperCase(),value)) return false;
    fs.unlinkSync(file);
    return true;
  } catch { return false; }
}

function reply(res,status,body) {
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});
  res.end(JSON.stringify(body));
}

function fail(res,status,error) { reply(res,status,{error}); }

async function readBody(req) {
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > BODY_LIMIT) throw Error('Body limit');
    chunks.push(chunk);
  }
  const body = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error('JSON object required');
  return body;
}

function feed() {
  const subscribers = new Set();
  function write(res,line) {
    if (!res.writableEnded && !res.write(line)) res.destroy();
  }
  return {
    subscribe(res) {
      if (subscribers.size >= 24) return fail(res,429,'Çok fazla açık pencere var.');
      res.writeHead(200,{'Content-Type':'application/x-ndjson; charset=utf-8'});
      subscribers.add(res);
      const beat = setInterval(() => write(res,'\n'),15000);
      res.on('close', () => {
        clearInterval(beat);
        subscribers.delete(res);
      });
      write(res,'\n');
    },
    emit(event) {
      if (!subscribers.size) return;
      const line = jsonLine(event.type === 'message' ? {type:'message',message:event.message} : {type:'sync'}) + '\n';
      for (const res of subscribers) write(res,line);
    },
    close() { for (const res of subscribers) res.end(); }
  };
}

const isId = value => typeof value === 'string' && uuid.test(value);
const isTime = value => typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value));

async function startChatServer({
  root = process.env.AGENT_INBOX_DIR || path.join(os.homedir(),'.agent-inbox'),
  both = false, port = PORT, assets = path.resolve(__dirname,'../chat'),
  openStore = require('./chat-store.cjs').openChatStore
} = {}) {
  const profiles = new Map();
  const key = readKey(root);
  let host;
  let failures = [];
  function proofFor(challenge) {
    if (typeof challenge !== 'string' || !/^[a-f0-9]{64}$/.test(challenge)) return null;
    return crypto.createHmac('sha256',key).update('agent-inbox:v1:'+challenge).digest('hex');
  }
  async function handle(req,res) {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    if (req.headers.host !== host) return fail(res,403,'Geçersiz adres.');
    if (req.method === 'GET') {
      const asset = staticFiles.get(req.url.split('?')[0]);
      if (!asset) return fail(res,404,'Bulunamadı.');
      const proof = proofFor(req.headers['x-inbox-challenge']);
      if (asset[0] === 'index.html' && proof) res.setHeader('X-Inbox-Proof',proof);
      const data = await fs.promises.readFile(path.join(assets,asset[0]));
      res.writeHead(200,{'Content-Type':asset[1]+'; charset=utf-8'});
      return res.end(data);
    }
    if (req.method !== 'POST' || !routes.has(req.url)) return fail(res,404,'Bulunamadı.');
    if (req.headers.origin !== 'http://'+host || req.headers['x-inbox'] !== '1' ||
        !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '')) {
      return fail(res,403,'Bu istek kabul edilmedi.');
    }
    const route = req.url;
    if (!['/api/pair','/api/proof'].includes(route) && !equal(req.headers.authorization,'Bearer '+key)) {
      return fail(res,401,'Bu pencereyi eşleştir.');
    }
    if (Number(req.headers['content-length']) > BODY_LIMIT) return fail(res,413,'İstek çok büyük.');
    let body;
    try { body = await readBody(req); }
    catch { return fail(res,400,'Geçersiz istek.'); }

    if (route === '/api/proof') {
      const proof = proofFor(body.challenge);
      if (!proof) return fail(res,400,'Geçersiz doğrulama isteği.');
      return reply(res,200,{proof});
    }
    if (route === '/api/pair') {
      failures = failures.filter(time => Date.now()-time < 60000);
      if (failures.length >= 6) return fail(res,429,'Bir dakika sonra tekrar dene.');
      if (!acceptPair(root,body.code)) {
        failures.push(Date.now());
        return fail(res,401,'Kod hatalı veya süresi dolmuş.');
      }
      failures = [];
      return reply(res,200,{token:key});
    }
    const profile = profiles.get(body.profile);
    if (!profile) return fail(res,404,'Bu profil bağlı değil.');
    const {store,stream} = profile;
    if (route === '/api/events') return stream.subscribe(res);
    if (route === '/api/snapshot') {
      const {me,connected,enabled,sharing,peers} = await store.snapshot();
      return reply(res,200,{me:{handle:me.handle},connected,enabled,sharing,peers,profiles:[...profiles.keys()]});
    }
    if (route === '/api/online') {
      if (typeof body.enabled !== 'boolean') return fail(res,400,'Geçersiz bağlantı seçimi.');
      const {enabled,sharing} = await store.online(body.enabled);
      return reply(res,200,{enabled,sharing});
    }
    const {contact,before,beforeId,id,text,name} = body;
    if (!isId(contact)) return fail(res,400,'Geçersiz kişi.');
    if (route === '/api/history') {
      if ((before != null || beforeId != null) && !(isTime(before) && isId(beforeId))) {
        return fail(res,400,'Geçersiz mesaj sırası.');
      }
      return reply(res,200,await store.history(contact,before ?? undefined,beforeId ?? undefined));
    }
    if (route === '/api/rename') {
      if (typeof name !== 'string' || [...name].length > 64) return fail(res,400,'En fazla 64 karakter kullan.');
      return reply(res,200,await store.rename(contact,name));
    }
    if (route !== '/api/send') return fail(res,404,'Bulunamadı.');
    if (!isId(id)) return fail(res,400,'Geçersiz mesaj kimliği.');
    try { validateBody(text); } catch (error) { return fail(res,400,error.message); }
    return reply(res,200,await store.send(contact,id,text));
  }

  const server = http.createServer({requestTimeout:15000,headersTimeout:10000}, (req,res) => {
    handle(req,res).catch(error => {
      if (res.headersSent) return res.destroy();
      if (visibleErrors.has(error?.message)) return fail(res,400,error.message);
      fail(res,502,'İşlem tamamlanamadı. Bağlantını kontrol edip tekrar dene.');
    });
  });
  async function close() {
    for (const {stream} of profiles.values()) stream.close();
    if (server.listening) {
      await new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      });
    }
    await Promise.allSettled([...profiles.values()].map(({store}) => store.close()));
  }
  async function addProfile(id,dir) {
    const stream = feed();
    const store = await openStore(dir,{onChange:stream.emit});
    profiles.set(id,{store,stream});
  }
  try {
    await addProfile('codex',root);
    if (both) await addProfile('claude',process.env.AGENT_INBOX_CLAUDE_DIR || path.join(root,'claude'));
    await new Promise((resolve,reject) => {
      server.once('error',reject);
      server.listen(port,HOST,resolve);
    });
    host = HOST+':'+server.address().port;
    issuePair(root);
    return {url:'http://'+host,close};
  } catch (error) {
    await close();
    throw error;
  }
}

async function main() {
  if (process.argv.includes('--pair')) {
    const root = process.env.AGENT_INBOX_DIR || path.join(os.homedir(),'.agent-inbox');
    privateFile(path.join(root,'chat.key'));
    issuePair(root);
    return;
  }
  const {url,close} = await startChatServer({both:process.argv.includes('--both')});
  console.log('Agent Inbox',url);
  process.once('SIGTERM',close);
  process.once('SIGINT',close);
}
if (require.main === module) main().catch(error => {
  console.error(error.code === 'EADDRINUSE' ? 'Gelen kutusu bağlantı noktası kullanımda.' : 'Yerel gelen kutusu açılamadı.');
  process.exitCode = 1;
});
module.exports = {startChatServer, issuePair};
