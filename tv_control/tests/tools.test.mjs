// Tool behaviour against the fake adb: what is sent, what is refused, what is audited.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createTools, TOOL_DEFS } from '../rootfs/tvc/tools.mjs';
import { normaliseTvs, parseNeverList } from '../rootfs/tvc/policy.mjs';
import { encodePng } from '../rootfs/tvc/png.mjs';
import { fakeAdb, lan, tsip, tmpDirs } from './fakeadb.mjs';

const S = `${lan(120)}:5555`; const T = `${lan(128)}:5555`; const H = `${lan(175)}:5555`;
const neverList = parseNeverList(fs.readFileSync(new URL('../rootfs/tvc/never-disable.txt', import.meta.url), 'utf8'));

function setup(tvState = {}, extra = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tvc-'));
  const dirs = tmpDirs(base);
  const tvs = normaliseTvs([
    { id: 'streamer', host: lan(120), rules: ['no_home', 'guarded_wake'] },
    { id: 'tcl', host: lan(128), family: true, rules: ['no_sleep'] },
    { id: 'haier', host: lan(175), family: true },
    { id: 'away', host: tsip(7, 9), away: true, family: true },
    { id: 'stick', host: '' },
  ], { lan: '192.168.1.0/24' });
  const fa = fakeAdb({
    [S]: { state: 'device', screen: 'state-asleep-paused.txt', settings: { 'global/hdmi_control_enabled': '1' }, sleepTo: 'state-asleep-paused.txt', wakeTo: 'state-awake-home.txt', ...tvState[S] },
    [T]: { state: 'device', screen: 'state-awake-playing.txt', ...tvState[T] },
    [H]: { state: 'missing', afterConnect: 'device', screen: 'state-awake-home.txt', packages: ['com.example.bloat', 'com.android.shell', 'com.example.home', 'com.google.android.tvrecommendations'],
      system: ['com.android.shell', 'com.google.android.tvrecommendations'], ...tvState[H] },
    '127.0.0.1:15601': { state: 'unauthorized', screen: 'state-awake-home.txt', ...tvState.away },
  }, extra.fake);
  const audits = [];
  const tools = createTools({
    adb: fa.adb, tvs, dirs, relays: extra.relays ?? { away: 15601 }, houseKey: extra.houseKey ?? true,
    audit: (e) => audits.push(e), sleep: extra.sleep || (async () => {}), fetch: extra.fetch,
    opts: { idleApps: ['com.example.home'], panelApps: ['io.example.panel'], neverList, neverExtra: ['io.example.panel'], ownPrefix: 'io.example.', webviewPackage: 'io.example.panel',
      apkHosts: ['github.com'], requireHouseKey: true, ...extra.opts },
  });
  return { tools, fa, audits, dirs };
}
const txt = (r) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');

test('HOME on the room TV is refused before anything reaches it', async () => {
  const { tools, fa } = setup();
  const r = await tools.call('key', { tv: 'streamer', key: 'HOME', force: true });
  assert.equal(r.isError, true); assert.match(txt(r), /never sent/);
  assert.equal(fa.calls.length, 0);
});

test('SLEEP on the TCL is refused', async () => {
  const { tools, fa } = setup();
  const r = await tools.call('key', { tv: 'tcl', key: 'SLEEP', force: true });
  assert.equal(r.isError, true); assert.match(txt(r), /never sent/);
  assert.equal(fa.calls.length, 0);
});

