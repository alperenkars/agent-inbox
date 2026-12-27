// bun test/pair.cjs [path-to-native-client]
// Only the loopback service is simulated. The two clients use real auth storage,
// PostgREST requests and a Supabase Realtime WebSocket subscription.
const assert = require('node:assert/strict');
const {execFile, spawn} = require('node:child_process');
const {createHash, randomUUID} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const executable = process.argv[2] ? path.resolve(process.argv[2]) : 'node';
const clientArgs = process.argv[2] ? [] : [path.resolve(__dirname, '../src/client.cjs')];

function profile(root, url, handle) {
  const dir = path.join(root, handle);
  fs.mkdirSync(dir);
  const id = randomUUID();
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const claims = Buffer.from(JSON.stringify({sub: id, exp, role: 'authenticated'})).toString('base64url');
  const token = 'eyJhbGciOiJIUzI1NiJ9.' + claims + '.fixture';
  const storage = 'auth-' + createHash('sha256').update('sb-127-auth-token').digest('hex');
  fs.writeFileSync(path.join(dir, 'pilot.json'), JSON.stringify({
    url, handle, id, key: 'sb_publishable_fixture'
  }));
  fs.writeFileSync(path.join(dir, storage), JSON.stringify({
    access_token: token, refresh_token: 'fixture', token_type: 'bearer',
    expires_at: exp, expires_in: 3600, user: {id}
  }));
  return {id, authorization: 'Bearer ' + token, env: {...process.env, AGENT_INBOX_DIR: dir}};
}

