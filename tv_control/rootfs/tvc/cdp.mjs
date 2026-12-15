// WebView tracing over the Chrome DevTools Protocol, spoken directly from Node (built-in WebSocket and
// fetch, no third-party package, no telemetry). The TV app's WebView must have debugging switched on
// (WebView.setWebContentsDebuggingEnabled(true)); then Android exposes the abstract socket
// webview_devtools_remote_<pid>, which adb forwards to 127.0.0.1 in this container.

export const TRACE_CATEGORIES = [
  'devtools.timeline', 'disabled-by-default-devtools.timeline', 'disabled-by-default-devtools.timeline.frame',
  'toplevel', 'blink', 'cc', 'gpu', 'viz', 'v8.execute', 'benchmark', 'latencyInfo',
].join(',');

/** Small CDP session over one WebSocket. */
export class Cdp {
  constructor(ws) {
    this.ws = ws; this.seq = 0; this.pending = new Map(); this.listeners = new Map();
    ws.addEventListener('message', (ev) => {
      let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')); } catch { return; }
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id); this.pending.delete(m.id);
        if (m.error) reject(new Error(`CDP ${m.error.code}: ${String(m.error.message).slice(0, 160)}`)); else resolve(m.result || {});
      } else if (m.method) for (const f of this.listeners.get(m.method) || []) f(m.params || {});
    });
    ws.addEventListener('close', () => { for (const { reject } of this.pending.values()) reject(new Error('DevTools connection closed')); this.pending.clear(); });
  }

  static open(url, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const t = setTimeout(() => { try { ws.close(); } catch { /* */ } reject(new Error('DevTools WebSocket did not open')); }, timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(t); resolve(new Cdp(ws)); });
      ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('DevTools WebSocket error')); });
    });
  }

  send(method, params = {}, timeoutMs = 10_000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out`)); }, timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, f) { if (!this.listeners.has(method)) this.listeners.set(method, []); this.listeners.get(method).push(f); }
  close() { try { this.ws.close(); } catch { /* */ } }
}

/** First debuggable page from /json/list on the forwarded port; its ws URL is pointed at 127.0.0.1:port. */
export async function pageTarget(port) {
  const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(4000) });
  const list = await r.json();
  const page = (Array.isArray(list) ? list : []).find((t) => t.type === 'page' && t.webSocketDebuggerUrl) || null;
  if (!page) return null;
  const u = new URL(page.webSocketDebuggerUrl);
  u.hostname = '127.0.0.1'; u.port = String(port);
  return { url: u.href, title: String(page.title || '').slice(0, 80), pageUrl: String(page.url || '').slice(0, 200) };
}

/**
 * Record a trace: Performance metrics before/after + Tracing (ReportEvents) for `ms`, calling `during()`
 * (the key sequence) while it records. Returns { events, before, after }.
 */
export async function recordTrace(cdp, { ms, during = async () => {} }) {
  const events = [];
  let complete;
  const done = new Promise((r) => { complete = r; });
  cdp.on('Tracing.dataCollected', (p) => { for (const e of p.value || []) { if (events.length < 2_000_000) events.push(e); } });
  cdp.on('Tracing.tracingComplete', () => complete());
  await cdp.send('Performance.enable', {}).catch(() => {});
  const before = await cdp.send('Performance.getMetrics', {}).catch(() => ({ metrics: [] }));
  await cdp.send('Tracing.start', { categories: TRACE_CATEGORIES, transferMode: 'ReportEvents', options: 'sampling-frequency=10000' });
  const t0 = Date.now();
  await during();
  const left = ms - (Date.now() - t0);
  if (left > 0) await new Promise((r) => setTimeout(r, left));
  await cdp.send('Tracing.end', {});
  await Promise.race([done, new Promise((r) => setTimeout(r, 8000))]);
  const after = await cdp.send('Performance.getMetrics', {}).catch(() => ({ metrics: [] }));
  return { events, before: before.metrics || [], after: after.metrics || [] };
}

const SUM_GROUPS = {
  layout_ms: ['Layout'],
  style_ms: ['UpdateLayoutTree', 'RecalculateStyles'],
  paint_ms: ['Paint', 'PaintImage'],
  raster_ms: ['RasterTask'],
  script_ms: ['FunctionCall', 'EvaluateScript', 'v8.compile', 'TimerFire', 'FireAnimationFrame'],
  gc_ms: ['MinorGC', 'MajorGC', 'V8.GC_SCAVENGER', 'V8.GC_MARK_COMPACTOR'],
};
const LONG_TASK_US = 50_000;

function metricMap(list) { return Object.fromEntries((list || []).map((m) => [m.name, m.value])); }

/**
 * Turn trace events into a short summary: frames (presented / dropped), long tasks on the renderer
 * main thread (top 5), and time in layout, style, paint, raster, script and GC. Times are approximate
 * (nested events of one group are not separated).
 */
export function summarizeTrace(events, before = [], after = []) {
  const threads = new Map();
  for (const e of events) if (e.ph === 'M' && e.name === 'thread_name') threads.set(`${e.pid}:${e.tid}`, e.args?.name);
  const mainKeys = new Set([...threads].filter(([, n]) => n === 'CrRendererMain').map(([k]) => k));
  const isMain = (e) => (mainKeys.size ? mainKeys.has(`${e.pid}:${e.tid}`) : true);

  let tsMin = Infinity; let tsMax = -Infinity;
  const sums = Object.fromEntries(Object.keys(SUM_GROUPS).map((k) => [k, 0]));
  const longTasks = [];
  const frames = { presented: 0, dropped: 0, partial: 0, no_update: 0, source: 'none' };
  let draw = 0; let droppedEv = 0;
  for (const e of events) {
    if (typeof e.ts === 'number' && e.ph !== 'M') { tsMin = Math.min(tsMin, e.ts); tsMax = Math.max(tsMax, e.ts + (e.dur || 0)); }
    if (e.name === 'PipelineReporter' && (e.ph === 'b' || e.ph === 'X')) {
      const st = e.args?.chrome_frame_reporter?.state;
      if (st === 'STATE_PRESENTED_ALL') frames.presented++;
      else if (st === 'STATE_PRESENTED_PARTIAL') { frames.presented++; frames.partial++; }
      else if (st === 'STATE_DROPPED') frames.dropped++;
      else if (st === 'STATE_NO_UPDATE_DESIRED') frames.no_update++;
      frames.source = 'PipelineReporter';
      continue;
    }
    if (e.name === 'DrawFrame') draw++;
    if (e.name === 'DroppedFrame') droppedEv++;
    if (e.ph !== 'X' || typeof e.dur !== 'number') continue;
    for (const [k, names] of Object.entries(SUM_GROUPS)) if (names.includes(e.name)) sums[k] += e.dur;
    if ((e.name === 'RunTask' || e.name === 'ThreadControllerImpl::RunTask') && isMain(e) && e.dur >= LONG_TASK_US) {
      longTasks.push({ start_ms: e.ts, ms: Math.round(e.dur / 100) / 10, src: String(e.args?.src_func || e.args?.src_file || '').slice(0, 80) });
    }
  }
  if (frames.source === 'none' && (draw || droppedEv)) Object.assign(frames, { presented: draw, dropped: droppedEv, source: 'DrawFrame/DroppedFrame' });
  for (const k of Object.keys(sums)) sums[k] = Math.round(sums[k] / 100) / 10;
  longTasks.sort((a, b) => b.ms - a.ms);
  const top = longTasks.slice(0, 5).map((t) => ({ ...t, start_ms: Math.round((t.start_ms - tsMin) / 1000) }));
  const b = metricMap(before); const a = metricMap(after);
  const d = (k, scale = 1) => (a[k] !== undefined && b[k] !== undefined ? Math.round((a[k] - b[k]) * scale * 10) / 10 : null);
  return {
    window_ms: Number.isFinite(tsMin) ? Math.round((tsMax - tsMin) / 1000) : 0,
    events: events.length,
    frames,
    long_tasks: longTasks.length,
    long_tasks_total_ms: Math.round(longTasks.reduce((s, t) => s + t.ms, 0)),
    top_long_tasks: top,
    ...sums,
    metrics_delta: {
      layout_count: d('LayoutCount'), style_count: d('RecalcStyleCount'),
      layout_ms: d('LayoutDuration', 1000), style_ms: d('RecalcStyleDuration', 1000),
      script_ms: d('ScriptDuration', 1000), task_ms: d('TaskDuration', 1000),
      js_heap_mb: a.JSHeapUsedSize !== undefined ? Math.round(a.JSHeapUsedSize / 1e5) / 10 : null,
    },
  };
}
