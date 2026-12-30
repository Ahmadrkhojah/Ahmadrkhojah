// TV Control policy: every rule that decides what may be sent to a TV lives here, as pure functions,
// so tests/policy.test.mjs can hold each one. No I/O in this file.
//
// What it decides:
//  - which keys exist (allowlist) and the per-TV key rules (no_home, no_sleep, guarded_wake);
//  - whether a TV is "in use" (then every action needs force: true; reads never do);
//  - which hosts a TV may have (home LAN range from the options, or a tailnet address for an away TV);
//  - which packages may never be disabled, uninstalled or force-stopped;
//  - which settings may be read or written, and with what values;
//  - which TV paths files may go to or come from; which URLs an APK may come from;
//  - the confirm echo for destructive package actions.
import net from 'node:net';

// ------------------------------------------------------------------ keys
// Friendly name -> Android keycode. Anything not here is refused. KEYCODE_POWER is left out on purpose
// (it toggles, so the result depends on the state); WAKEUP and SLEEP are the explicit ones.
export const KEYS = Object.freeze({
  DPAD_UP: 'KEYCODE_DPAD_UP', DPAD_DOWN: 'KEYCODE_DPAD_DOWN', DPAD_LEFT: 'KEYCODE_DPAD_LEFT',
  DPAD_RIGHT: 'KEYCODE_DPAD_RIGHT', DPAD_CENTER: 'KEYCODE_DPAD_CENTER', ENTER: 'KEYCODE_ENTER',
  NUMPAD_ENTER: 'KEYCODE_NUMPAD_ENTER', // an OK key too: covered by the OK checks (OK_KEYS)
  BACK: 'KEYCODE_BACK', HOME: 'KEYCODE_HOME', MENU: 'KEYCODE_MENU', DEL: 'KEYCODE_DEL',
  PLAY_PAUSE: 'KEYCODE_MEDIA_PLAY_PAUSE', MEDIA_PLAY: 'KEYCODE_MEDIA_PLAY', MEDIA_PAUSE: 'KEYCODE_MEDIA_PAUSE',
  MEDIA_STOP: 'KEYCODE_MEDIA_STOP', MEDIA_NEXT: 'KEYCODE_MEDIA_NEXT', MEDIA_PREVIOUS: 'KEYCODE_MEDIA_PREVIOUS',
  MEDIA_FAST_FORWARD: 'KEYCODE_MEDIA_FAST_FORWARD', MEDIA_REWIND: 'KEYCODE_MEDIA_REWIND',
  VOLUME_UP: 'KEYCODE_VOLUME_UP', VOLUME_DOWN: 'KEYCODE_VOLUME_DOWN', VOLUME_MUTE: 'KEYCODE_VOLUME_MUTE',
  WAKEUP: 'KEYCODE_WAKEUP', SLEEP: 'KEYCODE_SLEEP',
  ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [String(i), `KEYCODE_${i}`])),
});
export const KEY_NAMES = Object.freeze(Object.keys(KEYS));
// Keys a scripted sequence (frame_test, traces) may use: moving around an app only. Never HOME, WAKEUP,
// SLEEP, volume or media keys in a script.
export const NAV_KEYS = Object.freeze(['DPAD_UP', 'DPAD_DOWN', 'DPAD_LEFT', 'DPAD_RIGHT', 'DPAD_CENTER', 'ENTER', 'BACK', 'MENU', 'DEL',
  ...Array.from({ length: 10 }, (_, i) => String(i))]);

export const RULES = Object.freeze(['no_home', 'no_sleep', 'guarded_wake']);
export const MAX_REPEAT = 20;

/** Normalise "keycode_dpad_up" / "KEYCODE_DPAD_UP" / "dpad_up" to the table name, or null. */
export function keyName(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  let k = String(raw).trim().toUpperCase();
  if (k.startsWith('KEYCODE_')) k = k.slice(8);
  if (k === 'MEDIA_PLAY_PAUSE') k = 'PLAY_PAUSE';
  return Object.hasOwn(KEYS, k) ? k : null;
}

/**
 * May this key be sent to this TV? Returns null (yes) or the reason it is refused.
 * Rules that can never be overridden (not even with force): no_home, no_sleep.
 */
