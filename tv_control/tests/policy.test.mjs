// Policy rules, one test per rule. Run from ha-config: node --test addons/tv_control/tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  keyName, checkKey, inUse, hostProblem, normaliseTvs, neverTouch, parseNeverList, confirmProblem,
  okProblem, asleepInputProblem, settingProblem, tvPathProblem, apkUrlProblem, textProblem, shq, parseLan, NAV_KEYS,
  PANEL_SAFE_KEYS, panelProblem,
} from '../rootfs/tvc/policy.mjs';
import { parseState } from '../rootfs/tvc/parse.mjs';
import { FIX, lan, tsip } from './fakeadb.mjs';

const streamer = { id: 'streamer', rules: ['no_home', 'guarded_wake'] };
const tcl = { id: 'tcl', rules: ['no_sleep'] };
const plain = { id: 'haier', rules: [] };

test('key allowlist: names, KEYCODE_ prefix, unknown and POWER refused', () => {
  assert.equal(keyName('dpad_up'), 'DPAD_UP');
  assert.equal(keyName('KEYCODE_MEDIA_PLAY_PAUSE'), 'PLAY_PAUSE');
  assert.equal(keyName('7'), '7');
  assert.equal(keyName('POWER'), null);
  assert.equal(keyName('KEYCODE_POWER'), null);
  assert.match(checkKey(plain, 'REBOOT'), /Unknown key/);
  assert.equal(checkKey(plain, 'BACK'), null);
  assert.ok(!NAV_KEYS.includes('HOME') && !NAV_KEYS.includes('WAKEUP') && !NAV_KEYS.includes('VOLUME_UP'));
});

test('repeat 1-20, long press not for WAKEUP/SLEEP', () => {
  assert.equal(checkKey(plain, 'DPAD_DOWN', { repeat: 20 }), null);
  assert.match(checkKey(plain, 'DPAD_DOWN', { repeat: 21 }), /repeat/);
  assert.match(checkKey(plain, 'DPAD_DOWN', { repeat: 0 }), /repeat/);
  assert.match(checkKey(plain, 'SLEEP', { long: true }), /once/);
});

test('no_home: HOME is never sent to the room TV (no flag overrides it)', () => {
  assert.match(checkKey(streamer, 'HOME'), /never sent/);
  assert.match(checkKey(streamer, 'KEYCODE_HOME', { wake: true }), /never sent/);
  assert.equal(checkKey(plain, 'HOME'), null);
});

test('no_sleep: SLEEP is never sent to the family-floor TV', () => {
  assert.match(checkKey(tcl, 'SLEEP'), /never sent/);
  assert.equal(checkKey(streamer, 'SLEEP'), null);
});

test('guarded_wake: WAKEUP needs wake: true', () => {
  assert.match(checkKey(streamer, 'WAKEUP'), /wake: true/);
  assert.equal(checkKey(streamer, 'WAKEUP', { wake: true }), null);
  assert.equal(checkKey(plain, 'WAKEUP'), null);
});

test('in use: playing, paused while awake, foreign app in front; idle when asleep, dreaming or on the launcher', () => {
  const idle = ['com.example.home', 'com.neilturner.aerialviews'];
  const asleep = parseState(FIX('state-asleep-paused.txt'));
  assert.equal(asleep.screen, 'Asleep');
  assert.equal(inUse(asleep, idle).inUse, false, 'paused leftovers on a sleeping TV are not a viewer');
  const playing = parseState(FIX('state-awake-playing.txt'));
  assert.equal(inUse(playing, idle).inUse, true);
  assert.match(inUse(playing, idle).why, /playing/);
  assert.equal(inUse(parseState(FIX('state-awake-home.txt')), idle).inUse, false);
  assert.equal(inUse(parseState(FIX('state-dreaming.txt')), idle).inUse, false);
  const pausedAwake = { reachable: true, screen: 'Awake', focus: 'com.example.home', media: [{ pkg: 'com.stremio.one', state: 2 }] };
  assert.equal(inUse(pausedAwake, idle).inUse, true);
  const foreign = { reachable: true, screen: 'Awake', focus: 'com.netflix.ninja', media: [] };
  assert.equal(inUse(foreign, idle).inUse, true);
  assert.equal(inUse({ reachable: true, screen: 'Asleep', media: [{ pkg: 'x.y', state: 3 }] }, idle).inUse, true, 'audio playing with the screen off is in use');
  assert.equal(inUse({ reachable: false }, idle).inUse, true, 'unknown counts as in use');
  assert.equal(inUse({ reachable: true, screen: 'weird', media: [] }, idle).inUse, true);
  assert.equal(inUse({ reachable: true, screen: 'Awake', focus: 'io.example.panel', media: [] }, ['io.example.']).inUse, false, 'prefix entries');
  assert.equal(inUse({ reachable: true, screen: 'Awake', focus: null, media: [] }, idle).inUse, true, 'F4: unknown focus while awake');
  assert.equal(inUse({ reachable: true, screen: 'Awake', focus: 'com.android.tv.settings', media: [] }).inUse, true, 'F12: TV Settings is not idle');
});

