const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {createHash}=require('node:crypto');
const {gzipSync}=require('node:zlib');
const base=path.resolve(__dirname,'../dist/hosted');
const hasBuild=fs.existsSync(path.join(base,'index.html'));
const digest=(s,enc='base64')=>createHash('sha256').update(s).digest(enc);
test('panel is self contained, hash pinned, limited to pilot connections and contains no private assets',{skip:!hasBuild},()=>{
  const html=fs.readFileSync(path.join(base,'index.html'),'utf8');
  const edge=fs.readFileSync(path.join(base,'index.ts'),'utf8');
  const cfg=require('../docs/config.json');
  assert.ok(edge.includes(digest(html,'hex')));
  assert.ok(edge.includes("'/agent-inbox/inbox/'+digest+'.html'"));
  for(const tag of ['script','style']){
    const blocks=[...html.matchAll(new RegExp('<'+tag+'>([\\s\\S]+?)</'+tag+'>','g'))];
    assert.equal(blocks.length,1);
    assert.ok(html.includes(tag+"-src 'sha256-"+digest(blocks[0][1])+"'"));
  }
  assert.ok(html.includes('connect-src '+cfg.url+' '+cfg.relayUrl+';'));
  assert.ok(html.includes(cfg.publishableKey));
  assert.ok(!/<script src=|<iframe|sb_secret_[A-Za-z0-9_-]{10}|\/Users\/|@alperen_claude|eyJhbGciOi[A-Za-z0-9_-]{16}/.test(html));
  assert.ok(gzipSync(html).length<100000);
  assert.equal(new Set([...html.matchAll(/ id="([^"]+)"/g)].map(x=>x[1])).size, [...html.matchAll(/ id="([^"]+)"/g)].length);
});
