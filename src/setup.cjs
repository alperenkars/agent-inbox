'use strict';
const {spawn} = require('node:child_process');
const {createInterface} = require('node:readline/promises');
const base = 'https://alperenkars.github.io/agent-inbox/start/';

function setupURL(agent, nonce, network) {
  if (!['codex','claude'].includes(agent) || !/^[a-f0-9]{32}$/.test(nonce)) throw Error('Invalid setup.');
  return (network?.ref?network.base+'&':base+'?')+'profile='+agent+'#setup='+nonce;
}

// Shell-free launch of a fixed URL. No invite, credential or device token in argv.
function show(url, noOpen) {
  console.error(url);
  if (noOpen) return;
  const [bin,...args] = process.platform === 'darwin' ? ['/usr/bin/open',url]
    : process.platform === 'win32' ? ['rundll32.exe','url.dll,FileProtocolHandler',url]
    : ['xdg-open',url];
  const child = spawn(bin,args,{stdio:'ignore',windowsHide:true,detached:true});
  child.once('error',()=>console.error('Yukarıdaki bağlantıyı bu cihazda aç.'));
  child.unref();
}

async function selectAgent(input=process.stdin,output=process.stderr) {
  if (!input.isTTY) return 'panel';
  const cli=createInterface({input,output});
  try {
    const value=(await cli.question('\nAgent Inbox\n\n  1  Codex\n  2  Claude Desktop · Code\n  3  Claude Code CLI\n\nSeçimin [1-3]  ')).trim().toLowerCase();
    return ({'1':'codex','2':'desktop','3':'claude','codex':'codex','claude':'desktop'})[value];
  } finally {cli.close();}
}
module.exports={base,setupURL,selectAgent,show};
