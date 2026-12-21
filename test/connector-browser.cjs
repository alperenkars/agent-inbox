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
const pageHtml=fs.readFileSync(path.join(__dirname,'../dist/start/index.html'));

async function flow(chrome,agent) {
  const ctx=await chrome.newContext({viewport:{width:520,height:670},colorScheme:agent==='claude'?'dark':'light'});
  const page=await ctx.newPage();
  const id=randomUUID(),profile={id,handle:'user_'+agent};
  const code='d'.repeat(64), seen=[];
  page.setDefaultTimeout(10000);
  await page.routeWebSocket('**/*',()=>{});
  await page.route('**/*',async route=>{
    const u=new URL(route.request().url());
    if(u.origin==='http://127.0.0.1:43189')return route.continue();
    if(u.origin===origin)return route.fulfill({status:200,contentType:'text/html',body:pageHtml});
    const name=u.pathname.split('/').pop();
    seen.push(name);
    let result=[];
    if(name==='signup')result={access_token:'test',refresh_token:'test',expires_in:3600,user:{id}};
    if(name==='gk_preview_invite')result='friend';
    if(name==='gk_claim_invite')result=randomUUID();
    if(name==='gk_profiles')result=u.searchParams.has('id')?profile:[profile];
    if(name==='gk_new_device_code')result=code;
    return route.fulfill({json:result});
  });
  await page.goto(origin+'/agent-inbox/start/?profile='+agent+'#'+'a'.repeat(64));
  await page.fill('#handle',profile.handle);
  await page.click('#join');
  await page.click('#add-peer');
  await page.click('#link-agent');
  await ctx.grantPermissions(['clipboard-read','clipboard-write','local-network-access'],{origin});
  // Model the user's explicit loopback grant inside this throwaway context.
  const cdp=await ctx.newCDPSession(page);
  const {targetInfo}=await cdp.send('Target.getTargetInfo');
  await cdp.send('Browser.setPermission',{permission:{name:'loopback-network'},origin,
    setting:'granted',browserContextId:targetInfo.browserContextId});
  await page.click('#agent-copy');
  const prompt=await page.inputValue('#agent-manual')||await page.evaluate(()=>navigator.clipboard.readText());
  const challenge=prompt.match(/--pair ([0-9a-f]{32})/)[1];
  assert(!prompt.includes(code));
  const result=await waitForPanel(agent,challenge,async(c,h)=>{
    assert.equal(c,code);
    assert.equal(h,profile.handle);
    return 'paired';
  },{timeoutMs:15000});
  assert.equal(result,'paired');
  await page.getByText('Hesap eşlendi.').waitFor();
  for(const name of ['signup','gk_claim_invite','gk_new_device_code']){
    assert.equal(seen.filter(n=>n===name).length,1);
  }
  console.log('PASS',agent,'fresh profile, simulated invite, local pairing, one code');
  await ctx.close();
}

async function test(){
  const chrome=await chromium.launch({channel:'chrome',headless:true});
  try {for(const agent of ['codex','claude'])await flow(chrome,agent);}
  finally {await chrome.close();}
}
test().catch(e=>{console.error(e.message.slice(0,400));process.exitCode=1;});
