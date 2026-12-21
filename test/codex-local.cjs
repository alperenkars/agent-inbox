// Run separately with "node test/codex-local.cjs". Requires Codex and a loopback socket.
const assert = require('node:assert/strict');
const {execFile} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {promisify} = require('node:util');

async function receive() {
  const {codex} = require('../src/codex.cjs');
  const root = process.cwd();
  assert.ok(process.env.TEST_EVENT_ID && path.basename(root).startsWith('agent-inbox-codex-'));
  assert.equal(fs.realpathSync(process.env.HOME), root);
  assert.equal(fs.realpathSync(process.env.CODEX_HOME), path.join(root, '.codex'));
  const row = {
    id:process.env.TEST_EVENT_ID, contact:randomUUID(), sender_handle:'test_peer',
    kind:'text', body:'Yerel teslim testi 📌\nALINDI ' + randomUUID(), link:null
  };
  const thread = await codex(root, 'init');
  const first = await codex(root, 'deliver', row);
  assert.equal(first.thread, thread);
  assert.equal(first.event, row.id);
  assert.ok(first.turn);
  assert.deepEqual(await codex(root, 'deliver', row), first);
}

async function test() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-inbox-codex-'));
  const home = path.join(root, '.codex');
  const id = randomUUID();
  const inputs = [];
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/responses' || req.headers.authorization) {
      res.writeHead(403).end();
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    inputs.push(JSON.parse(raw));
    const response = {id:'resp_local', object:'response', model:'local-test'};
    const item = {
      id:'msg_local', type:'message', role:'assistant', status:'completed',
      content:[{type:'output_text', text:'ALINDI ' + id, annotations:[]}]
    };
    res.writeHead(200, {'Content-Type':'text/event-stream'});
    function event(type, fields) {
      res.write('event: ' + type + '\ndata: ' + JSON.stringify({type, ...fields}) + '\n\n');
    }
    event('response.created', {response:{...response, status:'in_progress', output:[]}});
    event('response.output_item.added', {output_index:0, item:{...item, status:'in_progress', content:[]}});
    event('response.output_text.delta', {item_id:item.id, output_index:0, content_index:0, delta:item.content[0].text});
    event('response.output_item.done', {output_index:0, item});
    event('response.completed', {response:{...response, status:'completed', output:[item]}});
    res.end();
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, 'config.toml'), [
      'model = "local-test"',
      'model_provider = "fixture"',
      'cli_auth_credentials_store = "file"',
      'check_for_update_on_startup = false',
      '[analytics]', 'enabled = false',
      '[model_providers.fixture]', 'name = "Loopback"',
      'base_url = "http://127.0.0.1:' + server.address().port + '/v1"',
      'wire_api = "responses"', 'requires_openai_auth = false',
      'request_max_retries = 0', 'stream_max_retries = 0'
    ].join('\n'));
    await promisify(execFile)(process.execPath, [__filename, 'receive'], {
      cwd:root, timeout:25000,
      env:{
        HOME:root, CODEX_HOME:home, TMPDIR:root, PATH:process.env.PATH,
        TEST_EVENT_ID:id, NO_PROXY:'127.0.0.1,localhost',
        HTTP_PROXY:'http://127.0.0.1:1', HTTPS_PROXY:'http://127.0.0.1:1'
      }
    });
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].model, 'local-test');
    assert.ok(JSON.stringify(inputs[0].input).includes('Gelen ileti ' + id));
    assert.ok(JSON.stringify(inputs[0].input).includes('Yerel teslim testi'));
    console.log('PASS Codex App Server, local response, one turn across delivery and replay');
  } finally {
    server.close();
    fs.rmSync(root, {recursive:true, force:true});
  }
}

(process.argv[2] === 'receive' ? receive() : test()).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
