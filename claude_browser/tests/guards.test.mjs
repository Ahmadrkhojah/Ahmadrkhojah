// Tests for the review findings on 0.2.0 (F1-F9, S1-S5, R1-R2): the memory guards, lost pages, short time, a stuck start.
//   node --test addons/claude_browser/tests/guards.test.mjs
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbguards-'));
const tok = crypto.randomBytes(32).toString('hex');
fs.writeFileSync(path.join(dir, 'token'), tok);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const IDLE = 1500;

// A stand-in Playwright MCP that answers without a page the way the real 0.0.88 does (seen 29 Dec 2026).
let pages = new Map(); let n = 0; let seen = []; let deleteMs = 0; let failStart = false; let hung = false; let opened = 0; let onOpen = () => {}; let closeMs = 0;
const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], isError });
async function tool(sid, name, args) {
  seen.push({ sid, name, args });
  const url = pages.get(sid);
  if (name === 'browser_navigate') {
    opened++;
    if (args.url.includes('slow')) await sleep(1500);
    onOpen(); pages.set(sid, args.url);
    if (args.url.includes('popups')) return text(`### Open tabs\n${Array.from({ length: 200 }, (_, i) => `- ${i}: [x](${args.url})`).join('\n')}\n### Page\n- Page URL: ${args.url}`);
    return text(`### Page\n- Page URL: ${args.url}`);
  }
  if (name === 'browser_tabs' && args.action === 'close') { await sleep(closeMs); pages.set(sid, ''); return url ? text('### Result\nNo open tabs. Navigate to a URL to create one.') : text('### Error\nError: Tab undefined not found', true); }
  if (name === 'browser_wait_for') { if (!url) return text('### Error\nError: No open pages available.', true); await sleep(args.time * 1000); return text(''); }
  if (!url) pages.set(sid, 'about:blank');
  if (name === 'browser_tabs') return text(`### Result\n- 0: (current) [](${pages.get(sid)})`);
  return text(`### Page\n- Page URL: ${pages.get(sid)}\n### Snapshot r1`);
}
const mock = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; }); req.on('end', async () => {
    if (hung) return req.socket.destroy();
    const sid = req.headers['mcp-session-id'];
    if (req.method === 'DELETE') { seen.push({ sid, name: 'DELETE' }); const had = pages.delete(sid); await sleep(deleteMs); res.writeHead(had ? 200 : 404); return res.end(); }
    if (req.method !== 'POST') { res.writeHead(400); return res.end(); }
    const m = JSON.parse(b);
    if (m.method !== 'initialize' && !pages.has(sid)) { res.writeHead(404); return res.end(); }
    if (m.id === undefined) { res.writeHead(202); return res.end(); }
    const head = { 'content-type': 'application/json' }; let result = {};
    if (m.method === 'initialize') { const id = `s${++n}`; pages.set(id, ''); head['mcp-session-id'] = id; result = { protocolVersion: '2025-06-18' }; }
    else if (m.method === 'tools/list') {
      if (failStart) { failStart = false; res.writeHead(500); return res.end(); }
      const props = { browser_navigate: { url: {} }, browser_tabs: { action: {}, index: {} }, browser_wait_for: { time: {} } };
      result = { tools: ['browser_navigate', 'browser_snapshot', 'browser_tabs', 'browser_wait_for'].map((name) => ({ name, inputSchema: { type: 'object', properties: props[name] || {} } })) };
    } else if (m.method === 'tools/call') result = await tool(sid, m.params.name, m.params.arguments);
    res.writeHead(200, head); res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
  });
});

let g;
const call = async (name, args, ms = 27_000) => { const r = await g.callTool(name, args, Date.now() + ms); return { err: r.isError, text: r.content.map((c) => c.text).join('\n') }; };
const nav = (tab, url = `https://${tab}.example.com/`, ms) => call('browser_navigate', { url, tab }, ms);
const read = (tab, ms) => call('browser_snapshot', { tab }, ms);
const plenty = () => ({ usedMb: 100, freeMb: 4000 });
const tight = () => ({ usedMb: 2100, freeMb: 3000 }); // over the soft cap
const fresh = () => { for (const l of g.lanes.values()) l.lastUsed = Date.now() + 60_000; };

