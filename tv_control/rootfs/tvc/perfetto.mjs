// Perfetto on the TV (Android 11+ ships /system/bin/perfetto) and analysis here with trace_processor_shell
// v59.1, downloaded at image build time and checked by sha256 (Dockerfile). If that binary is missing or
// won't run, the tool still saves the trace and says "analysis unavailable".
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { parseTpCsv, frameTimelineSummary } from './parse.mjs';

export const TP_BIN = process.env.TVC_TRACE_PROCESSOR || '/opt/perfetto/trace_processor_shell';

/** Perfetto text config: frame timeline (Android 12+), gfx/view/input atrace, sched and process names. */
export function perfettoConfig({ ms, apps = [] }) {
  const atraceApps = apps.length ? apps.map((a) => `    atrace_apps: "${a}"`).join('\n') : '    atrace_apps: "*"';
  return `buffers: { size_kb: 32768 fill_policy: RING_BUFFER }
buffers: { size_kb: 4096 fill_policy: RING_BUFFER }
data_sources: { config { name: "android.surfaceflinger.frametimeline" target_buffer: 0 } }
data_sources: { config { name: "linux.process_stats" target_buffer: 1 process_stats_config { scan_all_processes_on_start: true } } }
data_sources: {
  config {
    name: "linux.ftrace"
    target_buffer: 0
    ftrace_config {
      ftrace_events: "sched/sched_switch"
      ftrace_events: "sched/sched_wakeup"
      ftrace_events: "power/cpu_frequency"
      atrace_categories: "gfx"
      atrace_categories: "view"
      atrace_categories: "input"
      atrace_categories: "wm"
      atrace_categories: "am"
      atrace_categories: "webview"
${atraceApps}
    }
  }
}
duration_ms: ${Math.round(ms)}
`;
}

export const FRAME_SQL = `SELECT p.name AS process, a.dur AS dur, a.jank_type AS jank, a.present_type AS present
FROM actual_frame_timeline_slice a LEFT JOIN process p USING(upid) LIMIT 50000;`;

let tpOk = null;
/** Does trace_processor_shell exist and start? (cached) */
export function traceProcessorAvailable() {
  if (tpOk !== null) return Promise.resolve(tpOk);
  return new Promise((resolve) => {
    if (!fs.existsSync(TP_BIN)) { tpOk = false; return resolve(false); }
    execFile(TP_BIN, ['--version'], { timeout: 15_000 }, (err) => { tpOk = !err; resolve(tpOk); });
  });
}

/** Run the frame query on a saved trace; returns the per-app summary, or throws. */
export function analyse(tracePath, apps = [], sqlPath) {
  return new Promise((resolve, reject) => {
    fs.writeFileSync(sqlPath, FRAME_SQL, { mode: 0o600 });
    execFile(TP_BIN, ['-q', sqlPath, tracePath], { timeout: 90_000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      fs.rm(sqlPath, { force: true }, () => {});
      if (err) return reject(new Error(`trace_processor failed: ${String(err.message).slice(0, 160)}`));
      resolve(frameTimelineSummary(parseTpCsv(stdout), apps));
    });
  });
}