test('host validation: home LAN only for home TVs, tailnet only for away TVs', () => {
  const L = '192.168.1.0/24';
  assert.equal(hostProblem(lan(120), { lan: L }), null);
  assert.match(hostProblem(['192', '168', '20', '20'].join('.'), { lan: L }), /not inside/);
  assert.match(hostProblem(['10', '0', '0', '5'].join('.'), { lan: L }), /not inside/);
  assert.match(hostProblem(lan(255), { lan: L }), /broadcast/);
  assert.match(hostProblem(lan(0), { lan: L }), /broadcast/);
  assert.match(hostProblem('tv.local', { lan: L }), /IPv4/);
  assert.match(hostProblem(tsip(2, 3), { lan: L }), /not inside/);
  assert.match(hostProblem('', { lan: L }), /no host/);
  assert.equal(hostProblem(tsip(2, 3), { away: true }), null);
  assert.match(hostProblem([100, 100, 100, 100].join('.'), { away: true }), /DNS/);
  assert.match(hostProblem(lan(9), { away: true }), /tailnet/);
  assert.match(hostProblem('8.8.8.8', { away: true }), /tailnet/);
  assert.equal(hostProblem(['tv-one', 'tail1234', 'ts', 'net'].join('.'), { away: true }), null);
  assert.match(hostProblem('evil.example.com', { away: true }), /tailnet/);
  assert.match(hostProblem(['a', 'b', 'c', 'ts', 'net'].join('.'), { away: true }), /tailnet/);
  assert.match(hostProblem(lan(5), { lan: '8.8.8.0/24' }), /private range/);
  assert.equal(parseLan('192.168.1.0/24').bits, 24);
  assert.equal(parseLan(`${lan(7)}/24`), null, 'host bits set');
  assert.equal(parseLan('192.168.0.0/8'), null, 'wider than the private block');
});

test('tvs option: bad entries are marked, not dropped; duplicates refused', () => {
  const tvs = normaliseTvs([
    { id: 'a', host: lan(10), rules: ['no_home', 'bogus'] },
    { id: 'a', host: lan(11) },
    { id: 'b', host: '' },
    { id: 'Bad Id', host: lan(12) },
    { id: 'c', host: tsip(1, 1), away: true },
  ], { lan: '192.168.1.0/24' });
  assert.deepEqual(tvs.map((t) => t.id), ['a', 'a', 'b', 'c']);
  assert.deepEqual(tvs[0].rules, ['no_home']);
  assert.equal(tvs[0].port, 5555);
  assert.equal(tvs[1].problem, 'duplicate id');
  assert.match(tvs[2].problem, /not set up/);
  assert.equal(tvs[3].problem, undefined);
});