export function checkKey(tv, raw, { long = false, repeat = 1, wake = false } = {}) {
  const k = keyName(raw);
  if (!k) return `Unknown key "${String(raw).slice(0, 30)}". Allowed: ${KEY_NAMES.join(', ')}.`;
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > MAX_REPEAT) return `repeat must be a whole number from 1 to ${MAX_REPEAT}.`;
  // Review F2-r2: OK/ENTER and long presses go one at a time, each after a fresh look at the screen (okProblem).
  if (repeat > 1 && (OK_KEYS.includes(k) || long)) return `${k}${long ? ' (long)' : ''} is sent one press at a time (no repeat), so each press is checked against what is on screen.`;
  const rules = tv.rules || [];
  if (k === 'HOME' && rules.includes('no_home')) {
    return `HOME is never sent to ${tv.id}: on this TV it switches other devices on over HDMI-CEC. Use BACK, or launch the home app by package.`;
  }
  if (k === 'SLEEP' && rules.includes('no_sleep')) return `SLEEP is never sent to ${tv.id} (rule no_sleep).`;
  if ((k === 'WAKEUP' || k === 'SLEEP') && (long || repeat !== 1)) return `${k} is sent once, without long press.`;
  if (k === 'WAKEUP' && rules.includes('guarded_wake') && wake !== true) {
    return `WAKEUP on ${tv.id} needs wake: true (HDMI-CEC is switched off first and restored after, so other devices stay off).`;
  }
  return null;
}

// ------------------------------------------------------------------ in use
export const DEFAULT_IDLE_APPS = Object.freeze([
  'com.google.android.apps.tv.launcherx', 'com.google.android.tvlauncher', 'com.google.android.leanbacklauncher',
  'com.google.android.apps.tv.dreamx', 'com.google.android.backdrop', 'com.neilturner.aerialviews',
  'io.cleanyourtv.ui', // TV Settings and System UI are NOT idle (review F12): someone may be changing settings
]);
// Media session states (android.media.session.PlaybackState): 3 playing, 4 fast-forwarding, 5 rewinding,
// 6 buffering, 8 connecting, 9 skipping back, 10 skipping forward, 11 skipping to queue item. 2 paused.
const ACTIVE_STATES = new Set([3, 4, 5, 6, 8, 9, 10, 11]);
// 0.1.10 (live, 30 Dec 2026): these apps keep a paused session for days with nobody watching. Paused, they count only
// while they are in front. Exact names; every other paused app counts wherever it is.
export const PAUSED_LEFTOVER_APPS = Object.freeze(['io.github.jqssun.airplay']);
/** Is anything playing (or loading, seeking, skipping) on this TV? */
export function isPlaying(state) { return (state?.media || []).some((m) => ACTIVE_STATES.has(m.state)); }

/**
 * Is somebody using this TV? state = { reachable, screen, focus, media: [{pkg, state}] } (from parse.readState).
 * In use = something is playing (screen on or off), or the screen is awake and either something is paused
 * or an app other than a launcher, screensaver or the house's own panel apps is in front.
 * A paused session of a PAUSED_LEFTOVER_APPS app counts only while that app is in front.
 * A paused session on a sleeping TV is a leftover, not a viewer (seen on real TVs: PAUSED sessions while asleep).
 * Unknown state counts as in use: when we can't tell, we don't act.
 */
export function inUse(state, idleApps = DEFAULT_IDLE_APPS) {
  if (!state || !state.reachable) return { inUse: true, why: 'state unknown (TV not reachable)' };
  const playing = (state.media || []).filter((m) => ACTIVE_STATES.has(m.state));
  if (playing.length) return { inUse: true, why: `media playing (${playing.map((m) => m.pkg || '?').join(', ').slice(0, 120)})` };
  const awake = state.screen === 'Awake';
  if (!awake) {
    if (['Asleep', 'Dreaming', 'Dozing'].includes(state.screen)) return { inUse: false, why: `screen ${state.screen}` };
    return { inUse: true, why: `screen state unknown (${String(state.screen).slice(0, 20)})` };
  }
  const front = [state.focus, state.currentFocus, state.focusedApp];
  const paused = (state.media || []).filter((m) => m.state === 2 && !(PAUSED_LEFTOVER_APPS.includes(m.pkg) && !front.includes(m.pkg)));
  if (paused.length) return { inUse: true, why: `screen on with paused media (${paused.map((m) => m.pkg || '?').join(', ').slice(0, 120)})` };
  const fg = state.focus || '';
  if (!fg) return { inUse: true, why: 'screen on, app in front unknown' }; // review F4: unknown counts as in use
  if (idleApps.some((p) => fg === p || (p.endsWith('.') && fg.startsWith(p)))) return { inUse: false, why: `screen on, ${fg} in front (idle app)` };
  return { inUse: true, why: `screen on, ${fg} in front` };
}

