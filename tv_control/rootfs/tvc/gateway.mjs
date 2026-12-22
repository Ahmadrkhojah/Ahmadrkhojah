// TV Control MCP gateway: the app's only port (8935, on the internal Supervisor network, never on the
// host). Home Assistant's `mcp` integration connects here with the token it got through Supervisor
// discovery (URL /mcp/<token>, or a Bearer header); Home Assistant's own MCP server (/api/mcp, HA login)
// then offers these tools to Claude. Same shape as the Claude Browser gateway:
//  - 404 for every request without the right path AND token (never logs the path: it may carry the token);
//  - MCP streamable HTTP; tool calls are answered as an event stream with a keep-alive comment every 2 s,
//    because Home Assistant's MCP client gives up after 5 s without a byte (httpx default read timeout);
//  - a 27 s deadline per call (Home Assistant allows 30 s); long work becomes a job (tools.mjs).
// Runs as its own user (tvgw), which can read the token but not the ADB keys.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { VERSION } from './version.mjs';

export { VERSION };
const DEADLINE_MS = 27_000;
const KEEPALIVE_MS = 2_000;
const MAX_BODY = 64 * 1024;
const MAX_INFLIGHT = 4;
const SESSION_TTL_MS = 15 * 60_000;
const MAX_SESSIONS = 100;
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export const SERVER_INSTRUCTIONS = [
  'TV Control: ADB control of the Android TVs in this home (and away TVs over the tailnet) for Claude.',
  'Start with list_tvs. Reads (screenshot, ui_dump, dumpsys, logcat, settings_get, files list/pull) are always allowed.',
  'Actions are refused while a TV is in use (something playing, or an app other than the launcher, screensaver or the house panel in front); use force: true only when the owner said so in this conversation.',
  'Some TVs never take HOME or SLEEP, and some need wake: true for WAKEUP: the refusal says why. Never retry a refusal another way.',
  'There is no raw shell. Long work (frame_test, webview_trace, perfetto_trace, install_apk) returns a job id: call job_result.',
  'Logs and app files may contain secrets; values that look secret are hidden. Never repeat a secret you see.',
].join(' ');

const log = (m) => process.stdout.write(`[gateway] ${new Date().toISOString()} ${m}\n`);

/** Append one audit line (JSON) to the audit log; rotate by renaming at 5 MB (old files are kept). */
export function makeAudit(file) {
  return (entry) => {
    const line = `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`;
    try {
      try { if (fs.statSync(file).size > 5 * 1048576) fs.renameSync(file, file.replace(/\.log$/, `-${Date.now()}.log`)); } catch { /* new file */ }
      fs.appendFileSync(file, line, { mode: 0o640 });
    } catch (e) { log(`audit write failed: ${e.message}`); }
    log(`audit ${entry.tool} ${entry.tv}`);
  };
}

/**
 * HTTP server speaking MCP for the given tool set. tokenHash = sha256 of the access token.
 */
