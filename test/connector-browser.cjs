// Optional browser regression. Requires a local Chrome and Playwright Core.
// All non-loopback traffic is stubbed. Never opens the user's existing profile.
'use strict';
const {chromium}=require('playwright-core');
const {waitForPanel}=require('../src/pair-bridge.cjs');
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const origin='https://alperenkars.github.io';
const shared=require('../docs/config.json');
const ref='abcdefghijklmnopqrst';
const key='sb_publishable_'+'Q'.repeat(32);
const network=ref+'.'+key;

async function flow(chrome,agent,custom) {
  const panel=custom?'network':'start';
  const pageHtml=fs.readFileSync(path.join(__dirname,'../dist',panel,'index.html'));
  const link=origin+'/agent-inbox/'+panel+'/'+(custom?'?network='+network:'');
  const endpoint=custom?'https://'+ref+'.supabase.co':shared.url;
  const ctx=await chrome.newContext({viewport:{width:520,height:670},colorScheme:agent==='claude'?'dark':'light'});
  const page=await ctx.newPage();
  // Capture the prompt without touching the user's system clipboard.
  await page.addInitScript(()=>{Object.defineProperty(navigator,'clipboard',{value:{
    async writeText(text){window.promptText=text;},async readText(){return window.promptText;}
  }});});
  const id=randomUUID(),profile={id,handle:'user_'+agent};
  const code='d'.repeat(64), seen=[];
  const contact=randomUUID(),friend=randomUUID();
  const incoming={id:randomUUID(),sender:friend,sender_handle:'friend',recipient:id,contact,
    kind:'text',body:'Gelen mesaj',created_at:new Date().toISOString(),received_at:null,delivered_at:null};
  const history=[incoming,...[2,1,0].map((stage,index)=>{
    const at=new Date(Date.now()-10000*(index+1)).toISOString();
    return {id:randomUUID(),sender:id,sender_handle:profile.handle,recipient:friend,contact,
      kind:'text',body:'Mesaj '+stage,created_at:at,received_at:stage>=1?at:null,delivered_at:stage===2?at:null};
  })];
  let auto=false;
  page.setDefaultTimeout(10000);
  await page.routeWebSocket('**/*',()=>{});
  await page.route('**/*',async route=>{
    const u=new URL(route.request().url());
    if(u.origin==='http://127.0.0.1:43189')return route.continue();
    if(u.origin===origin)return route.fulfill({status:200,contentType:'text/html',body:pageHtml});
    assert.equal(u.origin,endpoint);
    assert.equal(route.request().headers().apikey,custom?key:shared.publishableKey);
    const name=u.pathname.split('/').pop();
    seen.push(name);
    let result=[];
    if(name==='gk_begin_verified_enrollment'){
      assert.deepEqual(route.request().postDataJSON(),{p_kind:'invite',
        p_digest:require('node:crypto').createHash('sha256').update('a'.repeat(64)).digest('hex')});
      result=randomUUID();
    }
    if(name==='gk_connection')result=true;
    if(name==='gk_stream_ticket')result='c'.repeat(64);
    if(name==='signup')result={access_token:'test',refresh_token:'test',expires_in:3600,user:{id}};
    if(name==='gk_preview_invite')result='friend';
    if(name==='gk_claim_invite')result=contact;
    if(name==='gk_profiles')result=u.searchParams.has('id')?profile:[profile];
    if(name==='gk_directory')result=[{handle:'friend',contact,relationship:'accepted',supports_text:true}];
    if(name==='gk_contacts')result=[{id:contact,gk_events:[incoming]}];
    if(name==='gk_events')result=history;
    if(name==='gk_receive'){
      assert.deepEqual(route.request().postDataJSON(),{p_ids:[incoming.id]});
      incoming.received_at=new Date().toISOString();
      result=1;
    }
    if(name==='gk_auto_contacts')result=auto?[contact]:[];
    if(name==='gk_set_auto'){
      assert.deepEqual(route.request().postDataJSON(),{p_contact:contact,p_enabled:!auto});
      auto=!auto;
      result=auto;
    }
    if(name==='gk_make_invite')result='b'.repeat(64);
    if(name==='gk_new_device_code')result=code;
    return route.fulfill({json:result});
  });
  await page.goto(link+(custom?'&':'?')+'profile='+agent+'#'+'a'.repeat(64));
  await page.fill('#handle',profile.handle);
  await page.click('#join');
  for (const title of ['Sunucuya kaydedildi','Cihaza ulaştı','Ajan işledi']) {
    await page.locator('.mine .stamp[aria-label^="'+title+'"]').waitFor();
  }
  await page.locator('.mine .stamp .processed').waitFor();
  const toggle=page.locator('#auto-forward');
  for(const enabled of [true,false]){
    await page.click('#details');
    await toggle.waitFor();
    assert.equal(await toggle.isChecked(),!enabled);
    await toggle.click();
    await page.waitForSelector('#auto-forward:enabled');
    assert.equal(auto,enabled);
    assert.equal(await toggle.isChecked(),enabled);
    await page.click('#dismiss');
  }
  await page.click('#back');
  await page.click('#add-peer');
  await page.click('#make-invite');
  await page.waitForFunction(()=>document.querySelector('#share-value').value.length>100);
  assert.equal(await page.inputValue('#share-value'),link+'#'+'b'.repeat(64));
  const keys=await page.evaluate(()=>Object.keys(localStorage));
  assert.ok(keys.length && keys.every(k=>k.includes(ref)===custom));
  await page.click('#link-agent');
  await ctx.grantPermissions(['local-network-access'],{origin});
  // Model the user's explicit loopback grant inside this throwaway context.
  const cdp=await ctx.newCDPSession(page);
  const {targetInfo}=await cdp.send('Target.getTargetInfo');
  await cdp.send('Browser.setPermission',{permission:{name:'loopback-network'},origin,
    setting:'granted',browserContextId:targetInfo.browserContextId});
  await page.click('#agent-copy');
  const prompt=await page.inputValue('#agent-manual')||await page.evaluate(()=>navigator.clipboard.readText());
  const challenge=prompt.match(/--pair ([0-9a-f]{32})/)[1];
  assert(!prompt.includes(code));
  assert.equal(prompt.includes('--network '+network),custom);
  const result=await waitForPanel(agent,challenge,async(c,h)=>{
    assert.equal(c,code);
    assert.equal(h,profile.handle);
    return 'paired';
  },{timeoutMs:15000,networkRef:custom?ref:''});
  assert.equal(result,'paired');
  await page.getByText('Hesap eşlendi.').waitFor();
  for(const name of ['gk_begin_verified_enrollment','signup','gk_claim_invite','gk_new_device_code','gk_receive']){
    assert.equal(seen.filter(n=>n===name).length,1);
  }
  assert.equal(seen.includes('gk_ack'),false);
  assert.equal(seen.filter(n=>n==='gk_set_auto').length,2);
  console.log('PASS',panel,agent,'fresh profile, simulated invite, local pairing, one code, receipts, auto on/off');
  await ctx.close();
}

async function test(){
  const chrome=await chromium.launch({channel:'chrome',headless:true});
  try {for(const agent of ['codex','claude'])for(const custom of [false,true])await flow(chrome,agent,custom);}
  finally {await chrome.close();}
}
test().catch(e=>{console.error(e.message.slice(0,400));process.exitCode=1;});
