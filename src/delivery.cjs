'use strict';
const {envelope, uuid}=require('./envelope.cjs');

async function data(req) {
  const res=await (req.abortSignal?req.abortSignal(AbortSignal.timeout(12000)):req);
  if(!res || res.error) throw Error('Inbox request failed');
  return res.data;
}

// A signal carries no message. Re-read under RLS. The device acknowledges
// receipt of the payload, never just a notification or the sender's id.
async function receive(db, me, stopped) {
  const size=50;
  while(!stopped()) {
    const rows=await data(db.from('gk_events').select('id,recipient,kind,body,link,sender_handle')
      .eq('recipient',me).is('received_at',null).is('delivered_at',null)
      .order('created_at').order('id').limit(size));
    if(stopped() || !rows.length) return;
    const ids=rows.filter(row=>row.recipient===me && uuid.test(row.id)).map(row=>row.id);
    if(!ids.length) return;
    await data(db.rpc('gk_receive',{p_ids:ids}));
    if(rows.length<size) return;
  }
}

// Single-flight with one trailing replay. Separate loops keep a slow model
// from delaying receipts for new messages. Never log a body, key or RPC error.
function pump(task, stopped, report) {
  let current,again;
  function run(){
    if(stopped())return;
    again=true;
    if(!current) current=(async()=>{
      while(again&&!stopped()){
        again=false;
        try {await task();} catch {report();}
      }
    })().finally(()=>{current=null;});
    return current;
  }
  return {run,wait:()=>current};
}

async function allowed(db,id) {
  return await data(db.rpc('gk_model_allowed',{p_id:id}))===true;
}
function modelPump(db,me,stopped,deliver,report) {
  const hold=new Map();
  const work=pump(async()=>{
    for(const [id,time] of hold) if(time<=Date.now()) hold.delete(id);
    const rows=await data(db.rpc('gk_model_pending',{p_limit:25}));
    let done=0;
    for(const row of rows) {
      if(stopped()) return;
      if(row.recipient!==me || !row.received_at || row.delivered_at!=null || hold.has(row.id) ||
         !uuid.test(row.id) || !uuid.test(row.contact) || !['text','link'].includes(row.kind)) continue;
      try {
        envelope(row);
        if(!await allowed(db,row.id) || stopped()) continue;
        // Monitor writes to Claude's stdout. Only Claude can later confirm it.
        if(await deliver(row)) done++;
        else hold.set(row.id,Date.now()+120000);
      } catch {
        hold.set(row.id,Date.now()+60000);
        report();
      }
    }
    if(done && rows.length===25 && !stopped()) work.run();
  },stopped,report);
  return work;
}
module.exports={data,receive,pump,modelPump,allowed};
