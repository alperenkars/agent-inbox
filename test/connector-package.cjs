// Exercise the public npx tarball workflow with a private fixture and empty home.
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const http=require('node:http');
const {execFile}=require('node:child_process');
const run=require('node:util').promisify(execFile);
const {filename}=require('../scripts/build-connector.cjs');
const assert=require('node:assert/strict');
const file=path.resolve(__dirname,'../dist/connector',filename);
const root=fs.mkdtempSync(path.join(os.tmpdir(),'inbox-npm-'));
let requests=0;
const server=http.createServer((req,res)=>{
  if(req.method!=='GET'||req.url!=='/'+filename)return res.writeHead(404).end();
  requests++;
  res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':fs.statSync(file).size});
  fs.createReadStream(file).pipe(res);
});
async function test(){
  await new Promise((resolve,reject)=>{server.on('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const url='http://127.0.0.1:'+server.address().port+'/'+filename;
  const env={HOME:root,PATH:process.env.PATH,npm_config_cache:path.join(root,'cache'),
    npm_config_registry:'http://127.0.0.1:'+server.address().port+'/',npm_config_fetch_retries:'0',
    npm_config_audit:'false',npm_config_ignore_scripts:'true',npm_config_update_notifier:'false'};
  for(const agent of ['codex','claude']){
    const {stdout}=await run('npx',['--yes',url,'status',agent],{cwd:root,env,timeout:25000});
    assert.deepEqual(JSON.parse(stdout),{agent,paired:false,active:false,connected:false,mode:null});
  }
  assert(requests>0);
  assert(!fs.existsSync(path.join(root,'node_modules')));
  assert(!fs.existsSync(path.join(root,'.codex'))&&!fs.existsSync(path.join(root,'.claude')));
  console.log('PASS npx tarball, clean profiles, no registry, no install scripts, no plugin writes');
}
test().catch(e=>{console.error(e.message);process.exitCode=1;}).finally(()=>{
  server.close();
  fs.rmSync(root,{recursive:true,force:true});
});