before(async () => {
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  Object.assign(process.env, { CB_UPSTREAM: `http://127.0.0.1:${mock.address().port}/mcp`, CB_TOKEN_FILE: path.join(dir, 'token'), CB_SOFT_CAP_MB: '2000', CB_MIN_FREE_MB: '1000', CB_SHED_AFTER_MS: '20000', CB_PARALLEL: '4', CB_IDLE_MINUTES: String(IDLE / 60_000) });
  g = await import(process.env.CB_TEST_GATEWAY || '../rootfs/cb/gateway.mjs');
});
beforeEach(() => { g.lanes.forEach((l) => clearTimeout(l.idleTimer)); g.lanes.clear(); pages = new Map(); seen = []; opened = 0; deleteMs = 0; closeMs = 0; onOpen = () => {}; g.setMemoryReader(plenty); return g.memoryTick(); });
after(() => { mock.close(); mock.closeAllConnections(); setImmediate(() => process.exit()); });

test('F6: a start that fails halfway does not stick; the next call works', async () => {
  failStart = true;
  assert.ok((await nav('a')).err);
  const r = await nav('a'); assert.ok(!r.err, r.text);
});

test('F1: after a browser restart a navigation asks the memory guard again', async () => {
  await nav('a'); await nav('b'); await nav('c');
  pages.delete(g.lanes.get('a').session); // the restart, as lane a sees it; b and c live on in the new browser
  g.setMemoryReader(tight); fresh(); opened = 0;
  const r = await nav('a');
  assert.ok(r.err); assert.match(r.text, /short of memory/); assert.equal(opened, 0);
});

test('F1: sessions from before the restart do not count as open tabs', async () => {
  await nav('a'); await nav('b'); await nav('c'); pages.clear();
  g.setMemoryReader(tight); fresh();
  const r = await nav('a'); // b and c hold nothing: a is the only page, and the only one is allowed
  assert.ok(!r.err, r.text);
});

test('F1: Chromium was killed but its server lives: the guard runs too', async () => {
  await nav('a'); await nav('b');
  pages.set(g.lanes.get('a').session, ''); g.setMemoryReader(tight); fresh(); opened = 0;
  const r = await nav('a'); assert.ok(r.err); assert.match(r.text, /short of memory/); assert.equal(opened, 0);
  opened = 0; assert.ok(!(await nav('b')).err, 'a page that is really open may go on'); assert.equal(opened, 1);
});

test('F1: "main" after tools/list has a session but no page: guarded', async () => {
  await nav('b'); await call('browser_snapshot', {});
  g.lanes.get('main').session = 'x1'; pages.set('x1', ''); g.lanes.get('main').page = false;
  g.setMemoryReader(tight); fresh(); opened = 0;
  assert.ok((await call('browser_navigate', { url: 'https://m.example.com/' })).err); assert.equal(opened, 0);
});

test('F2: under half of min_free_mb no page opens, not even the only one', async () => {
  g.setMemoryReader(() => ({ usedMb: 100, freeMb: 400 }));
  const r = await nav('only'); assert.ok(r.err); assert.match(r.text, /too little for any new page/); assert.equal(opened, 0);
  g.setMemoryReader(() => ({ usedMb: 100, freeMb: 600 }));
  assert.ok(!(await nav('only')).err, 'the only page is still allowed above that');
});

test('F2: run.sh restarts for low free memory at most once in 5 minutes, and only a browser that holds memory', () => {
  const sh = fs.readFileSync(process.env.CB_TEST_RUN_SH || new URL('../rootfs/cb/run.sh', import.meta.url), 'utf8');
  const fn = /^next_low=0\nlow_free\(\) \{[\s\S]*?^\}/m.exec(sh); assert.ok(fn, 'low_free is in run.sh');
  assert.match(sh, /if low_free "\$free" "\$used" "\$tick"; then/);
  const out = execFileSync('bash', ['-c', `set -euo pipefail; MIN_FREE_MB=1000; ${fn[0]}
    t() { if low_free "$@"; then echo -n R; else echo -n .; fi; }
    t 600 900 1; t 400 300 2; t "" 900 3; t 400 900 4; t 400 900 5; t 400 900 63; t 400 900 64; t 400 900 65`]).toString();
  assert.equal(out, '...R..R.');
});

test('F3: no page behind the session: every read is an error, never an empty page', async () => {
  await nav('a'); pages.set(g.lanes.get('a').session, ''); // Chromium killed, or the page crashed
  for (const [name, args] of [['browser_snapshot', {}], ['browser_tabs', { action: 'list' }], ['browser_wait_for', { time: 0 }]]) {
    await nav('a'); pages.set(g.lanes.get('a').session, '');
    const r = await call(name, { ...args, tab: 'a' });
    assert.ok(r.err, name); assert.match(r.text, /has no open page/); assert.doesNotMatch(r.text, /about:blank/);
  }
  await nav('a'); assert.ok(!(await call('browser_tabs', { action: 'close', tab: 'a' })).err);
  const n0 = seen.length; assert.match((await read('a')).text, /has no open page/); assert.equal(seen.length, n0, 'the browser is not even asked');
  assert.ok(!(await nav('a')).err);
});

