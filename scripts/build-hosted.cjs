'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {createHash}=require('node:crypto');
const {gzipSync}=require('node:zlib');
const {execFileSync}=require('node:child_process');
const root=path.resolve(__dirname,'..');
const config=require('../docs/config.json');
if(!/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(config.url)||!/^sb_publishable_[\w-]+$/.test(config.publishableKey)) throw Error('Expected a public Supabase configuration');
const starter=process.argv.includes('--start');
// A separate artifact keeps the shared panel's CSP pinned to its own project.
for(const custom of starter ? [false,true] : [false]) {
  const dest=path.join(root,custom?'dist/network':starter?'dist/start':'dist/hosted');
  const read=file=>fs.readFileSync(path.join(root,file),'utf8');
  const bun=process.env.BUN_BIN || 'bun';
  const js=execFileSync(bun,['build','--target=browser','--format=iife','--minify','--env=disable',
    '--define','INBOX_NETWORK='+JSON.stringify(custom),
    '--define','INBOX_SIGNUP='+JSON.stringify(custom || (starter && config.publicSignup===true)),
    '--define','INBOX_START='+JSON.stringify(starter ? require('./build-connector.cjs').publicUrl : false),'hosted/main.js'],
    {cwd:root,encoding:'utf8',maxBuffer:1024*1024*2}).replace(/<\/script/gi,'<\\/script');
  const css=read('chat/chat.css')+'\n'+read('hosted/welcome.css')+(starter?'\n'+read('hosted/agent-link.css'):'');
  const sha=(v,enc='base64')=>createHash('sha256').update(v).digest(enc);
  const policy=[
    "default-src 'none'", "script-src 'sha256-"+sha(js)+"'", "style-src 'sha256-"+sha(css)+"'",
    'connect-src '+(custom?'https://*.supabase.co wss://*.supabase.co':config.url+' '+config.relayUrl)+(starter?' http://127.0.0.1:43189':''),
    "base-uri 'none'", "form-action 'none'", "object-src 'none'"
  ].join('; ');
  let html=read('chat/index.html')
    .replace('<link href="/chat.css" rel="stylesheet">',()=>'<meta http-equiv="Content-Security-Policy" content="'+policy+'"><style>'+css+'</style>')
    .replace('<script src="/chat.js" defer></script>','')
    .replace('<button id="unread"', '<button id="add-peer" class="icon" aria-label="Kişi ekle" title="Kişi ekle">+</button><button id="unread"')
    .replace('<form id="pair"',()=>read('hosted/welcome.html')+'<form id="pair"')
    .replace('</body>',()=>'<script>'+js+'</script></body>')
    .replace('</html>',()=>'<template id="third-party-licenses">'+read('THIRD-PARTY.txt').replaceAll('&','&amp;').replaceAll('<','&lt;')+'</template></html>');
  if(starter) {
    // A modal cannot render inside the hidden signed-out gate.
    const modal=html.match(/<dialog id="sharing"[\s\S]*?<\/dialog>/)?.[0];
    if(!modal)throw Error('Missing contact dialog');
    html=html.replace(modal,'').replace('<section id="gate"',()=>modal+'\n<section id="gate"');
  }
  if(!html.includes('id="enroll"')||!html.includes('id="add-peer"')||/sb_secret_[A-Za-z0-9_-]{8,}|<script src=/.test(html)) throw Error('Unsafe or incomplete panel');
  const digest=sha(html,'hex');
  const edge=read('hosted/mcp.js')+'\n'+read('hosted/edge.js')
    .replaceAll('__PANEL_DIGEST__',digest).replaceAll('__PROJECT__',config.url).replaceAll('__RELAY__',config.relayUrl);
  fs.mkdirSync(dest,{recursive:true});
  fs.writeFileSync(path.join(dest,'index.html'),html);
  if(!starter)fs.writeFileSync(path.join(dest,'index.ts'),edge);
  console.log(JSON.stringify({custom,bytes:Buffer.byteLength(html),gzip:gzipSync(html,{level:9}).length,sha256:digest}));
}