test('a TV in use refuses actions without force; reads still work', async () => {
  const { tools, fa } = setup();
  const r = await tools.call('key', { tv: 'tcl', key: 'DPAD_UP' });
  assert.equal(r.isError, true); assert.match(txt(r), /in use \(media playing/);
  assert.ok(!fa.shells(T).some((c) => c.startsWith('input')));
  const g = await tools.call('settings_get', { tv: 'tcl', namespace: 'global', key: 'hdmi_control_enabled' });
  assert.equal(g.isError, false);
  const ok2 = await tools.call('key', { tv: 'tcl', key: 'DPAD_UP', force: true });
  assert.equal(ok2.isError, false, txt(ok2));
  assert.ok(fa.shells(T).includes('input keyevent KEYCODE_DPAD_UP'));
});

test('guarded WAKEUP: CEC off and checked first, held until SLEEP, then restored', async () => {
  const { tools, fa, dirs } = setup();
  const no = await tools.call('key', { tv: 'streamer', key: 'WAKEUP' });
  assert.match(txt(no), /wake: true/);
  const r = await tools.call('key', { tv: 'streamer', key: 'WAKEUP', wake: true });
  assert.equal(r.isError, false, txt(r));
  const sh = fa.shells(S).filter((c) => !c.startsWith('echo @@'));
  const iPut0 = sh.indexOf('settings put global hdmi_control_enabled 0');
  const iWake = sh.indexOf('input keyevent KEYCODE_WAKEUP');
  assert.ok(iPut0 >= 0 && iWake > iPut0, `CEC off before wake: ${sh.join(' | ')}`);
  assert.equal(sh[iPut0 + 1], 'settings get global hdmi_control_enabled', 'read back before waking');
  assert.ok(!sh.slice(iWake).includes('settings put global hdmi_control_enabled 1'), 'not restored while awake');
  assert.ok(fs.readFileSync(path.join(dirs.state, 'cec-pending.json'), 'utf8').includes('"value":"1"'));
  const s = await tools.call('key', { tv: 'streamer', key: 'SLEEP' });
  assert.match(txt(s), /HDMI-CEC back to 1/);
  assert.ok(fa.shells(S).includes('settings put global hdmi_control_enabled 1'));
});

test('guarded WAKEUP stops when CEC does not read back 0', async () => {
  const { tools, fa } = setup({ [S]: { onCecPut() { this.settings['global/hdmi_control_enabled'] = '1'; } } });
  const r = await tools.call('key', { tv: 'streamer', key: 'WAKEUP', wake: true });
  assert.equal(r.isError, true); assert.match(txt(r), /could not switch HDMI-CEC off/);
  assert.ok(!fa.shells(S).includes('input keyevent KEYCODE_WAKEUP'));
});

test('no house key: home TVs are not touched (no connect, no prompt)', async () => {
  const { tools, fa } = setup({}, { houseKey: false });
  const r = await tools.call('screenshot', { tv: 'haier' });
  assert.equal(r.isError, true); assert.match(txt(r), /ADB key/);
  assert.equal(fa.calls.length, 0);
});

test('missing TV is connected once, then used', async () => {
  const { tools, fa } = setup();
  const r = await tools.call('settings_get', { tv: 'haier', namespace: 'secure', key: 'sleep_timeout' });
  assert.equal(r.isError, false, txt(r));
  assert.ok(fa.calls.some((c) => c.args[0] === 'connect' && c.args[1] === H));
});

test('away TV: through the relay; refused until its owner accepts the key', async () => {
  const { tools, fa } = setup();
  const r = await tools.call('ui_dump', { tv: 'away' });
  assert.match(txt(r), /owner must accept/);
  assert.ok(fa.calls.every((c) => c.args[0] !== 'connect' || c.args[1] === '127.0.0.1:15601'));
  const { tools: t2 } = setup({}, { relays: {} });
  assert.match(txt(await t2.call('ui_dump', { tv: 'away' })), /no tailnet path/);
});

test('TV with no host refuses with a clear reason', async () => {
  const { tools } = setup();
  assert.match(txt(await tools.call('list_tvs', {})), /not set up yet/);
  assert.match(txt(await tools.call('screenshot', { tv: 'stick' })), /not set up yet/);
});

test('manage_package: confirm echo, never-disable, launcher, system uninstall, Wi-Fi owner', async () => {
  const { tools, fa, audits } = setup({ [H]: { state: 'device', wifiOwners: 'cname=com.google.android.tvrecommendations\n' } });
  assert.match(txt(await tools.call('manage_package', { tv: 'haier', package: 'com.example.bloat', action: 'disable', confirm: 'yes' })), /exactly/);
  assert.match(txt(await tools.call('manage_package', { tv: 'haier', package: 'com.android.shell', action: 'disable', confirm: 'com.android.shell' })), /never-disable/);
  assert.match(txt(await tools.call('manage_package', { tv: 'haier', package: 'com.example.home', action: 'disable', confirm: 'com.example.home' })), /not installed|launcher in use/);
  assert.match(txt(await tools.call('manage_package', { tv: 'haier', package: 'com.google.android.tvrecommendations', action: 'disable', confirm: 'com.google.android.tvrecommendations' })), /Wi-Fi/);
  assert.ok(!fa.shells(H).some((c) => c.startsWith('pm disable-user')));
  const ok1 = await tools.call('manage_package', { tv: 'haier', package: 'com.example.bloat', action: 'disable', confirm: 'com.example.bloat' });
  assert.equal(ok1.isError, false, txt(ok1));
  assert.ok(fa.shells(H).includes("pm disable-user --user 0 'com.example.bloat'"));
  assert.deepEqual(audits.at(-1).args, { package: 'com.example.bloat', action: 'disable', force: false });
  assert.equal(audits.at(-1).tv, 'haier');
});

test('manage_package refuses the launcher in use', async () => {
  const { tools } = setup({ [H]: { state: 'device', packages: ['com.example.home'] } });
  // The fake's HOME resolves to com.example.home (state fixture).
  assert.match(txt(await tools.call('manage_package', { tv: 'haier', package: 'com.example.home', action: 'disable', confirm: 'com.example.home' })), /launcher in use/);
});

test('uninstall of a system package is refused', async () => {
  const { tools } = setup({ [H]: { state: 'device', packages: ['com.google.android.tvrecommendations'], system: ['com.google.android.tvrecommendations'] } });
  assert.match(txt(await tools.call('manage_package', { tv: 'haier', package: 'com.google.android.tvrecommendations', action: 'uninstall', confirm: 'com.google.android.tvrecommendations' })), /system package/);
});

test('settings_put: allowlist, confirm, old value returned, audited', async () => {
  const { tools, fa, audits } = setup({ [H]: { state: 'device', settings: { 'secure/sleep_timeout': '600000' } } });
  assert.match(txt(await tools.call('settings_put', { tv: 'haier', namespace: 'global', key: 'adb_enabled', value: '0', confirm: 'adb_enabled' })), /allowlist/);
  assert.match(txt(await tools.call('settings_put', { tv: 'haier', namespace: 'secure', key: 'sleep_timeout', value: '1;reboot', confirm: 'sleep_timeout' })), /must match/);
  assert.match(txt(await tools.call('settings_put', { tv: 'haier', namespace: 'secure', key: 'sleep_timeout', value: '900000' })), /confirm/);
  const r = await tools.call('settings_put', { tv: 'haier', namespace: 'secure', key: 'sleep_timeout', value: '900000', confirm: 'sleep_timeout' });
  assert.equal(r.isError, false, txt(r)); assert.match(txt(r), /600000 -> 900000/);
  assert.ok(fa.shells(H).includes("settings put secure sleep_timeout '900000'"));
  assert.equal(audits.at(-1).tool, 'settings_put'); assert.equal(audits.at(-1).args.old, '600000');
});

test('text is quoted for the TV shell; only its length is audited', async () => {
  const { tools, fa, audits } = setup({ [H]: { state: 'device' } });
  const r = await tools.call('text', { tv: 'haier', text: "it's a $(reboot) test" });
  assert.equal(r.isError, false, txt(r));
  assert.ok(fa.shells(H).includes("input text 'it'\\''s%sa%s$(reboot)%stest'"));
  assert.deepEqual(audits.at(-1).args, { length: 21, force: false });
});

test('injection-shaped arguments never reach the TV', async () => {
  const { tools, fa } = setup({ [H]: { state: 'device' } });
  for (const [n, a] of [
    ['launch', { tv: 'haier', package: 'com.x;reboot' }],
    ['launch', { tv: 'haier', package: 'com.x.y', activity: '.A;reboot' }],
    ['force_stop', { tv: 'haier', package: '$(reboot)' }],
    ['dumpsys', { tv: 'haier', what: 'gfxinfo', process: 'a.b;reboot' }],
    ['logcat', { tv: 'haier', tag: 'x;reboot' }],
    ['files', { tv: 'haier', action: 'list', path: '/data/local/tmp/$(reboot)' }],
    ['key', { tv: 'haier', key: 'KEYCODE_POWER' }],
    ['key', { tv: 'haier', key: 'BACK', extra: 1 }],
  ]) {
    const r = await tools.call(n, a);
    assert.equal(r.isError, true, `${n} ${JSON.stringify(a)}`);
  }
  assert.ok(!fa.calls.some((c) => JSON.stringify(c.args).includes('reboot')));
});

test('keys are rate limited to 10 a second per TV', async () => {
  const { tools } = setup({ [H]: { state: 'device' } });
  const r1 = await tools.call('key', { tv: 'haier', key: 'DPAD_DOWN', repeat: 10 });
  assert.equal(r1.isError, false, txt(r1));
  const r2 = await tools.call('key', { tv: 'haier', key: 'DPAD_DOWN' });
  assert.match(txt(r2), /Too many keys/);
});

test('frame_test: reset, keys, gfxinfo; parsed result', async () => {
  const { tools, fa } = setup({ [H]: { state: 'device' } });
  const r = await tools.call('frame_test', { tv: 'haier', process: 'com.example.home:home', keys: ['DPAD_RIGHT', 'DPAD_LEFT'], interval_ms: 300 }, { deadline: Date.now() + 25_000 });
  assert.equal(r.isError, false, txt(r));
  assert.match(txt(r), /669 frames, 23 janky \(3\.44%\), p50 25 \/ p90 34 \/ p99 57 ms/);
  const script = fa.shells(H).find((c) => c.includes('gfxinfo'));
  assert.equal(script, "dumpsys gfxinfo 'com.example.home:home' reset >/dev/null 2>&1; input keyevent KEYCODE_DPAD_RIGHT; sleep 0.30; input keyevent KEYCODE_DPAD_LEFT; sleep 1.50; dumpsys gfxinfo 'com.example.home:home'");
  assert.match(txt(await tools.call('frame_test', { tv: 'haier', process: 'com.example.home', keys: ['HOME'] })), /moves and BACK only/);
  const { tools: t2 } = setup({ [H]: { state: 'device', gfx: 'gfxinfo-noproc.txt' } });
  assert.match(txt(await t2.call('frame_test', { tv: 'haier', process: 'com.example.home' })), /named process/);
});

test('screenshot: PNG image content, downscaled to max_width, saved', async () => {
  const W = 1920; const Hh = 1080;
  const rgb = Buffer.alloc(W * Hh * 3, 40);
  const png = encodePng({ width: W, height: Hh, rgb });
  const { tools, dirs } = setup({ [H]: { state: 'device' } }, { fake: { pngFor: () => png } });
  const r = await tools.call('screenshot', { tv: 'haier' });
  assert.equal(r.isError, false, txt(r));
  assert.equal(r.content.length, 1, 'F3: text only by default'); assert.equal(r.content[0].type, 'text');
  assert.match(txt(r), /1280x720 \(screen 1920x1080\)/); assert.match(txt(r), /camera\.tv_control_shot_haier/);
  const latest = fs.readFileSync(path.join(dirs.shots, 'latest-haier.png'));
  assert.equal(latest.readUInt32BE(16), 1280); assert.equal(latest.readUInt32BE(20), 720);
  assert.deepEqual(fs.readdirSync(dirs.shots).filter((f) => f.startsWith('.')), [], 'no tmp file left');
  const small = await tools.call('screenshot', { tv: 'haier', inline: true });
  const img = small.content.find((c) => c.type === 'image');
  assert.equal(img.mimeType, 'image/png'); assert.ok(img.data.length <= 60_000);
  assert.equal(Buffer.from(img.data, 'base64').readUInt32BE(16), 320);
  assert.match(txt(await tools.call('screenshot', { tv: 'haier', max_width: 4000 })), /320-1280/);
});

test('install_apk: sha256 must match before anything is pushed; then pm install -r', async () => {
  const { tools, fa, dirs, audits } = setup({ [H]: { state: 'device' } });
  const apk = Buffer.from('fake apk bytes');
  fs.writeFileSync(path.join(dirs.apkSrc, 'app.apk'), apk);
  const good = crypto.createHash('sha256').update(apk).digest('hex');
  const bad = await tools.call('install_apk', { tv: 'haier', share_file: 'app.apk', sha256: '0'.repeat(64) }, { deadline: Date.now() + 25_000 });
  assert.match(txt(bad), /mismatch/);
  assert.ok(!fa.calls.some((c) => c.args[2] === 'push'));
  const r = await tools.call('install_apk', { tv: 'haier', share_file: 'app.apk', sha256: good }, { deadline: Date.now() + 25_000 });
  assert.equal(r.isError, false, txt(r));
  assert.ok(fa.shells(H).some((c) => /^pm install -r \/data\/local\/tmp\/tvc-[0-9a-f]{8}\.apk$/.test(c)));
  assert.ok(fa.shells(H).some((c) => /^rm -f \/data\/local\/tmp\/tvc-/.test(c)), 'TV copy removed');
  assert.equal(audits.at(-1).tool, 'install_apk');
  assert.equal(fs.readdirSync(dirs.tmp).length, 0, 'local copy removed');
  assert.match(txt(await tools.call('install_apk', { tv: 'haier', url: 'https://evil.example/a.apk', sha256: good })), /not on apk_hosts/);
  assert.match(txt(await tools.call('install_apk', { tv: 'haier', share_file: '../etc/passwd', sha256: good })), /plain \.apk/);
});

test('install_apk from a URL re-checks every redirect hop', async () => {
  const fetchImpl = async (u) => (u.startsWith('https://github.com/')
    ? { status: 302, headers: new Map([['location', 'https://evil.example/x.apk']]) }
    : { status: 200, headers: new Map(), body: [Buffer.from('x')] });
  const { tools, fa } = setup({ [H]: { state: 'device' } }, { fetch: fetchImpl });
  const r = await tools.call('install_apk', { tv: 'haier', url: 'https://github.com/o/r/releases/download/v1/a.apk', sha256: 'a'.repeat(64) }, { deadline: Date.now() + 25_000 });
  assert.match(txt(r), /redirect refused: host evil\.example/);
  assert.ok(!fa.calls.some((c) => c.args[2] === 'push'));
});

test('webview_trace says clearly when the DevTools socket is missing', async () => {
  const { tools } = setup({ [H]: { state: 'device', pid: 4242, devtools: false } });
  const r = await tools.call('webview_trace', { tv: 'haier', seconds: 3 }, { deadline: Date.now() + 25_000 });
  assert.equal(r.isError, true); assert.match(txt(r), /DevTools socket @webview_devtools_remote_4242 is missing/);
  const { tools: t2 } = setup({ [H]: { state: 'device' } });
  assert.match(txt(await t2.call('webview_trace', { tv: 'haier', seconds: 3 }, { deadline: Date.now() + 25_000 })), /not running/);
});

test('perfetto_trace refuses Android 10 and older', async () => {
  const { tools } = setup({ [H]: { state: 'device', sdk: 29 } });
  assert.match(txt(await tools.call('perfetto_trace', { tv: 'haier' }, { deadline: Date.now() + 25_000 })), /Android 11/);
});

test('files: paths outside the allowed folders are refused; pull returns text with secrets hidden', async () => {
  const { tools, dirs } = setup({ [H]: { state: 'device', pullContent: '{"url": "http://ha:8123/api/webhook/abcDEF123secret", "token": "zzz"}' } });
  assert.match(txt(await tools.call('files', { tv: 'haier', action: 'pull', path: '/sdcard/Download/x' })), /refused/);
  const r = await tools.call('files', { tv: 'haier', action: 'pull', path: '/sdcard/Android/data/io.example.panel/files/panel.json' });
  assert.equal(r.isError, false, txt(r));
  assert.ok(!txt(r).includes('abcDEF123secret') && !txt(r).includes('zzz'), txt(r));
  assert.deepEqual(fs.readdirSync(dirs.files), [], 'F13: nothing kept without a name');
  assert.deepEqual(fs.readdirSync(dirs.tmp), [], 'tmp copy removed');
  await tools.call('files', { tv: 'haier', action: 'pull', path: '/sdcard/Android/data/io.example.panel/files/panel.json', name: 'keep.json' });
  assert.ok(fs.existsSync(path.join(dirs.files, 'keep.json')));
});

test('list_tvs reports state per TV and never throws', async () => {
  const { tools, fa } = setup();
  const r = await tools.call('list_tvs', {});
  const rows = JSON.parse(txt(r));
  const s = rows.find((x) => x.id === 'streamer');
  assert.equal(s.screen, 'Asleep'); assert.equal(s.in_use, false); assert.equal(s.home_app, 'com.example.home');
  const t = rows.find((x) => x.id === 'tcl');
  assert.equal(t.in_use, true);
  assert.match(rows.find((x) => x.id === 'away').status, /not contacted/);
  assert.ok(!fa.calls.some((c) => c.args.includes('127.0.0.1:15601')), 'F9: list_tvs never contacts an away TV');
});

test('my-room privacy: room files and room controls are never pushed to a family TV', async () => {
  const { tools, fa, dirs } = setup({ [H]: { state: 'device' }, [S]: { state: 'device' } });
  fs.writeFileSync(path.join(dirs.files, 'panel.json'), '{"url": "x", "room_url": "y"}');
  fs.writeFileSync(path.join(dirs.files, 'room.json'), '{}');
  fs.writeFileSync(path.join(dirs.files, 'plain.json'), '{"url": "x"}');
  const P = '/sdcard/Android/data/io.example.panel/files/';
  assert.match(txt(await tools.call('files', { tv: 'haier', action: 'push', path: `${P}panel.json`, name: 'panel.json' })), /private room/);
  assert.match(txt(await tools.call('files', { tv: 'haier', action: 'push', path: `${P}room.json`, name: 'room.json' })), /only panel\.json/);
  assert.ok(!fa.calls.some((c) => c.args[2] === 'push'));
  assert.equal((await tools.call('files', { tv: 'haier', action: 'push', path: `${P}panel.json`, name: 'plain.json' })).isError, false);
  assert.equal((await tools.call('files', { tv: 'streamer', action: 'push', path: `${P}panel.json`, name: 'panel.json' })).isError, false, 'the room TV may get it');
});

test('F1: an asleep guarded_wake TV takes no input, not even with force (only WAKEUP wake:true)', async () => {
  const { tools, fa } = setup();
  for (const [n, a] of [['key', { tv: 'streamer', key: 'MENU', force: true }], ['key', { tv: 'streamer', key: 'DPAD_UP', force: true }],
    ['text', { tv: 'streamer', text: 'x', force: true }], ['launch', { tv: 'streamer', package: 'com.example.app', activity: '.Main', force: true }],
    ['frame_test', { tv: 'streamer', process: 'com.example.home', keys: ['DPAD_RIGHT'], force: true }]]) {
    const r = await tools.call(n, a, { deadline: Date.now() + 25_000 });
    assert.equal(r.isError, true, n); assert.match(txt(r), /not awake/, n);
  }
  assert.ok(!fa.shells(S).some((c) => /input |am start|gfxinfo/.test(c)), fa.shells(S).join(' | '));
  assert.equal((await tools.call('key', { tv: 'streamer', key: 'WAKEUP', wake: true })).isError, false);
  assert.equal((await tools.call('key', { tv: 'streamer', key: 'MENU' })).isError, false, 'awake now: allowed');
});

test('F2: with a house panel app in front only DPAD moves and BACK, and only with force (it counts as in use)', async () => {
  const { tools, fa } = setup({ [H]: { state: 'device', screen: 'state-awake-panel.txt' } });
  for (const a of [{ key: 'DPAD_CENTER' }, { key: 'ENTER' }, { key: 'DPAD_UP', long: true }, { key: '5' }, { key: 'PLAY_PAUSE' }]) {
    const r = await tools.call('key', { tv: 'haier', force: true, ...a });
    assert.match(txt(r), /house panel app/, JSON.stringify(a));
  }
  assert.match(txt(await tools.call('text', { tv: 'haier', text: 'open', force: true })), /house panel app/);
  assert.match(txt(await tools.call('frame_test', { tv: 'haier', process: 'io.example.panel', keys: ['DPAD_DOWN', 'ENTER'], force: true }, { deadline: Date.now() + 25_000 })), /moves and BACK only/);
  assert.match(txt(await tools.call('launch', { tv: 'haier', package: 'io.example.panel', activity: '.GarageActivity', force: true })), /launcher activity/);
  assert.ok(!fa.shells(H).some((c) => /input |am start/.test(c)), 'nothing pressed');
  assert.match(txt(await tools.call('key', { tv: 'haier', key: 'DPAD_DOWN' })), /in use/, 'the panel is not an idle app');
  await new Promise((r) => setTimeout(r, 120));
  assert.equal((await tools.call('key', { tv: 'haier', key: 'DPAD_DOWN', force: true })).isError, false);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal((await tools.call('key', { tv: 'haier', key: 'BACK', force: true })).isError, false);
});

test('F4: awake with no focused app counts as in use', async () => {
  const { tools } = setup({ [H]: { state: 'device', screen: 'state-awake-unknown.txt' } });
  assert.match(txt(await tools.call('key', { tv: 'haier', key: 'BACK' })), /in use \(screen on, app in front unknown\)/);
});

test('F6: hdmi_control_enabled is read only on the guarded TV', async () => {
  const { tools, fa } = setup();
  assert.match(txt(await tools.call('settings_put', { tv: 'streamer', namespace: 'global', key: 'hdmi_control_enabled', value: '1', confirm: 'hdmi_control_enabled' })), /read only on streamer/);
  assert.ok(!fa.shells(S).some((c) => c.startsWith('settings put')));
});

test('F9: after "unauthorized" the TV is left alone for 12 h (no new prompt)', async () => {
  const { tools, fa } = setup();
  await tools.call('ui_dump', { tv: 'away' });
  const n = fa.calls.length;
  const r = await tools.call('ui_dump', { tv: 'away' });
  assert.match(txt(r), /not retried until/);
  // F9-r2: during the back-off only get-state is asked (no connect, so no new prompt on her TV).
  assert.deepEqual(fa.calls.slice(n).map((c) => c.args[2] || c.args[0]), ['get-state']);
  fa.tvs['127.0.0.1:15601'].state = 'device';
  const r2 = await tools.call('ui_dump', { tv: 'away' });
  assert.doesNotMatch(txt(r2), /not retried|not accepted/, 'accepted meanwhile: the back-off ends');
});

test('F2-r2: sequences are moves/BACK only, also from the screensaver; OK is never repeated', async () => {
  const { tools, fa } = setup({ [H]: { state: 'device', screen: 'state-dreaming-panelhome.txt' } });
  for (const tool of ['frame_test', 'webview_trace', 'perfetto_trace']) {
    for (const k of ['ENTER', 'DPAD_CENTER', 'NUMPAD_ENTER', 'MENU', '5']) {
      const extra = tool === 'frame_test' ? { process: 'com.example.home' } : {};
      const r = await tools.call(tool, { tv: 'haier', ...extra, keys: ['DPAD_DOWN', k], force: true }, { deadline: Date.now() + 25_000 });
      assert.match(txt(r), /moves and BACK only|not a key|Unknown key/, `${tool} ${k}`);
    }
  }
  for (const k of ['ENTER', 'DPAD_CENTER']) assert.match(txt(await tools.call('key', { tv: 'haier', key: k, repeat: 3, force: true })), /one press at a time/);
  assert.match(txt(await tools.call('key', { tv: 'haier', key: 'DPAD_DOWN', long: true, repeat: 2, force: true })), /one press at a time/);
  // A single OK while the screensaver runs and the HOME app is a panel app: refused, force or not.
  assert.match(txt(await tools.call('key', { tv: 'haier', key: 'DPAD_CENTER', force: true })), /screensaver/);
  assert.ok(!fa.shells(H).some((c) => /input /.test(c)), 'nothing pressed');
  // A moves-only walk from the screensaver still runs (the frame-test walks use DPAD moves and BACK).
  const ok = await tools.call('frame_test', { tv: 'haier', process: 'com.example.home:home', keys: ['DPAD_RIGHT', 'DPAD_LEFT', 'BACK'], interval_ms: 300, force: true }, { deadline: Date.now() + 25_000 });
  assert.equal(ok.isError, false, txt(ok));
});

test('F2-r2: OK is refused within 5 s after a launch (am start -W), allowed on a plain screen', async () => {
  const { tools, fa } = setup({ [H]: { state: 'device' } });
  const l = await tools.call('launch', { tv: 'haier', package: 'com.example.home', activity: '.Main' });
  assert.equal(l.isError, false, txt(l));
  assert.ok(fa.shells(H).some((c) => c.startsWith('am start -W -n ')));
  assert.match(txt(await tools.call('key', { tv: 'haier', key: 'ENTER' })), /less than 5 s ago/);
  assert.ok(!fa.shells(H).some((c) => /input keyevent/.test(c)));
  const { tools: t2, fa: f2 } = setup({ [H]: { state: 'device' } });
  assert.equal((await t2.call('key', { tv: 'haier', key: 'DPAD_CENTER' })).isError, false);
  assert.ok(f2.shells(H).some((c) => c === 'input keyevent KEYCODE_DPAD_CENTER'));
});

test('F3-r2: latest-<tv>.png is blank at start and again shortly after a shot', async () => {
  const png = encodePng({ width: 64, height: 36, rgb: Buffer.alloc(64 * 36 * 3, 200) });
  const { tools, dirs } = setup({ [H]: { state: 'device' } }, { fake: { pngFor: () => png }, opts: { shotBlankMs: 40 } });
  const blank = fs.readFileSync(path.join(dirs.shots, 'latest-haier.png'));
  assert.equal(blank.readUInt32BE(16), 16, 'blank at start');
  await tools.call('screenshot', { tv: 'haier' });
  assert.equal(fs.readFileSync(path.join(dirs.shots, 'latest-haier.png')).readUInt32BE(16), 64);
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(fs.readFileSync(path.join(dirs.shots, 'latest-haier.png')), blank, 'blanked again');
});

test('F10: family pushes only known names, valid JSON, no room keys or base64-hidden room values', async () => {
  const { tools, fa, dirs } = setup({ [H]: { state: 'device' } });
  const P = '/sdcard/Android/data/io.example.panel/files/';
  const put = (name, body) => fs.writeFileSync(path.join(dirs.files, name), body);
  put('b64.json', JSON.stringify({ blob: Buffer.from('{"room_url":"http://x/api/webhook/y"}').toString('base64') }));
  put('nested.json', JSON.stringify({ a: [{ b: { myRoom: 1 } }] }));
  put('bad.json', '{not json');
  for (const name of ['b64.json', 'nested.json', 'bad.json']) {
    const r = await tools.call('files', { tv: 'haier', action: 'push', path: `${P}state.json`, name });
    assert.equal(r.isError, true, name); assert.match(txt(r), /private room|not valid JSON/, name);
  }
  assert.match(txt(await tools.call('files', { tv: 'haier', action: 'push', path: `${P}evil.sh`, name: 'nested.json' })), /only panel\.json/);
  assert.ok(!fa.calls.some((c) => c.args[2] === 'push'));
});

test('F11: disable is refused when the Wi-Fi state cannot be read', async () => {
  const { tools, fa } = setup({ [H]: { state: 'device', wifiLines: 0 } });
  assert.match(txt(await tools.call('manage_package', { tv: 'haier', package: 'com.example.bloat', action: 'disable', confirm: 'com.example.bloat' })), /could not be read/);
  assert.ok(!fa.shells(H).some((c) => c.startsWith('pm disable')));
});

test('F14: logcat tag starts with a letter or digit; the filterspec is quoted', async () => {
  const { tools, fa } = setup({ [H]: { state: 'device' } });
  assert.match(txt(await tools.call('logcat', { tv: 'haier', tag: '-b' })), /starts with/);
  await tools.call('logcat', { tv: 'haier', tag: 'ActivityManager', priority: 'I' });
  await tools.call('logcat', { tv: 'haier' });
  assert.ok(fa.shells(H).includes("logcat -d -t 3000 -s 'ActivityManager:I'"));
  assert.ok(fa.shells(H).includes("logcat -d -t 3000 '*:W'"));
});

test('TV-1: logcat buffer is one of four fixed words; without it the command is unchanged', async () => {
  const { tools, fa } = setup({ [H]: { state: 'device' } });
  const def = TOOL_DEFS.find((t) => t.name === 'logcat').inputSchema;
  assert.deepEqual(def.properties.buffer.enum, ['main', 'crash', 'events', 'system']);
  assert.ok(!def.required.includes('buffer'));
  for (const buffer of ['radio', 'kernel', 'all', 'default', 'main,radio', 'CRASH', 'crash ', '', 'crash;reboot', '$(reboot)', '-c', null, 1, ['crash'], { toString: () => 'crash' }]) {
    const r = await tools.call('logcat', { tv: 'haier', buffer });
    assert.equal(r.isError, true, JSON.stringify(buffer)); assert.match(txt(r), /buffer must be main, crash, events, system/);
  }
  assert.ok(!fa.shells(H).some((c) => c.includes('logcat')), 'a refused buffer never reaches the TV');
  for (const [args, cmd] of [
    [{ buffer: 'main' }, "logcat -b main -d -t 3000 '*:W'"],
    [{ buffer: 'crash' }, "logcat -b crash -d -t 3000 '*:W'"],
    [{ buffer: 'system', tag: 'ActivityManager', priority: 'E' }, "logcat -b system -d -t 3000 -s 'ActivityManager:E'"],
    [{ buffer: 'events' }, "logcat -b events -d -t 3000 '*:I'"],
    [{ buffer: 'events', priority: 'W' }, "logcat -b events -d -t 3000 '*:W'"],
    [{}, "logcat -d -t 3000 '*:W'"],
  ]) {
    await tools.call('logcat', { tv: 'haier', ...args });
    assert.equal(fa.shells(H).filter((c) => c.includes('logcat')).at(-1), cmd);
  }
});

test('F16: keys inside a sequence count for the rate limit', async () => {
  const { tools } = setup({ [H]: { state: 'device' } });
  const r = await tools.call('frame_test', { tv: 'haier', process: 'com.example.home', keys: Array(8).fill('DPAD_DOWN'), interval_ms: 150 }, { deadline: Date.now() + 25_000 });
  assert.equal(r.isError, false, txt(r));
  assert.match(txt(await tools.call('key', { tv: 'haier', key: 'BACK' })), /Too many keys/);
});

test('L1/L2: text gets the fresh OK check; NUMPAD_ENTER is an OK key', async () => {
  const { tools, fa } = setup({ [H]: { state: 'device', screen: 'state-awake-panel.txt' } });
  assert.match(txt(await tools.call('key', { tv: 'haier', key: 'NUMPAD_ENTER', force: true })), /house panel app/);
  assert.match(txt(await tools.call('key', { tv: 'haier', key: 'NUMPAD_ENTER', repeat: 2, force: true })), /one press at a time/);
  const { tools: t2, fa: f2 } = setup({ [H]: { state: 'device', screen: 'state-dreaming-panelhome.txt' } });
  assert.match(txt(await t2.call('text', { tv: 'haier', text: 'abc', force: true })), /screensaver/);
  const { tools: t3, fa: f3 } = setup({ [H]: { state: 'device' } });
  await t3.call('launch', { tv: 'haier', package: 'com.example.home', activity: '.Main' });
  assert.match(txt(await t3.call('text', { tv: 'haier', text: 'abc' })), /less than 5 s ago/);
  for (const f of [fa, f2, f3]) assert.ok(!f.shells(H).some((c) => /input /.test(c)), 'nothing typed or pressed');
  const { tools: t4, fa: f4 } = setup({ [H]: { state: 'device' } });
  assert.equal((await t4.call('key', { tv: 'haier', key: 'NUMPAD_ENTER' })).isError, false);
  assert.ok(f4.shells(H).includes('input keyevent KEYCODE_NUMPAD_ENTER'));
});

test('0.1.1: a sequence spaced 1000 ms or more is not refused on an idle TV (live test 16 Dec 2026)', async () => {
  const { tools } = setup({ [H]: { state: 'device' } });
  const r = await tools.call('frame_test', { tv: 'haier', process: 'com.example.home', keys: Array(3).fill('DPAD_LEFT'), interval_ms: 1200 }, { deadline: Date.now() + 25_000 });
  assert.equal(r.isError, false, txt(r));
  // the next key right after it is still refused: the three keys hold the TV for 3 x 1200 ms
  assert.match(txt(await tools.call('key', { tv: 'haier', key: 'BACK' })), /Too many keys|wait/);
  // review F3: the default spacing (no interval_ms) is the path the live bug hit
  const { tools: t2 } = setup({ [H]: { state: 'device' } });
  const d = await t2.call('frame_test', { tv: 'haier', process: 'com.example.home', keys: ['DPAD_LEFT', 'DPAD_RIGHT'] }, { deadline: Date.now() + 25_000 });
  assert.equal(d.isError, false, txt(d));
});

test('0.1.1: an app with two TV launcher entries opens at its first one; a panel app still takes no activity', async () => {
  const two = ['io.example.panel/.MainActivity', 'io.example.panel/.ControlCenter'];
  const { tools, fa } = setup({ [H]: { state: 'device', resolve: 'android/com.android.internal.app.ResolverActivity', launchers: two } });
  const r = await tools.call('launch', { tv: 'haier', package: 'io.example.panel' });
  assert.equal(r.isError, false, txt(r));
  assert.ok(fa.shells(H).some((c) => c.includes("am start -W -n 'io.example.panel/.MainActivity'")), fa.shells(H).join('\n'));
  // another package's launcher in the list is never taken
  const { tools: t2 } = setup({ [H]: { state: 'device', resolve: 'No activity found', launchers: ['com.other/.Main'] } });
  assert.match(txt(await t2.call('launch', { tv: 'haier', package: 'io.example.panel' })), /no TV launcher activity/);
  assert.match(txt(await t2.call('launch', { tv: 'haier', package: 'io.example.panel', activity: '.ControlCenter', force: true })), /launcher activity/);
});

test('0.1.2: SLEEP goes through while the guarded TV shows its screensaver; other keys still do not', async () => {
  const { tools, fa } = setup({ [S]: { screen: 'state-dreaming.txt' } });
  const up = await tools.call('key', { tv: 'streamer', key: 'DPAD_UP', force: true });
  assert.equal(up.isError, true); assert.match(txt(up), /not awake/);
  const lp = await tools.call('key', { tv: 'streamer', key: 'SLEEP', long: true, force: true });
  assert.equal(lp.isError, true, 'a long SLEEP is not the plain SLEEP that is let through');
  assert.match(txt(lp), /without long press/);
  assert.ok(!fa.shells(S).some((c) => c.includes('KEYCODE_SLEEP')), 'nothing sent while refused');
  const s = await tools.call('key', { tv: 'streamer', key: 'SLEEP', force: true });
  assert.equal(s.isError, false, txt(s));
  assert.equal(fa.shells(S).filter((c) => c === 'input keyevent KEYCODE_SLEEP').length, 1, 'one SLEEP when it went to sleep');
});

test('0.1.2: a SLEEP that lands in the screensaver is sent once more, then CEC is restored', async () => {
  const { tools, fa } = setup({ [S]: { sleepTo: ['state-dreaming.txt', 'state-asleep-paused.txt'] } });
  const w = await tools.call('key', { tv: 'streamer', key: 'WAKEUP', wake: true });
  assert.equal(w.isError, false, txt(w));
  const s = await tools.call('key', { tv: 'streamer', key: 'SLEEP', force: true });
  assert.equal(s.isError, false, txt(s));
  assert.match(txt(s), /SLEEP sent once more/); assert.match(txt(s), /HDMI-CEC back to 1/);
  const sh = fa.shells(S);
  assert.equal(sh.filter((c) => c === 'input keyevent KEYCODE_SLEEP').length, 2);
  assert.ok(sh.lastIndexOf('settings put global hdmi_control_enabled 1') > sh.lastIndexOf('input keyevent KEYCODE_SLEEP'), 'CEC back after the second SLEEP');
});


test('0.1.3: a guarded TV asleep on its house panel app wakes with WAKEUP wake:true (CEC off first); OK stays refused', async () => {
  const { tools, fa } = setup({ [S]: { screen: 'state-asleep-panel.txt', wakeTo: 'state-awake-panel.txt' } });
  const r = await tools.call('key', { tv: 'streamer', key: 'WAKEUP', wake: true });
  assert.equal(r.isError, false, txt(r));
  const sh = fa.shells(S).filter((c) => !c.startsWith('echo @@'));
  const iPut0 = sh.indexOf('settings put global hdmi_control_enabled 0'), iWake = sh.indexOf('input keyevent KEYCODE_WAKEUP');
  assert.ok(iPut0 >= 0 && iWake > iPut0, `CEC off before wake: ${sh.join(' | ')}`);
  for (const a of [{ key: 'DPAD_CENTER' }, { key: 'ENTER' }, { key: 'WAKEUP', wake: true, long: true }]) {
    const no = await tools.call('key', { tv: 'streamer', force: true, ...a });
    assert.equal(no.isError, true, JSON.stringify(a));
  }
  assert.ok(!fa.shells(S).some((c) => /KEYCODE_(DPAD_CENTER|ENTER)/.test(c)), 'no OK reached the panel');
});

// ------------------------------------------------------------------ 0.1.9 (live fault, 30 Dec 2026 13:04)
const GET_CEC = 'cmd hdmi_control cec_setting get hdmi_cec_enabled 2>&1';
const putCec = (v) => `cmd hdmi_control cec_setting set hdmi_cec_enabled ${v} 2>&1`;
const putCtl = (v) => `settings put global hdmi_control_enabled ${v}`;
const WAKE = 'input keyevent KEYCODE_WAKEUP'; const SLEEP = 'input keyevent KEYCODE_SLEEP';
const doWake = (tools) => tools.call('key', { tv: 'streamer', key: 'WAKEUP', wake: true });
const doSleep = (tools, o = {}) => tools.call('key', { tv: 'streamer', key: 'SLEEP', ...o });
const pend = (dirs) => JSON.parse(fs.readFileSync(path.join(dirs.state, 'cec-pending.json'), 'utf8'));
/** The same TV and state folder with a new process: what an app restart leaves. */
function restart(old, pending, rules = ['no_home', 'guarded_wake']) {
  const dirs = old.dirs;
  if (pending) fs.writeFileSync(path.join(dirs.state, 'cec-pending.json'), JSON.stringify(pending));
  const audits = [];
  const tools = createTools({ adb: old.fa.adb, dirs, houseKey: true, audit: (e) => audits.push(e), sleep: async () => {},
    tvs: normaliseTvs([{ id: 'streamer', host: lan(120), rules }], { lan: '192.168.1.0/24' }),
    opts: { idleApps: ['com.example.home'], panelApps: ['io.example.panel'], neverList, requireHouseKey: true } });
  return { tools, audits };
}

const doSleepOff = (tools, o = {}) => doSleep(tools, { others_off: true, ...o });
const nSleep = (fa) => fa.shells(S).filter((c) => c === SLEEP).length;
const ctl = (fa) => fa.tvs[S].settings['global/hdmi_control_enabled'];

test('0.1.9: guarded WAKEUP switches both CEC settings off and remembers both; a confirmed SLEEP puts both back', async () => {
  const { tools, fa, dirs } = setup({ [S]: { cec: '1' } });
  const r = await doWake(tools);
  assert.equal(r.isError, false, txt(r));
  assert.match(txt(r), /hdmi_control_enabled 1 -> 0, hdmi_cec_enabled 1 -> 0/);
  assert.match(txt(r), /the LG.*receiver are both off.*others_off: true/);
  const sh = fa.shells(S); const iWake = sh.indexOf(WAKE);
  for (const c of [putCtl(0), putCec(0)]) assert.ok(sh.indexOf(c) >= 0 && sh.indexOf(c) < iWake, `${c} before the wake`);
  assert.equal(sh[sh.indexOf(putCec(0)) + 1], GET_CEC, 'read back before waking');
  assert.equal(pend(dirs).streamer.value, '1'); assert.equal(pend(dirs).streamer.cec, '1');
  const s = await doSleepOff(tools);
  assert.equal(s.isError, false, txt(s));
  assert.match(txt(s), /HDMI-CEC back to 1 \(hdmi_control_enabled, hdmi_cec_enabled\)/);
  assert.doesNotMatch(txt(s), /still off/);
  assert.equal(fa.tvs[S].cec, '1'); assert.equal(ctl(fa), '1'); assert.deepEqual(pend(dirs), {});
});

test('F1: SLEEP without others_off sleeps the box, never switches hdmi_cec_enabled on, sends no second SLEEP and says how to end it', async () => {
  for (const o of [{}, { others_off: false }, { force: true }]) {
    const { tools, fa, dirs } = setup({ [S]: { cec: '1', cecOnWakes: 'state-awake-home.txt' } });
    await doWake(tools);
    const s = await doSleep(tools, o);
    assert.equal(s.isError, false, txt(s));
    assert.match(txt(s), /hdmi_cec_enabled is still off.*the LG.*receiver are both off.*others_off: true/);
    assert.ok(!fa.shells(S).includes(putCec(1))); assert.equal(nSleep(fa), 1);
    assert.equal(ctl(fa), '1'); assert.deepEqual(Object.keys(pend(dirs).streamer).sort(), ['cec', 'since']);
  }
});

test('F1: the same call works on a box that already sleeps: switch back only, no first SLEEP', async () => {
  const { tools, fa, dirs, audits } = setup({ [S]: { cec: '1' } });
  await doWake(tools); await doSleep(tools);
  assert.match(txt(await doSleep(tools)), /not awake/, 'without others_off a sleeping box still takes nothing');
  const s = await doSleepOff(tools);
  assert.equal(s.isError, false, txt(s)); assert.match(txt(s), /already asleep, no SLEEP sent. HDMI-CEC back to 1 \(hdmi_cec_enabled\)/);
  assert.equal(nSleep(fa), 1); assert.equal(fa.tvs[S].cec, '1'); assert.deepEqual(pend(dirs), {});
  assert.ok(audits.some((x) => x.args.others_off === true && x.args.sent === false));
  assert.match(txt(await doSleepOff(tools)), /not awake/, 'nothing held: refused as before');
});

test('F1: the 5-minute check puts back only hdmi_control_enabled, sends no key and keeps the hold visible', async () => {
  const { tools, fa } = setup({ [S]: { cec: '1', cecOnWakes: 'state-awake-home.txt' } });
  const row = async () => JSON.parse(txt(await tools.call('list_tvs', {}))).find((t) => t.id === 'streamer');
  await doWake(tools);
  await tools.housekeeping();
  assert.equal(ctl(fa), '0', 'not while awake');
  assert.deepEqual((await row()).hdmi_cec_still_off, ['hdmi_control_enabled', 'hdmi_cec_enabled']);
  fa.tvs[S].screen = 'state-asleep-paused.txt';
  await tools.housekeeping();
  assert.equal(ctl(fa), '1'); assert.ok(!fa.shells(S).includes(putCec(1))); assert.equal(nSleep(fa), 0);
  assert.ok((await row()).hdmi_cec_held_off_since); assert.deepEqual((await row()).hdmi_cec_still_off, ['hdmi_cec_enabled']);
  const n = fa.calls.length;
  await tools.housekeeping();
  assert.equal(fa.calls.length, n, 'nothing left for the timer: the TV is not asked again');
});

test('F1: others_off belongs to SLEEP only, and does not lift any other rule', async () => {
  const { tools, fa } = setup({ [S]: { cec: '1' } });
  assert.match(txt(await tools.call('key', { tv: 'streamer', key: 'WAKEUP', wake: true, others_off: true })), /only with key SLEEP/);
  assert.match(txt(await doSleep(tools, { others_off: 'yes' })), /only with key SLEEP/);
  assert.match(txt(await tools.call('key', { tv: 'tcl', key: 'SLEEP', others_off: true, force: true })), /never sent/);
  assert.ok(!fa.calls.some((c) => /input/.test(c.args[3] || '')));
  await doWake(tools);
  fa.tvs[S].screen = 'state-awake-playing.txt';
  assert.match(txt(await doSleepOff(tools)), /in use/); assert.equal(nSleep(fa), 0); assert.equal(fa.tvs[S].cec, '0');
  fa.tvs[S].screen = 'state-asleep-paused.txt'; fa.tvs[S].media = [['a.b', 'PLAYING(3)']];
  assert.match(txt(await doSleepOff(tools)), /in use/, 'sound playing with the screen off'); assert.equal(fa.tvs[S].cec, '0');
});

test('0.1.9: hdmi_cec_enabled that stays 1 = no WAKEUP, the first setting is put back, nothing is held', async () => {
  const { tools, fa, dirs } = setup({ [S]: { cec: '1', cecStuck: true } });
  const r = await doWake(tools);
  assert.equal(r.isError, true); assert.match(txt(r), /could not switch HDMI-CEC off.*hdmi_cec_enabled reads 1.*WAKEUP not sent/);
  assert.match(txt(r), /back to 1 \(hdmi_control_enabled\)/); assert.doesNotMatch(txt(r), /still off/);
  assert.ok(!fa.shells(S).includes(WAKE)); assert.equal(ctl(fa), '1'); assert.deepEqual(pend(dirs), {});
});

test('F2: switched off but the answer is odd or lost: no WAKEUP, never switched on again there, held and said so, no address shown', async () => {
  for (const bad of [{ cecGetOdd: true }, { cecThrows: 'after' }, { cecThrows: true }]) {
    const { tools, fa, dirs } = setup({ [S]: { cec: '1', cecOnWakes: 'state-awake-home.txt', ...bad } });
    const r = await doWake(tools);
    assert.equal(r.isError, true); assert.match(txt(r), /WAKEUP not sent.*back to 1 \(hdmi_control_enabled\).*hdmi_cec_enabled is still off.*others_off: true/);
    assert.ok(!txt(r).includes(lan(120)));
    assert.ok(!fa.shells(S).includes(WAKE)); assert.ok(!fa.shells(S).includes(putCec(1)));
    assert.equal(ctl(fa), '1'); assert.equal(pend(dirs).streamer.cec, '1');
    fa.tvs[S].cecThrows = fa.tvs[S].cecGetOdd = undefined; fa.tvs[S].cecOnWakes = undefined;
    assert.equal((await doSleepOff(tools)).isError, false);
    assert.equal(fa.tvs[S].cec, '1'); assert.deepEqual(pend(dirs), {});
  }
});

test('0.1.9: a failed switch on a TV that is not asleep is not put back at once, but remembered', async () => {
  const { tools, fa, dirs } = setup({ [S]: { screen: 'state-dreaming.txt', cec: '1', cecStuck: true } });
  const r = await doWake(tools);
  assert.equal(r.isError, true); assert.match(txt(r), /only while the TV sleeps/);
  assert.ok(!fa.shells(S).includes(putCtl(1)));
  fa.tvs[S].screen = 'state-asleep-paused.txt';
  await tools.housekeeping();
  assert.equal(ctl(fa), '1'); assert.deepEqual(pend(dirs), {});
});

test('F5/F6: an unclear answer to either question = no WAKEUP, nothing changed, the raw text is not shown or audited', async () => {
  const adbErr = `error: device '${S}' not found\n`;
  const cases = [...['', 'hdmi_cec_enabled = ', 'something else\n', adbErr, "cmd: Can't find service: hdmi_control\n"].map((x) => ({ cecAnswer: x })),
    ...['', adbErr, '2', 'on'].map((x) => ({ cec: '1', settings: { 'global/hdmi_control_enabled': x } }))];
  for (const c of cases) {
    const { tools, fa, dirs, audits } = setup({ [S]: c });
    const r = await doWake(tools);
    assert.equal(r.isError, true, JSON.stringify(c)); assert.match(txt(r), /could not read hdmi_\w+_enabled.*nothing changed/);
    assert.ok(!fa.shells(S).some((x) => /^input|settings put| set /.test(x)), fa.shells(S).join(' | '));
    assert.ok(!JSON.stringify([txt(r), audits]).includes(lan(120))); assert.ok(!fs.existsSync(path.join(dirs.state, 'cec-pending.json')));
  }
});

test('F6: a TV that suddenly does not know the command while a hold is noted is not woken', async () => {
  const { tools, fa } = setup({ [S]: { cec: '1' } });
  await doWake(tools); await doSleep(tools); const n = fa.shells(S).filter((c) => c === WAKE).length;
  fa.tvs[S].cecAnswer = 'No shell command implementation.\n';
  assert.match(txt(await doWake(tools)), /switched it off there before/);
  assert.equal(fa.shells(S).filter((c) => c === WAKE).length, n);
});

test('0.1.9: a box that does not know the second command works as before (plain SLEEP and the timer restore) and the answer says so', async () => {
  for (const cecAnswer of [undefined, 'Unknown command: cec_setting\n', '/system/bin/sh: cmd: inaccessible or not found\n']) {
    const { tools, fa, dirs } = setup({ [S]: { cecAnswer } });
    const r = await doWake(tools);
    assert.equal(r.isError, false, txt(r));
    assert.match(txt(r), /hdmi_control_enabled 1 -> 0; hdmi_cec_enabled is not known on this TV/); assert.doesNotMatch(txt(r), /others_off/);
    const s = await doSleep(tools);
    assert.match(txt(s), /HDMI-CEC back to 1 \(hdmi_control_enabled\)/); assert.doesNotMatch(txt(s), /others_off/);
    assert.deepEqual(pend(dirs), {}); assert.ok(!fa.shells(S).some((c) => c.includes('cec_setting set')));
    await doWake(tools); fa.tvs[S].screen = 'state-asleep-paused.txt';
    await tools.housekeeping(); assert.deepEqual(pend(dirs), {});
  }
});

test('0.1.9: a setting that was already 0 is not ours: not remembered, not switched on', async () => {
  const { tools, fa, dirs } = setup({ [S]: { cec: '1', settings: { 'global/hdmi_control_enabled': '0' } } });
  assert.match(txt(await doWake(tools)), /hdmi_control_enabled was already 0, hdmi_cec_enabled 1 -> 0/);
  assert.equal(pend(dirs).streamer.value, undefined);
  await doSleepOff(tools);
  assert.equal(fa.tvs[S].cec, '1'); assert.equal(ctl(fa), '0');
});

test('0.1.9: a second wake before the end keeps the first note, also when half of it was put back', async () => {
  const { tools, fa, dirs } = setup({ [S]: { cec: '1' } });
  await doWake(tools); const first = pend(dirs);
  await doSleep(tools);
  assert.equal((await doWake(tools)).isError, false);
  assert.deepEqual(pend(dirs), first);
  await doSleepOff(tools);
  assert.equal(fa.tvs[S].cec, '1'); assert.equal(ctl(fa), '1'); assert.deepEqual(pend(dirs), {});
});

test('0.1.9: app restart in the middle: the note is written before the first switch, and the new process can end it', async () => {
  const a = setup({ [S]: { cec: '1' } });
  let seen = null;
  a.fa.tvs[S].onCecPut = () => { seen ??= pend(a.dirs).streamer; };
  await doWake(a.tools);
  assert.equal(seen.value, '1'); assert.equal(seen.cec, '1');
  a.fa.tvs[S].screen = 'state-asleep-paused.txt';
  const b = restart(a);
  await b.tools.housekeeping();
  assert.equal(ctl(a.fa), '1'); assert.equal(a.fa.tvs[S].cec, '0'); assert.equal(nSleep(a.fa), 0);
  const c = restart(a);
  assert.equal((await doSleepOff(c.tools)).isError, false);
  assert.equal(a.fa.tvs[S].cec, '1'); assert.deepEqual(pend(a.dirs), {});
});

test('0.1.9: the note can not be saved = no WAKEUP, nothing changed', async () => {
  const { tools, fa, dirs } = setup({ [S]: { cec: '1' } });
  fs.mkdirSync(path.join(dirs.state, 'cec-pending.json.tmp'));
  assert.match(txt(await doWake(tools)), /could not be saved; WAKEUP not sent/);
  assert.ok(!fa.shells(S).some((c) => /^input|settings put| set /.test(c)));
});

test('0.1.9: a note from 0.1.8 with one value still restores that one and leaves the other alone', async () => {
  const a = setup({ [S]: { cec: '0', settings: { 'global/hdmi_control_enabled': '0' } } });
  const b = restart(a, { streamer: { value: '1', since: '2026-12-30T10:04:00.000Z' } });
  await b.tools.housekeeping();
  assert.equal(ctl(a.fa), '1'); assert.equal(a.fa.tvs[S].cec, '0'); assert.deepEqual(pend(a.dirs), {});
});

test('0.1.9: a switch back that does not stick is kept, said, and works on the next confirmed call', async () => {
  const a = setup({ [S]: { cec: '1' } });
  await doWake(a.tools);
  a.fa.tvs[S].cecStuck = true;
  assert.match(txt(await doSleepOff(a.tools)), /restore did not stick \(hdmi_cec_enabled reads 0\).*still off/);
  assert.equal(pend(a.dirs).streamer.cec, '1');
  a.fa.tvs[S].cecStuck = false;
  await doSleepOff(a.tools);
  assert.equal(a.fa.tvs[S].cec, '1'); assert.deepEqual(pend(a.dirs), {});
});

test('F7/F8: CEC back on wakes the box: one more SLEEP, unless something plays, another app is up or a key was pressed', async () => {
  const APP = 'com.stremio.one';
  const go = async (o, before = {}) => { const x = setup({ [S]: { cec: '1', userActivity: 5000, cecOnWakes: 'state-awake-home.txt', ...o } }); await doWake(x.tools); Object.assign(x.fa.tvs[S], before); x.s = txt(await doSleepOff(x.tools, { force: true })); return x; };
  const again = (x, why) => { assert.match(x.s, /woke the TV; SLEEP sent once more, screen now Asleep/, why); assert.equal(nSleep(x.fa), 2, why); };
  const left = (x, why) => { assert.match(x.s, /woke the TV.*left as it is/, why); assert.equal(nSleep(x.fa), 1, why); assert.equal(x.fa.tvs[S].cec, '1'); };
  for (const cecWakeReads of [0, 1]) {
    again(await go({ cecWakeReads }), `home screen, awake at look ${cecWakeReads + 1}`);
    again(await go({ cecWakeReads, front: APP }), 'the same app as before the SLEEP');
    left(await go({ cecWakeReads, onWoken: (t) => { t.front = APP; } }), 'another app came up');
    left(await go({ cecWakeReads, onWoken: (t) => { t.media = [['a.b', 'PLAYING(3)']]; } }), 'something plays');
    left(await go({ cecWakeReads, onWoken: (t, n) => { if (n === 2) t.userActivity += 300; } }), 'a key between the two looks');
  }
  const still = await go({ cecWakeReads: 9 }); assert.equal(nSleep(still.fa), 1); assert.doesNotMatch(still.s, /woke/);
});

test('0.1.9: the longest SLEEP call: how many adb calls and how much waiting; too late in the call, the switch is left for the next one', async () => {
  const waits = [];
  const x = setup({ [S]: { cec: '1', userActivity: 5000, cecOnWakes: 'state-awake-home.txt', cecWakeReads: 1, sleepTo: ['state-dreaming.txt', 'state-asleep-paused.txt', 'state-asleep-paused.txt'] } }, { sleep: async (ms) => { waits.push(ms); } });
  await doWake(x.tools); waits.length = 0; const n = x.fa.calls.length;
  const s = txt(await doSleepOff(x.tools));
  assert.match(s, /Screensaver came up/); assert.match(s, /woke the TV; SLEEP sent once more/);
  const calls = x.fa.calls.length - n; const wait = waits.reduce((a, b) => a + b, 0);
  assert.equal(calls, 18); assert.equal(wait, 10_500);
  const y = setup({ [S]: { cec: '1' } });
  await doWake(y.tools);
  const r = await y.tools.call('key', { tv: 'streamer', key: 'SLEEP', others_off: true }, { deadline: Date.now() + 14_000 });
  assert.equal(r.isError, false); assert.match(txt(r), /Too little time left.*still off/); assert.equal(y.fa.tvs[S].cec, '0'); assert.equal(pend(y.dirs).streamer.cec, '1');
});

const listRow = async (tools, id = 'streamer') => JSON.parse(txt(await tools.call('list_tvs', {}))).find((t) => t.id === id);

test('G1: the switch back took effect but its answer was lost: said plainly, a plain SLEEP is refused, the confirmed call ends it', async () => {
  for (const lost of [{ cecThrows: 'after' }, { cecGetThrows: '1' }]) {
    const { tools, fa, dirs } = setup({ [S]: { cec: '1', cecOnWakes: 'state-awake-home.txt' } });
    await doWake(tools);
    Object.assign(fa.tvs[S], lost);
    const r = txt(await doSleepOff(tools));
    assert.match(r, /SLEEP sent\..*hdmi_cec_enabled may be ON now and the box awake.*list_tvs.*both off.*others_off: true/);
    assert.ok(!r.includes(lan(120)), 'no address');
    assert.equal(fa.tvs[S].cec, '1'); assert.equal(pend(dirs).streamer.cec, '1'); assert.equal(nSleep(fa), 1);
    fa.tvs[S].cecThrows = fa.tvs[S].cecGetThrows = fa.tvs[S].cecOnWakes = undefined;
    fa.tvs[S].screen = 'state-awake-home.txt'; delete fa.tvs[S].wakeIn;
    for (const o of [{}, { force: true }, { others_off: false }]) {
      const no = await doSleep(tools, o);
      assert.equal(no.isError, true); assert.match(txt(no), /SLEEP not sent.*reads 1 \(on\).*others_off: true/);
    }
    assert.equal(nSleep(fa), 1, 'no SLEEP with CEC on');
    const e = await doSleepOff(tools);
    assert.equal(e.isError, false, txt(e)); assert.match(txt(e), /HDMI-CEC back to 1/); assert.deepEqual(pend(dirs), {});
  }
});

test('G1: with a hold, a plain SLEEP needs a clear 0', async () => {
  const { tools, fa } = setup({ [S]: { cec: '1' } });
  await doWake(tools);
  fa.tvs[S].cecAnswer = '';
  assert.match(txt(await doSleep(tools)), /SLEEP not sent.*no clear answer/); assert.equal(nSleep(fa), 0);
  fa.tvs[S].cecAnswer = undefined;
  assert.equal((await doSleep(tools)).isError, false); assert.equal(nSleep(fa), 1);
});

test('G1: the TV stops answering after the switch back: the answer keeps "back to 1" and says the box may be awake', async () => {
  const { tools, fa, dirs } = setup({ [S]: { cec: '1', cecOnWakes: 'state-awake-home.txt', onWoken: () => { throw new Error(`Command failed: adb -s ${S} shell`); } } });
  await doWake(tools);
  const r = txt(await doSleepOff(tools));
  assert.match(r, /SLEEP sent\. HDMI-CEC back to 1 .*may be awake with HDMI-CEC on.*others_off: true/); assert.ok(!r.includes(lan(120)));
  assert.equal(fa.tvs[S].cec, '1'); assert.deepEqual(pend(dirs), {});
});

test('G1: the TV stops answering in a plain SLEEP: hdmi_cec_enabled is not said to be on', async () => {
  const { tools, fa, dirs } = setup({ [S]: { cec: '1' } });
  await doWake(tools);
  fa.tvs[S].onCecPut = () => { throw new Error('adb died'); };
  const r = txt(await doSleep(tools));
  assert.match(r, /SLEEP sent\. The TV stopped answering: hdmi_control_enabled may still be off.*hdmi_cec_enabled is still off/); assert.doesNotMatch(r, /may be ON/);
  assert.equal(pend(dirs).streamer.value, '1'); assert.equal(pend(dirs).streamer.cec, '1');
});

test('G2: list_tvs shows the hold on every kind of row, also when the TV does not answer', async () => {
  const a = setup({ [S]: { cec: '1' } });
  await doWake(a.tools);
  const shown = async (tools, status) => { const r = await listRow(tools); assert.match(r.status, status); assert.ok(r.hdmi_cec_held_off_since, String(status)); assert.deepEqual(r.hdmi_cec_still_off, ['hdmi_control_enabled', 'hdmi_cec_enabled']); };
  await shown(a.tools, /^online/);
  a.fa.tvs[S].state = 'missing'; await shown(a.tools, /^offline/);
  a.fa.tvs[S].state = 'unauthorized'; await shown(a.tools, /^offline/);
  await shown(a.tools, /^unauthorized \(cached\)/);
  assert.equal((await listRow(a.tools, 'tcl')).hdmi_cec_held_off_since, undefined);
});

test('G3: first setting already 0 and the second refuses to go off: no empty hold stays behind', async () => {
  const { tools, dirs } = setup({ [S]: { cec: '1', cecStuck: true, settings: { 'global/hdmi_control_enabled': '0' } } });
  assert.match(txt(await doWake(tools)), /WAKEUP not sent/);
  assert.equal((await listRow(tools)).hdmi_cec_held_off_since, undefined); assert.deepEqual(pend(dirs), {});
});

test('G4: a TV that may never sleep but knows the second setting gets no guarded wake; without that setting it still does', async () => {
  const a = setup({ [S]: { cec: '1' } }); const both = restart(a, null, ['no_sleep', 'guarded_wake']);
  assert.match(txt(await doWake(both.tools)), /rule no_sleep.*WAKEUP not sent, nothing changed/);
  assert.ok(!a.fa.shells(S).some((c) => /^input|settings put| set /.test(c)));
  const b = setup(); const old = restart(b, null, ['no_sleep', 'guarded_wake']);
  assert.equal((await doWake(old.tools)).isError, false);
});

test('G1: switched back on but the read after it is unclear: said as "may be ON", kept in the note, not "still off"', async () => {
  const { tools, fa, dirs } = setup({ [S]: { cec: '1' } });
  await doWake(tools);
  fa.tvs[S].cecGetOdd = 'on';
  const r = txt(await doSleepOff(tools));
  assert.match(r, /hdmi_cec_enabled reads something unclear.*hdmi_cec_enabled may be ON now/); assert.doesNotMatch(r, /still off/);
  assert.equal(pend(dirs).streamer.cec, '1');
});


test('0.1.10: paused AirPlay behind the home app no longer blocks keys; in front or playing it does', async () => {
  const A = 'io.github.jqssun.airplay';
  const a = setup({ [S]: { cec: '1', media: [[A, 'PAUSED(2)']] } });
  await doWake(a.tools);
  assert.equal((await a.tools.call('key', { tv: 'streamer', key: 'BACK' })).isError, false);
  a.fa.tvs[S].front = A;
  assert.match(txt(await a.tools.call('key', { tv: 'streamer', key: 'BACK' })), /in use/);
  a.fa.tvs[S].front = undefined; a.fa.tvs[S].media = [[A, 'PLAYING(3)']];
  assert.match(txt(await a.tools.call('key', { tv: 'streamer', key: 'BACK' })), /in use \(media playing/);
});
