const test = require('node:test');
const assert = require('node:assert/strict');
const handler = import('../hosted/mcp.js');
const config = {
  origin:'https://inbox.example',
  supabaseUrl:'https://pilot.supabase.co',
  html:'<!doctype html><title>Agent Inbox</title>'
};
const name = 'open_agent_inbox';
const uri = 'ui://agent-inbox/panel-v1.html';
const latest = '2026-07-28';
const ns = 'io.modelcontextprotocol/';
const rpc = (method, params={}, id=0) => ({jsonrpc:'2.0', id, method, params});
async function hit(body, extra={}, options={}, method='POST') {
  const {handleMcp} = await handler;
  const headers = {'Content-Type':'application/json; charset=utf-8',
    Accept:'application/json, text/event-stream', ...extra};
  const req = new Request('https://example.com/mcp', {method, headers,
    body:typeof body === 'string' ? body : JSON.stringify(body)});
  return handleMcp(req, {...config,...options});
}
async function call(method, params, headers={}, options={}) {
  const res = await hit(rpc(method,params,'request-1'), headers, options);
  assert.equal(res.status,200);
  assert.match(res.headers.get('content-type'), /^application\/json/);
  assert.equal(res.headers.get('mcp-session-id'),null);
  const body = await res.json();
  assert.equal(body.id,'request-1');
  assert.equal(body.jsonrpc,'2.0');
  assert.equal(body.error,undefined);
  return body.result;
}
function modern(method, params={}, override={}) {
  const _meta = {[ns+'protocolVersion']:latest, [ns+'clientCapabilities']:{}};
  const headers = {'MCP-Protocol-Version':latest, 'Mcp-Method':method};
  if (params.name || params.uri) headers['Mcp-Name'] = params.name || params.uri;
  return hit(rpc(method,{...params,_meta}), {...headers,...override});
}

test('legacy MCP lifecycle is stateless and advertises only tools and resources', async () => {
  for (const version of ['2025-03-26','2025-06-18','2025-11-25','unknown']) {
    const result = await call('initialize',{protocolVersion:version, capabilities:{},
      clientInfo:{name:'pilot',version:'1.0'}});
    assert.equal(result.protocolVersion,version === 'unknown' ? '2025-11-25' : version);
    assert.deepEqual(result.capabilities,{tools:{},resources:{}});
    assert.equal(result.serverInfo.name,'agent-inbox');
  }
  const res = await hit({jsonrpc:'2.0',method:'notifications/initialized'});
  assert.equal(res.status,202);
  assert.equal(await res.text(),'');
  assert.deepEqual(await call('ping'),{});
  for (const method of ['GET','DELETE']) {
    const r = await hit(undefined,{},{},method);
    assert.equal(r.status,405);
    assert.equal(r.headers.get('allow'),'POST, OPTIONS');
  }
});

test('open tool and global/thread entry points return only the public panel', async () => {
  const headers = {Authorization:'Bearer fake-secret', Cookie:'secret-cookie'};
  const {tools} = await call('tools/list',{},headers);
  assert.equal(tools.length,1);
  assert.equal(tools[0].name,name);
  assert.equal(tools[0].title,'Agent Inbox');
  assert.equal(tools[0].annotations.readOnlyHint,true);
  assert.deepEqual(tools[0].inputSchema,{type:'object',properties:{},additionalProperties:false});
  assert.deepEqual(tools[0]._meta['openai/ui'].entrypoints,[{type:'global'},{type:'thread'}]);
  assert.equal(tools[0]._meta.ui.resourceUri,uri);
  const result = await call('tools/call',{name,arguments:{},_meta:{user:'fake-secret'}},headers);
  assert.deepEqual(result,{content:[{type:'text',text:'Agent Inbox'}]});
  assert.deepEqual(result,await call('tools/call',{name}));
  const {resources} = await call('resources/list');
  assert.deepEqual(resources.map(r=>r.uri),[uri]);
  assert.deepEqual(await call('resources/templates/list'),{resourceTemplates:[]});
  const {contents} = await call('resources/read',{uri},headers);
  assert.deepEqual(contents,[{uri, mimeType:'text/html;profile=mcp-app', text:config.html,
    _meta:{ui:{csp:{connectDomains:[config.supabaseUrl,'wss://pilot.supabase.co'],resourceDomains:[]}}}}]);
});

test('only validated resource requests load HTML, and loader failures disclose no details', async () => {
  let loads = 0;
  const options = {html:async () => { ++loads; return config.html; }};
  await call('tools/list',{},{},options);
  await call('tools/call',{name},{},options);
  await hit(rpc('resources/read',{uri:'ui://other/'}),{},options);
  await hit(rpc('resources/read',{uri}),{Origin:'null'},options);
  assert.equal(loads,0);
  const result = await call('resources/read',{uri},{},options);
  assert.equal(loads,1);
  assert.equal(result.contents[0].text,config.html);
  const response = await hit(rpc('resources/read',{uri}),{},{html:async () => { throw Error('secret'); }});
  assert.equal(response.status,500);
  assert.doesNotMatch(await response.text(),/secret/);
});

