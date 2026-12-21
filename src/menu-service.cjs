// Standalone service for the menu app. The controlling app verifies its
// installed files and supplies a trusted absolute receiver path, if needed.
// Run with --help for the CLI. Tests can supply a temporary AGENT_INBOX_DIR,
// a fixture executable and a fake startServer without opening any sockets.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawn} = require('node:child_process');
const {startChatServer} = require('./chat-server.cjs');

const usage = `agent-inbox-service [--both] [--receiver /absolute/path/to/client [--receiver-sha256 <hex>]]

Serve the enrolled Codex profile on 127.0.0.1:43178. --both adds the separate
Claude profile. AGENT_INBOX_DIR defaults to ~/.agent-inbox and
AGENT_INBOX_CLAUDE_DIR defaults to its claude subdirectory.
--receiver starts the supplied trusted client in foreground watch mode when
no receiver owns the profile. AGENT_INBOX_RECEIPT_MODEL is inherited.
receiver.stop prevents restart. inbox-paused is handled by the receiver.
SIGTERM and SIGINT close the gateway and stop only this service's child.`;

function options(args) {
  const out = {both:false};
  while (args.length) {
    const flag = args.shift();
    if (flag === '--both' && !out.both) out.both = true;
    else if (flag === '--receiver' && !out.receiver && args[0] && path.isAbsolute(args[0])) out.receiver = args.shift();
    else if (flag === '--receiver-sha256' && !out.sha256 && /^[a-f0-9]{64}$/.test(args[0] || '')) out.sha256 = args.shift();
    else throw Error(usage);
  }
  if (out.sha256 && !out.receiver) throw Error(usage);
  return out;
}

function receiverBlocked(root) {
  // This is a cheap preflight. The receiver still atomically acquires its
  // own proper-lockfile lock and is the only code that can reclaim it.
  const lookup = name => {
    try { return fs.lstatSync(path.join(root,name)); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
  };
  if (lookup('receiver.stop')) return true;
  const lock = lookup('receiver.lock');
  return !!lock && (!lock.isDirectory() || Date.now() - lock.mtimeMs <= 20000);
}

function openLog(root) {
  const {O_WRONLY,O_CREAT,O_APPEND,O_NONBLOCK,O_NOFOLLOW} = fs.constants;
  const fd = fs.openSync(path.join(root,'receiver.log'),O_WRONLY|O_CREAT|O_APPEND|O_NONBLOCK|O_NOFOLLOW,0o600);
  try {
    const s = fs.fstatSync(fd);
    if (!s.isFile() || s.uid !== process.getuid() || s.nlink !== 1) throw Error('Invalid receiver log');
    if ((s.mode & 0o777) !== 0o600) fs.fchmodSync(fd,0o600);
    return fd;
  } catch (error) { fs.closeSync(fd); throw error; }
}

function verifyClient(receiver,sha256) {
  if (!path.isAbsolute(receiver)) throw Error('Expected an absolute receiver path');
  const stat = fs.lstatSync(receiver);
  if (!stat.isFile() || (stat.mode & 0o022)) throw Error('Invalid receiver executable');
  fs.accessSync(receiver,fs.constants.X_OK);
  if (sha256) {
    const hash = crypto.createHash('sha256');
    const fd = fs.openSync(receiver,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    try {
      const chunk = Buffer.alloc(1024*1024);
      let size;
      while ((size=fs.readSync(fd,chunk,0,chunk.length,null))) hash.update(chunk.subarray(0,size));
    } finally { fs.closeSync(fd); }
    if (hash.digest('hex') !== sha256) throw Error('Invalid receiver checksum');
  }
}

function supervise(root,receiver,sha256) {
  let child, timer, stopped = false, backoff = 1000;
  function schedule(delay) {
    if (!stopped) timer = setTimeout(check,delay);
  }
  function retry() {
    schedule(backoff);
    backoff = Math.min(60000,backoff*2);
  }
  function check() {
    if (stopped || child) return;
    let log;
    try {
      if (receiverBlocked(root)) return schedule(3000);
      verifyClient(receiver,sha256);
      log = openLog(root);
      const started = Date.now();
      const proc = spawn(receiver,['watch'],{
        cwd:root,env:{...process.env,AGENT_INBOX_DIR:root},
        stdio:['ignore',log,log],detached:false
      });
      child = proc;
      // Both successful exits and failed spawns emit close. Do not retry
      // twice on error+close or leak raw host paths into system logs.
      proc.on('error',()=>{});
      proc.once('close',()=>{
        child = null;
        if (Date.now()-started >= 30000) backoff = 1000;
        retry();
      });
    } catch {
      console.error('Agent Inbox receiver unavailable. Retrying.');
      retry();
    } finally { if (log !== undefined) fs.closeSync(log); }
  }
  check();
  return async function stop() {
    stopped = true;
    clearTimeout(timer);
    const owned = child;
    if (!owned || owned.exitCode != null || owned.signalCode != null) return;
    await new Promise(resolve=>{
      const timeout = setTimeout(()=>{ if (child === owned) owned.kill('SIGKILL'); },8000);
      owned.once('close',()=>{ clearTimeout(timeout); resolve(); });
      owned.kill('SIGTERM');
    });
  };
}

async function startService({both=false,receiver,sha256}, startServer = startChatServer) {
  const root = path.resolve(process.env.AGENT_INBOX_DIR || path.join(os.homedir(),'.agent-inbox'));
  const compiled = process.versions.bun && /(?:\$bunfs|~BUN)/i.test(process.argv[1]);
  const assets = compiled ? path.join(path.dirname(process.execPath),'chat') : path.resolve(__dirname,'../chat');
  for (const name of ['index.html','chat.css','chat.js']) fs.accessSync(path.join(assets,name),fs.constants.R_OK);
  // Acquire the loopback port before starting a receiver. A second launch
  // must never take ownership of an already running instance's child.
  const gateway = await startServer({root,both,assets});
  const stop = receiver ? supervise(root,receiver,sha256) : async()=>{};
  let closing;
  return () => closing ??= Promise.all([stop(),gateway.close()]);
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') { console.log(usage); return; }
  let config;
  try { config = options(args); }
  catch { console.error(usage); process.exitCode=2; return; }
  const close = await startService(config);
  let closing = false;
  async function finish() {
    if (closing) return;
    closing = true;
    const deadline = setTimeout(()=>process.exit(1),11000);
    try { await close(); process.exit(0); }
    catch { process.exit(1); }
    finally { clearTimeout(deadline); }
  }
  process.on('SIGTERM',finish);
  process.on('SIGINT',finish);
}

if (require.main === module) main(process.argv.slice(2)).catch(error=>{
  console.error(error.code === 'EADDRINUSE' ? 'Agent Inbox port already in use.' : 'Agent Inbox service unavailable.');
  process.exit(1);
});
module.exports = {options,receiverBlocked,verifyClient,supervise,startService};
