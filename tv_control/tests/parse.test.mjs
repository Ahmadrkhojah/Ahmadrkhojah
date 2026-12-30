// Parsers: gfxinfo from real frame-test numbers, TV state, uiautomator, trace_processor CSV, redaction, PNG, CDP summary.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { STATE_CMD, parseGfxinfo, gfxLine, parseState, parseUiDump, parseTpCsv, frameTimelineSummary, redact, focusPackage } from '../rootfs/tvc/parse.mjs';
import { decodePng, encodePng, downscale, meanLuma } from '../rootfs/tvc/png.mjs';
import { summarizeTrace } from '../rootfs/tvc/cdp.mjs';
import { perfettoConfig } from '../rootfs/tvc/perfetto.mjs';
import { FIX } from './fakeadb.mjs';

test('gfxinfo: the real numbers of two frame tests', () => {
  const a = parseGfxinfo(FIX('gfxinfo-tabs.txt'));
  assert.deepEqual(
    [a.total_frames, a.janky_frames, a.janky_pct, a.p50_ms, a.p90_ms, a.p95_ms, a.p99_ms, a.slow_ui_thread, a.slow_bitmap_uploads, a.slow_issue_draw],
    [669, 23, 3.44, 25, 34, 44, 57, 6, 0, 23]);
  assert.equal(a.janky_legacy, 41);
  assert.equal(gfxLine(a), '669 frames, 23 janky (3.44%), p50 25 / p90 34 / p99 57 ms, slow UI 6, slow bitmap 0, slow issue draw 23');
  const b = parseGfxinfo(FIX('gfxinfo-panel.txt'));
  assert.deepEqual([b.total_frames, b.janky_frames, b.janky_pct, b.p90_ms, b.p99_ms, b.slow_issue_draw, b.gpu_p99_ms], [58, 26, 44.83, 113, 133, 26, 4950]);
  const c = parseGfxinfo(FIX('gfxinfo-noproc.txt'));
  assert.equal(c.ok, false); assert.match(c.error, /named process/);
  assert.equal(parseGfxinfo('garbage').ok, false);
});

test('state: wakefulness, focus, media sessions, home activity', () => {
  const s = parseState(FIX('state-asleep-paused.txt'));
  assert.equal(s.reachable, true); assert.equal(s.screen, 'Asleep'); assert.equal(s.focus, 'com.example.home', 'falls back to mFocusedApp');
  assert.deepEqual(s.media, [{ pkg: 'com.stremio.one', state: 2 }, { pkg: 'com.google.android.youtube.tv', state: 2 }, { pkg: 'com.netflix.ninja', state: 7 }]);
  assert.equal(s.home, 'com.example.home');
  const p = parseState(FIX('state-awake-playing.txt'));
  assert.equal(p.focus, 'com.stremio.one'); assert.deepEqual(p.media, [{ pkg: 'com.stremio.one', state: 3 }]);
  assert.equal(parseState(FIX('state-dreaming.txt')).focus, 'com.neilturner.aerialviews');
  assert.equal(parseState('@@POWER\n').reachable, false, 'cut-off output is not trusted');
  assert.equal(parseState(FIX('state-awake-panel.txt')).focus, 'io.example.panel', 'F4: null window, focused app used');
  assert.equal(parseState(FIX('state-awake-unknown.txt')).focus, null);
  assert.equal(focusPackage('mCurrentFocus=null'), null);
});

test('0.1.9: time of the last key press, both spellings, newest group; not the no-change-lights or attention ones', () => {
  const st = (l) => parseState(`@@POWER\n  mWakefulness=Awake\n${l}\n@@END`).activity;
  assert.equal(st('  mLastUserActivityTime=66618709 (11367082 ms ago)\n  mLastUserActivityTimeNoChangeLights=99999999 (1 ms ago)\n mLastUserActivityTime(excludingAttention)=99999999'), 66618709);
  assert.equal(st('    lastUserActivityTime=5 (3 ms ago)\n    lastUserActivityTime=9 (1 ms ago)'), 9);
  assert.equal(st(''), null);
  assert.match(STATE_CMD, /astUserActivityTime=/);
});

test('uiautomator: text, descriptions, focus, entities decoded', () => {
  const l = parseUiDump(FIX('ui.xml'));
  assert.deepEqual(l, ['[focused] "Explore" id=tab [96,40][260,90]', '"My & Room" id=tab [280,40][460,90]', 'desc="Settings" [1800,40][1860,90]']);
});

test('trace_processor CSV (format checked against the real v59.1 binary) and per-app jank', () => {
  const csv = '"process","dur","jank","present"\n"com.example.home",16000000,"None","On-time Present"\n"com.example.home",48000000,"App Deadline Missed","Late Present"\n'
    + '"com.example.home",20000000,"Buffer Stuffing","Late Present"\n"system_server",8000000,"None","On-time Present"\n"[NULL]",1,"None","x"\n';
  const rows = parseTpCsv(csv);
  assert.equal(rows.length, 5); assert.equal(rows[1].jank, 'App Deadline Missed');
  const sum = frameTimelineSummary(rows, ['com.example.home']);
  assert.equal(sum.length, 1);
  assert.deepEqual(sum[0], { process: 'com.example.home', frames: 3, janky: 1, janky_pct: 33.3, p50_ms: 20, p90_ms: 48, p99_ms: 48, jank_types: { 'App Deadline Missed': 1, 'Buffer Stuffing': 1 } });
  assert.equal(frameTimelineSummary(rows).length, 3);
  assert.deepEqual(parseTpCsv('"process","dur","jank","present"\n'), []);
});