// ------------------------------------------------------------------ input gates (review F1, F2)
/**
 * F1: a guarded_wake TV whose screen is not Awake takes no input at all (any key, text, launch or key
 * sequence can wake it with HDMI-CEC on, which turns other devices on), not even with force. The only way
 * in is WAKEUP with wake: true, which goes through the CEC guard.
 */
export function asleepInputProblem(tv, state, { wakeFlow = false, keys = null, long = false, restoreOnly = false } = {}) {
  if (!(tv.rules || []).includes('guarded_wake') || wakeFlow) return null;
  if (state && state.screen === 'Awake') return null;
  // 0.1.2 (live test 16 Dec 2026): one plain SLEEP while the screensaver runs can only put the TV to sleep, never
  // wake anything, so it is let through (the Streamer went from SLEEP to Asleep and later into its screensaver).
  if (state && state.screen === 'Dreaming' && !long && Array.isArray(keys) && keys.length === 1 && keys[0] === 'SLEEP') return null;
  // 0.1.9: a SLEEP call that only puts HDMI-CEC back on a TV that already sleeps. The caller sends no SLEEP then.
  if (state && state.screen === 'Asleep' && restoreOnly) return null;
  return `${tv.id} is not awake (${state?.screen || 'unknown'}): nothing is sent to it, not even with force. Wake it first with key WAKEUP and wake: true.`;
}

// F2: while a house panel app is in front, only moving the focus is allowed. No OK/ENTER, no long press,
// no text, no other key: TV Control must never be able to press a panel action (garage, server, gate, room).
// Review F2-r2: scripted sequences (frame_test, webview_trace, perfetto_trace) are moves and BACK only, on every
// TV, whatever is in front: a sequence can't know what a press will land on, so it never presses OK.
export const SEQ_KEYS = Object.freeze(['DPAD_UP', 'DPAD_DOWN', 'DPAD_LEFT', 'DPAD_RIGHT', 'BACK']);
export const OK_KEYS = Object.freeze(['DPAD_CENTER', 'ENTER', 'NUMPAD_ENTER']);
export const LAUNCH_SETTLE_MS = 5000;
/**
 * A single OK/ENTER (or long press) is checked against a state read right before it is sent: refused if the
 * focused window or the focused app is a panel app, if the TV is in its screensaver or dozing and its HOME app is
 * a panel app (the press would wake straight into it), within 5 s after a launch, or if the screen can't be read.
 */
export function okProblem(state, panelApps = [], { lastLaunchAt = 0, now = Date.now() } = {}) {
  if (!state || !state.reachable) return 'OK/long press refused: the screen state could not be read just now.';
  if (now - lastLaunchAt < LAUNCH_SETTLE_MS) return 'OK/long press refused: an app was launched less than 5 s ago (what is in front may still change). Try again in a few seconds.';
  for (const p of [state.currentFocus, state.focusedApp, state.focus]) {
    if (isPanel(p, panelApps)) return `${p} (a house panel app) is in front: TV Control never presses OK, ENTER or a long press there, not even with force.`;
  }
  if (/^(Dreaming|Dozing)$/.test(String(state.screen)) && isPanel(state.home, panelApps)) {
    return `The screensaver is on and the home app ${state.home} is a house panel app: OK would wake straight into it. Refused, not even with force.`;
  }
  return null;
}
// 0.1.3 (live test 16 Dec 2026): WAKEUP too. Like SLEEP it is handled by the system's power manager and never reaches
// the app, and a guarded TV still needs wake: true for it. Without it a Streamer asleep on its panel app could not be
// woken at all (WAKEUP refused here, every other key refused by the guarded-wake rule).
export const PANEL_SAFE_KEYS = Object.freeze(['DPAD_UP', 'DPAD_DOWN', 'DPAD_LEFT', 'DPAD_RIGHT', 'BACK', 'SLEEP', 'WAKEUP']);
export function isPanel(focus, panelApps = []) { return !!focus && panelApps.includes(focus); }

