'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const {createHash}=require('node:crypto');
const root=path.resolve(__dirname,'..');
const {version,license='UNLICENSED'}=require('../package.json');
const filename='agent-inbox-'+version+'.tgz';
const publicUrl='https://alperenkars.github.io/agent-inbox/npm/mit/'+filename;
module.exports={version,filename,publicUrl};
if (require.main===module) {
  const out=path.join(root,'dist/connector');
  const pkg=path.join(out,'package');
  fs.mkdirSync(pkg,{recursive:true});
  const bun=process.env.BUN_BIN || 'bun';
  const sql=require('node:zlib').gzipSync(require('../src/self-host.cjs').installSQL()).toString('base64');
  const script=execFileSync(bun,['build','src/connector.cjs','--target=node','--format=cjs','--env=disable','--minify',
    '--define','INBOX_INSTALL_SQL='+JSON.stringify(sql)],
    {cwd:root,maxBuffer:2*1024*1024,encoding:'utf8'});
  if(/sb_secret_[A-Za-z0-9_-]{8,}|\/Users\/|-----BEGIN .+PRIVATE KEY/.test(script))throw Error('Unexpected credentials or local path');
  const file=path.join(pkg,'runner.cjs');
  fs.writeFileSync(file,'#!/usr/bin/env node\n// agent-inbox-bundle '+version+'\n'+script,{mode:0o755});
  fs.copyFileSync(path.join(root,'THIRD-PARTY.txt'),path.join(pkg,'THIRD-PARTY.txt'));
  fs.copyFileSync(path.join(root,'CONNECT.md'),path.join(pkg,'README.md'));
  if(license!=='UNLICENSED')fs.copyFileSync(path.join(root,'LICENSE'),path.join(pkg,'LICENSE'));
  fs.writeFileSync(path.join(pkg,'package.json'),JSON.stringify({
    name:'@alperenkars/agent-inbox',version,description:'Agent Inbox · Codex and Claude Code',
    engines:{node:'>=22.4.0'},license,private:true,
    files:['runner.cjs','THIRD-PARTY.txt','README.md'],bin:{'agent-inbox':'runner.cjs'}
  },null,2)+'\n');
  const result=JSON.parse(execFileSync('npm',['pack','--ignore-scripts','--json','--pack-destination',out],
    {cwd:pkg,encoding:'utf8',env:{...process.env,npm_config_cache:path.join(out,'cache')}}))[0];
  if(result.files.length!==(license==='UNLICENSED'?4:5) || result.bundled.length)throw Error('Unexpected files');
  const dest=path.join(out,filename);
  if(result.filename!==filename)fs.renameSync(path.join(out,result.filename),dest);
  const sha256=createHash('sha256').update(fs.readFileSync(dest)).digest('hex');
  fs.writeFileSync(dest+'.sha256',sha256+'  '+filename+'\n');
  console.log({file:filename,size:result.size,sha256});
}
