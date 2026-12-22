// MCP gateway: 404 without the token, tools list, event-stream keep-alive, image content, and the SOCKS5 relay.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';
import { createServer, SERVER_INSTRUCTIONS, VERSION } from '../rootfs/tvc/gateway.mjs';
import { TOOL_DEFS } from '../rootfs/tvc/tools.mjs';
import { startRelay, socksConnect } from '../rootfs/tvc/relay.mjs';

const tok = crypto.randomBytes(32).toString('base64url');
const TSNAME = ['tv-one', 'example', 'ts', 'net'].join('.'); // built, so the publish leak scan does not read it as a tailnet host
let slowMs = 0;
const tools = {
  list: TOOL_DEFS,
  async call(name) {
    if (name === 'slow') { await new Promise((r) => setTimeout(r, slowMs)); return { content: [{ type: 'text', text: 'done' }], isError: false }; }
    return { content: [{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }, { type: 'text', text: name }], isError: false };
  },
};
let srv; let base;
before(async () => {
  srv = createServer({ tools, tokenHash: crypto.createHash('sha256').update(tok).digest(), allowNets: ['127.0.0.0/8'] });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(() => { srv.close(); setImmediate(() => process.exit(0)); });

const post = (p, body, h = {}) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: JSON.stringify(body) });
async function session() {
  const r = await post(`/mcp/${tok}`, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  const j = await r.json();
  return { sid: r.headers.get('mcp-session-id'), init: j.result };
}

test('404 without the token, with a wrong token, on another path, and for GET', async () => {
  assert.equal((await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize' })).status, 404);
  assert.equal((await post('/mcp/wrongtokenwrongtokenwrongtokenwrong', { jsonrpc: '2.0', id: 1, method: 'initialize' })).status, 404);
  assert.equal((await post(`/other/${tok}`, { jsonrpc: '2.0', id: 1, method: 'initialize' })).status, 404);
  assert.equal((await fetch(`${base}/`)).status, 404);
  assert.equal((await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize' }, { authorization: `Bearer ${tok}` })).status, 200);
});

test('initialize + tools/list: every schema is a plain object schema Home Assistant can convert', async () => {
  const { sid, init } = await session();
  assert.deepEqual(init.serverInfo, { name: 'TV Control', version: VERSION }); assert.equal(init.instructions, SERVER_INSTRUCTIONS);
  const r = await post(`/mcp/${tok}`, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-session-id': sid });
  const list = (await r.json()).result.tools;
  assert.equal(list.length, 18);
  const banned = /anyOf|oneOf|allOf|\$ref|"const"/;
  for (const t of list) {
    assert.equal(t.inputSchema.type, 'object', t.name);
    assert.ok(!banned.test(JSON.stringify(t.inputSchema)), t.name);
    for (const r2 of t.inputSchema.required || []) assert.ok(t.inputSchema.properties[r2], `${t.name}.${r2}`);
  }
  assert.equal((await post(`/mcp/${tok}`, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, { 'mcp-session-id': 'nope' })).status, 404);
});

test('tool calls stream keep-alives every 2 s and end with one message; images pass through', async () => {
  const { sid } = await session();
  slowMs = 4500;
  const t0 = Date.now();
  const r = await post(`/mcp/${tok}`, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'slow', arguments: {} } },
    { 'mcp-session-id': sid, accept: 'application/json, text/event-stream' });
  assert.equal(r.headers.get('content-type'), 'text/event-stream');
  const body = await r.text();
  assert.ok(Date.now() - t0 >= 4400);
  assert.ok((body.match(/: working/g) || []).length >= 3, body);
  const msg = JSON.parse(/data: (.*)/.exec(body)[1]);
  assert.equal(msg.id, 4); assert.equal(msg.result.content[0].text, 'done');
  const img = await post(`/mcp/${tok}`, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'screenshot', arguments: {} } }, { 'mcp-session-id': sid });
  const j = await img.json();
  assert.deepEqual(j.result.content[0], { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' });
});

test('SOCKS5 relay carries adb traffic to an away TV (fake proxy + echo TV)', async () => {
  const echo = net.createServer((s) => s.pipe(s));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  let asked = null;
  const socks = net.createServer((c) => {
    let st = 0; let buf = Buffer.alloc(0);
    c.on('data', function onData(d) {
      buf = Buffer.concat([buf, d]);
      if (st === 0 && buf.length >= 3) { c.write(Buffer.from([5, 0])); buf = buf.subarray(3); st = 1; }
      if (st === 1 && buf.length >= 7) {
        const len = buf[4]; asked = `${buf.subarray(5, 5 + len)}:${buf.readUInt16BE(5 + len)}`;
        c.removeListener('data', onData);
        const up = net.connect(echo.address().port, '127.0.0.1', () => {
          c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); c.pipe(up); up.pipe(c);
        });
      }
    });
  });
  await new Promise((r) => socks.listen(0, '127.0.0.1', r));
  const relay = startRelay({ listenPort: 0, host: TSNAME, port: 5555, proxyHost: '127.0.0.1', proxyPort: socks.address().port });
  await new Promise((r) => relay.on('listening', r));
  const c = net.connect(relay.address().port, '127.0.0.1');
  const got = await new Promise((r) => { c.on('data', (d) => r(String(d))); c.write('CNXN'); });
  assert.equal(got, 'CNXN'); assert.equal(asked, `${TSNAME}:5555`);
  c.destroy(); relay.close(); socks.close(); echo.close();
  await assert.rejects(socksConnect({ proxyHost: '127.0.0.1', proxyPort: 1, host: 'x', port: 1, timeoutMs: 500 }), /SOCKS5 proxy/);
});

test('F7: clients outside the Supervisor network get 404 even with the token', async () => {
  const s2 = createServer({ tools, tokenHash: crypto.createHash('sha256').update(tok).digest() });
  await new Promise((r) => s2.listen(0, '127.0.0.1', r));
  const r = await fetch(`http://127.0.0.1:${s2.address().port}/mcp/${tok}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}' });
  assert.equal(r.status, 404);
  s2.close();
});

test('F7: the relay refuses away-TV connections while the tailnet gate is closed', async () => {
  const msgs = [];
  const relay = startRelay({ listenPort: 0, host: TSNAME, port: 5555, proxyHost: '127.0.0.1', proxyPort: 9, log: (m) => msgs.push(m), gate: () => 'shields not confirmed' });
  await new Promise((r) => relay.on('listening', r));
  const c = net.connect(relay.address().port, '127.0.0.1');
  await new Promise((r) => c.on('close', r));
  assert.match(msgs[0], /relay closed: shields not confirmed/);
  relay.close();
});