test('F3: showsNoPage knows the real answers of 0.0.88, and leaves real pages alone', () => {
  const t = (s, e) => g.showsNoPage(text(s, e));
  assert.ok(t('### Result\nNo matches found for "x".\n### Page\n- Page URL: about:blank'));
  assert.ok(t('### Page\n- Page URL: chrome-error://chromewebdata/\n### Snapshot r1'));
  assert.ok(t('### Result\n- 0: (current) [Loading http://a.example/](chrome-error://chromewebdata/)'));
  assert.ok(!t('### Result\n- 0: (current) [Shop](https://a.example/)'));
  assert.ok(!t('### Result\nFound 1 match for "about:blank":\n\n- heading "about:blank"'));
  assert.ok(!t('### Open tabs\n- 0: [Shop](https://a.example/)\n- 1: (current) [](about:blank)\n### Page\n- Page URL: about:blank'));
  assert.ok(!t('### Page\n- Page URL: https://a.example/'));
});

test('F4: too little time left when the slot comes: busy, and the page stays', async () => {
  await nav('a'); await Promise.all(['w1', 'w2', 'w3', 'w4'].map((t) => nav(t)));
  const waits = ['w1', 'w2', 'w3', 'w4'].map((tab) => call('browser_wait_for', { time: 1, tab })); await sleep(50);
  seen = [];
  const [r1, r2] = await Promise.all([nav('a', 'https://slow.example.com/', 16_200), read('a', 8_300)]);
  assert.match(r1.text, /busy with other tabs.*your page is still open/); assert.ok(r2.err);
  assert.equal(seen.length, 0, 'nothing reached the browser'); await Promise.all(waits);
  assert.match((await read('a')).text, /a\.example\.com/);
});

test('F4: a new tab has nothing to lose, so it may still start with less time', async () => {
  await Promise.all(['w1', 'w2', 'w3', 'w4'].map((t) => nav(t)));
  const waits = ['w1', 'w2', 'w3', 'w4'].map((tab) => call('browser_wait_for', { time: 1, tab })); await sleep(50);
  const r = await nav('brandnew', undefined, 14_000); assert.ok(!r.err, r.text); await Promise.all(waits);
});

test('R1: a call that waited behind its own tab: busy when its time is short, although slots are free', async () => {
  await nav('a'); seen = [];
  const first = call('browser_wait_for', { time: 1, tab: 'a' });
  const [r1, r2] = await Promise.all([nav('a', 'https://other.example.com/', 16_500), read('a', 8_500)]);
  for (const r of [r1, r2]) { assert.ok(r.err); assert.match(r.text, /busy with other tabs.*your page is still open/); }
  await first; assert.deepEqual(seen.map((s) => s.name), ['browser_wait_for']);
  assert.match((await read('a')).text, /a\.example\.com/);
});

test('R1: near the limit a waiting new tab answers "busy" in time and never opens', async () => {
  g.setMemoryReader(() => ({ usedMb: 1900, freeMb: 4000 }));
  const first = nav('a', 'https://slow.example.com/'); await sleep(50);
  const t = Date.now(); const r = await nav('late', undefined, 8_700);
  assert.ok(r.err); assert.match(r.text, /busy with other tabs/); assert.ok(Date.now() - t < 1200, `took ${Date.now() - t} ms`);
  assert.ok(!(await first).err); await sleep(300); assert.equal(opened, 1);
});

test('S5: a page that opens hundreds of others does not hold its slot past the deadline: the whole tab goes', async () => {
  closeMs = 200; const t = Date.now(); await nav('a', 'https://popups.example.com/', 8_500);
  assert.ok(Date.now() - t < 7500, `took ${Date.now() - t} ms`);
  assert.match((await read('a')).text, /has no open page \(it opened too many pages\)/);
});

test('S5: a page that will not close is named in the log', async (t) => {
  await nav('a'); g.setMemoryReader(tight); g.lanes.get('a').lastUsed = 0; closeMs = 2300;
  const lines = []; const w = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (s, ...x) => { lines.push(String(s)); return w(s, ...x); });
  await g.memoryTick();
  assert.equal(lines.filter((l) => /last page did not close in time/.test(l)).length, 1);
});