function run(user, args, input = '') {
  return new Promise((resolve, reject) => {
    const child = execFile(executable, [...clientArgs, ...args], {env: user.env, timeout: 10000},
      (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.end(input);
  });
}

function startMonitor(user) {
  const child = spawn(executable, [...clientArgs, 'claude-listen'], {env: user.env});
  const lines = [];
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  readline.createInterface({input: child.stdout}).on('line', line => lines.push(line));
  const closed = new Promise(resolve => child.once('close', resolve));
  return {
    async waitFor(condition) {
      // Finish before the 15s fallback poll to prove delivery came via WebSocket.
      const deadline = Date.now() + 8000;
      while (!condition()) {
        if (child.exitCode !== null || Date.now() > deadline) {
          throw Error('Claude monitor failed or timed out: ' + stderr);
        }
        await Bun.sleep(25);
      }
    },
    async next() {
      await this.waitFor(() => lines.length > 0);
      return JSON.parse(lines.shift());
    },
    async stop() {
      child.kill('SIGTERM');
      const force = setTimeout(() => child.kill('SIGKILL'), 4000);
      try { await closed; } finally { clearTimeout(force); }
    }
  };
}

function loopback(root) {
  const contact = randomUUID();
  const rows = new Map();
  const state = {accepted: true, auto: false, ambiguous: false, enabled: false, subscriptions: 0, attempts: 0, heartbeats: 0};
  const otherContact = randomUUID();
  let subscription;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request, server) {
      if (request.headers.get('upgrade') === 'websocket' && server.upgrade(request)) return;
      const url = new URL(request.url);
      const route = url.pathname.split('/').pop();
      const auth = request.headers.get('authorization');
      const args = request.method === 'POST' ? await request.json() : {};
      if (auth === receiver.authorization) {
        if (route === 'gk_connection') return Response.json(true);
        if (route === 'gk_heartbeat') {
          state.heartbeats++;
          return Response.json(null);
        }
        if (route === 'gk_enable_text') {
          state.enabled = true;
          return Response.json(null);
        }
        if (route === 'gk_events' && url.searchParams.get('recipient') === 'eq.' + receiver.id &&
            url.searchParams.get('delivered_at') === 'is.null') {
          const pending = [...rows.values()].filter(row => !row.delivered_at && !row.received_at);
          return Response.json(pending);
        }
        if (route === 'gk_receive') {
          for (const id of args.p_ids) rows.get(id).received_at ||= new Date().toISOString();
          return Response.json(args.p_ids.length);
        }
        if (route === 'gk_model_pending') {
          return Response.json([...rows.values()].filter(row => row.received_at && !row.delivered_at && state.accepted && state.auto));
        }
        if (route === 'gk_model_allowed') {
          const row = rows.get(args.p_id);
          return Response.json(Boolean(row?.received_at && !row.delivered_at && state.accepted && state.auto));
        }
        if (route === 'gk_ack' && rows.has(args.p_id)) {
          rows.get(args.p_id).delivered_at ||= new Date().toISOString();
          return Response.json(null);
        }
      }
      if (auth === sender.authorization) {
        if (route === 'gk_events' && url.searchParams.get('sender') === 'eq.' + sender.id) {
          assert.equal(url.searchParams.get('select'), 'id,kind,created_at,delivered_at');
          const event = rows.get(url.searchParams.get('id')?.slice(3));
          if (event) return Response.json({id:event.id,kind:event.kind,delivered_at:event.delivered_at});
        }
        if (route === 'gk_directory') {
          // An upgraded client may still encounter a pre-directory server.
          return Response.json({code: 'PGRST202', message: 'Function missing'}, {status: 404});
        }
        if (route === 'gk_friends') {
          const contacts = state.accepted ? [{contact, handle: 'receiver'}] : [];
          if (state.ambiguous) contacts.push({contact: otherContact, handle: 'cetin'});
          return Response.json(contacts);
        }
        if (route === 'gk_send' || route === 'gk_send_text') {
          state.attempts++;
          const text = route === 'gk_send_text';
          if (!state.accepted || args.p_contact !== contact || (text && !state.enabled)) {
            return Response.json({message: 'Recipient unavailable'}, {status: 400});
          }
          const id = args.p_id;
          if (!rows.has(id)) {
            const row = {
              id, contact, sender_handle: 'sender', recipient: receiver.id, delivered_at: null,
              kind: text ? 'text' : 'link', body: args.p_body ?? null, link: args.p_link ?? null
            };
            rows.set(id, row);
            subscription?.send('postgres_changes', {
              ids: [1], data: {schema: 'public', table: 'gk_events', type: 'INSERT', record: row, columns: []}
            });
          }
          return Response.json(id);
        }
      }
      return Response.json({message: 'Unexpected request: ' + route}, {status: 400});
    },
    websocket: {
      message(socket, raw) {
        const frame = JSON.parse(raw);
        // Phoenix v1 uses named fields and v2 uses a five-tuple.
        const tuple = Array.isArray(frame);
        const [join, ref, topic, event, payload] = tuple ? frame :
          [null, frame.ref, frame.topic, frame.event, frame.payload];
        const send = (event, payload, ref = null) => socket.send(JSON.stringify(tuple ?
          [join, ref, topic, event, payload] : {topic, ref, event, payload}));
        const response = {};
        if (event === 'phx_join') {
          const [filter] = payload.config.postgres_changes;
          if (filter.table !== 'gk_events' || filter.filter !== 'recipient=eq.' + receiver.id) return;
          response.postgres_changes = [{...filter, id: 1}];
          subscription = {socket, send};
          state.subscriptions++;
        }
        send('phx_reply', {status: 'ok', response}, ref);
      },
      close(socket) {
        if (subscription?.socket === socket) subscription = undefined;
      }
    }
  });
  const url = 'http://127.0.0.1:' + server.port;
  const sender = profile(root, url, 'sender');
  const receiver = profile(root, url, 'receiver');
  return {sender, receiver, state, rows, server};
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-inbox-pair-'));
  let monitor, fixture;
  try {
    fixture = loopback(root);
    const {sender, receiver, state, rows} = fixture;
    await run(sender, ['contact-save', '@receiver', 'Çetin']);
    const [saved] = JSON.parse(await run(sender, ['contacts', 'cetin']));
    assert.equal(saved.name, 'Çetin');
    assert.equal(saved.presence, 'unknown');
    const book = await run(sender, ['contact-export']);
    await run(sender, ['contact-clear','@receiver']);
    const invalid = JSON.stringify([{handle:'receiver',name:'Invalid'}, {handle:'missing',name:'Unknown'}]);
    await assert.rejects(run(sender, ['contact-import'], invalid), /arkadaşlık bulunamadı/);
    assert.equal(JSON.parse(await run(sender, ['resolve','@receiver'])).name, 'receiver');
    assert.deepEqual(JSON.parse(await run(sender, ['contact-import'], book)), {updated:1});
    assert.equal(JSON.parse(await run(sender, ['resolve','Cetin'])).contact, saved.contact);
    state.accepted = false;
    await assert.rejects(run(sender, ['send-text', 'Çetin'], 'Must not be sent'), /arkadaşlık bulunamadı/);
    assert.equal(state.attempts, 0, 'A stale contact must not reach a send RPC');
    state.accepted = true;
    state.ambiguous = true;
    await assert.rejects(run(sender, ['send-text', 'Çetin'], 'Ambiguous recipient'), /@cetin, @receiver/);
    assert.equal(state.attempts, 0, 'An alias/handle collision must block delivery');
    state.ambiguous = false;

    state.auto = true; // Explicit opt-in for this contact before either message.
    monitor = startMonitor(receiver);
    await monitor.waitFor(() => state.enabled && state.subscriptions === 1);
    const body = "Özet 🧩\nİkinci satır: 'tırnak', \`code\`, $(echo literal)\n";
    const id = randomUUID();
    const send = () => run(sender, ['send-text', 'Çetin', id], body);
    await send();
    const event = {event: id, from: 'sender', kind: 'text', body};
    assert.deepEqual(await monitor.next(), event);
    await send();
    assert.equal(rows.size, 1, 'A retry must preserve the message ID');
    assert.ok(rows.get(id).received_at, 'A device receipt must precede model processing');
    assert.equal(rows.get(id).delivered_at, null, 'Printing a message must not acknowledge it');
    assert.equal(JSON.parse(await run(sender, ['receipt',id])).status, 'stored');
    await monitor.stop();

    const link = 'https://example.org/pair?one=1&two=2';
    const linkId = randomUUID();
    await run(sender, ['send', '@receiver', link, linkId]);
    monitor = startMonitor(receiver);
    await monitor.waitFor(() => state.subscriptions === 2);
    assert.deepEqual(await monitor.next(), event, 'Unacknowledged text must be replayed');
    assert.deepEqual(await monitor.next(), {event: linkId, from: 'sender', kind: 'link', link});
    for (const eventId of [id, linkId]) {
      assert.equal(rows.get(eventId).delivered_at, null);
      await run(receiver, ['claude-ack', eventId]);
      assert.ok(rows.get(eventId).delivered_at);
      assert.equal(JSON.parse(await run(sender, ['receipt',eventId])).status, 'acknowledged');
    }
    assert.equal(state.heartbeats, 0, 'Receiver must opt in before publishing presence');
    console.log('PASS isolated profiles, import/export, stale/ambiguous contact, text push, retry, offline link, replay, explicit receipts');
  } finally {
    await monitor?.stop();
    fixture?.server.stop(true);
    fs.rmSync(root, {recursive: true, force: true});
  }
}

if (typeof Bun === 'undefined') {
  require('node:test')('Codex → Claude loopback', {skip: 'Run bun test/pair.cjs'}, () => {});
} else {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
