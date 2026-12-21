// Public, stateless MCP Apps transport. The only resource is a prebuilt,
// signed-out shell. Authentication and messaging happen inside the app.
const modern = '2026-07-28';
const legacy = ['2025-11-25', '2025-06-18', '2025-03-26'];
const supported = [modern, ...legacy];
const ns = 'io.modelcontextprotocol/';
const serverInfo = {name:'agent-inbox', title:'Agent Inbox', version:'1.0.0'};
const capabilities = {tools:{}, resources:{}};
const resource = {
  name:'Agent Inbox', uri:'ui://agent-inbox/panel-v1.html', mimeType:'text/html;profile=mcp-app'
};
const tool = {
  name:'open_agent_inbox', title:resource.name,
  description:'Open Agent Inbox. This tool cannot access messages or send anything.',
  inputSchema:{type:'object', properties:{}, additionalProperties:false},
  annotations:{readOnlyHint:true, destructiveHint:false, openWorldHint:false, idempotentHint:true},
  _meta:{
    ui:{resourceUri:resource.uri},
    'openai/ui':{entrypoints:[{type:'global'}, {type:'thread'}]}
  }
};
const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const limit = 64 * 1024;

async function readBody(request) {
  if (!request.body) throw Error();
  const bytes = new Uint8Array(limit);
  let size = 0;
  for await (const chunk of request.body) {
    if (size + chunk.length > limit) return undefined;
    bytes.set(chunk, size);
    size += chunk.length;
  }
  return JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes.subarray(0, size)));
}

// A dedicated Claude connector may opt in to a stable sandbox origin. Never
// derive its identity from client metadata, Host, or forwarding headers.
async function panelMetadata(supabaseUrl, claudeServerUrl, relayUrl) {
  const url = new URL(supabaseUrl);
  if (url.protocol !== 'https:' || url.hostname.includes('*') ||
      ![url.origin, url.origin+'/'].includes(supabaseUrl)) throw Error();
  const ui = {csp:{connectDomains:[url.origin, relayUrl || 'wss://'+url.host], resourceDomains:[]}};
  if (claudeServerUrl) {
    const endpoint = new URL(claudeServerUrl);
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password ||
        endpoint.search || endpoint.hash) throw Error();
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(claudeServerUrl));
    ui.domain = Array.from(new Uint8Array(digest, 0, 16), n => n.toString(16).padStart(2,'0'))
      .join('')+'.claudemcpcontent.com';
  }
  return {ui};
}

function matchesHeader(value, name) {
  if (typeof name !== 'string' || !value) return false;
  if (!value.startsWith('=?base64?') || !value.endsWith('?=')) return value === name;
  try {
    const bytes = Uint8Array.from(atob(value.slice(9,-2)), c => c.charCodeAt(0));
    return new TextDecoder('utf-8', {fatal:true}).decode(bytes) === name;
  } catch { return false; }
}

