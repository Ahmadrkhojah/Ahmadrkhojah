// CDP client against a tiny fake DevTools server (HTTP /json/list + a minimal WebSocket), so the
// tracing sequence (Performance + Tracing, events, tracingComplete) is checked without a TV.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Cdp, pageTarget, recordTrace, summarizeTrace } from '../rootfs/tvc/cdp.mjs';

const EVENTS = JSON.parse(fs.readFileSync(new URL('./fixtures/webview-trace.json', import.meta.url), 'utf8'));

function frame(str) {
  const p = Buffer.from(str);
  const h = p.length < 126 ? Buffer.from([0x81, p.length]) : p.length < 65536 ? Buffer.from([0x81, 126, p.length >> 8, p.length & 255]) : null;
  return Buffer.concat([h, p]);
}
function unmask(buf) { // client frames are masked; small frames only
  const len = buf[1] & 127; const off = len === 126 ? 4 : 2; const n = len === 126 ? buf.readUInt16BE(2) : len;
  const mask = buf.subarray(off, off + 4);
  return Buffer.from(buf.subarray(off + 4, off + 4 + n).map((b, i) => b ^ mask[i % 4])).toString();
}

function fakeDevtools(seen) {
  const srv = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      res.end(JSON.stringify([{ type: 'page', title: 'Panel', url: 'file:///android_asset/index.html', webSocketDebuggerUrl: 'ws://localhost/devtools/page/ABC' }]));
    } else { res.writeHead(404); res.end(); }
  });
  srv.on('upgrade', (req, sock) => {
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    seen.path = req.url;
    sock.on('data', (d) => {
      if ((d[0] & 0x0f) === 8) { sock.end(); return; }
      const m = JSON.parse(unmask(d)); seen.methods.push(m.method);
      const reply = (result) => sock.write(frame(JSON.stringify({ id: m.id, result })));
      if (m.method === 'Performance.getMetrics') reply({ metrics: [{ name: 'LayoutCount', value: seen.methods.length }] });
      else if (m.method === 'Tracing.end') {
        reply({});
        for (let i = 0; i < EVENTS.length; i += 5) sock.write(frame(JSON.stringify({ method: 'Tracing.dataCollected', params: { value: EVENTS.slice(i, i + 5) } })));
        sock.write(frame(JSON.stringify({ method: 'Tracing.tracingComplete', params: {} })));
      } else reply({});
    });
  });
  return srv;
}

test('pageTarget + recordTrace: Performance and Tracing in order, events collected, keys run during the trace', async () => {
  const seen = { methods: [] };
  const srv = fakeDevtools(seen);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const target = await pageTarget(port);
  assert.equal(target.url, `ws://127.0.0.1:${port}/devtools/page/ABC`, 'ws host pointed at the forwarded port');
  const cdp = await Cdp.open(target.url);
  let during = false;
  const { events, before, after } = await recordTrace(cdp, { ms: 300, during: async () => { during = seen.methods.includes('Tracing.start') && !seen.methods.includes('Tracing.end'); } });
  cdp.close(); srv.close();
  assert.ok(during, 'keys are sent while tracing');
  assert.deepEqual(seen.methods, ['Performance.enable', 'Performance.getMetrics', 'Tracing.start', 'Tracing.end', 'Performance.getMetrics']);
  assert.equal(events.length, EVENTS.length);
  assert.equal(summarizeTrace(events, before, after).frames.dropped, 1);
});