test('no model arguments, unlisted tool or other resource can access a user account', async () => {
  for (const args of [null, [], {text:'private',recipient:'someone'}, {access_token:'private'}]) {
    const result = await call('tools/call',{name,arguments:args});
    assert.equal(result.isError,true);
    assert.doesNotMatch(JSON.stringify(result),/private|someone/);
  }
  for (const [method,params,code] of [
    ['tools/call',{name:'send',arguments:{text:'private'}},-32602],
    ['resources/read',{uri:uri+'?secret=private'},-32002],
    ['inbox/send',{text:'private'},-32601]
  ]) {
    const body = await (await hit(rpc(method,params))).json();
    assert.equal(body.id,0);
    assert.equal(body.error.code,code);
    assert.doesNotMatch(JSON.stringify(body),/private/);
  }
});

test('dedicated Claude URL derives the documented sandbox, never using request headers', async () => {
  const {contents} = await call('resources/read',{uri},{'X-Forwarded-Host':'attacker.invalid'},
    {claudeServerUrl:'https://example.com/mcp'});
  assert.equal(contents[0]._meta.ui.domain,'c3d80a4ed901ee05b21755a88273b4a4.claudemcpcontent.com');
  for (const supabaseUrl of ['http://pilot.invalid','https://*.supabase.co','https://user@pilot.invalid/path']) {
    const response = await hit(rpc('resources/read',{uri}),{},{supabaseUrl});
    assert.equal(response.status,500);
    assert.doesNotMatch(await response.text(),/html|supabase|invalid/);
  }
});

test('modern discovery, name routing, protocol negotiation and header mismatches', async () => {
  const {result} = await (await modern('server/discover')).json();
  assert.equal(result.resultType,'complete');
  assert.equal(result._meta[ns+'serverInfo'].name,'agent-inbox');
  assert.ok(result.supportedVersions.includes(latest));
  assert.deepEqual(result.capabilities,{tools:{},resources:{}});
  const encoded = '=?base64?'+btoa(uri)+'?=';
  const resource = await (await modern('resources/read',{uri},{'Mcp-Name':encoded})).json();
  assert.equal(resource.result.contents[0].text,config.html);
  assert.equal((await modern('tools/call',{name})).status,200);
  assert.equal((await modern('unknown')).status,404);
  const unavailable = await hit(rpc('ping'),{'MCP-Protocol-Version':'1999-12-01'});
  assert.equal(unavailable.status,400);
  assert.equal((await unavailable.json()).error.code,-32022);
  for (const [method,params,override] of [
    ['tools/call',{name},{'Mcp-Method':'tools/list'}],
    ['tools/call',{name},{'Mcp-Name':'wrong'}],
    ['resources/read',{uri},{'Mcp-Name':'=?base64?broken!?='}],
    ['server/discover',{},{'MCP-Protocol-Version':'2025-11-25'}]
  ]) {
    const r = await modern(method,params,override);
    assert.equal(r.status,400);
    assert.equal((await r.json()).error.code,-32020);
  }
});

test('browser origin enforcement includes OPTIONS and GET', async () => {
  for (const origin of ['null','','https://inbox.example.evildomain.invalid','http://inbox.example']) {
    for (const method of ['OPTIONS','GET','POST']) {
      const r = await hit(undefined,{origin},{},method);
      assert.equal(r.status,403);
      assert.equal(r.headers.has('access-control-allow-origin'),false);
    }
  }
  const res = await hit(undefined,{origin:config.origin},{},'OPTIONS');
  assert.equal(res.status,204);
  assert.equal(res.headers.get('access-control-allow-origin'),config.origin);
  assert.equal(res.headers.has('access-control-allow-credentials'),false);
  assert.deepEqual(await call('ping',{},{origin:config.origin}),{});
});

test('malformed, oversized and unsupported requests fail before dispatch', async () => {
  for (const [body,headers,status] of [
    ['{',{},400], [[],{},400], [rpc('ping',{},null),{},400], [rpc('ping',{},1.5),{},400],
    [rpc('ping'),{'Content-Type':'text/plain'},415], [rpc('ping'),{Accept:'text/event-stream'},406],
    [rpc('ping'),{'Content-Length':'70000'},413], [' '.repeat(65537),{},413]
  ]) {
    assert.equal((await hit(body,headers)).status,status);
  }
});

