// Exercise both real plugin hosts with disposable homes and no enrolled profile.
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const version = require('../package.json').version;
const platform = (process.platform === 'win32' ? 'windows' : process.platform) + '-' + process.arch;
const marketplace = path.resolve(__dirname, '../dist', platform);
const claude = process.env.CLAUDE_BIN || 'claude';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'inbox-install-'));
const env = {
  PATH:process.env.PATH, HOME:tmp, TMPDIR:tmp, CODEX_HOME:path.join(tmp,'codex'),
  CLAUDE_CONFIG_DIR:path.join(tmp,'.claude'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
  AGENT_INBOX_DIR:path.join(tmp,'codex-profile'), AGENT_INBOX_CLAUDE_DIR:path.join(tmp,'claude-profile')
};
fs.mkdirSync(env.CODEX_HOME);
function run(program, ...args) {
  return execFileSync(program,args,{cwd:tmp,env,encoding:'utf8',timeout:30000,stdio:['ignore','pipe','pipe']}).trim();
}
function plugin(host, market) {
  return path.join(host, 'plugins/cache',market,'agent-inbox',version);
}
try {
  const id = 'agent-inbox@agent-inbox-beta';
  const html = fs.readFileSync(path.join(marketplace,'kurulum.html'),'utf8');
  const [codexLink,claudeLink] = Array.from(html.matchAll(/<a href="([^"]+)"/g), m => new URL(m[1]));
  assert.equal(codexLink.protocol,'codex:');
  assert.ok(codexLink.searchParams.get('prompt').includes('codex plugin add '+id));
  assert.equal(claudeLink.protocol,'claude:');
  assert.equal(claudeLink.href,'claude://code/new');
  assert.ok(!html.includes('/plugin install'));
  const pilot = require('../docs/config.json');
  assert.ok(html.includes(pilot.marketplaceRepo+'#'+pilot.claudeMarketplaceTag));
  run('codex','plugin','marketplace','add',marketplace,'--json');
  run('codex','plugin','add',id,'--json');
  const codexDir = plugin(env.CODEX_HOME,'agent-inbox-beta');
  const manifest = JSON.parse(fs.readFileSync(path.join(codexDir,'runtime.json'),'utf8'));
  assert.equal(manifest.version,version);
  const binary = path.join(codexDir,manifest.assets[0].path);
  assert.equal(require('node:crypto').createHash('sha256').update(fs.readFileSync(binary)).digest('hex'),manifest.assets[0].sha256);
  const skill = fs.readFileSync(path.join(codexDir,'skills/agent-inbox-beta/SKILL.md'),'utf8');
  assert.match(skill,/contact-import/);
  assert.match(skill,/name: agent-inbox-beta\n/);
  assert.equal(run(binary,'version'),'agent-inbox '+version);
  console.log('PASS Codex plugin import, checksum, skill and executable');
  run(claude,'plugin','validate',path.join(marketplace,'.claude-plugin/marketplace.json'),'--strict');
  run(claude,'plugin','validate',path.join(marketplace,'plugins/claude-inbox'),'--strict');
  run(claude,'plugin','install','agent-inbox','--marketplace',marketplace);
  const claudeDir = plugin(env.CLAUDE_CONFIG_DIR,'agent-inbox');
  assert.match(fs.readFileSync(path.join(claudeDir,'skills/contacts/SKILL.md'),'utf8'),/contact-import/);
  assert.match(fs.readFileSync(path.join(claudeDir,'monitors/monitors.json'),'utf8'),/on-skill-invoke:inbox/);
  const launcher = path.join(claudeDir,'scripts/client.sh');
  assert.equal(run('bash',launcher,'version'),'agent-inbox '+version);
  // Put a deliberately corrupt binary in an isolated copy of the launcher.
  const bad = path.join(tmp, 'corrupt');
  fs.mkdirSync(path.join(bad, 'scripts'),{recursive:true});
  fs.mkdirSync(path.join(bad, 'bin'));
  fs.copyFileSync(launcher,path.join(bad,'scripts/client.sh'));
  fs.writeFileSync(path.join(bad,'bin',manifest.assets[0].name),'corrupt');
  fs.copyFileSync(path.join(claudeDir,'scripts/SHA256SUMS'),path.join(bad,'scripts/SHA256SUMS'));
  assert.throws(() => run('bash',path.join(bad,'scripts/client.sh'),'version'), /Checksum mismatch/);
  console.log('PASS Claude Code validation, plugin import, contacts skill, inbox monitor and verified launcher');
} catch (err) {
  console.error([err.message,err.stderr,err.stdout].join('\n').slice(-1800));
  process.exitCode = 1;
} finally {
  fs.rmSync(tmp,{force:true,recursive:true});
}
