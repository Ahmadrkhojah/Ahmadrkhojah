// TV Control tools: what Claude can ask for, by name, with checked arguments. There is no raw shell:
// every TV command below is a fixed template; variable parts are validated in policy.mjs and quoted.
//
// Reads (list_tvs, screenshot, ui_dump, dumpsys, logcat, settings_get, files list/pull, job_result) are
// always allowed. Actions (keys, text, launch, force_stop, installs, package changes, settings_put,
// files push, scripted key sequences) are refused while the TV is in use unless force: true, and
// some are never allowed at all (policy.mjs). Long work (frame_test, traces, install_apk) runs as a
// job: the call waits while it can, then hands back a job id for job_result.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  KEYS, KEY_NAMES, NAV_KEYS, keyName, checkKey, inUse, isPlaying, neverTouch, confirmProblem, settingProblem, tvPathProblem,
  apkUrlProblem, textProblem, familyPushProblem, shq, asleepInputProblem, panelProblem, okProblem, SEQ_KEYS, OK_KEYS, LOG_TAG, LOG_BUFFERS, PACKAGE, PROCESS, ACTIVITY, SHA256, SHARE_NAME, SETTINGS, DEFAULT_IDLE_APPS,
} from './policy.mjs';
import { STATE_CMD, parseState, mediaName, parseGfxinfo, gfxLine, parseUiDump, redact } from './parse.mjs';
import { decodePng, downscale, encodePng, meanLuma } from './png.mjs';
import { Cdp, pageTarget, recordTrace, summarizeTrace } from './cdp.mjs';
import { perfettoConfig, traceProcessorAvailable, analyse } from './perfetto.mjs';

const ok = (text) => ({ content: [{ type: 'text', text }], isError: false });
const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });
const json = (o) => JSON.stringify(o, null, 1);
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

// ------------------------------------------------------------------ tool list (simple JSON schemas:
// Home Assistant converts each schema and one it can't read drops every tool, so no anyOf/oneOf/$ref).
const TV = { type: 'string', description: 'TV id (see list_tvs)' };
const FORCE = { type: 'boolean', description: 'Act even though the TV is in use. Only when the owner said so.' };
const OTHERS_OFF = 'Only with SLEEP, after a guarded wake. true = you have just read (in the last minute, in Home Assistant) that BOTH the TV set this box is plugged into (the LG) and the audio receiver are off; not unavailable, unknown or on another source. '
  + 'Then hdmi_cec_enabled goes back on and the box gets one more SLEEP if that wakes it. With the TV set on, this could take over its picture and switch it off while somebody uses another source. Works on a box that already sleeps too (no key then, only the switch back).';
const KEYLIST = { type: 'array', items: { type: 'string', enum: SEQ_KEYS }, description: 'Moves and BACK sent during the test, in order (max 60). Never OK: a sequence cannot know what a press lands on.' };
const INTERVAL = { type: 'integer', minimum: 150, maximum: 3000, description: 'Time between keys in ms (default 1200)' };
export const TOOL_DEFS = [
  { name: 'list_tvs', description: 'List the TVs: online, screen (Awake/Asleep/Dreaming), app in front, media state, in use or not, rules.',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'screenshot', description: 'Screenshot of a TV. Returns size, brightness/blank check and the saved path; the picture itself is the Home Assistant camera camera.tv_control_shot_<tv> (read it with the camera image tool). inline: true adds a small PNG (max 320 px, 60 KB). Always allowed.',
    inputSchema: { type: 'object', properties: { tv: TV, max_width: { type: 'integer', minimum: 320, maximum: 1280, description: 'Width of the saved picture (default 1280)' },
      inline: { type: 'boolean', description: 'Also return a small PNG (320 px wide at most) in the result' } }, required: ['tv'] } },
  { name: 'ui_dump', description: 'Text of what is on screen (uiautomator): labels, descriptions, which element has focus, bounds. Cheaper than a screenshot.',
    inputSchema: { type: 'object', properties: { tv: TV }, required: ['tv'] } },
  { name: 'key', description: `Press a remote key. Keys: ${KEY_NAMES.join(', ')}. Refused while the TV is in use unless force. Some TVs refuse HOME or SLEEP, or need wake: true for WAKEUP.`,
    inputSchema: { type: 'object', properties: { tv: TV, key: { type: 'string', enum: KEY_NAMES }, long: { type: 'boolean', description: 'Long press' },
      repeat: { type: 'integer', minimum: 1, maximum: 20, description: 'Press N times (default 1)' }, wake: { type: 'boolean', description: 'Needed for WAKEUP on a guarded TV' },
      others_off: { type: 'boolean', description: OTHERS_OFF }, force: FORCE }, required: ['tv', 'key'] } },
  { name: 'text', description: 'Type text into the focused field (printable ASCII, max 200).',
    inputSchema: { type: 'object', properties: { tv: TV, text: { type: 'string' }, force: FORCE }, required: ['tv', 'text'] } },
  { name: 'launch', description: 'Open an app by package (its TV launcher activity), or a given activity.',
    inputSchema: { type: 'object', properties: { tv: TV, package: { type: 'string' }, activity: { type: 'string', description: 'Optional, e.g. .MainActivity' }, force: FORCE }, required: ['tv', 'package'] } },
  { name: 'force_stop', description: 'Force-stop an app (never the launcher in use or protected system packages).',
    inputSchema: { type: 'object', properties: { tv: TV, package: { type: 'string' }, force: FORCE }, required: ['tv', 'package'] } },
  { name: 'install_apk', description: 'Install or update an APK from an allowed https URL (GitHub release downloads, the Home Assistant /local folder) or a file in /share/tmp. sha256 required. Runs as a job.',
    inputSchema: { type: 'object', properties: { tv: TV, url: { type: 'string' }, share_file: { type: 'string', description: 'File name in /share/tmp' },
      sha256: { type: 'string', description: '64 lowercase hex characters' }, downgrade: { type: 'boolean', description: 'Allow a lower version (pm install -d)' }, force: FORCE }, required: ['tv', 'sha256'] } },
  { name: 'manage_package', description: 'Disable, enable or uninstall a package. confirm must repeat the package name exactly. Protected packages and the launcher in use are refused.',
    inputSchema: { type: 'object', properties: { tv: TV, package: { type: 'string' }, action: { type: 'string', enum: ['disable', 'enable', 'uninstall'] },
      confirm: { type: 'string' }, force: FORCE }, required: ['tv', 'package', 'action', 'confirm'] } },
  { name: 'settings_get', description: `Read an allowlisted Android setting (${Object.keys(SETTINGS).length} keys from the debloat scripts).`,
    inputSchema: { type: 'object', properties: { tv: TV, namespace: { type: 'string', enum: ['global', 'secure', 'system'] }, key: { type: 'string' } }, required: ['tv', 'namespace', 'key'] } },
  { name: 'settings_put', description: 'Write an allowlisted Android setting. confirm must repeat the key. The old value is returned and logged.',
    inputSchema: { type: 'object', properties: { tv: TV, namespace: { type: 'string', enum: ['global', 'secure', 'system'] }, key: { type: 'string' }, value: { type: 'string' },
      confirm: { type: 'string' }, force: FORCE }, required: ['tv', 'namespace', 'key', 'value', 'confirm'] } },
  { name: 'dumpsys', description: 'Read system state: gfxinfo (process needed), gfxinfo_reset (returns the stats, then zeroes them), meminfo, window, power, display, media_session, package (versions; one package or all third-party), activity_top.',
    inputSchema: { type: 'object', properties: { tv: TV, what: { type: 'string', enum: ['gfxinfo', 'gfxinfo_reset', 'meminfo', 'window', 'power', 'display', 'media_session', 'package', 'activity_top'] },
      process: { type: 'string', description: 'Package or package:process (gfxinfo, meminfo, package)' } }, required: ['tv', 'what'] } },
  { name: 'logcat', description: 'Recent log lines (bounded; secrets-looking values hidden). A crashed app: buffer crash.',
    inputSchema: { type: 'object', properties: { tv: TV, lines: { type: 'integer', minimum: 1, maximum: 500 }, priority: { type: 'string', enum: ['V', 'D', 'I', 'W', 'E', 'F'], description: 'Lowest priority shown (default W; I for buffer events)' },
      buffer: { type: 'string', enum: LOG_BUFFERS, description: 'Read one log buffer: crash keeps app crashes long after the main one has rolled over. Default: the TV\'s own mix (main, system, crash).' },
      tag: { type: 'string' }, contains: { type: 'string', description: 'Only lines containing this text' } }, required: ['tv'] } },
  { name: 'files', description: 'list / pull / push files on the TV, only under /data/local/tmp and the own apps\' /sdcard/Android/data/<app>/files. Local side: /share/tv-control/files.',
    inputSchema: { type: 'object', properties: { tv: TV, action: { type: 'string', enum: ['list', 'pull', 'push'] }, path: { type: 'string', description: 'TV path' },
      name: { type: 'string', description: 'Local file name in /share/tv-control/files (push: source; pull: optional target)' }, force: FORCE }, required: ['tv', 'action', 'path'] } },
  { name: 'frame_test', description: 'Frame timing test: reset gfxinfo, press a key sequence, read gfxinfo. Returns frames, janky count, p50/p90/p99, slow UI / bitmap / issue-draw counts. Job.',
    inputSchema: { type: 'object', properties: { tv: TV, process: { type: 'string', description: 'Package or package:process that draws' }, keys: KEYLIST, interval_ms: INTERVAL,
      settle_ms: { type: 'integer', minimum: 300, maximum: 20000, description: 'Wait after the last key (default 1500); with no keys this is the idle measuring time' }, force: FORCE }, required: ['tv', 'process'] } },
  { name: 'webview_trace', description: 'Trace the house panel app\'s WebView over DevTools for N seconds (optional keys meanwhile): frames, dropped frames, long tasks, layout/paint/raster time. Raw trace saved. Job.',
    inputSchema: { type: 'object', properties: { tv: TV, seconds: { type: 'integer', minimum: 2, maximum: 20 }, keys: KEYLIST, interval_ms: INTERVAL, force: FORCE }, required: ['tv'] } },
  { name: 'perfetto_trace', description: 'System trace with Perfetto (Android 11+; frame timeline needs 12+) for N seconds, optional keys, jank summary per app. Job.',
    inputSchema: { type: 'object', properties: { tv: TV, seconds: { type: 'integer', minimum: 2, maximum: 20 }, apps: { type: 'array', items: { type: 'string' }, description: 'Packages to focus on (max 5)' },
      keys: KEYLIST, interval_ms: INTERVAL, force: FORCE }, required: ['tv'] } },
  { name: 'job_result', description: 'Result of a job started by frame_test, webview_trace, perfetto_trace or install_apk (waits up to about 20 s).',
    inputSchema: { type: 'object', properties: { job: { type: 'string' } }, required: ['job'] } },
];
const TOOL_NAMES = new Set(TOOL_DEFS.map((t) => t.name));

