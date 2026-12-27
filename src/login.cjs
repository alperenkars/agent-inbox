'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {validRef} = require('./network.cjs');

const marker='<!-- Agent Inbox login item v1 -->';
function fail(message) { throw Object.assign(Error(message),{public:true}); }
function xml(text) {
  if (/[\x00-\x1f]/.test(text)) fail('Dizin adı geçersiz.');
  return text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
}

// Explicitly opted-in per account. RunAtLoad applies at the next login.
// Never launch Claude CLI, create a conversation or pass a session token.
function setLogin(root,agent,{ref},enabled,options={}) {
  const {platform=process.platform,home=os.homedir(),node=process.execPath}=options;
  if (platform!=='darwin') fail('Oturum açılışında başlatma yalnızca macOS için kullanılabilir.');
  if (!['codex','claude'].includes(agent) || (ref!=='' && !validRef(ref)) ||
      typeof enabled!=='boolean' || !path.isAbsolute(node) || !path.isAbsolute(home) ||
      root!==path.join(home,'.agent-inbox','connect',ref,agent)) fail('Geçersiz hesap.');
  const dir=path.join(home,'Library','LaunchAgents');
  const label='io.github.alperenkars.agent-inbox.'+(ref||'shared')+'.'+agent;
  const file=path.join(dir,label+'.plist');
  const runner=path.join(root,'runner.cjs');
  if (enabled) {
    for (const item of [path.join(root,'profile.json'),runner]) {
      const stat=fs.lstatSync(item,{throwIfNoEntry:false});
      if (!stat?.isFile() || stat.mode&0o077 || (process.getuid && stat.uid!==process.getuid()))
        fail('Önce bu cihazı Agent Inbox ile eşleştir.');
    }
    if (!fs.readFileSync(runner,'utf8').slice(0,128).includes('agent-inbox-bundle'))
      fail('Agent Inbox paketini güncelle.');
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
  }
  const directory=fs.lstatSync(dir,{throwIfNoEntry:false});
  if (!directory) return file;
  if (!directory.isDirectory() || process.getuid && directory.uid!==process.getuid())
    fail('Başlangıç dizini doğrulanamadı.');
  const old=fs.lstatSync(file,{throwIfNoEntry:false});
  if (old && (!old.isFile() || !fs.readFileSync(file,'utf8').includes(marker)))
    fail('Aynı adla farklı bir başlangıç öğesi var.');
  if (!enabled) {
    if (old) fs.unlinkSync(file);
    return file;
  }
  const args=[node,runner,...(ref?['--network',ref]:[]),
    agent==='claude'?'supervise-inbox':'supervise',agent];
  const plist=[
    '<?xml version="1.0" encoding="UTF-8"?>',marker,'<plist version="1.0"><dict>',
    '<key>Label</key><string>'+label+'</string>',
    '<key>ProgramArguments</key><array>',
    ...args.map(a=>'<string>'+xml(a)+'</string>'),
    '</array><key>WorkingDirectory</key><string>'+xml(root)+'</string>',
    '<key>RunAtLoad</key><true/>','</dict></plist>',''
  ].join('\n');
  const tmp=file+'.'+randomUUID();
  fs.writeFileSync(tmp,plist,{mode:0o600,flag:'wx'});
  try {fs.renameSync(tmp,file);}
  catch(error) {fs.unlinkSync(tmp);throw error;}
  return file;
}

module.exports={setLogin};