test('perfetto config: duration, apps, frame timeline', () => {
  const c = perfettoConfig({ ms: 8000, apps: ['com.example.home'] });
  assert.match(c, /duration_ms: 8000/); assert.match(c, /atrace_apps: "com\.example\.home"/); assert.match(c, /frametimeline/);
  assert.match(perfettoConfig({ ms: 2000 }), /atrace_apps: "\*"/);
});

test('redaction hides webhook ids, tokens, passwords and long ids; keeps ordinary text', () => {
  const r = redact('POST /api/webhook/Ab3dEf9 token=abc123 "password": "hunter2" Bearer eyJabc.def id 0123456789abcdef0123456789abcdef01 ok com.example.home');
  assert.ok(!/Ab3dEf9|abc123|hunter2|eyJabc|0123456789abcdef0123/.test(r), r);
  assert.match(r, /com\.example\.home/); assert.match(r, /ok/);
});

test('PNG: encode -> decode round trip, area downscale, brightness', () => {
  const W = 300; const H = 200; const rgb = Buffer.alloc(W * H * 3);
  for (let i = 0; i < W * H; i++) { rgb[i * 3] = i % 256; rgb[i * 3 + 1] = (i * 7) % 256; rgb[i * 3 + 2] = 200; }
  const back = decodePng(encodePng({ width: W, height: H, rgb }));
  assert.equal(back.width, W); assert.ok(back.rgb.equals(rgb));
  const s = downscale({ width: 1920, height: 1080, rgb: Buffer.alloc(1920 * 1080 * 3, 100) }, 1280);
  assert.equal(s.width, 1280); assert.equal(s.height, 720); assert.equal(s.rgb[0], 100);
  assert.equal(meanLuma(s), 100);
  assert.throws(() => decodePng(Buffer.from('not a png at all, really not at all')), /not a PNG \(35 bytes, starts with 6e6f74206120706e6720617420616c6c\)/);
});

test('PNG: a TV\'s own lines before and after the picture are skipped (Haier, 25 Dec 2026)', () => {
  const W = 40; const H = 30; const rgb = Buffer.alloc(W * H * 3, 77);
  const png = encodePng({ width: W, height: H, rgb });
  const said = Buffer.from('Init wrapper sys mutex successful. Pid:31346\nopen mma dev failed\n');
  for (const b of [Buffer.concat([said, png]), Buffer.concat([png, said]), Buffer.concat([said, png, said]), Buffer.concat([Buffer.alloc(4096, 32), png])]) {
    const back = decodePng(b);
    assert.equal(back.width, W); assert.equal(back.height, H); assert.ok(back.rgb.equals(rgb));
  }
  assert.throws(() => decodePng(Buffer.concat([Buffer.alloc(4097, 32), png])), /not a PNG \(/);   // no search through a whole answer
  assert.throws(() => decodePng(said), /not a PNG \(65 bytes/);
  assert.throws(() => decodePng(Buffer.concat([said, png.subarray(0, 20)])), /not a PNG \(85 bytes/);
  assert.throws(() => decodePng(Buffer.alloc(0)), /not a PNG \(0 bytes\)/);
  assert.throws(() => decodePng(undefined), /not a PNG \(0 bytes\)/);
});

test('WebView trace summary: frames, long tasks on the renderer main thread, time per kind', () => {
  const ev = JSON.parse(fs.readFileSync(new URL('./fixtures/webview-trace.json', import.meta.url), 'utf8'));
  const s = summarizeTrace(ev, [{ name: 'LayoutCount', value: 10 }, { name: 'ScriptDuration', value: 1.5 }], [{ name: 'LayoutCount', value: 14 }, { name: 'ScriptDuration', value: 1.62 }, { name: 'JSHeapUsedSize', value: 12_300_000 }]);
  assert.deepEqual(s.frames, { presented: 2, dropped: 1, partial: 1, no_update: 1, source: 'PipelineReporter' });
  assert.equal(s.long_tasks, 2, 'the 90 ms task is on the compositor, not the main thread');
  assert.deepEqual(s.top_long_tasks.map((t) => t.ms), [120, 75]);
  assert.equal(s.top_long_tasks[0].src, 'OnTimer');
  assert.equal(s.layout_ms, 30); assert.equal(s.style_ms, 4); assert.equal(s.paint_ms, 8); assert.equal(s.raster_ms, 5.5); assert.equal(s.script_ms, 60);
  assert.equal(s.metrics_delta.layout_count, 4); assert.equal(s.metrics_delta.script_ms, 120); assert.equal(s.metrics_delta.js_heap_mb, 12.3);
  assert.equal(s.window_ms, 490);
});

// Runs only where a real trace_processor_shell is given (TVC_TRACE_PROCESSOR=...); the cloud check used v59.1 linux-amd64.
test('trace_processor v59.1: the frame query runs against the real schema', { skip: !process.env.TVC_TRACE_PROCESSOR }, async () => {
  const { analyse } = await import('../rootfs/tvc/perfetto.mjs');
  const os = await import('node:os'); const path = await import('node:path');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-'));
  const t = path.join(d, 't.json');
  fs.writeFileSync(t, JSON.stringify({ traceEvents: [{ name: 'a', ph: 'X', ts: 1, dur: 5, pid: 1, tid: 1 }] }));
  assert.deepEqual(await analyse(t, [], path.join(d, 'q.sql')), []);
});
