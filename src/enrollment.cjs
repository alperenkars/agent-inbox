'use strict';
const {uuid}=require('./envelope.cjs');

// The guard runs only on first enrollment. Never attach the invite or device
// code to Auth metadata. The server, not the browser clock, checks ticket age.
async function signIn(db, trap='', wait=ms=>new Promise(resolve=>setTimeout(resolve,ms)), intent) {
  const denied={data:{session:null},error:{code:'PT429'}};
  if(trap) return denied;
  let result;
  if(intent!==undefined) {
    if(!['device','invite'].includes(intent?.kind) || typeof intent.code!=='string' ||
        !/^[0-9a-f]{64}$/.test(intent.code)) return denied;
    const bytes=await globalThis.crypto.subtle.digest('SHA-256',new TextEncoder().encode(intent.code));
    const digest=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
    result=await db.rpc('gk_begin_verified_enrollment',{p_kind:intent.kind,p_digest:digest});
  }
  if(intent===undefined || result?.error?.code==='PGRST202') result=await db.rpc('gk_begin_enrollment');
  const {data:ticket,error}=result;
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

// A user can change their mind or let a pairing code expire mid-signup.
// Release only the matching, still-unregistered local session. In particular,
// never sign out a real profile or a session switched in a second tab.
async function resetIntent(db,error,expectedUser) {
  if(error?.code!=='PT409' || !expectedUser) return false;
  async function matches() {
    const {data,error}=await db.auth.getSession();
    const user=data?.session?.user;
    return !error && user?.id===expectedUser && user.is_anonymous===true;
  }
  if(!await matches()) return false;
  const profile=await db.from('gk_profiles').select('id').maybeSingle();
  if(profile.error || profile.data!==null || !await matches()) return false;
  return !(await db.auth.signOut({scope:'local'})).error;
}
module.exports={signIn,resetIntent};