export function createServer({ tools, tokenHash, name = 'TV Control', allowNets = ['172.30.32.0/23'] }) {
  const sessions = new Map();
  let inflight = 0;
  // Review F7: only the Supervisor network (where Home Assistant's mcp client is) may talk to the gateway.
  const allowed = new net.BlockList();
  // Ranges are written as a.b.c.0/nn (the publish leak scan allows ranges, not single addresses).
  for (const cidr of allowNets) { const [a, p] = cidr.split('/'); allowed.addSubnet(a, Number(p), 'ipv4'); }
  const clientOk = (req) => {
    const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    return net.isIPv4(ip) && allowed.check(ip, 'ipv4');
  };

  function authOk(req, p) {
    let tok = null;
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
    if (m) tok = m[1];
    else if (p.startsWith('/mcp/')) tok = p.slice(5);
    if (!tok || tok.length > 200) return false;
    return crypto.timingSafeEqual(crypto.createHash('sha256').update(tok).digest(), tokenHash);
  }
  const notFound = (res) => { res.writeHead(404, { 'content-length': '0' }); res.end(); };
  const sendJson = (res, status, obj, extra = {}) => {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...extra });
    res.end(body);
  };
  const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

  async function handleRpc(msg, deadline) {
    const { id, method, params } = msg;
    switch (method) {
      case 'initialize': {
        const want = params?.protocolVersion;
        return { jsonrpc: '2.0', id, result: {
          protocolVersion: PROTOCOLS.includes(want) ? want : PROTOCOLS[1],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name, version: VERSION }, instructions: SERVER_INSTRUCTIONS,
        } };
      }
      case 'ping': return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list': return { jsonrpc: '2.0', id, result: { tools: tools.list } };
      case 'tools/call': {
        if (inflight >= MAX_INFLIGHT) return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'TV Control is busy; try again in a few seconds.' }], isError: true } };
        // Review F16: in flight until the tool itself settles, not until the deadline answer is sent.
        inflight++;
        const work = Promise.resolve().then(() => tools.call(params?.name, params?.arguments, { deadline }));
        work.finally(() => { inflight--; }).catch(() => {});
        {
          const r = await Promise.race([
            work,
            new Promise((resolve) => setTimeout(() => resolve({ content: [{ type: 'text', text: 'TV Control ran out of time for this call (Home Assistant allows 30 s). The TV may still finish it; check with list_tvs.' }], isError: true }), Math.max(1000, deadline - Date.now()))),
          ]);
          return { jsonrpc: '2.0', id, result: r };
        }
      }
      default: return rpcError(id, -32601, 'method not found');
    }
  }

  let refusedLogged = 0;
  setInterval(() => { refusedLogged = 0; }, 3_600_000).unref();
  setInterval(() => { const now = Date.now(); for (const [k, t] of sessions) if (now - t > SESSION_TTL_MS) sessions.delete(k); }, 60_000).unref();

  const server = http.createServer(async (req, res) => {
    try {
      const p = (req.url || '').split('?')[0];
      if (!clientOk(req) || (p !== '/mcp' && !p.startsWith('/mcp/')) || !authOk(req, p)) {
        if (refusedLogged < 20) { refusedLogged++; log(`refused ${String(req.method).slice(0, 8)} ${p === '/mcp' ? '/mcp (no token)' : p.startsWith('/mcp/') ? '/mcp/<wrong token>' : 'other path'}`); }
        return notFound(res);
      }
      if (req.method === 'DELETE') { sessions.delete(req.headers['mcp-session-id']); res.writeHead(200); return res.end(); }
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST, DELETE' }); return res.end(); }
      const deadline = Date.now() + DEADLINE_MS;
      let msg;
      try { msg = JSON.parse(await readBody(req)); } catch { return sendJson(res, 400, rpcError(null, -32700, 'parse error')); }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') return sendJson(res, 400, rpcError(null, -32600, 'invalid request'));
      if (msg.method === 'initialize') {
        const sid = crypto.randomUUID();
        if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
        sessions.set(sid, Date.now());
        return sendJson(res, 200, await handleRpc(msg, deadline), { 'mcp-session-id': sid });
      }
      const sid = req.headers['mcp-session-id'];
      if (!sid) return sendJson(res, 400, rpcError(msg.id, -32600, 'missing session'));
      if (!sessions.has(sid)) return notFound(res);
      sessions.set(sid, Date.now());
      if (msg.id === undefined || msg.id === null || msg.method === undefined) { res.writeHead(202); return res.end(); }
      if (msg.method === 'tools/call' && /text\/event-stream/.test(String(req.headers.accept || ''))) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
        res.write(': working\n\n');
        const ka = setInterval(() => { if (!res.writableEnded && !res.destroyed) res.write(': working\n\n'); }, KEEPALIVE_MS);
        res.on('close', () => clearInterval(ka));
        let out;
        try { out = await handleRpc(msg, deadline); } catch (e) { log(`request failed: ${String(e.message).slice(0, 200)}`); out = rpcError(msg.id, -32603, 'internal error'); } finally { clearInterval(ka); }
        res.end(`event: message\ndata: ${JSON.stringify(out)}\n\n`);
        return;
      }
      return sendJson(res, 200, await handleRpc(msg, deadline));
    } catch (e) {
      log(`request failed: ${String(e.message).slice(0, 200)}`);
      if (!res.headersSent) { res.writeHead(500); res.end(); }
    }
  });
  server.headersTimeout = 10_000;
  server.maxConnections = 32;
  server.requestTimeout = 60_000;
  return server;
}

/** Read the access token file; refuse a short or missing one. */
export function tokenHashFrom(file) {
  const tok = fs.readFileSync(file, 'utf8').trim();
  if (tok.length < 32) throw new Error('token missing or too short');
  return crypto.createHash('sha256').update(tok).digest();
}

export function ensureDir(d) { fs.mkdirSync(d, { recursive: true, mode: 0o750 }); return d; }