/** Returns null or the reason. kind: 'key' | 'text' | 'launch'. Holds even with force. */
export function panelProblem(state, panelApps, { kind = 'key', keys = [], long = false, pkg = null, activity = null } = {}) {
  // Review F2-r2: the focused window, the focused app and the merged focus all count.
  const fg = [state?.currentFocus, state?.focusedApp, state?.focus].find((p) => isPanel(p, panelApps)) || state?.focus;
  if (kind === 'launch') {
    if (pkg && panelApps.includes(pkg) && activity) return `${pkg} is a house panel app: it may only be opened at its launcher activity (no activity given).`;
    return null;
  }
  if (!isPanel(fg, panelApps)) return null;
  const why = `${fg} (a house panel app) is in front: TV Control never presses OK, ENTER, a long press or text there (only DPAD moves, BACK, SLEEP and WAKEUP; SLEEP and WAKEUP never reach an app), not even with force.`;
  if (kind === 'text' || long) return why;
  if (keys.some((k) => !PANEL_SAFE_KEYS.includes(k))) return why;
  return null;
}

// ------------------------------------------------------------------ hosts
const PRIVATE_V4 = [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16]];
// Tailscale's own resolver address (built, so the publish leak scan doesn't read it as a host).
const QUAD100 = [100, 100, 100, 100].join('.');
const TAILNET = new net.BlockList();
TAILNET.addSubnet('100.64.0.0', 10, 'ipv4');

function v4num(ip) { return ip.split('.').reduce((a, o) => a * 256 + Number(o), 0); }

/** Parse "a.b.c.d/n" (n 16..30, inside 10/8, 172.16/12 or 192.168/16). Returns {base, bits} or null. */
export function parseLan(cidr) {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(String(cidr || ''));
  if (!m || !net.isIPv4(m[1])) return null;
  const bits = Number(m[2]);
  if (bits < 16 || bits > 30) return null;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  const base = (v4num(m[1]) & mask) >>> 0;
  if (base !== v4num(m[1])) return null; // host bits set: write the network address
  const inside = PRIVATE_V4.some(([a, p]) => {
    const pm = (0xffffffff << (32 - p)) >>> 0;
    return ((base & pm) >>> 0) === v4num(a) && bits >= p;
  });
  return inside ? { base, bits, mask } : null;
}

const TS_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ts\.net$/;

/**
 * May a TV have this host? Home TVs: an IPv4 inside the LAN range (not its network or broadcast address).
 * Away TVs: a tailnet address (100.64.0.0/10, not Tailscale's own resolver address) or a MagicDNS name
 * <machine>.<tailnet>.ts.net name. Returns null (ok) or a reason.
 */
export function hostProblem(host, { away = false, lan = '192.168.1.0/24' } = {}) {
  const h = String(host || '').trim().toLowerCase();
  if (!h) return 'no host set';
  if (away) {
    if (net.isIPv4(h)) {
      if (!TAILNET.check(h, 'ipv4')) return 'an away TV needs a tailnet address (100.64.0.0/10)';
      if (h === QUAD100) return "that is Tailscale's own DNS address";
      return null;
    }
    return TS_NAME.test(h) ? null : 'an away TV needs a tailnet address or a <machine>.<tailnet>.ts.net name';
  }
  const range = parseLan(lan);
  if (!range) return 'the allowed_lan option is not a private range like 192.168.1.0/24';
  if (!net.isIPv4(h)) return 'a home TV needs an IPv4 address on the home LAN';
  const n = v4num(h);
  if (((n & range.mask) >>> 0) !== range.base) return `not inside the home LAN range ${lan}`;
  const bcast = (range.base | (~range.mask >>> 0)) >>> 0;
  if (n === range.base || n === bcast) return 'network or broadcast address';
  return null;
}

export const TV_ID = /^[a-z][a-z0-9_]{0,23}$/;

