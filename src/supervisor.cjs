'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {setTimeout: sleep} = require('node:timers/promises');
const lockfile = require('proper-lockfile');
const {validRef} = require('./network.cjs');

const lease = {realpath:false, stale:20000};
const running = root => lockfile.check(path.join(root,'supervisor'),lease);

function workerArgs(root,agent,{ref},mode) {
  if (!['codex','claude'].includes(agent) || !['worker','inbox'].includes(mode) ||
      (ref !== '' && !validRef(ref))) throw Error('Invalid Agent Inbox worker.');
  return [path.join(root,'runner.cjs'), ...(ref ? ['--network',ref] : []), mode, agent];
}

function healthy(root,started,now) {
  try {
    const {state,time} = JSON.parse(fs.readFileSync(path.join(root,'state.json'),'utf8'));
    return state==='SUBSCRIBED' && time>=started && time<=now && now-time<15000;
  } catch { return false; }
}

// The launcher detaches just this process. Workers are its direct children,
// never a PID from a file. The listener lock also protects foreground Monitor.
async function supervise(root,agent,network,mode='worker',runtime={}) {
  const {start=spawn,wait=sleep,now=Date.now} = runtime;
  const args = workerArgs(root,agent,network,mode);
  const stop = path.join(root,'stop'), profile = path.join(root,'profile.json');
  let halted = false;
  const halt = () => { halted=true; };
  function stopped() {
    if (fs.existsSync(stop) || !fs.existsSync(profile) || !fs.existsSync(args[0])) halt();
    return halted;
  }
  if (stopped()) return;
  const release = await lockfile.lock(path.join(root,'supervisor'),{...lease,onCompromised:halt})
    .catch(error=>{ if(error.code!=='ELOCKED') throw error; });
  if (!release) return;
  process.on('SIGINT',halt);
  process.on('SIGTERM',halt);
  try {
    let retry = 2000;
    while (!stopped()) {
      // After a hard crash the listener lock can take 20 s to expire.
      if (await lockfile.check(path.join(root,'listener'),lease)) {
        await wait(1000);
        continue;
      }
      if (stopped()) break;
      const started=now();
      let lastGood=started, ended=false, shuttingDown=false, killAt;
      const child=start(process.execPath,args,{cwd:root,stdio:['ignore','inherit','inherit'],windowsHide:true});
      child.once('exit',()=>{ended=true;});
      child.on('error',()=>{if(!child.pid) ended=true;});
      while (!ended) {
        await wait(1000);
        if (ended) break;
        const time=now();
        if (healthy(root,started,time)) lastGood=time;
        // Give the connection loop several renewals before replacing a
        // stalled worker. Let the child close leases and flush pending ACKs.
        if (!shuttingDown && (stopped() || time-lastGood>=120000)) {
          shuttingDown=true;
          killAt=time+10000;
          child.kill('SIGTERM');
        } else if (shuttingDown && time>=killAt) {
          child.kill('SIGKILL');
          killAt=Infinity;
        }
      }
      if (lastGood-started>=60000) retry=2000;
      for (let left=retry; left>0 && !stopped(); left-=1000) await wait(1000);
      retry=Math.min(60000,retry*2);
    }
  } finally {
    process.off('SIGINT',halt);
    process.off('SIGTERM',halt);
    await release();
  }
}

module.exports={supervise,running,setLogin:require('./login.cjs').setLogin};
