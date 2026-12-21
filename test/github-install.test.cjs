const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {execFileSync} = require('node:child_process');
const spec = require('../package.json');
const {setupURL} = require('../src/setup.cjs');
const runner = path.join(__dirname, '..', spec.bin['agent-inbox']);

test('the GitHub package uses a bundled executable with no install-time build', () => {
  for (const hook of ['build','prepare','prepack','preinstall','install','postinstall']) {
    assert.equal(spec.scripts[hook],undefined);
  }
  assert.equal(spec.dependencies,undefined);
  assert.ok(spec.files.includes(spec.bin['agent-inbox']));
  assert.equal(execFileSync(process.execPath,[runner,'--version'],{encoding:'utf8'}).trim(),spec.version);
  const built = path.resolve(__dirname,'../dist/connector/package/runner.cjs');
  if (fs.existsSync(built)) assert.ok(fs.readFileSync(built).equals(fs.readFileSync(runner)));
});

test('the CLI builds only scoped setup URLs and rejects unknown agents or malformed nonces', () => {
  const nonce='ab'.repeat(16);
  for (const agent of ['codex','claude']) {
    assert.equal(setupURL(agent,nonce),
      'https://alperenkars.github.io/agent-inbox/start/?profile='+agent+'#setup='+nonce);
  }
  assert.throws(()=>setupURL('other',nonce));
  assert.throws(()=>setupURL('codex',nonce+'?query'));
});