test('never-disable: list, prefixes, builtins, the launcher in use', () => {
  const list = parseNeverList(fs.readFileSync(new URL('../rootfs/tvc/never-disable.txt', import.meta.url), 'utf8'));
  assert.ok(list.includes('com.android.shell') && list.includes('com.google.android.gms'));
  assert.match(neverTouch('com.android.shell', { list }), /never-disable/);
  assert.match(neverTouch('com.android.providers.media', { list }), /com\.android\.providers\.\*/);
  assert.match(neverTouch('com.google.android.tungsten.setupwraith', { list: [] }), /never-disable/);
  assert.match(neverTouch('com.google.android.apps.tv.launcherx', { list: [] }), /never-disable/);
  assert.match(neverTouch('com.google.android.gms', { list: [] }), /never-disable/);
  assert.match(neverTouch('com.example.home', { list, homePkg: 'com.example.home' }), /launcher in use/);
  assert.match(neverTouch('io.example.panel', { list, extra: ['io.example.panel'] }), /never-disable/);
  assert.equal(neverTouch('com.tcl.bloat.ads', { list }), null);
  assert.match(neverTouch('com.x;reboot', { list }), /not a package/);
});

test('confirm echo must repeat the exact name', () => {
  assert.match(confirmProblem(undefined, 'com.a.b'), /Add confirm/);
  assert.match(confirmProblem('com.a.B', 'com.a.b'), /exactly/);
  assert.match(confirmProblem('yes', 'com.a.b'), /exactly/);
  assert.equal(confirmProblem('com.a.b', 'com.a.b'), null);
});

test('settings allowlist: get and put rules, value patterns, read-only keys', () => {
  assert.equal(settingProblem('global', 'hdmi_control_enabled', 'get'), null);
  assert.equal(settingProblem('global', 'hdmi_control_enabled', 'put', '0'), null);
  assert.match(settingProblem('global', 'hdmi_control_enabled', 'put', '0; reboot'), /must match/);
  assert.match(settingProblem('global', 'adb_enabled', 'get'), /allowlist/);
  assert.match(settingProblem('secure', 'android_id', 'get'), /allowlist/);
  assert.match(settingProblem('global', 'verifier_verify_adb_installs', 'put', '0'), /read only/);
  assert.equal(settingProblem('secure', 'screensaver_components', 'put', 'com.neilturner.aerialviews/.ui.screensaver.DreamActivity'), null);
  assert.match(settingProblem('secure', 'screensaver_components', 'put', 'com.evil/.Dream'), /must match/, 'F6: only known screensavers');
  assert.match(settingProblem('secure', 'enabled_accessibility_services', 'put', 'com.evil/.Svc'), /read only/);
  assert.match(settingProblem('secure', 'accessibility_enabled', 'put', '1'), /read only/);
  assert.match(settingProblem('secure', 'long_press_timeout', 'put', '400'), /read only/);
  assert.match(settingProblem('secure', 'sleep_timeout', 'put', '1000'), /must match/, 'F6: at least a minute');
  assert.equal(settingProblem('secure', 'sleep_timeout', 'put', '-1'), null);
  assert.equal(settingProblem('system', 'screen_off_timeout', 'put', '60000'), null);
  assert.match(settingProblem('global', 'hdmi_control_enabled', 'put', '0', { id: 'streamer', rules: ['guarded_wake'] }), /read only on streamer/);
  assert.match(settingProblem('shell', 'x', 'get'), /namespace/);
});

test('TV paths: /data/local/tmp files and the own apps\' files folders only', () => {
  const o = { ownPrefix: 'io.example.' };
  assert.equal(tvPathProblem('/data/local/tmp/a.png', o), null);
  assert.equal(tvPathProblem('/sdcard/Android/data/io.example.panel/files/state.json', o), null);
  assert.equal(tvPathProblem('/sdcard/Android/data/io.example.panel/files', { ...o, dir: true }), null);
  assert.match(tvPathProblem('/sdcard/Android/data/io.example.panel/files', o), /not a file/);
  assert.match(tvPathProblem('/sdcard/Android/data/com.other.app/files/x', o), /only/);
  assert.match(tvPathProblem('/data/local/tmp/../../system/x', o), /dot/);
  assert.match(tvPathProblem('/data/local/tmp/a b', o), /odd/);
  assert.match(tvPathProblem('/data/local/tmp/sub/x', o), /directly/);
  assert.match(tvPathProblem('relative/x', o), /absolute/);
  assert.match(tvPathProblem('/sdcard/Android/data/io.example.panel/files/x', { ownPrefix: '' }), /only \/data\/local\/tmp/);
  assert.match(tvPathProblem("/data/local/tmp/a';reboot", o), /odd/);
});

