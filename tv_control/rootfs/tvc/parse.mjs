// Parsers for what Android prints (dumpsys power/window/media_session/gfxinfo, uiautomator XML,
// trace_processor CSV). Pure functions, tested against real samples in tests/fixtures.

/** The one shell line that reads a TV's state. Fixed text: no user input in it. */
export const STATE_CMD = [
  'echo @@POWER', "dumpsys power | grep -E 'mWakefulness=|Display Power: state=|[lL]astUserActivityTime='",
  'echo @@WINDOW', "dumpsys window | grep -E 'mCurrentFocus=|mFocusedApp='",
  'echo @@MEDIA', "dumpsys media_session | grep -E '^ +package=|state=PlaybackState'",
  'echo @@HOME', 'cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.HOME | tail -n 1',
  'echo @@END',
].join('; ');

function sections(text) {
  const out = {};
  let cur = null;
  for (const line of String(text || '').replace(/\r/g, '').split('\n')) {
    const m = /^@@([A-Z]+)$/.exec(line.trim());
    if (m) { cur = m[1]; out[cur] = []; continue; }
    if (cur) out[cur].push(line);
  }
  return out;
}

/** Package from "Window{1a2b u0 com.x.y/com.x.y.Main}" or "ActivityRecord{… u0 com.x.y/.Main t12}". */
export function focusPackage(line) {
  if (!line || /=null\b/.test(line)) return null;
  const m = /\bu\d+ ([A-Za-z][\w.]*)(?:\/|\}| )/.exec(line);
  return m ? m[1] : null;
}