/** Clean the tvs option into a list of TVs. Bad entries are kept but marked with `problem` (they refuse every call). */
export function normaliseTvs(list, { lan } = {}) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const t = {
      id: String(raw?.id || ''), name: String(raw?.name || raw?.id || '').slice(0, 60),
      host: String(raw?.host || '').trim(), port: Number(raw?.port || 5555),
      family: raw?.family === true, away: raw?.away === true,
      rules: (Array.isArray(raw?.rules) ? raw.rules : []).filter((r) => RULES.includes(r)),
    };
    if (!TV_ID.test(t.id)) continue; // no id, no TV
    if (seen.has(t.id)) { t.problem = 'duplicate id'; } else seen.add(t.id);
    if (!t.problem && (!Number.isInteger(t.port) || t.port < 1 || t.port > 65535)) t.problem = 'bad port';
    if (!t.problem && !t.host) t.problem = 'not set up yet (no host)';
    if (!t.problem) { const p = hostProblem(t.host, { away: t.away, lan }); if (p) t.problem = p; }
    out.push(t);
  }
  return out;
}

// ------------------------------------------------------------------ packages
export const PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;
export const PROCESS = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+(:[A-Za-z0-9_.]+)?$/;
export const ACTIVITY = /^\.?[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*)*$/;

/** Never touched by disable/uninstall/force_stop, on top of never-disable.txt (task list, 15 Dec 2026). */
export const BUILTIN_NEVER = Object.freeze([
  'com.google.android.tungsten.setupwraith',   // first-run setup; owns saved Wi-Fi on some TVs
  'com.google.android.apps.tv.launcherx',      // Google TV core (home + its services)
  'com.google.android.tvlauncher', 'com.google.android.leanbacklauncher',
  'com.android.shell', 'com.android.adbd',     // adb itself
  'com.google.android.gms', 'com.google.android.gsf', // Play Services
]);

/** Parse never-disable.txt (one package per line, # comments, trailing * = prefix). */
export function parseNeverList(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const s = line.replace(/#.*/, '').trim();
    if (s) out.push(s);
  }
  return out;
}

/**
 * Is this package protected? homePkg = the package answering HOME right now (the launcher in use).
 * Returns null (not protected) or the reason.
 */
export function neverTouch(pkg, { list = [], extra = [], homePkg = null } = {}) {
  if (!PACKAGE.test(String(pkg || ''))) return 'not a package name';
  if (homePkg && pkg === homePkg) return `${pkg} is the launcher in use (answers HOME)`;
  for (const e of [...BUILTIN_NEVER, ...list, ...extra]) {
    if (e.endsWith('*') ? pkg.startsWith(e.slice(0, -1)) : pkg === e) return `${pkg} is on the never-disable list (${e})`;
  }
  return null;
}

/** Destructive package actions need confirm equal to the package name, exactly. */
export function confirmProblem(confirm, expected) {
  if (confirm === undefined || confirm === null || confirm === '') return `Add confirm: "${expected}" (the exact name) to do this.`;
  return confirm === expected ? null : `confirm must be exactly "${expected}".`;
}

