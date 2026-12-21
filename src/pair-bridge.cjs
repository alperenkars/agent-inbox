'use strict';
const http = require('node:http');

const address = '127.0.0.1';
const origin = 'https://alperenkars.github.io';
const limit = 512;
const lifetime = 300000;
const validChallenge = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);

function reply(res, status, data = {ok:false}) {
  res.writeHead(status, {'Content-Type':'application/json; charset=utf-8'});
  res.end(status === 204 ? undefined : JSON.stringify(data));
}

async function bodyOf(req) {
  if (Number(req.headers['content-length']) > limit) throw new RangeError();
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    size += chunk.length;
    if (size > limit) throw new RangeError();
    chunks.push(chunk);
  }
  const raw = new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(chunks));
  const data = JSON.parse(raw);
  // All three values are plain tokens. Reject duplicate keys before JSON's
  // last-value-wins behavior could hide an extra field.
  if (!data || Array.isArray(data) || typeof data !== 'object' ||
      Object.keys(data).length !== 3 || raw.split(':').length !== 4 ||
      !validChallenge(data.challenge) || typeof data.code !== 'string' ||
      !/^[0-9a-f]{64}$/.test(data.code) || typeof data.handle !== 'string' ||
      !/^[a-z][a-z0-9_]{1,23}$/.test(data.handle)) throw Error();
  return data;
}

// The panel must match the challenge *before* sending the device code. The
// browser origin check limits other websites, not other local processes.
async function waitForPanel(agent, challenge, accept, {
  timeoutMs = lifetime, port = 43189, signal, onListening, networkRef=''
} = {}) {
  if (!['codex','claude'].includes(agent) || !validChallenge(challenge) ||
      (networkRef!=='' && !require('./network.cjs').validRef(networkRef)) ||
      typeof accept !== 'function' || !Number.isInteger(port) || port < 0 || port > 65535 ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > lifetime) {
    throw Error('Geçersiz bağlantı ayarı.');
  }
  return new Promise((resolve, reject) => {
    let closed = false, busy = false, host;
    const server = http.createServer({
      maxHeaderSize:8192, requestTimeout:10000, headersTimeout:5000,
      connectionsCheckingInterval:1000
    }, (req, res) => {
      handle(req, res).catch(() => res.destroy());
    });
    server.maxConnections = 12;
    server.maxRequestsPerSocket = 1;
    const timer = setTimeout(() => finish(Object.assign(
      Error('Cihaz bağlantısının süresi doldu.'), {code:'ETIMEDOUT'})), timeoutMs);
    const abort = () => finish(Object.assign(Error('Bağlantı iptal edildi.'), {name:'AbortError'}));
    function finish(error, value) {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      server.close();
      server.closeAllConnections();
      if (error) reject(error);
      else resolve(value);
    }

    async function handle(req, res) {
      const headers = req.headers;
      res.setHeader('Connection','close');
      res.setHeader('Cache-Control','no-store');
      res.setHeader('X-Content-Type-Options','nosniff');
      res.setHeader('Vary','Origin, Access-Control-Request-Method, Access-Control-Request-Headers, Access-Control-Request-Private-Network');
      if (closed || req.socket.remoteAddress !== address || !host ||
          headers.host !== host || req.headersDistinct.host?.length !== 1 ||
          headers.origin !== origin || headers.authorization || headers.cookie ||
          headers.upgrade || (headers['sec-fetch-mode'] && headers['sec-fetch-mode'] !== 'cors')) {
        return reply(res,403);
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      const method = req.url === '/ready' ? 'GET' : req.url === '/pair' ? 'POST' : null;
      if (!method) return reply(res,404);
      if (req.method !== 'POST' && (headers['transfer-encoding'] || Number(headers['content-length']) > 0)) {
        return reply(res,400);
      }
      if (req.method === 'OPTIONS') {
        const requested = headers['access-control-request-method'];
        const fields = headers['access-control-request-headers'];
        if ((requested && requested !== method) ||
            (fields && fields.toLowerCase() !== 'content-type')) return reply(res,403);
        res.setHeader('Access-Control-Allow-Methods', method);
        res.setHeader('Access-Control-Allow-Headers','Content-Type');
        res.setHeader('Access-Control-Allow-Private-Network','true');
        return reply(res,204);
      }
      if (req.method !== method) return reply(res,405);
      if (method === 'GET') return reply(res,200,{agent,challenge,...(networkRef?{networkRef}:{})});
      if (headers['content-encoding'] || req.headersDistinct['content-type']?.length !== 1 ||
          !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(headers['content-type'])) {
        return reply(res,415);
      }
      let body;
      try { body = await bodyOf(req); }
      catch (err) { return reply(res,err instanceof RangeError ? 413 : 400); }
      if (body.challenge !== challenge) return reply(res,403);
      if (busy || closed) return reply(res,409);
      busy = true;
      let value;
      try { value = await accept(body.code, body.handle); }
      catch {
        busy = false;
        if (!closed) reply(res,422);
        return;
      }
      if (closed) return;
      // A lost browser response must not trigger a second redemption.
      if (res.destroyed) return finish(null,value);
      res.once('finish', () => finish(null,value));
      res.once('close', () => finish(null,value));
      reply(res,200,{ok:true});
    }

    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, {once:true});
    server.on('error', err => finish(Object.assign(
      Error('Yerel bağlantı açılamadı.'), {code:err.code})));
    server.listen({host:address,port,exclusive:true}, () => {
      if (closed) return server.close();
      const actual = server.address().port;
      host = address + ':' + actual;
      Promise.resolve().then(() => onListening?.(actual))
        .catch(() => finish(Error('Yerel bağlantı başlatılamadı.')));
    });
  });
}

module.exports = {waitForPanel};
