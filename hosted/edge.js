// Bundled after mcp.js. The shell contains only public assets. Neither the
// authorization header nor cookies are forwarded to static hosting.
const supabaseUrl='__PROJECT__';
const digest='__PANEL_DIGEST__';
const origin='https://alperenkars.github.io';
// Keep the running function's asset intact while Pages publishes a new build.
const panelUrl=origin+'/agent-inbox/inbox/'+digest+'.html';
let cached;
async function asset() {
  if(cached) return cached;
  const r=await fetch(panelUrl,{redirect:'error',signal:AbortSignal.timeout(7500)});
  if(!r.ok) throw Error('Unavailable');
  const bytes=await r.arrayBuffer();
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),
    n=>n.toString(16).padStart(2,'0')).join('');
  if(hash!==digest) throw Error('Panel version mismatch');
  cached=new TextDecoder().decode(bytes);
  return cached;
}
Deno.serve(async req=>{
  try {
    const claude=new URL(req.url).pathname.endsWith('/claude');
    const html=asset;
    return await handleMcp(req,{html,origin,supabaseUrl,relayUrl:'__RELAY__',
      claudeServerUrl:claude?supabaseUrl+'/functions/v1/agent-inbox/claude':undefined});
  } catch {
    return new Response('Panel unavailable',{status:503,headers:{'Cache-Control':'no-store'}});
  }
});