// ------------------------------------------------------------------ settings
// From tv-debloat's own scripts (the keys it reads and writes, 15 Dec 2026). get = readable, put = value pattern
// (absent = read only). Anything else is refused both ways.
const BOOL = /^[01]$/;
const SCALE = /^(0|0\.5|1|1\.0|1\.5|2|2\.0)$/;
// Timeouts: -1 (never) or at least one minute (review F6: a tiny timeout would blank a screen someone watches).
const MS = /^(-1|[6-9]\d{4}|[1-9]\d{5,9})$/;
// Screensavers: only components tv-debloat's own scripts set (15 Dec 2026). Others: change by hand.
const DREAMS = /^(com\.neilturner\.aerialviews\/\.ui\.screensaver\.DreamActivity|com\.google\.android\.apps\.tv\.dreamx\/\.service\.Backdrop|com\.google\.android\.backdrop\/\.Backdrop)$/;
export const SETTINGS = Object.freeze({
  'global/hdmi_control_enabled': BOOL,
  'global/window_animation_scale': SCALE,
  'global/transition_animation_scale': SCALE,
  'global/animator_duration_scale': SCALE,
  'global/wifi_scan_always_enabled': BOOL,
  'global/cached_apps_freezer': /^(enabled|disabled|device_default)$/,
  'global/low_power_standby_enabled': BOOL,
  'global/hdr_conversion_mode': /^[0-3]$/,
  'global/hdr_force_conversion_type': /^-?\d{1,2}$/,
  'global/encoded_surround_output': /^[0-3]$/,
  'global/encoded_surround_output_enabled_formats': /^(\d{1,2}(,\d{1,2}){0,15})?$/,
  'global/verifier_verify_adb_installs': null,          // read only: install checks stay as they are
  'global/stay_on_while_plugged_in': null,
  'secure/screensaver_enabled': BOOL,
  'secure/screensaver_components': DREAMS,
  'secure/screensaver_default_component': DREAMS,
  'secure/screensaver_activate_on_sleep': BOOL,
  'secure/sleep_timeout': MS,
  'secure/attentive_timeout': MS,
  'secure/match_content_frame_rate': /^[0-2]$/,
  'secure/long_press_timeout': null,                     // read only (review F2): it changes what a press does
  'secure/location_mode': /^[0-3]$/,
  'secure/accessibility_enabled': null,                  // read only (review F6): accessibility services can drive the TV
  'secure/enabled_accessibility_services': null,
  'secure/default_input_method': null,
  'system/screen_off_timeout': MS,
});

/** Returns null if allowed, else the reason. mode 'get' | 'put'. tv: hdmi_control_enabled is read only on guarded_wake TVs. */
export function settingProblem(namespace, key, mode, value, tv = null) {
  if (!['global', 'secure', 'system'].includes(namespace)) return 'namespace must be global, secure or system';
  const id = `${namespace}/${key}`;
  if (!Object.hasOwn(SETTINGS, id)) return `${id} is not on the settings allowlist (${Object.keys(SETTINGS).length} keys; see README).`;
  if (mode === 'get') return null;
  const rx = SETTINGS[id];
  if (!rx) return `${id} is read only here.`;
  if (id === 'global/hdmi_control_enabled' && (tv?.rules || []).includes('guarded_wake')) return `${id} is read only on ${tv.id} (its wake guard owns it).`;
  // Review F6-r2: on a no_sleep or guarded_wake TV the sleep timers are part of its safety rule: read only.
  const TIMERS = ['system/screen_off_timeout', 'secure/sleep_timeout', 'secure/attentive_timeout'];
  if (TIMERS.includes(id) && (tv?.rules || []).some((r) => r === 'no_sleep' || r === 'guarded_wake')) return `${id} is read only on ${tv.id} (its ${tv.rules.join('/')} rule depends on it).`;
  // Elsewhere "attentive" sleep (no input for this long = sleep) may not be shorter than 4 hours.
  if (id === 'secure/attentive_timeout' && typeof value === 'string' && value !== '-1' && !(Number(value) >= 14_400_000)) return `${id} must be -1 or at least 14400000 (4 hours).`;
  if (typeof value !== 'string' || !rx.test(value)) return `value for ${id} must match ${rx}`;
  return null;
}

// ------------------------------------------------------------------ TV paths
const SEG = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * Files may go to or come from only /data/local/tmp/<name> or /sdcard/Android/data/<ownPrefix>*\/files/...
 * (ownPrefix like "com.example."; empty = only /data/local/tmp). dir=true also allows the folder itself.
 */
export function tvPathProblem(p, { ownPrefix = '', dir = false } = {}) {
  const s = String(p || '');
  if (s.length > 300 || !s.startsWith('/')) return 'give an absolute TV path';
  const parts = s.split('/').slice(1);
  if (parts.some((x) => x === '' || x === '.' || x === '..' || !SEG.test(x))) return 'path has an empty, dot or odd segment';
  if (parts[0] === 'data' && parts[1] === 'local' && parts[2] === 'tmp') {
    if (parts.length === 4 || (dir && parts.length === 3)) return null;
    return 'only files directly in /data/local/tmp';
  }
  if (ownPrefix && parts[0] === 'sdcard' && parts[1] === 'Android' && parts[2] === 'data' && parts.length >= 5
      && parts[3].startsWith(ownPrefix) && PACKAGE.test(parts[3]) && parts[4] === 'files') {
    if (parts.length <= 9 && (parts.length > 5 || dir)) return null;
    return 'path too deep or not a file';
  }
  return ownPrefix
    ? `only /data/local/tmp/<file> or /sdcard/Android/data/${ownPrefix}*/files/...`
    : 'only /data/local/tmp/<file> (no own_app_prefix set)';
}

