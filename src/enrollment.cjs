'use strict';
const {uuid}=require('./envelope.cjs');

// The guard runs only on first enrollment. Never attach the invite or device
// code to Auth metadata. The server, not the browser clock, checks ticket age.
async function signIn(db, trap='', wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))) {
  const denied={data:{session:null},error:{code:'PT429'}};
  if(trap) return denied;
  const {data:ticket,error}=await db.rpc('gk_begin_enrollment');
  if(error) {
    // Support older networks during a rolling deployment. Guarded databases
    // independently reject any signup without a valid one-use ticket.
    if(error.code==='PGRST202') return db.auth.signInAnonymously();
    return {data:{session:null},error};
  }
  if(typeof ticket!=='string'||!uuid.test(ticket))return denied;
  await wait(850);
  return db.auth.signInAnonymously({options:{data:{gk_ticket:ticket}}});
}
module.exports={signIn};