test('F5: near the limit new pages open one after the other, each with a fresh reading', async () => {
  let used = 1800;
  g.setMemoryReader(() => ({ usedMb: used, freeMb: 4000 }));
  onOpen = () => { used += 150; };
  const rs = await Promise.all(['p1', 'p2', 'p3', 'p4'].map((t) => nav(t, `https://slow-${t}.example.com/`)));
  assert.equal(rs.filter((r) => !r.err).length, 2, rs.map((r) => r.text.slice(0, 120)).join('\n')); // 1800 and 1950 fit, 2100 does not
  assert.equal(used, 2100);
});

test('F5: far from the limit nothing waits', async () => {
  const t = Date.now(); await Promise.all(['q1', 'q2', 'q3', 'q4'].map((x) => nav(x, `https://slow-${x}.example.com/`)));
  assert.ok(Date.now() - t < 2500, `took ${Date.now() - t} ms`);
});

test('F7: a call during the idle close leaves no stray timer that closes the tab later', async () => {
  await nav('a'); deleteMs = 600;
  await sleep(IDLE + 200); // the idle close is waiting for the browser now
  assert.match((await read('a')).text, /has no open page/); // arms its own timer
  await sleep(700); deleteMs = 0;
  await nav('a');
  for (let i = 0; i < 6; i++) { await sleep(400); const r = await read('a'); assert.ok(!r.err, `closed while in use: ${r.text}`); }
});

test('F8: tab null means "main"; anything else that is not a string is refused', async () => {
  await call('browser_navigate', { url: 'https://m.example.com/', tab: null });
  assert.ok(!g.lanes.has('null')); assert.match((await call('browser_snapshot', { tab: null })).text, /\[tab: main\]/);
  for (const bad of [['a'], 5, true, {}]) assert.match((await call('browser_snapshot', { tab: bad })).text, /tab name may hold/);
});

test('S1: memory short at three checks in a row: at the fourth a tab in use goes too, idle neighbours or not', async () => {
  await nav('hog'); await nav('idle');
  g.setMemoryReader(tight); g.lanes.get('idle').lastUsed = Date.now() - 30_000;
  for (let i = 0; i < 3; i++) await g.memoryTick();
  assert.equal(g.lanes.get('idle').session, null); assert.ok(g.lanes.get('hog').session, 'not before the fourth check');
  await g.memoryTick();
  assert.match((await read('hog')).text, /closed to free memory/);
  // memory fine once: the count starts over
  g.setMemoryReader(plenty); await g.memoryTick(); await nav('new'); g.setMemoryReader(tight);
  for (let i = 0; i < 3; i++) await g.memoryTick();
  assert.ok(g.lanes.get('new').session);
});

test('S3: memory critical: a tab in use goes at the first check', async () => {
  await nav('hog'); g.setMemoryReader(() => ({ usedMb: 1500, freeMb: 400 })); await g.memoryTick();
  assert.equal(g.lanes.get('hog').session, null);
});

test('R2: something else fills the Pi: a tab in use is never closed, an idle one still is', async () => {
  await nav('mine'); const idle = ['i1', 'i2', 'i3'];
  for (const t of idle) { await nav(t); g.lanes.get(t).lastUsed = Date.now() - 30_000; }
  for (const freeMb of [700, 400]) { g.setMemoryReader(() => ({ usedMb: 450, freeMb })); for (let i = 0; i < 6; i++) await g.memoryTick(); }
  assert.ok(g.lanes.get('mine').session); for (const t of idle) assert.equal(g.lanes.get(t).session, null);
});

test('closing a tab closes its page before the session, so a stuck page cannot stay behind', async () => {
  await nav('a'); g.setMemoryReader(tight); g.lanes.get('a').lastUsed = 0; seen = [];
  await g.memoryTick();
  assert.deepEqual(seen.map((s) => s.name), ['browser_tabs', 'DELETE']);
});

test('cgroup v1 is read when v2 is not there', () => {
  const files = { '/c/memory/memory.usage_in_bytes': '2097152000', '/c/memory/memory.stat': 'inactive_file 1048576000' };
  assert.equal(g.parseMemory(...g.readCgroup((f) => files[f] || '', '/c'), '').usedMb, 1000);
});

test('F9: a browser server that stopped answering is noticed although calls keep coming', async (t) => {
  await nav('a'); const long = call('browser_wait_for', { time: 1, tab: 'a' }); await sleep(50);
  hung = true;
  assert.equal(await g.healthTick(), 0, 'it answered a moment ago');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 61_000 });
  assert.equal(await g.healthTick(), 1);
  t.mock.timers.reset(); hung = false; await long;
  assert.equal(await g.healthTick(), 0);
});
