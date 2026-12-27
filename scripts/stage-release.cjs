// Stage the same checked-in binary for GitHub npx and the Pages tarball.
// This is a maintainer build step. There are no package lifecycle hooks.
const fs = require('node:fs');
const path = require('node:path');
const {filename} = require('./build-connector.cjs');
const root = path.resolve(__dirname, '..');
const panel = fs.readFileSync(path.join(root,'dist/hosted/index.html'));
const digest = require('node:crypto').createHash('sha256').update(panel).digest('hex');
if (!fs.readFileSync(path.join(root,'dist/hosted/index.ts'),'utf8').includes("const digest='"+digest+"'"))
  throw Error('MCP panel digest mismatch');
fs.mkdirSync(path.join(root,'docs/inbox'),{recursive:true});
fs.writeFileSync(path.join(root,'docs/inbox',digest+'.html'),panel);
fs.mkdirSync(path.join(root,'docs/npm/mit'), {recursive:true});
fs.mkdirSync(path.join(root,'docs/network'), {recursive:true});
for (const [from,to] of [
  ['connector/package/runner.cjs','runner.cjs'],
  ['start/index.html','docs/start/index.html'],
  ['network/index.html','docs/network/index.html'],
  ['connector/'+filename,'docs/npm/mit/'+filename],
  ['connector/'+filename+'.sha256','docs/npm/mit/'+filename+'.sha256']
]) {
  fs.copyFileSync(path.join(root,'dist',from),path.join(root,to));
}
fs.chmodSync(path.join(root,'runner.cjs'),0o755);