test('APK URLs: GitHub release downloads and HA /local only', () => {
  const hosts = ['github.com', 'objects.githubusercontent.com'];
  assert.equal(apkUrlProblem('https://github.com/o/r/releases/download/v1/a.apk', hosts), null);
  assert.match(apkUrlProblem('https://github.com/o/r/archive/main.zip', hosts), /release downloads/);
  assert.equal(apkUrlProblem('https://objects.githubusercontent.com/x/y', hosts), null);
  assert.equal(apkUrlProblem('http://homeassistant:8123/local/tmp/a.apk', hosts), null);
  assert.match(apkUrlProblem('http://homeassistant:8123/api/x', hosts), /https only/);
  assert.match(apkUrlProblem('http://github.com/o/r/releases/download/v1/a.apk', hosts), /https only/);
  assert.match(apkUrlProblem('https://evil.example/a.apk', hosts), /not on apk_hosts/);
  assert.match(apkUrlProblem(`https://user:pw${'@'}github.com/o/r/releases/download/a`, hosts), /passwords/);
  assert.match(apkUrlProblem('https://github.com:8443/o/r/releases/download/a', hosts), /443/);
});

test('text input and shell quoting', () => {
  assert.equal(textProblem('hello world'), null);
  assert.match(textProblem('100%'), /%/);
  assert.match(textProblem('é'), /ASCII/);
  assert.match(textProblem(''), /1-200/);
  assert.equal(shq("it's"), "'it'\\''s'");
});

test('F6-r2: sleep timers read only on no_sleep / guarded_wake TVs; attentive_timeout at least 4 h elsewhere', () => {
  const tcl = { id: 'tcl', rules: ['no_sleep'] }; const st = { id: 'streamer', rules: ['no_home', 'guarded_wake'] }; const h = { id: 'h', rules: [] };
  for (const [ns, k] of [['system', 'screen_off_timeout'], ['secure', 'sleep_timeout'], ['secure', 'attentive_timeout']]) {
    assert.match(settingProblem(ns, k, 'put', '-1', tcl), /read only/); assert.match(settingProblem(ns, k, 'put', '-1', st), /read only/);
    assert.equal(settingProblem(ns, k, 'get', null, tcl), null);
  }
  assert.equal(settingProblem('system', 'screen_off_timeout', 'put', '600000', h), null);
  assert.match(settingProblem('secure', 'attentive_timeout', 'put', '600000', h), /14400000/);
  assert.equal(settingProblem('secure', 'attentive_timeout', 'put', '14400000', h), null);
  assert.equal(settingProblem('secure', 'attentive_timeout', 'put', '-1', h), null);
});

test('F2-r2: okProblem reads focused window, focused app, screensaver home and recent launch', () => {
  const P = ['io.example.panel']; const now = 100_000;
  const base = { reachable: true, screen: 'Awake', focus: 'com.example.home', currentFocus: 'com.example.home', focusedApp: 'com.example.home', home: 'com.example.home' };
  assert.equal(okProblem(base, P, { now }), null);
  assert.match(okProblem({ ...base, focusedApp: 'io.example.panel' }, P, { now }), /house panel app/);
  assert.match(okProblem({ ...base, currentFocus: 'io.example.panel' }, P, { now }), /house panel app/);
  assert.match(okProblem({ ...base, screen: 'Dreaming', home: 'io.example.panel' }, P, { now }), /screensaver/);
  assert.match(okProblem({ ...base, screen: 'Dozing', home: 'io.example.panel' }, P, { now }), /screensaver/);
  assert.match(okProblem(base, P, { now, lastLaunchAt: now - 4000 }), /5 s/);
  assert.equal(okProblem(base, P, { now, lastLaunchAt: now - 6000 }), null);
  assert.match(okProblem({ ...base, reachable: false }, P, { now }), /could not be read/);
});

