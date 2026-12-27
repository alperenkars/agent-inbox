'use strict';
const fs=require('node:fs');
const path=require('node:path');
const lockfile=require('proper-lockfile');
const {modelPump}=require('./delivery.cjs');
const {envelope,jsonLine,uuid}=require('./envelope.cjs');

// The detached inbox keeps receiving even after a Claude chat closes.
// Only the chat owns this output stream. No event payloads are spooled.
async function monitor(db,root,cfg,{read,write}) {
  const unlock=await lockfile.lock(root,{lockfilePath:path.join(root,'monitor.lock'),stale:20000});
  const signal=path.join(root,'signal');
  let finish,stopping=false,last;
  const ended=new Promise(resolve=>{finish=resolve;});
  const halt=()=>{stopping=true;finish();};
  const stopped=()=>stopping || fs.existsSync(path.join(root,'stop'));
  const models=modelPump(db,cfg.id,stopped,async row=>{
    const msg=jsonLine(envelope(row));
    write(path.join(root,'pending-'+row.id),JSON.stringify({owner:cfg.id,time:Date.now()}));
    console.log(msg);
    return false;
  },()=>{});
  const poll=()=>{
    if(stopped()||!fs.existsSync(path.join(root,'profile.json')))return halt();
    const revision=read(signal);
    if(last!==revision){last=revision;models.run();}
  };
  const clock=setInterval(poll,500);
  const retry=setInterval(models.run,60000);
  process.once('SIGTERM',halt);
  process.once('SIGINT',halt);
  try {
    for(const file of fs.readdirSync(root)){
      if(file.startsWith('pending-')&&uuid.test(file.slice(8))&&Date.now()-fs.statSync(path.join(root,file)).mtimeMs>3600000)
        fs.rmSync(path.join(root,file),{force:true});
    }
    poll();
    await ended;
  } finally {
    stopping=true;
    clearInterval(clock);
    clearInterval(retry);
    process.off('SIGTERM',halt);
    process.off('SIGINT',halt);
    await models.wait();
    await unlock();
  }
}
module.exports={monitor};