/** Parse STATE_CMD output into { screen, focus, media: [{pkg, state}], home, activity }. */
export function parseState(text) {
  const s = sections(text);
  const power = (s.POWER || []).join('\n');
  const w = /mWakefulness=(\w+)/.exec(power);
  // 0.1.9: when a key last reached this TV, in ms on the TV's own clock (null = not printed). Android 11 prints
  // mLastUserActivityTime, newer ones may print lastUserActivityTime per display group: the newest counts. The
  // ...NoChangeLights and (excludingAttention) lines are left out: they also move without a key (TCL, 24 Dec 2026).
  const acts = [...power.matchAll(/^\s*(?:mL|l)astUserActivityTime=(\d+)/gm)].map((m) => Number(m[1]));
  const win = s.WINDOW || [];
  const cur = win.find((l) => l.includes('mCurrentFocus='));
  const app = win.find((l) => l.includes('mFocusedApp='));
  let focus = focusPackage(cur && cur.slice(cur.indexOf('mCurrentFocus=')));
  // Review F4: always fall back to mFocusedApp (a dialog or a null focus window still has a focused app).
  if (!focus && app) focus = focusPackage(app.slice(app.indexOf('mFocusedApp=')));
  const media = [];
  let pkg = null;
  for (const l of s.MEDIA || []) {
    const p = /^\s+package=([A-Za-z][\w.]*)/.exec(l);
    if (p) { pkg = p[1]; continue; }
    const st = /state=PlaybackState \{state=(?:[A-Z_]+\()?(\d+)/.exec(l);
    if (st) { media.push({ pkg, state: Number(st[1]) }); pkg = null; }
  }
  const homeLine = (s.HOME || []).map((l) => l.trim()).filter(Boolean).pop() || '';
  const hm = /^([A-Za-z][\w.]*)\/[\w.$]+$/.exec(homeLine);
  return {
    reachable: !!s.END,
    screen: w ? w[1] : 'unknown',
    focus,
    currentFocus: focusPackage(cur && cur.slice(cur.indexOf('mCurrentFocus='))),
    focusedApp: app ? focusPackage(app.slice(app.indexOf('mFocusedApp='))) : null,
    media,
    home: hm ? hm[1] : null,
    activity: acts.length ? Math.max(...acts) : null,
  };
}

const STATE_NAMES = { 0: 'none', 1: 'stopped', 2: 'paused', 3: 'playing', 4: 'fast-forwarding', 5: 'rewinding', 6: 'buffering', 7: 'error', 8: 'connecting', 9: 'skipping', 10: 'skipping', 11: 'skipping' };
export const mediaName = (n) => STATE_NAMES[n] || `state ${n}`;

// ------------------------------------------------------------------ gfxinfo
const GFX_FIELDS = [
  ['total_frames', /Total frames rendered: (\d+)/],
  ['janky_frames', /Janky frames: (\d+) \(([\d.]+)%\)/],
  ['janky_legacy', /Janky frames \(legacy\): (\d+)/],
  ['p50_ms', /^\s*50th percentile: (\d+)ms/m],
  ['p90_ms', /^\s*90th percentile: (\d+)ms/m],
  ['p95_ms', /^\s*95th percentile: (\d+)ms/m],
  ['p99_ms', /^\s*99th percentile: (\d+)ms/m],
  ['missed_vsync', /Number Missed Vsync: (\d+)/],
  ['high_input_latency', /Number High input latency: (\d+)/],
  ['slow_ui_thread', /Number Slow UI thread: (\d+)/],
  ['slow_bitmap_uploads', /Number Slow bitmap uploads: (\d+)/],
  ['slow_issue_draw', /Number Slow issue draw commands: (\d+)/],
  ['frame_deadline_missed', /Number Frame deadline missed: (\d+)/],
  ['gpu_p50_ms', /50th gpu percentile: (\d+)ms/],
  ['gpu_p90_ms', /90th gpu percentile: (\d+)ms/],
  ['gpu_p99_ms', /99th gpu percentile: (\d+)ms/],
];

/**
 * Parse `dumpsys gfxinfo <process>` (the first "Janky frames" block, which covers the whole process).
 * Returns { ok, error?, ...numbers }. "No process found" -> ok false with a hint.
 */
export function parseGfxinfo(text) {
  const t = String(text || '').replace(/\r/g, '');
  if (/No process found for:/i.test(t)) {
    return { ok: false, error: 'No process found. Some apps draw in a named process (package:name); give that as process.' };
  }
  const r = { ok: true };
  for (const [k, rx] of GFX_FIELDS) {
    const m = rx.exec(t);
    if (!m) continue;
    r[k] = Number(m[1]);
    if (k === 'janky_frames') r.janky_pct = Number(m[2]);
  }
  if (r.total_frames === undefined) return { ok: false, error: 'no frame statistics in the output' };
  return r;
}

/** One line a person can read: "669 frames, 23 janky (3.44%), p50 25 / p90 34 / p99 57 ms, slow draw 23". */
export function gfxLine(g) {
  if (!g || !g.ok) return g?.error || 'no data';
  return `${g.total_frames} frames, ${g.janky_frames ?? '?'} janky (${g.janky_pct ?? '?'}%), p50 ${g.p50_ms ?? '?'} / p90 ${g.p90_ms ?? '?'} / p99 ${g.p99_ms ?? '?'} ms, `
    + `slow UI ${g.slow_ui_thread ?? '?'}, slow bitmap ${g.slow_bitmap_uploads ?? '?'}, slow issue draw ${g.slow_issue_draw ?? '?'}`;
}

// ------------------------------------------------------------------ uiautomator
function attr(tag, name) {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m ? m[1].replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') : '';
}

/** Readable lines from a uiautomator XML dump: text, description, focus mark and bounds. */
export function parseUiDump(xml, max = 300) {
  const out = [];
  for (const m of String(xml || '').matchAll(/<node\b[^>]*>/g)) {
    const tag = m[0];
    const text = attr(tag, 'text').trim();
    const desc = attr(tag, 'content-desc').trim();
    const focused = attr(tag, 'focused') === 'true';
    if (!text && !desc && !focused) continue;
    const id = attr(tag, 'resource-id').split('/').pop();
    const parts = [text ? JSON.stringify(text.slice(0, 120)) : '', desc ? `desc=${JSON.stringify(desc.slice(0, 120))}` : '',
      id ? `id=${id}` : '', attr(tag, 'bounds')].filter(Boolean);
    out.push(`${focused ? '[focused] ' : ''}${parts.join(' ')}`);
    if (out.length >= max) { out.push(`… cut at ${max} elements`); break; }
  }
  return out;
}

// ------------------------------------------------------------------ trace_processor output
/** Parse trace_processor_shell -q CSV output (header row, quoted fields) into objects. */
export function parseTpCsv(text) {
  const rows = [];
  const lines = String(text || '').replace(/\r/g, '').split('\n').filter((l) => l.trim());
  // trace_processor may print a status line before the header; the header is the first line of quoted names.
  const hi = lines.findIndex((l) => /^"[^"]+"(,"[^"]+")*$/.test(l.trim()));
  if (hi < 0) return rows;
  const split = (l) => {
    const out = []; let cur = ''; let q = false;
    for (let i = 0; i < l.length; i++) {
      const c = l[i];
      if (q) { if (c === '"' && l[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
      else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c;
    }
    out.push(cur); return out;
  };
  const head = split(lines[hi].trim());
  for (const l of lines.slice(hi + 1)) {
    const v = split(l.trim());
    if (v.length !== head.length) continue;
    rows.push(Object.fromEntries(head.map((h, i) => [h, v[i]])));
  }
  return rows;
}

export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

/** Rows {process, dur (ns), jank, present} -> per-app jank summary. Buffer Stuffing is listed but not counted as jank. */
export function frameTimelineSummary(rows, apps = []) {
  const by = new Map();
  for (const r of rows) {
    const p = r.process || '(unknown)';
    if (apps.length && !apps.some((a) => p === a || p.startsWith(`${a}:`))) continue;
    if (!by.has(p)) by.set(p, { durs: [], janky: 0, types: {} });
    const e = by.get(p);
    const d = Number(r.dur);
    if (Number.isFinite(d) && d >= 0) e.durs.push(d / 1e6);
    const j = r.jank || 'None';
    if (j !== 'None') e.types[j] = (e.types[j] || 0) + 1;
    if (j !== 'None' && j !== 'Buffer Stuffing') e.janky++;
  }
  return [...by.entries()].map(([process, e]) => {
    const s = e.durs.sort((a, b) => a - b);
    const r1 = (x) => (x === null ? null : Math.round(x * 10) / 10);
    return { process, frames: s.length, janky: e.janky, janky_pct: s.length ? Math.round((e.janky / s.length) * 1000) / 10 : 0,
      p50_ms: r1(percentile(s, 50)), p90_ms: r1(percentile(s, 90)), p99_ms: r1(percentile(s, 99)), jank_types: e.types };
  }).sort((a, b) => b.frames - a.frames);
}

// ------------------------------------------------------------------ redaction
/**
 * Hide values that look secret before TV output leaves the app (logs and app files can hold webhook ids,
 * tokens or passwords). Best effort, on top of "don't pull secrets": webhook paths, key=value pairs with
 * secret-looking names, Bearer tokens, and long mixed letter+digit strings.
 */
export function redact(s) {
  return String(s)
    .replace(/(\/api\/webhook\/)[A-Za-z0-9_-]+/g, '$1<hidden>')
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/g, '$1 <hidden>')
    .replace(/(["']?\b(?:[A-Za-z_]*(?:token|password|passwd|secret|api_?key|webhook_?id|auth)[A-Za-z_]*)["']?\s*[:=]\s*["']?)([^\s"',;&}]+)/gi, '$1<hidden>')
    .replace(/(?<![A-Za-z0-9_.\/-])(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_.-])/g, '<long id hidden>');
}