class Refusal extends Error {}
const refuse = (m) => { throw new Refusal(m); };

/**
 * Build the tool set. deps: { adb, tvs, opts, dirs, audit, log, relays, houseKey, sleep, fetch, state }
 *   opts: { idleApps, neverList, neverExtra, ownPrefix, webviewPackage, apkHosts, maxResultChars, maxApkMb, requireHouseKey }
 *   dirs: { shots, traces, files, apkSrc, tmp, state }
 */
export function createTools(deps) {
  const { adb, tvs, opts, dirs } = deps;
  const log = deps.log || (() => {});
  const audit = deps.audit || (() => {});
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const doFetch = deps.fetch || fetch;
  const relays = deps.relays || {};
  const idleApps = opts.idleApps?.length ? opts.idleApps : DEFAULT_IDLE_APPS;
  const panelApps = opts.panelApps || [];
  // Review F3-r2: every Home Assistant user can open the camera, so latest-<tv>.png holds a real picture only for
  // about 2 minutes after a shot; then (and at start) it is overwritten with a small blank PNG.
  const BLANK_PNG = encodePng({ width: 16, height: 9, rgb: Buffer.alloc(16 * 9 * 3) });
  const blankTimers = new Map();
  function blankLatest(id) {
    if (!dirs.shots) return;
    try {
      const tmp = path.join(dirs.shots, `.latest-${id}-${crypto.randomBytes(3).toString('hex')}.png`);
      fs.writeFileSync(tmp, BLANK_PNG, { mode: 0o644 }); fs.renameSync(tmp, path.join(dirs.shots, `latest-${id}.png`));
    } catch (e) { log(`blank ${id}: ${e.message}`); }
  }
  function blankSoon(id) {
    clearTimeout(blankTimers.get(id));
    const t = setTimeout(() => { blankTimers.delete(id); blankLatest(id); }, opts.shotBlankMs ?? 120_000); t.unref?.();
    blankTimers.set(id, t);
  }
  if (dirs.shots) for (const t of tvs) blankLatest(t.id);
  const maxChars = opts.maxResultChars || 40000;
  const cut = (s) => (s.length > maxChars ? `${s.slice(0, maxChars)}\n…[cut at ${maxChars} characters]` : s);

  // ---------------------------------------------------------------- CEC held off after a guarded wake
  const cecFile = dirs.state ? path.join(dirs.state, 'cec-pending.json') : null;
  let cecPending = {};
  try { if (cecFile) cecPending = JSON.parse(fs.readFileSync(cecFile, 'utf8')) || {}; } catch { cecPending = {}; }
  // 0.1.9: written to a second file and renamed, so an app stopped halfway never leaves half a file. False = not saved.
  const saveCec = () => {
    if (!cecFile) return true;
    try { fs.writeFileSync(`${cecFile}.tmp`, JSON.stringify(cecPending), { mode: 0o600 }); fs.renameSync(`${cecFile}.tmp`, cecFile); return true; } catch (e) { log(`cec state not saved: ${e.message}`); return false; }
  };

  // ---------------------------------------------------------------- per-TV lock and key rate
  const locks = new Map(); // id -> { chain, depth, job }
  function withLock(tv, fn, { job = null } = {}) {
    const l = locks.get(tv.id) || { chain: Promise.resolve(), depth: 0, job: null };
    locks.set(tv.id, l);
    if (l.job) refuse(`${tv.id} is busy with job ${l.job}; ask job_result, then try again.`);
    if (l.depth >= 3) refuse(`${tv.id} is busy; try again in a few seconds.`);
    l.depth++;
    const run = l.chain.then(async () => { l.job = job; try { return await fn(); } finally { l.job = null; l.depth--; } });
    l.chain = run.catch(() => {});
    return run;
  }
  // Review F16: every key counts, sequences included. Each key reserves its time slot (at least 100 ms, or the
  // sequence's interval); a call that would start more than 1 s from now is refused: at most 10 keys a second.
  const nextFree = new Map();
  function rateOk(tv, n, spacingMs = 100, now = Date.now()) {
    const start = Math.max(now, nextFree.get(tv.id) || 0);
    // Refused when the next free slot is past the 10th slot of the coming second (robust to a few ms between calls).
    // 0.1.1 (live test 16 Dec 2026): never below 0, or every sequence spaced 1000 ms or more was refused even on a
    // TV that had had no key for minutes (1000 - 1200 < 0 = start - now).
    if (start - now > Math.max(0, 1000 - Math.max(100, spacingMs))) return false;
    nextFree.set(tv.id, start + n * Math.max(100, spacingMs));
    return true;
  }

  // 0.1.1 review F4: how long until the TV's reserved key time has passed, for the refusal text
  function keyWait(tv, now = Date.now()) { return Math.max(1, Math.ceil(((nextFree.get(tv.id) || now) - now) / 1000)); }

  // ---------------------------------------------------------------- TV access
  const byId = new Map(tvs.map((t) => [t.id, t]));
  function tvOf(id) {
    const t = byId.get(String(id || ''));
    if (!t) refuse(`No TV "${String(id).slice(0, 30)}". Known: ${[...byId.keys()].join(', ') || 'none (set the tvs option)'}.`);
    if (t.problem) refuse(`${t.id}: ${t.problem}.`);
    return t;
  }
  function serialOf(tv) {
    if (!tv.away) return `${tv.host}:${tv.port}`;
    const p = relays[tv.id];
    if (!p) refuse(`${tv.id} is an away TV, and no tailnet path is set up (option tailnet_node or tailnet_proxy; see README).`);
    return `127.0.0.1:${p}`;
  }
  // Review F9: a TV that said "unauthorized" is left alone for 12 h (each connect would show its prompt again).
  const backoff = new Map(); // id -> { until, status }
  const lastSeen = new Map(); // away TV id -> status text from its last explicit call
  const BACKOFF_MS = 12 * 3600_000;
  const lastLaunch = new Map(); // tv id -> time of the last launch (OK waits 5 s after it)
  async function ready(tv) {
    const bo = backoff.get(tv.id);
    if (bo && bo.until > Date.now()) {
      // Review F9-r2: during the back-off only ask the adb server (get-state, no connect, so no new prompt on the
      // TV); if the owner has accepted the key meanwhile it says "device" and the back-off ends.
      if ((await adb.state(serialOf(tv))) === 'device') backoff.delete(tv.id);
      else refuse(`${bo.status} (not retried until ${new Date(bo.until).toISOString().slice(0, 16)}Z; restarting the app clears this).`);
    }
    if (!tv.away && opts.requireHouseKey && !deps.houseKey) {
      refuse("Home TVs wait for Home Assistant's existing ADB key (copied into this app's config folder; README step 3), so no TV shows an \"Allow USB debugging?\" prompt.");
    }
    const serial = serialOf(tv);
    let st = await adb.state(serial);
    if (st === 'missing' || st === 'offline') {
      if (st === 'offline') await adb.disconnect(serial);
      await adb.connect(serial);
      st = await adb.state(serial);
    }
    if (st === 'unauthorized') {
      const msg = tv.away
        ? `${tv.id} has not accepted this app's key. The TV's owner must accept "Allow USB debugging?" on her screen (that is her consent); then try again.`
        : `${tv.id} has not authorized the key. Check that Home Assistant's ADB key was copied (README) and that the TV still trusts it.`;
      backoff.set(tv.id, { until: Date.now() + BACKOFF_MS, status: msg });
      refuse(msg);
    }
    if (tv.away) lastSeen.set(tv.id, st === 'device' ? `online at ${new Date().toISOString().slice(0, 16)}Z (last explicit call)` : `${st} at ${new Date().toISOString().slice(0, 16)}Z`);
    if (st !== 'device') refuse(`${tv.id} is not reachable over ADB (${st}). It may be off at the wall, asleep without network standby, or its network debugging is off.`);
    return serial;
  }
  async function sh(tv, serial, cmd, o = {}) { return adb.shell(serial, cmd, o); }
  async function readState(tv, serial) {
    const r = await sh(tv, serial, STATE_CMD, { timeoutMs: 8000 });
    return parseState(r.out);
  }
  /**
   * Refuse an action on a TV that is in use, unless force. input = { kind, keys, long, pkg, activity } for
   * anything that sends input: then the asleep gate (F1) and the panel gate (F2) apply first, force or not.
   */
  async function guard(tv, serial, force, { input = null, wakeFlow = false, restoreOnly = false } = {}) {
    const st = await readState(tv, serial);
    if (input) {
      const a1 = asleepInputProblem(tv, st, { wakeFlow, keys: input.keys || null, long: input.long === true, restoreOnly }); if (a1) refuse(a1);
      const a2 = panelProblem(st, panelApps, input); if (a2) refuse(a2);
    }
    const u = inUse(st, idleApps);
    if (u.inUse && force !== true) refuse(`${tv.id} is in use (${u.why}). Nothing was sent. Add force: true only if the owner said so.`);
    return { st, u };
  }

  // ---------------------------------------------------------------- jobs
  const jobs = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, j] of jobs) if (j.done && now - j.doneAt > 30 * 60_000) jobs.delete(k); }, 60_000).unref();
  function startJob(kind, tv, fn) {
    const id = `${kind.split('_')[0]}-${crypto.randomBytes(4).toString('hex')}`;
    const j = { id, kind, tv: tv.id, started: Date.now(), done: false, result: null };
    const run = withLock(tv, fn, { job: id }); // throws a Refusal at once when the TV is busy: no job is made
    jobs.set(id, j);
    j.promise = run.then((r) => r, (e) => fail(e instanceof Refusal ? e.message : `${kind} failed: ${String(e.message).slice(0, 300)}`))
      .then((r) => { j.done = true; j.doneAt = Date.now(); j.result = r; return r; });
    return j;
  }
  async function awaitJob(j, deadline) {
    const wait = Math.max(0, Math.min(20_000, deadline - Date.now() - 3000));
    let t;
    await Promise.race([j.promise, new Promise((r) => { t = setTimeout(r, wait); })]);
    clearTimeout(t);
    if (j.done) return j.result;
    return ok(`Job ${j.id} (${j.kind} on ${j.tv}) is still running (${Math.round((Date.now() - j.started) / 1000)} s so far). Call job_result with job "${j.id}".`);
  }

  // ---------------------------------------------------------------- key helpers
  function keyScript(keys, intervalMs) {
    const secs = (intervalMs / 1000).toFixed(2);
    return keys.map((k) => `input keyevent ${KEYS[k]}`).join(`; sleep ${secs}; `);
  }
  function checkSeq(tv, keys) {
    if (keys === undefined) return [];
    if (!Array.isArray(keys) || keys.length > 60) refuse('keys must be a list of at most 60 navigation keys.');
    return keys.map((k) => {
      const n = keyName(k);
      if (!n || !SEQ_KEYS.includes(n)) refuse(`"${String(k).slice(0, 20)}" can't be in a key sequence: sequences are moves and BACK only (${SEQ_KEYS.join(', ')}); press OK with the key tool, one press at a time.`);
      const p = checkKey(tv, n); if (p) refuse(p);
      return n;
    });
  }
  const intervalOf = (v) => { const n = v === undefined ? 1200 : v; if (!Number.isInteger(n) || n < 150 || n > 3000) refuse('interval_ms must be 150-3000.'); return n; };

  // The two HDMI-CEC switches. 0.1.9 (live, 15 and 30 Dec 2026): the Google TV Streamer obeys only the second; with
  // hdmi_control_enabled 0 alone it still switched the receiver and the TV set on. `key` is the name in the pending file.
  const CEC = [
    { key: 'value', name: 'hdmi_control_enabled', get: 'settings get global hdmi_control_enabled', put: (v) => `settings put global hdmi_control_enabled ${v}` },
    // 2>&1: a box without the command says so on stderr with exit code 0, which adb.shell would drop.
    { key: 'cec', name: 'hdmi_cec_enabled', get: 'cmd hdmi_control cec_setting get hdmi_cec_enabled 2>&1', put: (v) => `cmd hdmi_control cec_setting set hdmi_cec_enabled ${v} 2>&1` },
  ];
  // Only the box's own words for "I don't have this command". An adb error ("device ... not found") is no such answer,
  // and "Can't find service" neither: a box that has just started says that too (review F6).
  const CEC_UNKNOWN = /No shell command implementation|Unknown (?:command|operation|option)|\bsh: .*not found|Setting .*does not exist/i;
  /**
   * What a switch reads: '0', '1', 'null' (first one never set = on), null (this TV doesn't know the second one), or
   * '?' for any other answer. Never the raw text: an adb error can hold the TV's address (review F5).
   */
  async function cecGet(tv, serial, sw) {
    const out = (await sh(tv, serial, sw.get)).out.trim();
    if (sw.key === 'value') return /^(?:0|1|null)$/.test(out) ? out : '?';
    const m = /^\s*hdmi_cec_enabled\s*=\s*([01])\s*$/m.exec(out);
    if (m) return m[1];
    return CEC_UNKNOWN.test(out) ? null : '?';
  }
  // Review F1: switching hdmi_cec_enabled on makes the Streamer take over the TV set (21 Nov 2026, away from a game
  // console), and a SLEEP after it switched the set off in the middle of a game (23 Nov). This app can't see the TV set,
  // so only a caller who has just read it and the receiver as off may ask for it.
  const howToEnd = (tv) => `To end it: read in Home Assistant that the TV set ${tv.id} is plugged into (the LG) and the receiver are both off, then send key SLEEP with others_off: true to ${tv.id} (also while it sleeps).`;
  /** A note with neither setting left in it is no hold: it goes (review G3). */
  const dropEmptyNote = (id) => { const p = cecPending[id]; if (p && CEC.every((sw) => p[sw.key] === undefined)) delete cecPending[id]; };
  /** Both switches off and read back 0, then WAKEUP. Anything else: no WAKEUP, and the first one is put back. */
  async function wakeGuarded(tv, serial) {
    const was = {};
    for (const sw of CEC) {
      was[sw.key] = await cecGet(tv, serial, sw);
      if (was[sw.key] === '?') refuse(`could not read ${sw.name} on ${tv.id}, so it is unknown whether HDMI-CEC is off; WAKEUP not sent, nothing changed.`);
    }
    // Review G4: only a SLEEP call ends the hold, and this TV never gets one.
    if (was.cec !== null && tv.rules.includes('no_sleep')) refuse(`${tv.id} never gets SLEEP (rule no_sleep), so hdmi_cec_enabled could not be switched back on after a guarded wake; WAKEUP not sent, nothing changed.`);
    const old = cecPending[tv.id];
    if (was.cec === null && old?.cec !== undefined) refuse(`${tv.id} says it doesn't know hdmi_cec_enabled, but this app switched it off there before; WAKEUP not sent, nothing changed.`);
    const todo = CEC.filter((sw) => was[sw.key] !== null && was[sw.key] !== '0');
    if (todo.length) {
      // Noted before the first switch, so an app stopped in the middle still knows. Only what this app switches off is
      // noted (one already 0 is somebody else's), and a value noted by an earlier wake stays.
      const p = { since: new Date().toISOString(), ...old };
      for (const sw of todo) p[sw.key] ??= '1';
      cecPending[tv.id] = p;
      if (!saveCec()) {
        if (old) cecPending[tv.id] = old; else delete cecPending[tv.id];
        refuse(`the old HDMI-CEC values of ${tv.id} could not be saved; WAKEUP not sent, nothing changed.`);
      }
      let problem = '';
      let cecMaybeOff = false;
      try {
        for (const sw of todo) {
          if (sw.key === 'cec') cecMaybeOff = true;
          await sh(tv, serial, sw.put('0'));
          const now = await cecGet(tv, serial, sw);
          if (now === '0') continue;
          if (sw.key === 'cec' && now === '1') cecMaybeOff = false;
          problem = `${sw.name} reads ${now === '?' ? 'something unclear' : now}`;
          break;
        }
      } catch { problem = 'the TV stopped answering'; }
      if (problem) {
        // Review F2: hdmi_cec_enabled is never switched on here (that wakes the box). Surely still 1: nothing to hold.
        if (!cecMaybeOff && old?.cec === undefined) { delete p.cec; dropEmptyNote(tv.id); saveCec(); }
        const back = await restoreCec(tv, serial).then((r) => r.text, () => ' What was changed is not back yet.');
        refuse(`could not switch HDMI-CEC off on ${tv.id} (${problem}); WAKEUP not sent.${back}`);
      }
    }
    audit({ tool: 'key', tv: tv.id, args: { key: 'WAKEUP', wake: true, cec_before: was.value, hdmi_cec_before: was.cec } });
    await sh(tv, serial, `input keyevent ${KEYS.WAKEUP}`);
    await sleep(1500);
    const st = await readState(tv, serial);
    const did = CEC.filter((sw) => was[sw.key] !== null).map((sw) => (was[sw.key] === '0' ? `${sw.name} was already 0` : `${sw.name} ${was[sw.key]} -> 0`)).join(', ');
    const unknown = was.cec === null ? '; hdmi_cec_enabled is not known on this TV, so only the first one is off' : '';
    const end = cecPending[tv.id]?.cec !== undefined
      ? `hdmi_cec_enabled stays off until you end it. When you are done, read in Home Assistant that the TV set ${tv.id} is plugged into (the LG) and the receiver are both off, then send key SLEEP with others_off: true. SLEEP alone puts the box to sleep but leaves it off.`
      : 'CEC stays off until SLEEP is sent to this TV through TV Control (then it is put back).';
    return ok(`${tv.id}: WAKEUP sent with HDMI-CEC off (${did}${unknown}); screen now ${st.screen}, in front: ${st.focus || 'nothing'}. ${end}`);
  }
  /**
   * Put back what a guarded wake switched off, only while the screen is Asleep (looked at before every write), and read
   * it back. hdmi_cec_enabled only with withCec (the caller confirmed that the TV set and the receiver are off); without
   * it that one stays off and stays noted. Returns { text, cecOn }: cecOn = it was switched on just now, which wakes
   * the Streamer.
   */
  async function restoreCec(tv, serial, { withCec = false } = {}) {
    const p = cecPending[tv.id];
    if (!p) return { text: '', cecOn: false };
    let unclear = false; // switched on just now, but the answer after it is neither 0 nor 1
    const heldText = () => (p.cec !== undefined ? ` hdmi_cec_enabled ${unclear ? 'may be ON now' : 'is still off'}. ${howToEnd(tv)}` : '');
    const now = CEC.filter((sw) => p[sw.key] !== undefined && (sw.key !== 'cec' || withCec));
    const target = (sw) => (p[sw.key] === '0' ? '0' : '1');
    let cecOn = false;
    for (const sw of now) {
      const st = await readState(tv, serial);
      if (st.screen !== 'Asleep') return { text: ` HDMI-CEC is still off (screen ${st.screen}); it can go back only while the TV sleeps.${heldText()}`, cecOn };
      if ((await cecGet(tv, serial, sw)) === target(sw)) continue;
      if (sw.key === 'cec') cecOn = target(sw) === '1';
      await sh(tv, serial, sw.put(target(sw)));
    }
    const right = []; const wrong = [];
    for (const sw of now) {
      const v = await cecGet(tv, serial, sw);
      if (v === target(sw)) { right.push(sw); continue; }
      if (sw.key === 'cec' && v !== '0') unclear = true;
      wrong.push(`${sw.name} reads ${v === '0' || v === '1' ? v : 'something unclear'}`);
    }
    if (right.length) {
      audit({ tool: 'cec_restore', tv: tv.id, args: Object.fromEntries(right.map((sw) => [sw.name, target(sw)])) });
      for (const sw of right) delete p[sw.key];
      dropEmptyNote(tv.id);
      saveCec();
    }
    const done = right.length ? ` HDMI-CEC back to 1 (${right.map((sw) => sw.name).join(', ')}).` : '';
    return { text: `${done}${wrong.length ? ` HDMI-CEC restore did not stick (${wrong.join(', ')}).` : ''}${heldText()}`, cecOn };
  }
  /**
   * Switching hdmi_cec_enabled on wakes the Streamer (seen 22 Nov and 22, 23, 24, 29 Dec 2026). After a confirmed SLEEP
   * call it goes back to sleep with one more SLEEP, unless something plays, another app than before (and not an idle
   * one) is up, or a key reached the TV meanwhile (review F7: two looks once it is awake; their key times must be equal).
   */
  async function sleepAgainAfterCec(tv, serial, frontBefore) {
    await sleep(1500);
    let first = await readState(tv, serial);
    await sleep(2500);
    let st = await readState(tv, serial);
    if (st.screen === 'Asleep') return '';
    // It woke between the two looks: that wake itself moved the key time, so compare from here.
    if (first.screen === 'Asleep') { first = st; await sleep(1500); st = await readState(tv, serial); if (st.screen === 'Asleep') return ''; }
    const up = `That woke the TV (screen ${st.screen}, in front: ${st.focus || 'nothing'})`;
    if (st.activity !== first.activity) return ` ${up}, and a key was pressed on it since; left as it is.`;
    const same = st.reachable && !isPlaying(st) && !!st.focus && st.focus === frontBefore;
    if (inUse(st, idleApps).inUse && !same) return ` ${up}; left as it is.`;
    audit({ tool: 'key', tv: tv.id, args: { key: 'SLEEP', followup: true, after: 'cec_restore', screen_before: st.screen } });
    await sh(tv, serial, `input keyevent ${KEYS.SLEEP}`, { timeoutMs: 5000 });
    await sleep(1500);
    return ` That woke the TV; SLEEP sent once more, screen now ${(await readState(tv, serial)).screen}.`;
  }
  /**
   * The end of a SLEEP call. The confirmed switch back can take 7 s of waiting plus 13 adb calls, so it starts
   * only with CEC_ROOM_MS left of this call's time; the caller then sends the same call again (the box sleeps by then).
   */
  const CEC_ROOM_MS = 15_000;
  async function endHold(tv, serial, { othersOff, frontBefore, deadline }) {
    if (!cecPending[tv.id]) return '';
    if (othersOff && cecPending[tv.id].cec !== undefined && deadline - Date.now() < CEC_ROOM_MS) {
      return ' Too little time left in this call to switch hdmi_cec_enabled back on; it is still off. Read the TV set and the receiver again and send the same call once more.';
    }
    // Review G1: an answer lost here must not hide what may have happened. The error text stays out (F5).
    const again = `Look at list_tvs, read in Home Assistant that the TV set ${tv.id} is plugged into (the LG) and the receiver are both off, then send key SLEEP with others_off: true once more.`;
    let back;
    try { back = await restoreCec(tv, serial, { withCec: othersOff }); } catch {
      if (othersOff && cecPending[tv.id]?.cec !== undefined) return ` The TV stopped answering during the switch back: hdmi_cec_enabled may be ON now and the box awake. ${again}`;
      return ` The TV stopped answering: hdmi_control_enabled may still be off (tried again every 5 minutes while it sleeps).${cecPending[tv.id]?.cec !== undefined ? ` hdmi_cec_enabled is still off. ${howToEnd(tv)}` : ''}`;
    }
    if (!back.cecOn) return back.text;
    try { return back.text + await sleepAgainAfterCec(tv, serial, frontBefore); } catch {
      return `${back.text} Then the TV stopped answering: the box may be awake with HDMI-CEC on. If it is: ${again}`;
    }
  }

  // ---------------------------------------------------------------- handlers
  const H = {};

  H.list_tvs = async () => {
    const rows = await Promise.all(tvs.map(async (t) => {
      const base = { id: t.id, name: t.name, family: t.family, away: t.away, rules: t.rules };
      if (t.problem) return { ...base, status: t.problem };
      // Review F9: away TVs are contacted only by an explicit call, never by list_tvs.
      if (t.away) return { ...base, status: lastSeen.get(t.id) || 'not contacted (away TVs are reached only by an explicit call)' };
      const bo = backoff.get(t.id);
      if (bo && bo.until > Date.now()) return { ...base, status: 'unauthorized (cached)', detail: bo.status };
      try {
        const serial = await ready(t);
        const st = await readState(t, serial);
        const u = inUse(st, idleApps);
        return { ...base, status: 'online', screen: st.screen, in_front: st.focus, home_app: st.home,
          media: st.media.map((m) => `${m.pkg || '?'} ${mediaName(m.state)}`), in_use: u.inUse, why: u.why };
      } catch (e) { return { ...base, status: 'offline', detail: String(e.message).slice(0, 200) }; }
    }));
    // Review G2: on every row, whatever the TV answers: "no hold here" is what is checked before a rollback.
    const hold = (p) => (p ? { hdmi_cec_held_off_since: p.since, hdmi_cec_still_off: CEC.filter((sw) => p[sw.key] !== undefined).map((sw) => sw.name) } : {});
    return ok(json(rows.map((r) => ({ ...r, ...hold(cecPending[r.id]) }))));
  };

  // Review F3: text by default (Home Assistant's MCP server turns image content into base64 text). The picture is
  // written to shots/latest-<tv>.png (tmp file, then rename) for the Home Assistant camera camera.tv_control_shot_<tv>.
  H.screenshot = async (a) => {
    const tv = tvOf(a.tv);
    const maxW = a.max_width === undefined ? 1280 : a.max_width;
    if (!Number.isInteger(maxW) || maxW < 320 || maxW > 1280) refuse('max_width must be 320-1280.');
    const serial = await ready(tv);
    const png = await adb.execOut(serial, 'screencap -p', { timeoutMs: 15_000 });
    const img = decodePng(png);
    const small = downscale(img, maxW);
    const out = encodePng(small);
    let saved = '';
    if (dirs.shots) {
      const f = path.join(dirs.shots, `${tv.id}-${stamp()}.png`);
      fs.writeFileSync(f, out, { mode: 0o644 });
      const latest = path.join(dirs.shots, `latest-${tv.id}.png`);
      const tmp = path.join(dirs.shots, `.latest-${tv.id}-${crypto.randomBytes(3).toString('hex')}.png`);
      fs.writeFileSync(tmp, out, { mode: 0o644 }); fs.renameSync(tmp, latest);
      blankSoon(tv.id);
      saved = ` Saved: ${f}; camera picture: ${latest} (camera.tv_control_shot_${tv.id}).`;
      keepNewest(dirs.shots, 30);
    }
    const luma = meanLuma(small);
    const text = { type: 'text', text: `${tv.id}: ${small.width}x${small.height} (screen ${img.width}x${img.height}), ${out.length} bytes, mean brightness ${luma}/255${luma < 8 ? ' (black: asleep, protected or HDR video)' : ''}.${saved}` };
    if (a.inline !== true) return { content: [text], isError: false };
    const tiny = encodePng(downscale(img, 320));
    const b64 = tiny.toString('base64');
    if (b64.length > 60_000) return { content: [text, { type: 'text', text: `Inline picture left out: ${b64.length} base64 characters is over the 60 KB cap. Use the camera.` }], isError: false };
    return { content: [{ type: 'image', data: b64, mimeType: 'image/png' }, text], isError: false };
  };

  H.ui_dump = async (a) => {
    const tv = tvOf(a.tv);
    const serial = await ready(tv);
    const f = `/data/local/tmp/tvc-ui-${crypto.randomBytes(3).toString('hex')}.xml`;
    const r = await sh(tv, serial, `uiautomator dump ${f} >/dev/null 2>&1; cat ${f}; rm -f ${f}`, { timeoutMs: 20_000 });
    const lines = parseUiDump(r.out);
    if (!lines.length) return fail(`${tv.id}: no UI text (uiautomator could not dump: an animation or video may be running, or the screen is asleep).`);
    return ok(cut(redact(lines.join('\n'))));
  };

  H.key = async (a, ctx) => {
    const tv = tvOf(a.tv);
    const repeat = a.repeat === undefined ? 1 : a.repeat;
    const p = checkKey(tv, a.key, { long: a.long === true, repeat, wake: a.wake === true });
    if (p) refuse(p);
    const k = keyName(a.key);
    if (a.others_off !== undefined && (typeof a.others_off !== 'boolean' || k !== 'SLEEP')) refuse('others_off (true or false) goes only with key SLEEP.');
    const othersOff = a.others_off === true;
    const wakeFlow = k === 'WAKEUP' && tv.rules.includes('guarded_wake');
    return withLock(tv, async () => {
      const serial = await ready(tv);
      const restoreOnly = othersOff && a.long !== true && cecPending[tv.id]?.cec !== undefined;
      const { st } = await guard(tv, serial, a.force, { input: { kind: 'key', keys: [k], long: a.long === true }, wakeFlow, restoreOnly });
      if (restoreOnly && st.screen === 'Asleep') {
        audit({ tool: 'key', tv: tv.id, args: { key: 'SLEEP', others_off: true, sent: false, force: a.force === true } });
        return ok(`${tv.id}: already asleep, no SLEEP sent.${await endHold(tv, serial, { othersOff, frontBefore: st.focus, deadline: ctx.deadline })}`);
      }
      if (k === 'SLEEP' && !othersOff && cecPending[tv.id]?.cec !== undefined) {
        // Review G1: the note says off, but a lost answer or another program may have left it on. A SLEEP with CEC on can
        // switch the TV set off while somebody uses another source, so it needs a clear 0, force or not.
        const v = await cecGet(tv, serial, CEC[1]);
        if (v !== '0') refuse(`SLEEP not sent to ${tv.id}: hdmi_cec_enabled was noted as off but ${v === '1' ? 'reads 1 (on)' : 'gives no clear answer'}, and with it on a SLEEP could switch the TV set (the LG) off. Only when you have just read the TV set and the receiver as off: send it with others_off: true. Is one of them on: leave this box alone.`);
      }
      // Counted only for keys that are really sent (after every gate).
      if (!rateOk(tv, repeat)) refuse(`Too many keys for ${tv.id} (max 10 a second). Wait a moment.`);
      if (wakeFlow) return wakeGuarded(tv, serial);
      if (OK_KEYS.includes(k) || a.long === true) {
        // Review F2-r2: a fresh look right before the press, force or not.
        const q = okProblem(await readState(tv, serial), panelApps, { lastLaunchAt: lastLaunch.get(tv.id) || 0 });
        if (q) refuse(q);
      }
      const cmd = a.long === true ? `input keyevent --longpress ${KEYS[k]}`
        : Array.from({ length: repeat }, () => `input keyevent ${KEYS[k]}`).join('; sleep 0.1; ');
      audit({ tool: 'key', tv: tv.id, args: { key: k, long: a.long === true, repeat, force: a.force === true, ...(othersOff ? { others_off: true } : {}) } });
      const r = await sh(tv, serial, cmd, { timeoutMs: 5000 + repeat * 1500 });
      if (r.code !== 0) return fail(`${tv.id}: input failed: ${redact(r.out).slice(0, 200)}`);
      let extra = '';
      if (k === 'SLEEP' && a.long !== true) {
        // 0.1.2, a precaution (not yet seen on a TV): if the screensaver is up 2 s after SLEEP, one more SLEEP
        // finishes the job. A SLEEP is never a wake key, so it cannot switch anything on.
        await sleep(2000);
        const s2 = await readState(tv, serial);
        if (s2.screen === 'Dreaming' && (a.force === true || !inUse(s2, idleApps).inUse)) {
          audit({ tool: 'key', tv: tv.id, args: { key: 'SLEEP', followup: true, screen_before: 'Dreaming' } });
          const r2 = await sh(tv, serial, `input keyevent ${KEYS.SLEEP}`, { timeoutMs: 5000 });
          await sleep(1500);
          extra = r2.code === 0 ? ' Screensaver came up, SLEEP sent once more.' : ` Screensaver came up; the second SLEEP failed: ${redact(r2.out).slice(0, 120)}`;
        }
        extra += await endHold(tv, serial, { othersOff, frontBefore: st.focus, deadline: ctx.deadline });
      }
      return ok(`${tv.id}: ${k}${a.long === true ? ' (long)' : ''}${repeat > 1 ? ` x${repeat}` : ''} sent.${extra}`);
    });
  };

  H.text = async (a) => {
    const tv = tvOf(a.tv);
    const p = textProblem(a.text); if (p) refuse(p);
    return withLock(tv, async () => {
      const serial = await ready(tv);
      await guard(tv, serial, a.force, { input: { kind: 'text' } });
      if (!rateOk(tv, 1)) refuse(`Too many inputs for ${tv.id}; wait a moment.`);
      // Same fresh look as a single OK (review round 3, L1): text never lands in a panel app.
      const q = okProblem(await readState(tv, serial), panelApps, { lastLaunchAt: lastLaunch.get(tv.id) || 0 });
      if (q) refuse(q);
      audit({ tool: 'text', tv: tv.id, args: { length: a.text.length, force: a.force === true } });
      const r = await sh(tv, serial, `input text ${shq(a.text.replace(/ /g, '%s'))}`, { timeoutMs: 10_000 });
      return r.code === 0 ? ok(`${tv.id}: typed ${a.text.length} characters.`) : fail(`${tv.id}: input text failed.`);
    });
  };

  H.launch = async (a) => {
    const tv = tvOf(a.tv);
    if (!PACKAGE.test(String(a.package || ''))) refuse('package must be a package name like com.example.app.');
    if (a.activity !== undefined && !ACTIVITY.test(String(a.activity))) refuse('activity must be a class name like .MainActivity or com.example.app.Main.');
    return withLock(tv, async () => {
      const serial = await ready(tv);
      await guard(tv, serial, a.force, { input: { kind: 'launch', pkg: a.package, activity: a.activity } });
      let comp;
      if (a.activity) comp = `${a.package}/${a.activity}`;
      else {
        const r = await sh(tv, serial, `cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LEANBACK_LAUNCHER ${shq(a.package)} | tail -n 1`);
        const line = r.out.trim().split('\n').pop() || '';
        let m = /^([A-Za-z][\w.]*)\/([\w.$]+)$/.exec(line);
        // 0.1.1 (live test 16 Dec 2026): an app with two TV launcher entries (a house panel app: its panel and its control
        // center) resolves to the system chooser. Then the first launcher entry Android lists for that same app is used
        // (manifest order unless an entry sets a priority); the caller still names no activity, so the panel-app rule
        // (launcher only) holds.
        if (!m || m[1] !== a.package) {
          const q = await sh(tv, serial, `cmd package query-activities --brief -a android.intent.action.MAIN -c android.intent.category.LEANBACK_LAUNCHER ${shq(a.package)}`);
          const first = q.out.split('\n').map((x) => x.trim()).find((x) => { const k = /^([A-Za-z][\w.]*)\/([\w.$]+)$/.exec(x); return k && k[1] === a.package; });
          m = first ? /^([A-Za-z][\w.]*)\/([\w.$]+)$/.exec(first) : null;
        }
        if (!m || m[1] !== a.package) refuse(`${a.package} has no TV launcher activity on ${tv.id} (or is not installed). Give activity.`);
        comp = m[0];
      }
      audit({ tool: 'launch', tv: tv.id, args: { component: comp, force: a.force === true } });
      // -W waits until the activity is shown; OK is refused for 5 s from the start and again from the end.
      lastLaunch.set(tv.id, Date.now());
      const r = await sh(tv, serial, `am start -W -n ${shq(comp)}`, { timeoutMs: 15_000 });
      lastLaunch.set(tv.id, Date.now());
      return /Error|Exception/.test(r.out) ? fail(`${tv.id}: ${redact(r.out).slice(0, 300)}`) : ok(`${tv.id}: started ${comp}.`);
    });
  };

  H.force_stop = async (a) => {
    const tv = tvOf(a.tv);
    if (!PACKAGE.test(String(a.package || ''))) refuse('package must be a package name.');
    return withLock(tv, async () => {
      const serial = await ready(tv);
      const { st } = await guard(tv, serial, a.force);
      const p = neverTouch(a.package, { list: opts.neverList, extra: opts.neverExtra, homePkg: st.home });
      if (p) refuse(`Refused: ${p}.`);
      audit({ tool: 'force_stop', tv: tv.id, args: { package: a.package, force: a.force === true } });
      await sh(tv, serial, `am force-stop ${shq(a.package)}`);
      return ok(`${tv.id}: ${a.package} force-stopped.`);
    });
  };

  H.manage_package = async (a) => {
    const tv = tvOf(a.tv);
    if (!PACKAGE.test(String(a.package || ''))) refuse('package must be a package name.');
    if (!['disable', 'enable', 'uninstall'].includes(a.action)) refuse('action must be disable, enable or uninstall.');
    const c = confirmProblem(a.confirm, a.package); if (c) refuse(c);
    return withLock(tv, async () => {
      const serial = await ready(tv);
      const { st } = await guard(tv, serial, a.force);
      const pkg = a.package;
      const installed = (await sh(tv, serial, `pm list packages ${shq(pkg)}`)).out.split('\n').map((l) => l.trim()).includes(`package:${pkg}`);
      if (!installed) refuse(`${pkg} is not installed on ${tv.id}.`);
      if (a.action !== 'enable') {
        const p = neverTouch(pkg, { list: opts.neverList, extra: opts.neverExtra, homePkg: st.home });
        if (p) refuse(`Refused: ${p}.`);
        // A saved Wi-Fi network belongs to its package; Android deletes it when that package is disabled.
        // Review F11: fail closed when the Wi-Fi state can't be read.
        const wifi = (await sh(tv, serial, "dumpsys wifi | wc -l; dumpsys wifi | grep -o 'cname=[^ ]*' | sort -u", { timeoutMs: 15_000 })).out;
        if (!(Number(wifi.trim().split('\n')[0]) >= 10)) refuse(`Refused: the Wi-Fi state of ${tv.id} could not be read, so it is unknown whether ${pkg} owns a saved network.`);
        if (wifi.split('\n').some((l) => l.trim() === `cname=${pkg}` || l.includes(`=${pkg}`))) refuse(`Refused: a saved Wi-Fi network belongs to ${pkg}.`);
      }
      if (a.action === 'uninstall') {
        const system = (await sh(tv, serial, `pm list packages -s ${shq(pkg)}`)).out.split('\n').map((l) => l.trim()).includes(`package:${pkg}`);
        if (system) refuse(`${pkg} is a system package: use action disable (it can be enabled again).`);
      }
      const cmd = { disable: `pm disable-user --user 0 ${shq(pkg)}`, enable: `pm enable --user 0 ${shq(pkg)}`, uninstall: `pm uninstall ${shq(pkg)}` }[a.action];
      audit({ tool: 'manage_package', tv: tv.id, args: { package: pkg, action: a.action, force: a.force === true } });
      const r = await sh(tv, serial, cmd, { timeoutMs: 30_000 });
      const undo = { disable: `manage_package enable ${pkg}`, enable: `manage_package disable ${pkg}`, uninstall: 'install it again (install_apk or the Play Store)' }[a.action];
      return /Success|new state|disabled|enabled/i.test(r.out)
        ? ok(`${tv.id}: ${a.action} ${pkg}: ${r.out.trim().slice(0, 200)}. Undo: ${undo}. Wait 15 s before any reboot.`)
        : fail(`${tv.id}: ${a.action} ${pkg} gave: ${redact(r.out).slice(0, 300)}`);
    });
  };

  H.settings_get = async (a) => {
    const tv = tvOf(a.tv);
    const p = settingProblem(a.namespace, a.key, 'get'); if (p) refuse(p);
    const serial = await ready(tv);
    const r = await sh(tv, serial, `settings get ${a.namespace} ${a.key}`);
    return ok(`${tv.id}: ${a.namespace} ${a.key} = ${r.out.trim().slice(0, 500)}`);
  };

  H.settings_put = async (a) => {
    const tv = tvOf(a.tv);
    const p = settingProblem(a.namespace, a.key, 'put', a.value, tv); if (p) refuse(p);
    const c = confirmProblem(a.confirm, a.key); if (c) refuse(c);
    return withLock(tv, async () => {
      const serial = await ready(tv);
      await guard(tv, serial, a.force);
      const old = (await sh(tv, serial, `settings get ${a.namespace} ${a.key}`)).out.trim();
      audit({ tool: 'settings_put', tv: tv.id, args: { namespace: a.namespace, key: a.key, old: old.slice(0, 200), value: a.value, force: a.force === true } });
      await sh(tv, serial, `settings put ${a.namespace} ${a.key} ${shq(a.value)}`);
      const now = (await sh(tv, serial, `settings get ${a.namespace} ${a.key}`)).out.trim();
      return now === a.value ? ok(`${tv.id}: ${a.namespace} ${a.key} ${old} -> ${now}. Undo: settings_put with value "${old}".`)
        : fail(`${tv.id}: ${a.key} reads "${now.slice(0, 100)}" after the write (was "${old.slice(0, 100)}").`);
    });
  };

  const DUMPS = {
    power: "dumpsys power | grep -E 'mWakefulness=|Display Power|mStayOn|mScreenOffTimeoutSetting|mAttentiveTimeout|mDreamsEnabled|mWakeLockSummary' | head -40",
    window: "dumpsys window | grep -E 'mCurrentFocus=|mFocusedApp=|mTopFullscreenOpaqueWindowState|mObscuringWindow|mHoldScreenWindow' | head -20",
    display: "dumpsys display | grep -E 'mActiveSfDisplayMode|mDefaultModeId|mUserPreferredMode|mActiveRenderFrameRate|HdrCapabilities|mSupportedModes' | head -40",
    media_session: 'dumpsys media_session | head -150',
    activity_top: "dumpsys activity activities | grep -E 'mResumedActivity|topResumedActivity|ResumedActivity:' | head -10",
  };
  H.dumpsys = async (a) => {
    const tv = tvOf(a.tv);
    const proc = a.process;
    const needs = ['gfxinfo', 'gfxinfo_reset'].includes(a.what);
    if ((needs || proc !== undefined) && !PROCESS.test(String(proc || ''))) refuse('process must be a package or package:process.');
    if (!['gfxinfo', 'gfxinfo_reset', 'meminfo', 'window', 'power', 'display', 'media_session', 'package', 'activity_top'].includes(a.what)) refuse('unknown what.');
    const serial = await ready(tv);
    let cmd;
    if (a.what === 'gfxinfo') cmd = `dumpsys gfxinfo ${shq(proc)}`;
    else if (a.what === 'gfxinfo_reset') cmd = `dumpsys gfxinfo ${shq(proc)} reset`;
    else if (a.what === 'meminfo') cmd = proc ? `dumpsys meminfo ${shq(proc)} | head -80` : 'dumpsys meminfo | head -60';
    else if (a.what === 'package') cmd = proc ? `dumpsys package ${shq(proc.split(':')[0])} | grep -E 'versionName|versionCode|lastUpdateTime|firstInstallTime|installerPackageName|enabled=' | head -20` : 'pm list packages -3 --show-versioncode';
    else cmd = DUMPS[a.what];
    const r = await sh(tv, serial, cmd, { timeoutMs: 15_000 });
    if (a.what.startsWith('gfxinfo')) {
      const g = parseGfxinfo(r.out);
      return g.ok ? ok(`${tv.id} ${proc}${a.what === 'gfxinfo_reset' ? ' (stats before the reset; now zeroed)' : ''}: ${gfxLine(g)}\n${json(g)}`) : fail(`${tv.id} ${proc}: ${g.error}`);
    }
    return ok(cut(redact(r.out.trim())));
  };

  H.logcat = async (a) => {
    const tv = tvOf(a.tv);
    const lines = a.lines === undefined ? 100 : a.lines;
    if (!Number.isInteger(lines) || lines < 1 || lines > 500) refuse('lines must be 1-500.');
    // TV-1 (0.1.4): one buffer from a fixed list, or none (then the command is what it always was). The events buffer
    // holds almost only priority I lines, so W would show nothing there.
    if (a.buffer !== undefined && !LOG_BUFFERS.includes(a.buffer)) refuse(`buffer must be ${LOG_BUFFERS.join(', ')}.`);
    const pr = a.priority || (a.buffer === 'events' ? 'I' : 'W');
    if (!['V', 'D', 'I', 'W', 'E', 'F'].includes(pr)) refuse('priority must be V, D, I, W, E or F.');
    if (a.tag !== undefined && !LOG_TAG.test(String(a.tag))) refuse('tag: starts with a letter or digit; then letters, digits, _ . - only.');
    if (a.contains !== undefined && (typeof a.contains !== 'string' || a.contains.length > 80)) refuse('contains: up to 80 characters.');
    const serial = await ready(tv);
    const base = a.buffer ? `logcat -b ${a.buffer} -d -t 3000` : 'logcat -d -t 3000';
    const cmd = a.tag ? `${base} -s ${shq(`${a.tag}:${pr}`)}` : `${base} ${shq(`*:${pr}`)}`;
    const r = await sh(tv, serial, cmd, { timeoutMs: 15_000, maxBuffer: 16 * 1024 * 1024 });
    let out = r.out.split('\n');
    if (a.contains) { const c = a.contains.toLowerCase(); out = out.filter((l) => l.toLowerCase().includes(c)); }
    return ok(cut(redact(out.slice(-lines).join('\n').trim() || '(no matching lines)')));
  };

  H.files = async (a) => {
    const tv = tvOf(a.tv);
    if (!['list', 'pull', 'push'].includes(a.action)) refuse('action must be list, pull or push.');
    const pp = tvPathProblem(a.path, { ownPrefix: opts.ownPrefix, dir: a.action === 'list' });
    if (pp) refuse(`TV path refused: ${pp}.`);
    if (a.name !== undefined && !SHARE_NAME.test(String(a.name))) refuse('name must be a plain file name.');
    if (a.action === 'list') {
      const serial = await ready(tv);
      const r = await sh(tv, serial, `ls -la ${shq(a.path)}`);
      return ok(cut(r.out.trim()));
    }
    if (a.action === 'pull') {
      const serial = await ready(tv);
      // Review F13: without a name the file goes to the app's private tmp (shown inline, then removed); with a
      // name it is kept in /share/tv-control/files.
      const keep = !!a.name;
      const dest = keep ? path.join(dirs.files, a.name) : path.join(dirs.tmp, `pull-${crypto.randomBytes(4).toString('hex')}`);
      const tmp = path.join(dirs.files, `.pull-${crypto.randomBytes(4).toString('hex')}`);
      try {
        await adb.pull(serial, a.path, tmp);
        const st = fs.lstatSync(tmp);
        if (!st.isFile()) refuse('that is not a plain file.');
        fs.renameSync(tmp, dest);
      } finally { fs.rmSync(tmp, { force: true, recursive: true }); }
      const size = fs.statSync(dest).size;
      let inline = '';
      if (size <= 65536) {
        const buf = fs.readFileSync(dest);
        const txt = buf.toString('utf8');
        if (!buf.includes(0) && Buffer.from(txt, 'utf8').equals(buf)) inline = `\n--- content (values that look secret are hidden) ---\n${cut(redact(txt))}`;
      }
      if (!keep) fs.rmSync(dest, { force: true, recursive: true });
      return ok(`${tv.id}: pulled ${a.path} (${size} bytes)${keep ? ` to ${dest}` : ' (not kept: give name to keep it)'}.${inline}`);
    }
    // push: an action (changes an app's files)
    if (!a.name) refuse('push needs name: a file in /share/tv-control/files.');
    const src = path.join(dirs.files, a.name);
    let st;
    try { st = fs.lstatSync(src); } catch { refuse(`no file ${a.name} in /share/tv-control/files.`); }
    if (!st.isFile()) refuse('source must be a plain file (no links).');
    if (st.size > 50 * 1024 * 1024) refuse('source over 50 MB.');
    const fp = familyPushProblem(tv, a.path, fs.readFileSync(src).subarray(0, 4 * 1048576).toString('latin1'));
    if (fp) refuse(`Refused on ${tv.id}: ${fp}.`);
    return withLock(tv, async () => {
      const serial = await ready(tv);
      await guard(tv, serial, a.force);
      audit({ tool: 'files_push', tv: tv.id, args: { name: a.name, path: a.path, bytes: st.size, force: a.force === true } });
      await adb.push(serial, src, a.path);
      return ok(`${tv.id}: pushed ${a.name} (${st.size} bytes) to ${a.path}.`);
    });
  };

  // ---- jobs
  H.frame_test = async (a, ctx) => {
    const tv = tvOf(a.tv);
    if (!PROCESS.test(String(a.process || ''))) refuse('process must be a package or package:process (gfxinfo needs the process that draws).');
    const keys = checkSeq(tv, a.keys);
    const iv = intervalOf(a.interval_ms);
    const settle = a.settle_ms === undefined ? 1500 : a.settle_ms;
    if (!Number.isInteger(settle) || settle < 300 || settle > 20000) refuse('settle_ms must be 300-20000.');
    const estMs = keys.length * (iv + 400) + settle + 3000;
    const j = startJob('frame_test', tv, async () => {
      const serial = await ready(tv);
      if (keys.length) {
        await guard(tv, serial, a.force, { input: { kind: 'key', keys } });
        if (!rateOk(tv, keys.length, iv)) refuse(`Too many keys for ${tv.id}: earlier keys still hold its key time (about ${keyWait(tv)} s more). Wait and try again.`);
      }
      if (keys.length) audit({ tool: 'frame_test', tv: tv.id, args: { process: a.process, keys: keys.length, interval_ms: iv } });
      const script = [`dumpsys gfxinfo ${shq(a.process)} reset >/dev/null 2>&1`, keys.length ? keyScript(keys, iv) : '',
        `sleep ${(settle / 1000).toFixed(2)}`, `dumpsys gfxinfo ${shq(a.process)}`].filter(Boolean).join('; ');
      const r = await sh(tv, serial, script, { timeoutMs: estMs + 20_000 });
      const g = parseGfxinfo(r.out);
      if (!g.ok) return fail(`${tv.id} ${a.process}: ${g.error}`);
      return ok(`${tv.id} ${a.process}, ${keys.length} keys every ${iv} ms, settle ${settle} ms: ${gfxLine(g)}\n${json(g)}`);
    });
    return awaitJob(j, ctx.deadline);
  };

  H.webview_trace = async (a, ctx) => {
    const tv = tvOf(a.tv);
    const pkg = opts.webviewPackage;
    if (!pkg || !PACKAGE.test(pkg)) refuse('No webview_package is set in the app options.');
    const secs = a.seconds === undefined ? 5 : a.seconds;
    if (!Number.isInteger(secs) || secs < 2 || secs > 20) refuse('seconds must be 2-20.');
    const keys = checkSeq(tv, a.keys); const iv = intervalOf(a.interval_ms);
    const j = startJob('webview_trace', tv, async () => {
      const serial = await ready(tv);
      if (keys.length) {
        await guard(tv, serial, a.force, { input: { kind: 'key', keys } });
        if (!rateOk(tv, keys.length, iv)) refuse(`Too many keys for ${tv.id}: earlier keys still hold its key time (about ${keyWait(tv)} s more). Wait and try again.`);
      }
      const pid = (await sh(tv, serial, `pidof ${shq(pkg)}`)).out.trim().split(/\s+/)[0];
      if (!/^\d+$/.test(pid || '')) return fail(`${tv.id}: ${pkg} is not running. Open it first (launch), then trace.`);
      const sock = `webview_devtools_remote_${pid}`;
      const unix = (await sh(tv, serial, `grep -c '@${sock}$' /proc/net/unix`)).out.trim();
      if (unix === '0' || unix === '') {
        return fail(`${tv.id}: the DevTools socket @${sock} is missing: ${pkg} has not switched WebView debugging on. `
          + 'It does that only while its debug flag is set (see README, WebView tracing). Nothing was traced.');
      }
      const port = await adb.forward(serial, `localabstract:${sock}`);
      let cdp = null;
      try {
        const target = await pageTarget(port);
        if (!target) return fail(`${tv.id}: no debuggable page in ${pkg}.`);
        cdp = await Cdp.open(target.url);
        if (keys.length) audit({ tool: 'webview_trace', tv: tv.id, args: { keys: keys.length, seconds: secs } });
        const { events, before, after } = await recordTrace(cdp, { ms: secs * 1000,
          during: async () => { if (keys.length) { await sleep(500); await sh(tv, serial, keyScript(keys, iv), { timeoutMs: keys.length * (iv + 1500) + 5000 }); } } });
        const sum = summarizeTrace(events, before, after);
        let saved = '';
        if (dirs.traces) {
          const f = path.join(dirs.traces, `webview-${tv.id}-${stamp()}.json`);
          fs.writeFileSync(f, JSON.stringify({ traceEvents: events, metadata: { tv: tv.id, package: pkg, page: target.title } }), { mode: 0o644 });
          keepNewest(dirs.traces, 20); saved = `\nRaw trace (open in ui.perfetto.dev or Chrome DevTools): ${f}`;
        }
        return ok(`${tv.id} ${pkg} "${target.title}", ${secs} s, ${keys.length} keys:\n${json(sum)}${saved}`);
      } finally { if (cdp) cdp.close(); await adb.forwardRemove(serial, port); }
    });
    return awaitJob(j, ctx.deadline);
  };

  H.perfetto_trace = async (a, ctx) => {
    const tv = tvOf(a.tv);
    const secs = a.seconds === undefined ? 8 : a.seconds;
    if (!Number.isInteger(secs) || secs < 2 || secs > 20) refuse('seconds must be 2-20.');
    const apps = a.apps === undefined ? [] : a.apps;
    if (!Array.isArray(apps) || apps.length > 5 || !apps.every((x) => PACKAGE.test(String(x)))) refuse('apps: up to 5 package names.');
    const keys = checkSeq(tv, a.keys); const iv = intervalOf(a.interval_ms);
    const j = startJob('perfetto_trace', tv, async () => {
      const serial = await ready(tv);
      if (keys.length) {
        await guard(tv, serial, a.force, { input: { kind: 'key', keys } });
        if (!rateOk(tv, keys.length, iv)) refuse(`Too many keys for ${tv.id}: earlier keys still hold its key time (about ${keyWait(tv)} s more). Wait and try again.`);
      }
      const sdk = Number((await sh(tv, serial, 'getprop ro.build.version.sdk')).out.trim());
      if (!(sdk >= 30)) return fail(`${tv.id}: Android SDK ${sdk || '?'}; Perfetto tracing here needs Android 11 (SDK 30) or newer.`);
      const name = `tvc-${stamp()}.pftrace`;
      const remote = `/data/misc/perfetto-traces/${name}`;
      if (keys.length) audit({ tool: 'perfetto_trace', tv: tv.id, args: { keys: keys.length, seconds: secs } });
      const rec = sh(tv, serial, `perfetto --txt -c - -o ${remote} >/dev/null 2>&1; echo rc=$?`, { input: perfettoConfig({ ms: secs * 1000, apps }), timeoutMs: secs * 1000 + 30_000 });
      if (keys.length) { await sleep(1500); await sh(tv, serial, keyScript(keys, iv), { timeoutMs: keys.length * (iv + 1500) + 5000 }); }
      const rr = await rec;
      if (!/rc=0/.test(rr.out)) return fail(`${tv.id}: perfetto did not finish (${rr.out.trim().slice(0, 120)}).`);
      const local = path.join(dirs.traces, `perfetto-${tv.id}-${stamp()}.pftrace`);
      try { await adb.pull(serial, remote, local); } finally { await sh(tv, serial, `rm -f ${remote}`).catch(() => {}); }
      keepNewest(dirs.traces, 20);
      const size = fs.statSync(local).size;
      if (!(await traceProcessorAvailable())) return ok(`${tv.id}: trace saved (${size} bytes): ${local}. Analysis unavailable (trace_processor is not installed or does not run here); open the file in ui.perfetto.dev.`);
      try {
        const sum = await analyse(local, apps, path.join(dirs.tmp, `q-${crypto.randomBytes(4).toString('hex')}.sql`));
        const note = sum.length ? '' : (sdk < 31 ? ' (no frame timeline: it needs Android 12+)' : ' (no frames recorded: was anything drawing?)');
        return ok(`${tv.id}: ${secs} s, ${keys.length} keys, SDK ${sdk}. Trace: ${local}\nPer app (janky excludes Buffer Stuffing)${note}:\n${json(sum.slice(0, 15))}`);
      } catch (e) {
        return ok(`${tv.id}: trace saved: ${local}. Analysis failed: ${String(e.message).slice(0, 200)}.`);
      }
    });
    return awaitJob(j, ctx.deadline);
  };

  H.install_apk = async (a, ctx) => {
    const tv = tvOf(a.tv);
    if (!SHA256.test(String(a.sha256 || ''))) refuse('sha256 must be 64 lowercase hex characters.');
    if ((a.url === undefined) === (a.share_file === undefined)) refuse('Give url or share_file (one of them).');
    if (a.url !== undefined) { const p = apkUrlProblem(a.url, opts.apkHosts); if (p) refuse(`URL refused: ${p}.`); }
    if (a.share_file !== undefined && !(SHARE_NAME.test(String(a.share_file)) && a.share_file.endsWith('.apk'))) refuse('share_file must be a plain .apk file name in /share/tmp.');
    const j = startJob('install_apk', tv, async () => {
      const serial = await ready(tv);
      await guard(tv, serial, a.force);
      const local = path.join(dirs.tmp, `apk-${crypto.randomBytes(6).toString('hex')}.apk`);
      const remote = `/data/local/tmp/tvc-${crypto.randomBytes(4).toString('hex')}.apk`;
      try {
        if (a.url) await download(a.url, local);
        else {
          const src = path.join(dirs.apkSrc, a.share_file);
          let st; try { st = fs.lstatSync(src); } catch { return fail(`no ${a.share_file} in /share/tmp.`); }
          if (!st.isFile()) return fail('share_file must be a plain file (no links).');
          if (st.size > (opts.maxApkMb || 300) * 1048576) return fail('APK too large.');
          fs.copyFileSync(src, local, fs.constants.COPYFILE_EXCL);
        }
        const got = await hashFile(local);
        if (got !== a.sha256) return fail(`sha256 mismatch: the file is ${got}, not ${a.sha256}. Nothing installed.`);
        audit({ tool: 'install_apk', tv: tv.id, args: { url: a.url, share_file: a.share_file, sha256: a.sha256, downgrade: a.downgrade === true, force: a.force === true } });
        await adb.push(serial, local, remote);
        const r = await sh(tv, serial, `pm install -r ${a.downgrade === true ? '-d ' : ''}${remote}`, { timeoutMs: 120_000 });
        return /Success/.test(r.out) ? ok(`${tv.id}: installed (sha256 ${a.sha256.slice(0, 12)}…): ${r.out.trim().slice(0, 200)}`)
          : fail(`${tv.id}: pm install said: ${redact(r.out).trim().slice(0, 300)}`);
      } finally {
        fs.rmSync(local, { force: true, recursive: true });
        await sh(tv, serial, `rm -f ${remote}`).catch(() => {});
      }
    });
    return awaitJob(j, ctx.deadline);
  };

  /** Download with every redirect hop re-checked against the allowlist; size-capped. */
  async function download(url, dest) {
    let u = url;
    const max = (opts.maxApkMb || 300) * 1048576;
    for (let hop = 0; hop < 6; hop++) {
      const p = apkUrlProblem(u, opts.apkHosts); if (p) refuse(`redirect refused: ${p}.`);
      const r = await doFetch(u, { redirect: 'manual', signal: AbortSignal.timeout(180_000) });
      if ([301, 302, 303, 307, 308].includes(r.status)) { u = new URL(r.headers.get('location'), u).href; continue; }
      if (r.status !== 200) refuse(`download HTTP ${r.status}.`);
      if (Number(r.headers.get('content-length') || 0) > max) refuse('APK larger than max_apk_mb.');
      const fd = fs.openSync(dest, 'wx', 0o600);
      let n = 0;
      try {
        for await (const c of r.body) { n += c.length; if (n > max) refuse('APK larger than max_apk_mb.'); fs.writeSync(fd, c); }
      } finally { fs.closeSync(fd); }
      return;
    }
    refuse('too many redirects.');
  }

  H.job_result = async (a, ctx) => {
    const j = jobs.get(String(a.job || ''));
    if (!j) refuse('No such job (jobs are kept 30 minutes after they finish).');
    return awaitJob(j, ctx.deadline);
  };

  /**
   * TVs that went to sleep some other way (remote, timeout), every few minutes: hdmi_control_enabled goes back. It sends
   * no key and never switches hdmi_cec_enabled on (review F1: nobody is there to look at the TV set first); that one stays
   * off and list_tvs shows it.
   */
  async function housekeeping() {
    for (const id of Object.keys(cecPending)) {
      const tv = byId.get(id);
      if (!tv || tv.problem || cecPending[id].value === undefined) continue;
      const l = locks.get(id);
      if (l && l.depth) continue;
      // Review F5: inside the TV's lock, and restoreCec re-reads the state there.
      try { const m = (await withLock(tv, async () => restoreCec(tv, await ready(tv)))).text; if (/back to/.test(m)) log(`${id}:${m}`); } catch { /* try next time */ }
    }
  }

  return {
    list: TOOL_DEFS,
    housekeeping,
    async call(name, args, ctx = {}) {
      if (!TOOL_NAMES.has(name)) return fail(`Tool "${String(name).slice(0, 40)}" is not available in TV Control.`);
      const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
      if (JSON.stringify(a).length > 8000) return fail('Arguments too large.');
      const known = new Set(Object.keys(TOOL_DEFS.find((t) => t.name === name).inputSchema.properties));
      const extra = Object.keys(a).filter((k) => !known.has(k));
      if (extra.length) return fail(`Unknown argument(s): ${extra.slice(0, 5).join(', ').slice(0, 100)}.`);
      const c = { deadline: ctx.deadline || Date.now() + 25_000 };
      try { return await H[name](a, c); } catch (e) {
        if (e instanceof Refusal) return fail(e.message);
        log(`${name} failed: ${String(e.message).slice(0, 200)}`);
        return fail(`${name} failed: ${String(e.message).slice(0, 300)}`);
      }
    },
  };
}

/** sha256 of a file, streamed (APKs can be hundreds of MB). */
export function hashFile(f) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(f).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

/** Keep the newest n regular files in a folder (screenshots, traces written by this app only). */
export function keepNewest(dir, n) {
  try {
    const files = fs.readdirSync(dir).filter((f) => !f.startsWith('.') && !f.startsWith('latest-')).map((f) => ({ f, s: fs.lstatSync(path.join(dir, f)) }))
      .filter((x) => x.s.isFile()).sort((a, b) => b.s.mtimeMs - a.s.mtimeMs);
    for (const x of files.slice(n)) fs.rmSync(path.join(dir, x.f), { force: true, recursive: true });
  } catch { /* best effort */ }
}