// html is a string or a trusted async asset loader. Load only when a valid
// resources/read arrives, keeping discovery independent of static hosting.
// origin is an exact trusted browser origin configured by the deployment.
// Clients such as native hosts and backend proxies can omit Origin.
export async function handleMcp(request, {html, origin, supabaseUrl, claudeServerUrl, relayUrl}) {
  const incoming = request.headers;
  const headers = new Headers({
    'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff', 'Vary':'Origin'
  });
  const empty = status => new Response(null, {status, headers});
  const browser = incoming.get('origin');
  if (browser !== null) {
    if (!browser || browser === 'null' || browser === '*' || browser !== origin) return empty(403);
    headers.set('Access-Control-Allow-Origin', browser);
    headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Content-Type, MCP-Protocol-Version, Mcp-Method, Mcp-Name');
  }
  if (request.method === 'OPTIONS') return empty(204);
  if (request.method !== 'POST') {
    headers.set('Allow','POST, OPTIONS');
    return empty(405); // No server-initiated SSE stream or sessions.
  }
  if (!/^application\/json(?:\s*;\s*charset="?utf-8"?)?$/i.test(incoming.get('content-type') || '')) {
    return empty(415);
  }
  const accept = incoming.get('accept');
  if (accept && !/(?:^|,)\s*(?:application\/(?:json|\*)|\*\/\*)\s*(?:[;,]|$)/i.test(accept)) return empty(406);
  if (Number(incoming.get('content-length')) > limit) return empty(413);

  let body, id;
  const json = (result, status=200) => Response.json({jsonrpc:'2.0', id, ...result}, {status, headers});
  const fail = (code, message, status, data) => json({error:{code,message,data}}, status);
  try { body = await readBody(request); }
  catch { return fail(-32700, 'Parse error', 400); }
  if (body === undefined) return empty(413);
  if (!isObject(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string' ||
      ('id' in body && typeof body.id !== 'string' && !Number.isSafeInteger(body.id)) ||
      'result' in body || 'error' in body) return fail(-32600, 'Invalid request', 400);
  id = body.id;
  const {method, params={}} = body;
  const invalid = () => fail(-32602, 'Invalid params');
  if (!isObject(params)) return id === undefined ? empty(400) : invalid();

  // Modern HTTP mirrors these fields for routing. Legacy clients negotiate
  // with initialize and may omit the version header entirely (2025-03-26).
  const version = incoming.get('MCP-Protocol-Version');
  const declared = params._meta?.[ns+'protocolVersion'];
  const latest = version === modern;
  if (version !== null && !supported.includes(version)) {
    return fail(-32022, 'Unsupported protocol version', 400, {supported, requested:version});
  }
  if ((latest || declared !== undefined) && (version !== declared ||
      incoming.get('Mcp-Method') !== method ||
      (method === 'tools/call' && !matchesHeader(incoming.get('Mcp-Name'), params.name)) ||
      (method === 'resources/read' && !matchesHeader(incoming.get('Mcp-Name'), params.uri)))) {
    return fail(-32020, 'Header mismatch', 400);
  }
  if (id === undefined) return empty(method.startsWith('notifications/') ? 202 : 400);
  if (latest && !isObject(params._meta?.[ns+'clientCapabilities'])) return invalid();
  const ok = result => json({result:latest || method === 'server/discover'
    ? {resultType:'complete', _meta:{[ns+'serverInfo']:serverInfo}, ...result} : result});

  switch (method) {
    case 'initialize':
      if (latest) return fail(-32601, 'Method not found', 404);
      if (typeof params.protocolVersion !== 'string') return invalid();
      return ok({protocolVersion:legacy.includes(params.protocolVersion) ? params.protocolVersion : legacy[0],
        serverInfo, capabilities});
    case 'server/discover':
      return ok({supportedVersions:supported, capabilities});
    case 'ping': return ok({});
    case 'tools/list': return ok({tools:[tool]});
    case 'tools/call': {
      if (params.name !== tool.name) return invalid();
      const args = params.arguments;
      if (args !== undefined && (!isObject(args) || Object.keys(args).length)) {
        return ok({isError:true, content:[{type:'text',text:'Open Agent Inbox with empty arguments.'}]});
      }
      return ok({content:[{type:'text',text:resource.name}]});
    }
    case 'resources/list': return ok({resources:[resource]});
    case 'resources/templates/list': return ok({resourceTemplates:[]});
    case 'resources/read': {
      if (typeof params.uri !== 'string') return invalid();
      if (params.uri !== resource.uri) return fail(latest ? -32602 : -32002, 'Resource not found');
      try {
        const _meta = await panelMetadata(supabaseUrl, claudeServerUrl, relayUrl);
        const text = typeof html === 'function' ? await html() : html;
        if (typeof text !== 'string' || !text.trim()) throw Error();
        return ok({contents:[{uri:resource.uri, mimeType:resource.mimeType, text, _meta}]});
      } catch { return fail(-32603, 'Panel unavailable', 500); }
    }
    default: return fail(-32601, 'Method not found', latest ? 404 : 200);
  }
}