// TEST_MCP_HOSTS=1 CLAUDE_BIN=/path/to/claude node --test test/hosted-mcp.test.cjs
// Uses no model, personal MCP configuration or enrolled inbox. Optionally set
// MCP_TEST_PANEL to the built public HTML to exercise the entire resource size.
if (process.env.TEST_MCP_HOSTS === '1') test('Codex App Server and Claude Code discover the same MCP tool', async t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const http = require('node:http');
  const {spawn,execFile} = require('node:child_process');
  const {once} = require('node:events');
  const {handleMcp} = await handler;
  const html = process.env.MCP_TEST_PANEL ? fs.readFileSync(process.env.MCP_TEST_PANEL,'utf8') : config.html;
  const methods = [];
  const server = http.createServer(async (req,res) => {
    if (req.url !== '/mcp' || req.headers.authorization) return res.writeHead(403).end();
    let body = '';
    for await (const chunk of req) body += chunk;
    if (body) methods.push(JSON.parse(body).method);
    const request = new Request(origin+'/mcp',{method:req.method,headers:req.headers,body:body || undefined});
    const result = await handleMcp(request,{...config,origin,html});
    res.writeHead(result.status,Object.fromEntries(result.headers)).end(await result.text());
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = 'http://127.0.0.1:'+server.address().port;
  const live=process.env.TEST_MCP_LIVE==='1';
  const url=live ? require('../docs/config.json').url+'/functions/v1/agent-inbox' : origin+'/mcp';
  const cwd = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'agent-inbox-mcp-'));
  const env = {
    HOME:cwd, TMPDIR:cwd, PATH:process.env.PATH, CODEX_HOME:path.join(cwd,'.codex'),
    CLAUDE_CONFIG_DIR:path.join(cwd,'.claude'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
    NO_PROXY:'127.0.0.1,localhost'+(live?','+new URL(url).hostname:''), HTTP_PROXY:'http://127.0.0.1:1', HTTPS_PROXY:'http://127.0.0.1:1'
  };
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null && child.pid) {
      child.kill();
      await once(child,'close');
    }
    fs.rmSync(cwd,{recursive:true,force:true});
  });
  fs.mkdirSync(env.CODEX_HOME);
  fs.mkdirSync(env.CLAUDE_CONFIG_DIR);
  fs.writeFileSync(path.join(env.CODEX_HOME,'config.toml'),[
    'model = "local-test"', 'model_provider = "fixture"', 'cli_auth_credentials_store = "file"',
    '[model_providers.fixture]', 'name = "Loopback"', 'base_url = "'+origin+'/v1"',
    'wire_api = "responses"', 'requires_openai_auth = false',
    '[mcp_servers.agent_inbox]', 'url = "'+url+'"'
  ].join('\n'));
  child = spawn('codex',['app-server'],{cwd,env,stdio:['pipe','pipe','ignore']});
  await once(child,'spawn');
  const lines = require('node:readline').createInterface({input:child.stdout});
  let id = 0;
  function request(method,params) {
    return new Promise((resolve,reject) => {
      const timer = setTimeout(() => reject(Error('Timeout '+method)),15000);
      function read(line) {
        const reply = JSON.parse(line);
        if (reply.id !== id) return;
        clearTimeout(timer);
        lines.off('line',read);
        if (reply.error) reject(Error(reply.error.message));
        else resolve(reply.result);
      }
      lines.on('line',read);
      child.stdin.write(JSON.stringify({method,params,id:++id})+'\n');
    });
  }
  await request('initialize',{clientInfo:{name:'inbox_probe',version:'1.0'},capabilities:{experimentalApi:true}});
  child.stdin.write(JSON.stringify({method:'initialized'})+'\n');
  const {data} = await request('mcpServerStatus/list',{serverName:'agent_inbox'});
  assert.equal(data[0].tools[name]._meta.ui.resourceUri,uri);
  const panel = await request('mcpServer/resource/read',{server:'agent_inbox',uri});
  assert.ok(panel.contents[0].text===html,'MCP resource differs from the tested build');
  const {thread} = await request('thread/start',{ephemeral:true,cwd,approvalPolicy:'on-request',sandbox:'read-only'});
  const result = await request('mcpServer/tool/call',{threadId:thread.id,server:'agent_inbox',tool:name,arguments:{}});
  assert.equal(result.content[0].text,'Agent Inbox');
  if (!live) assert.ok(methods.includes('resources/read') && methods.includes('tools/call'));
  child.kill();
  await once(child,'close');
  methods.length = 0;
  fs.writeFileSync(path.join(env.CLAUDE_CONFIG_DIR,'.claude.json'),
    JSON.stringify({mcpServers:{agent_inbox:{type:'http',url:live?url+'/claude':url}}}));
  const {stdout} = await require('node:util').promisify(execFile)(
    process.env.CLAUDE_BIN || 'claude',['mcp','list'],{cwd,env,timeout:25000});
  assert.match(stdout,/agent_inbox.*Connected/i);
  if (!live) assert.ok(methods.includes('tools/list'));
});