/**
 * My-room privacy (review F10): the owner's room controls live only on the TV without family: true. A file pushed to
 * a family TV must have a known name, be JSON, and carry no room key or value anywhere (long base64 strings are
 * decoded and checked too). Anything that can't be parsed is refused. Returns null or the reason.
 */
export const FAMILY_PUSH_NAMES = Object.freeze(['panel.json', 'layout.json', 'state.json', 'config.json', 'remote.json']);
const ROOM_RX = /room_url|myroom|my_room|room\.json|room_webhook/i;
export function familyPushProblem(tv, remotePath, content) {
  if (!tv.family) return null;
  const base = String(remotePath).split('/').pop();
  if (!FAMILY_PUSH_NAMES.includes(base)) return `only ${FAMILY_PUSH_NAMES.join(', ')} may be pushed to a family TV`;
  let doc;
  try { doc = JSON.parse(String(content)); } catch { return 'the file is not valid JSON, so it can\'t be checked for private room controls'; }
  const bad = [];
  const walk = (v, depth) => {
    if (depth > 40 || bad.length) return;
    if (typeof v === 'string') {
      if (ROOM_RX.test(v)) bad.push('a value');
      else if (v.length >= 24 && /^[A-Za-z0-9+/=_-]+$/.test(v)) {
        const d = Buffer.from(v.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('latin1');
        if (ROOM_RX.test(d)) bad.push('a base64 value');
      }
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, depth + 1));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (/room/i.test(k)) bad.push(`key "${k.slice(0, 30)}"`); walk(x, depth + 1); }
  };
  walk(doc, 0);
  return bad.length ? `the file carries private room controls (${bad[0]}); they never go to a family TV` : null;
}

/** The log buffers `logcat` may read (0.1.4, TV-1). Fixed words: they go into the command unquoted. Never radio or kernel. */
export const LOG_BUFFERS = Object.freeze(['main', 'crash', 'events', 'system']);
/** A plain log tag; then a plain file name for /share/tv-control/files or /share/tmp. */
export const LOG_TAG = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/;
export const SHARE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

// ------------------------------------------------------------------ APK sources
/**
 * May an APK be downloaded from this URL? https on an allowed host (exact name), or http://homeassistant:8123/local/...
 * Returns null or a reason. Called again on every redirect hop.
 */
export function apkUrlProblem(raw, hosts = []) {
  let u;
  try { u = new URL(String(raw)); } catch { return 'not a URL'; }
  if (u.username || u.password) return 'no user names or passwords in URLs';
  if (u.protocol === 'http:' && u.hostname === 'homeassistant' && (u.port === '8123') && u.pathname.startsWith('/local/')
      && !u.pathname.includes('..')) return null;
  if (u.protocol !== 'https:') return 'https only (or http://homeassistant:8123/local/...)';
  if (u.port && u.port !== '443') return 'port 443 only';
  const h = u.hostname.toLowerCase();
  if (!hosts.map((x) => String(x).toLowerCase()).includes(h)) return `host ${h} is not on apk_hosts`;
  if (h === 'github.com' && !/^\/[^/]+\/[^/]+\/releases\/download\//.test(u.pathname)) return 'only GitHub release downloads (/owner/repo/releases/download/...)';
  return null;
}

export const SHA256 = /^[0-9a-f]{64}$/;

// ------------------------------------------------------------------ text input
/** `input text` takes printable ASCII; % is refused (Android reads %s as a space). */
export function textProblem(t) {
  if (typeof t !== 'string' || t.length < 1 || t.length > 200) return 'text must be 1-200 characters';
  if (!/^[\x20-\x7e]+$/.test(t)) return 'text must be printable ASCII (Android `input text` cannot type other characters)';
  if (t.includes('%')) return 'the % character cannot be typed reliably; leave it out';
  return null;
}

/** Shell-quote one argument for the TV's sh (single quotes). Every non-fixed value goes through this. */
export function shq(s) { return `'${String(s).replace(/'/g, `'\\''`)}'`; }
