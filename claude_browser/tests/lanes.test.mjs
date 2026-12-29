// Tests for tabs by name (0.2.0): every name is its own page, they work at the same time, memory is the only limit.
//   node --test addons/claude_browser/tests/lanes.test.mjs
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cblanes-'));
const tok = crypto.randomBytes(32).toString('hex');
fs.writeFileSync(path.join(dir, 'token'), tok);

// A stand-in Playwright MCP: every session has its own page, as the real one does.
const pages = new Map(); let n = 0; let now = 0; let most = 0; let seenArgs = [];
const mock = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; }); req.on('end', async () => {
    const sid = req.headers['mcp-session-id'];
    if (req.method === 'DELETE') { pages.delete(sid); res.writeHead(200); return res.end(); }
    if (req.method !== 'POST') { res.writeHead(200); return res.end(); }
    const m = JSON.parse(b);
    if (m.method !== 'initialize' && !pages.has(sid)) { res.writeHead(404); return res.end(); }
    if (m.id === undefined) { res.writeHead(202); return res.end(); }
    let result; const head = { 'content-type': 'application/json' };
    if (m.method === 'initialize') { const id = `s${++n}`; pages.set(id, 'about:blank'); head['mcp-session-id'] = id; result = { protocolVersion: '2025-06-18' }; }
    else if (m.method === 'tools/list') result = { tools: ['browser_navigate', 'browser_snapshot', 'browser_tabs'].map((name) => ({ name, inputSchema: { type: 'object', properties: name === 'browser_navigate' ? { url: { type: 'string' } } : {} } })) };
    else if (m.method === 'ping') result = {};
    else if (m.params.name === 'browser_tabs') result = { content: [{ type: 'text', text: '### Result\nNo open tabs. Navigate to a URL to create one.' }] };
    else {
      now++; most = Math.max(most, now); seenArgs.push(m.params.arguments);
      if (m.params.name === 'browser_navigate') pages.set(sid, m.params.arguments.url);
      await new Promise((r) => setTimeout(r, String(m.params.arguments.url || '').includes('wait') ? 300 : 20));
      now--;
      result = { content: [{ type: 'text', text: `### Page\n- Page URL: ${pages.get(sid)}` }] };
    }
    res.writeHead(200, head); res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
  });
});

let g; let base; let rpc = 1;
// Like Home Assistant: a new MCP session for every call.
const call = async (name, args) => {
  const H = { 'content-type': 'application/json', authorization: `Bearer ${tok}` };
  const i = await fetch(`${base}/mcp`, { method: 'POST', headers: H, body: JSON.stringify({ jsonrpc: '2.0', id: rpc++, method: 'initialize', params: {} }) });
  await i.arrayBuffer();
  const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...H, 'mcp-session-id': i.headers.get('mcp-session-id') }, body: JSON.stringify({ jsonrpc: '2.0', id: rpc++, method: 'tools/call', params: { name, arguments: args } }) });
  const out = (await r.json()).result;
  return { err: out.isError, text: out.content.map((c) => c.text).join('\n') };
};
const nav = (tab, url = `https://${tab}.example.com/`) => call('browser_navigate', { url, ...(tab ? { tab } : {}) });
const read = (tab) => call('browser_snapshot', tab ? { tab } : {});
const plenty = () => ({ usedMb: 100, freeMb: 4000 });

