'use strict';

const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {createInterface} = require('node:readline/promises');
const {Writable} = require('node:stream');
const {gunzipSync} = require('node:zlib');
const shared = require('../docs/config.json');
const {parseNetwork, validRef, sharedNetwork} = require('./network.cjs');
const {show} = require('./setup.cjs');

function fail(message) { throw Object.assign(Error(message), {public:true}); }

function installSQL() {
  if (typeof INBOX_INSTALL_SQL === 'undefined') return require('../scripts/source-sql.cjs')();
  return gunzipSync(Buffer.from(INBOX_INSTALL_SQL, 'base64')).toString('utf8');
}

function descriptor(id) {
  try { return parseNetwork(id, shared.url); }
  catch { fail('Ağ adresi geçersiz. Kendi projenin adresini ve Publishable key değerini kullan.'); }
}
function projectRef(raw) {
  const ref = /^https:\/\/([a-z0-9]{20})\.supabase\.co\/?$/.exec(raw)?.[1] || raw;
  if (!validRef(ref) || shared.url === 'https://' + ref + '.supabase.co') {
    fail('Kendi projenin https://….supabase.co adresini gir.');
  }
  return ref;
}

async function probe(network, request = fetch) {
  async function get(endpoint) {
    let response;
    try {
      response = await request(network.url + endpoint, {
        headers: {apikey:network.publishableKey}, redirect:'error', signal:AbortSignal.timeout(10000)
      });
    } catch { fail('Supabase projesine ulaşılamadı. Ağ bağlantını ve adresi kontrol et.'); }
    if ([401,403].includes(response.status)) fail('Publishable key bu proje için doğrulanamadı.');
    if (response.status === 404 && endpoint.startsWith('/rest/')) return null;
    if (!response.ok) fail('Proje yapılandırması doğrulanamadı. Supabase ayarlarını kontrol et.');
    try { return await response.json(); }
    catch { fail('Supabase yanıtı okunamadı.'); }
  }
  const auth = await get('/auth/v1/settings');
  const version = await get('/rest/v1/rpc/gk_network_version');
  return {auth: auth?.external?.anonymous_users === true && !auth.disable_signup, schema: version === 1};
}

function copySQL(sql) {
  const command = process.platform === 'darwin' ? ['/usr/bin/pbcopy']
    : process.platform === 'win32' ? [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'clip.exe')]
    : process.env.WAYLAND_DISPLAY ? ['/usr/bin/wl-copy'] : ['/usr/bin/xclip', '-selection', 'clipboard'];
  const [bin,...args] = command;
  return spawnSync(bin, args, {input:sql, timeout:3000, windowsHide:true, stdio:['pipe','ignore','ignore']}).status === 0;
}

function questions() {
  if (!process.stdin.isTTY) fail('Kurulumu terminalde başlat. Yalnız SQL için self-host --sql kullan.');
  // Suppress terminal echo in case someone pastes the wrong kind of key.
  let hidden = false;
  const output = new Writable({write(chunk, enc, done) {
    if (!hidden) process.stderr.write(chunk);
    done();
  }});
  const rl = createInterface({input:process.stdin, output, terminal:true, historySize:0});
  const cancel = new AbortController();
  rl.once('close', () => cancel.abort());
  rl.once('SIGINT', () => cancel.abort());
  return {
    async ask(prompt, masked) {
      hidden = !!masked;
      if (hidden) process.stderr.write(prompt);
      try { return (await rl.question(hidden ? '' : prompt, {signal:cancel.signal})).trim(); }
      catch { fail('Kurulum iptal edildi.'); }
      finally { if (hidden) process.stderr.write('\n'); hidden = false; }
    },
    close:() => rl.close()
  };
}

async function configureNetwork(argv, options) {
  const wizard = argv[0] === 'self-host';
  if (!wizard && argv[0] !== '--network') return {argv, network:sharedNetwork(shared)};
  const {mkdir,write,read,home=os.homedir(),request,copy=copySQL,open=show,
    log=message => console.error(message)} = options;
  const folder = ref => {
    const root = path.join(home,'.agent-inbox');
    const base = path.join(root,'connect');
    const dir = path.join(base,ref);
    for (const part of [root,base,dir]) mkdir(part);
    return dir;
  };

  if (!wizard) {
    const id = argv[1];
    const provided = !validRef(id) && descriptor(id);
    const ref = provided ? provided.ref : id;
    const file = path.join(folder(ref),'network.txt');
    const saved = read(file);
    if (!saved && !provided) fail('Kayıtlı ağ bulunamadı. Önce kendi ağının panelinden ajanını bağla.');
    const network = provided || descriptor(saved);
    if (network.ref !== ref || (saved && saved !== network.id)) fail('Kayıtlı ağ farklı. Anahtar değiştiyse self-host komutunu yeniden çalıştır.');
    if (!saved) {
      const state = await probe(network,request);
      if (!state.schema || !state.auth) fail('Bu ağ henüz hazır değil. Ağın sahibine haber ver.');
      write(file, network.id);
    }
    return {argv:argv.slice(2), network};
  }

  const args = argv.slice(1);
  if (args.length && !(args.length === 1 && args[0] === '--no-open') &&
      (!['codex','desktop','claude','panel'].includes(args[0]) || args.length > 2 || (args.length === 2 && args[1] !== '--no-open'))) {
    fail('self-host [codex | desktop | claude | panel] [--no-open]');
  }
  const noOpen = args.includes('--no-open');
  const {ask,close} = options.questions || questions();
  try {
    log('Yeni ve boş bir Supabase projesi kullan. Connect menüsünden iki değeri kopyala.');
    const ref = projectRef((await ask('Project URL  ')).trim());
    const key = (await ask('Publishable key  (sb_publishable_…)  ', true)).trim();
    const network = descriptor(ref + '.' + key);
    const dashboard = 'https://supabase.com/dashboard/project/' + ref;
    const dir = folder(ref);
    let state = await probe(network, request);
    if (!state.schema) {
      const file = path.join(dir,'install.sql');
      const sql = installSQL();
      write(file, sql + '\n');
      log('Yalnız boş projede çalıştır. Kurulum dosyası ' + file);
      const answer = await ask('SQL’i panoya kopyalamak için Enter’a bas. Atlamak için h yaz. ');
      if (answer === '' && copy(sql)) log('Kopyalandı. SQL Editor’a yapıştır ve Run’a bas.');
      else log('Dosyanın içeriğini SQL Editor’a yapıştır ve Run’a bas.');
      open(dashboard + '/sql/new', noOpen);
      await ask('İşlem başarılı olduğunda Enter’a bas. ');
      state = await probe(network,request);
      if (!state.schema) fail('SQL kurulumu doğrulanamadı. Run sonucunu kontrol et ve tekrar dene.');
    }
    if (!state.auth) {
      log('Anonymous Sign-Ins ve yeni kayıtları etkinleştir. Save ile kaydet.');
      open(dashboard + '/auth/providers',noOpen);
      await ask('Kaydedince Enter’a bas. ');
      state = await probe(network,request);
    }
    if (!state.auth) fail('Anonymous Sign-Ins veya yeni kayıtlar kapalı. Etkinleştirip tekrar dene.');
    if (!state.schema) fail('SQL kurulumu doğrulanamadı. Run sonucunu kontrol et ve tekrar dene.');
    write(path.join(dir,'network.txt'),network.id);
    log('Ağ hazır. Yeniden açmak için npx github:alperenkars/agent-inbox --network ' + ref);
    return {argv:args,network};
  } finally { close(); }
}

module.exports = {configureNetwork,installSQL};