test('0.1.2: a guarded TV in its screensaver takes one plain SLEEP and nothing else', () => {
  const dream = parseState(FIX('state-dreaming.txt'));
  const asleep = parseState(FIX('state-asleep-paused.txt'));
  assert.equal(dream.screen, 'Dreaming'); assert.notEqual(asleep.screen, 'Awake');
  assert.equal(asleepInputProblem(streamer, dream, { keys: ['SLEEP'] }), null);
  for (const o of [{ keys: ['SLEEP'], long: true }, { keys: ['SLEEP', 'SLEEP'] }, { keys: ['DPAD_UP'] }, { keys: null }, {}])
    assert.match(asleepInputProblem(streamer, dream, o) || '', /not awake/, JSON.stringify(o));
  for (const st of [asleep, { screen: 'Dozing' }, null])
    assert.match(asleepInputProblem(streamer, st, { keys: ['SLEEP'] }) || '', /not awake/, JSON.stringify(st && st.screen));
  assert.equal(asleepInputProblem(plain, asleep, { keys: ['DPAD_UP'] }), null, 'only guarded_wake TVs are gated');
});

test('0.1.3: WAKEUP is a panel-safe key (a system key, never delivered to the app); long WAKEUP and OK are not', () => {
  const st = { reachable: true, screen: 'Asleep', focus: 'io.example.panel', focusedApp: 'io.example.panel' };
  assert.ok(PANEL_SAFE_KEYS.includes('WAKEUP'));
  assert.equal(panelProblem(st, ['io.example.panel'], { kind: 'key', keys: ['WAKEUP'] }), null);
  assert.match(panelProblem(st, ['io.example.panel'], { kind: 'key', keys: ['WAKEUP'], long: true }) || '', /house panel app/);
  assert.match(panelProblem(st, ['io.example.panel'], { kind: 'key', keys: ['DPAD_CENTER'] }) || '', /house panel app/);
});

test('0.1.9: restoreOnly lets a SLEEP call in only on a guarded TV that is Asleep', () => {
  const tv = { id: 's', rules: ['guarded_wake'] }; const o = { keys: ['SLEEP'], restoreOnly: true };
  assert.equal(asleepInputProblem(tv, { screen: 'Asleep' }, o), null);
  assert.match(asleepInputProblem(tv, { screen: 'Asleep' }, { keys: ['SLEEP'] }), /not awake/);
  assert.match(asleepInputProblem(tv, { screen: 'Dozing' }, o), /not awake/);
  assert.match(asleepInputProblem(tv, null, o), /not awake/);
});

test('0.1.10: a paused AirPlay session behind another app is a leftover; in front, playing, or any other paused app counts', () => {
  const A = 'io.github.jqssun.airplay'; const idle = ['com.example.home'];
  const st = (o) => ({ reachable: true, screen: 'Awake', focus: 'com.example.home', currentFocus: 'com.example.home', focusedApp: 'com.example.home', media: [{ pkg: A, state: 2 }], ...o });
  assert.equal(inUse(st(), idle).inUse, false, 'paused behind the home app');
  assert.equal(inUse(st({ focus: A, currentFocus: A, focusedApp: A }), [...idle, A]).inUse, true, 'paused and in front');
  assert.equal(inUse(st({ focus: 'com.android.systemui', currentFocus: 'com.android.systemui', focusedApp: A }), ['com.android.systemui']).inUse, true, 'under a dialog is still in front');
  assert.equal(inUse(st({ media: [{ pkg: A, state: 3 }] }), idle).inUse, true, 'playing always counts');
  assert.equal(inUse(st({ media: [{ pkg: A, state: 6 }] }), idle).inUse, true, 'buffering always counts');
  assert.equal(inUse(st({ media: [{ pkg: A, state: 2 }, { pkg: 'com.stremio.one', state: 2 }] }), idle).inUse, true, 'another paused app counts');
  assert.equal(inUse(st({ media: [{ pkg: `${A}.x`, state: 2 }] }), idle).inUse, true, 'exact name only');
  assert.equal(inUse(st({ media: [{ pkg: null, state: 2 }] }), idle).inUse, true, 'unknown app counts');
  assert.equal(inUse(st({ focus: null, currentFocus: null, focusedApp: null }), idle).inUse, true, 'unknown front counts');
  assert.equal(inUse(st({ focus: 'com.stremio.one', currentFocus: 'com.stremio.one', focusedApp: 'com.stremio.one' }), idle).inUse, true, 'another app in front still counts');
});