before(async () => {
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  Object.assign(process.env, { CB_UPSTREAM: `http://127.0.0.1:${mock.address().port}/mcp`, CB_TOKEN_FILE: path.join(dir, 'token'), CB_SOFT_CAP_MB: '2000', CB_MIN_FREE_MB: '1000', CB_SHED_AFTER_MS: '150', CB_PARALLEL: '4' });
  g = await import('../rootfs/cb/gateway.mjs');
  await new Promise((r) => g.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${g.server.address().port}`;
});
beforeEach(() => { g.setMemoryReader(plenty); most = 0; seenArgs = []; });
after(() => { g.server.close(); g.server.closeAllConnections(); mock.close(); mock.closeAllConnections(); });

test('30 agents at once: everyone reads their own page, and at most 4 calls run together', async () => {
  const names = Array.from({ length: 30 }, (_, i) => `agent${i}`);
  const opened = await Promise.all(names.map((t) => nav(t)));
  for (const r of opened) assert.ok(!r.err, r.text);
  const reads = await Promise.all(names.map((t) => read(t)));
  reads.forEach((r, i) => {
    assert.match(r.text, new RegExp(`Page URL: https://${names[i]}\\.example\\.com/`));
    assert.match(r.text, new RegExp(`\\[tab: ${names[i]}\\]`));
  });
  assert.ok(most > 1 && most <= 4, `ran ${most} at once`);
});

test('without a name everyone shares "main", as before', async () => {
  await call('browser_navigate', { url: 'https://shared.example.com/' });
  const r = await read();
  assert.match(r.text, /shared\.example\.com/); assert.match(r.text, /\[tab: main\]/);
});

test('the tab name never reaches Playwright MCP; odd names are refused', async () => {
  await nav('mine');
  assert.ok(seenArgs.length && seenArgs.every((a) => !('tab' in a)));
  for (const bad of ['a b', '../x', '', 'x'.repeat(41), 'a\nb']) assert.ok((await call('browser_snapshot', { tab: bad })).err, JSON.stringify(bad));
});

test('a slow page in one tab does not hold up another', async () => {
  const slow = nav('slowone', 'https://wait.example.com/');
  await new Promise((r) => setTimeout(r, 40));
  const t = Date.now(); await nav('quick'); const took = Date.now() - t;
  assert.ok(took < 250, `took ${took} ms`); await slow;
});

test('reading a tab that was never opened is an error, not an empty page', async () => {
  const r = await read('nobody');
  assert.ok(r.err); assert.match(r.text, /has no open page/);
});

test('memory short: the tab unused for longest is closed, and its next read says so', async () => {
  await nav('oldest'); await new Promise((r) => setTimeout(r, 60)); await nav('newer');
  for (const l of g.lanes.values()) if (!['oldest', 'newer'].includes(l.name)) l.lastUsed = Date.now() + 60_000; // leave the other tests' tabs out
  await new Promise((r) => setTimeout(r, 200));
  let looks = 0;
  g.setMemoryReader(() => (looks++ === 0 ? { usedMb: 2100, freeMb: 3000 } : plenty()));
  const r = await nav('fresh'); assert.ok(!r.err, r.text);
  const gone = await read('oldest');
  assert.ok(gone.err); assert.match(gone.text, /closed to free memory/);
  assert.match((await read('newer')).text, /newer\.example\.com/);
});

test('memory short and every tab in use: a clear "try again", and nobody loses a page', async () => {
  for (const l of g.lanes.values()) l.lastUsed = Date.now() + 60_000;
  g.setMemoryReader(() => ({ usedMb: 500, freeMb: 600 }));
  const r = await nav('toomany');
  assert.ok(r.err); assert.match(r.text, /short of memory \(the Pi has 600 MB free\)/);
  assert.match((await read('newer')).text, /newer\.example\.com/);
});

test('browser restarted: a read says the page is gone, a navigation just works', async () => {
  await nav('r1'); await nav('r2'); pages.clear();
  const r = await read('r1'); assert.ok(r.err); assert.match(r.text, /lost its page/);
  assert.ok(!(await nav('r2')).err);
});

test('parseMemory reads the cgroup and /proc/meminfo, and unknown stays unknown', () => {
  assert.deepEqual(g.parseMemory('2097152000', 'anon 1\ninactive_file 1048576000\n', 'MemTotal: 1 kB\nMemAvailable:    2048000 kB\n'), { usedMb: 1000, freeMb: 2000 });
  assert.deepEqual(g.parseMemory('', '', ''), { usedMb: null, freeMb: null });
});
