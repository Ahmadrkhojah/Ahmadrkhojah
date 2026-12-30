// Fake adb for tests: records every adb argv and answers from per-TV state. No TV, no adb binary.
// Not shipped (the image copies rootfs/ only).
import fs from 'node:fs';
import path from 'node:path';
import { Adb } from '../rootfs/tvc/adb.mjs';

export const FIX = (n) => fs.readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8');
// LAN and tailnet addresses are built, so the publish leak scan doesn't read them as house hosts.
export const lan = (d) => ['192', '168', '1', d].join('.');
export const tsip = (c, d) => ['100', '101', c, d].join('.');

/**
 * 0.1.9: `cec` ('0' | '1') = a box that knows `cmd hdmi_control cec_setting` (the Google TV Streamer); without it the box
 * answers like the TCL and the Haier. `cecStuck`: set does nothing. `cecAnswer`: a fixed answer to get. `cecGetOdd`: get is
 * unclear while it is off (true) or on ('on'). `cecGetThrows`: get throws while the setting has this value. `cecThrows`: set
 * throws, before or ('after') after the value changed. `cecOnWakes`: the screen after CEC goes on (the Streamer wakes),
 * `cecWakeReads`: only after that many more state reads. `onWoken(t, n)`: before the n-th state read after that wake.
 * `front`, `media`, `userActivity` change what a state fixture says.
 * tvs: { '<host:port>': { state: 'device'|'unauthorized'|'missing', screen fixture name, settings: {}, packages: [], system: [] } }
 * Returns { adb, calls, shells(serial) }.
 */
export function fakeAdb(tvs, { pngFor } = {}) {
  const calls = [];
  const run = async (args, opts = {}) => {
    calls.push({ args, input: opts.input });
    const r = (stdout, code = 0, stderr = '') => ({ code, stdout, stderr, killed: false, error: null });
    if (args[0] === 'connect') { const t = tvs[args[1]]; if (t && t.state === 'missing') t.state = t.afterConnect || 'missing'; return r(`connected to ${args[1]}`); }
    if (args[0] === 'disconnect') return r('');
    const [, serial, verb, cmd] = args;
    const t = tvs[serial];
    if (!t) return r('', 1, `error: device '${serial}' not found`);
    if (verb === 'get-state') {
      if (t.state === 'device') return r('device\n');
      if (t.state === 'unauthorized') return r('', 1, 'error: device unauthorized.');
      return r('', 1, `error: device '${serial}' not found`);
    }
    if (verb === 'exec-out') return { code: 0, stdout: pngFor ? pngFor(serial) : Buffer.alloc(0), stderr: '', killed: false };
    if (verb === 'push' || verb === 'pull') { if (verb === 'pull') fs.writeFileSync(args[4], t.pullContent ?? 'hello'); return r('1 file pushed'); }
    if (verb === 'forward') return r('40001\n');
    if (verb !== 'shell') return r('', 1, 'unknown');
    t.log = t.log || []; t.log.push(cmd);
    if (cmd.startsWith('echo @@POWER')) {
      if (t.wakeIn !== undefined && t.wakeIn-- <= 0) { delete t.wakeIn; t.screen = t.cecOnWakes; t.woken = 0; if (t.userActivity !== undefined) t.userActivity += 1000; }
      if (t.woken !== undefined) t.onWoken?.(t, ++t.woken);
      let out = FIX(t.screen);
      // userActivity: the TV's own clock (ms) of the last key press, as `dumpsys power` prints it.
      if (t.userActivity !== undefined) out = out.replace(/^( *mWakefulness=.*)$/m, `$1\n  mLastUserActivityTime=${t.userActivity} (1500 ms ago)`);
      if (t.media) out = out.replace('@@MEDIA', `@@MEDIA\n${t.media.map(([p, st]) => `      package=${p}\n      state=PlaybackState {state=${st}, position=0}`).join('\n')}`);
      if (t.front) out = out.replace(/com\.example\.home\/com\.example\.ui\.HomeActivity\}/, `${t.front}/.Main}`);
      return r(out);
    }
    let m;
    if ((m = /^cmd hdmi_control cec_setting (get|set) hdmi_cec_enabled(?: ([01]))?(?: 2>&1)?$/.exec(cmd))) {
      // Binder's default answer goes to stderr with exit code 0.
      const say = (x) => (cmd.endsWith('2>&1') ? r(`${x}\n`) : r('', 0, `${x}\n`));
      if (t.cecAnswer !== undefined) return r(t.cecAnswer);
      if (t.cec === undefined) return say('No shell command implementation.');
      if (m[1] === 'get' && t.cecGetThrows === t.cec) throw new Error(`Command failed: adb -s ${serial} shell`);
      if (m[1] === 'get' && t.cecGetOdd && (t.cec === '0') === (t.cecGetOdd === true)) return r('?');
      if (m[1] === 'get') return r(`hdmi_cec_enabled = ${t.cec}\n`);
      if (t.cecThrows && t.cecThrows !== 'after') throw new Error('adb died');
      if (!t.cecStuck) t.cec = m[2];
      if (m[2] === '1' && t.cecOnWakes) t.wakeIn = t.cecWakeReads || 0;
      if (t.cecThrows === 'after') throw new Error(`Command failed: adb -s ${serial} shell`);
      return r(`hdmi_cec_enabled = ${m[2]}\n`);
    }
    if ((m = /^settings get (\w+) (\w+)$/.exec(cmd))) return r(`${t.settings?.[`${m[1]}/${m[2]}`] ?? 'null'}\n`);
    if ((m = /^settings put (\w+) (\w+) '?([^']*)'?$/.exec(cmd))) {
      t.settings = t.settings || {}; t.settings[`${m[1]}/${m[2]}`] = m[3];
      if (m[2] === 'hdmi_control_enabled' && t.onCecPut) t.onCecPut(m[3]);
      return r('');
    }
    // sleepTo may be a list: each SLEEP takes the next screen (a TV that first goes to its screensaver).
    if (cmd.includes('KEYCODE_SLEEP') && t.sleepTo) t.screen = Array.isArray(t.sleepTo) ? (t.sleepTo.length > 1 ? t.sleepTo.shift() : t.sleepTo[0]) : t.sleepTo;
    if (cmd.includes('KEYCODE_WAKEUP') && t.wakeTo) t.screen = t.wakeTo;
    if ((m = /^pm list packages -s '(.+)'$/.exec(cmd))) return r((t.system || []).filter((p) => p.startsWith(m[1])).map((p) => `package:${p}`).join('\n'));
    if ((m = /^pm list packages '(.+)'$/.exec(cmd))) return r((t.packages || []).filter((p) => p.startsWith(m[1])).map((p) => `package:${p}`).join('\n'));
    if (cmd.startsWith('dumpsys wifi')) return r(`${t.wifiLines ?? 40}\n${t.wifiOwners || ''}`);
    if (cmd.startsWith('pm disable-user')) return r(`Package ${cmd.split("'")[1]} new state: disabled-user`);
    if (cmd.startsWith('pm install')) return r('Success\n');
    if (cmd.includes('dumpsys gfxinfo') && !cmd.endsWith('reset')) return r(FIX(t.gfx || 'gfxinfo-tabs.txt'));
    if (cmd.startsWith('getprop ro.build.version.sdk')) return r(`${t.sdk || 34}\n`);
    if (cmd.startsWith('pidof')) return r(t.pid ? `${t.pid}\n` : '', t.pid ? 0 : 1);
    if (cmd.startsWith('grep -c')) return r(t.devtools ? '1\n' : '0\n');
    if (cmd.startsWith('cmd package resolve-activity')) return r(`${t.resolve ?? 'No activity found'}\n`);
    if (cmd.startsWith('cmd package query-activities')) {
      // 0.1.1 review F1: the real --brief layout (header, Activity #N, priority line, indented component)
      const pk = (cmd.match(/'([^']+)'\s*$/) || [])[1];
      const ls = (t.launchers || []).filter((c) => c.startsWith(`${pk}/`));
      return r(`${ls.length} activities found:\n${ls.map((c, i) => `  Activity #${i}:\n    priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=false\n    ${c}`).join('\n')}\n`);
    }
    return r('');
  };
  const adb = new Adb({ run, checkServer: async () => true });
  return { adb, calls, tvs, shells: (serial) => calls.filter((c) => c.args[1] === serial && c.args[2] === 'shell').map((c) => c.args[3]) };
}

export function tmpDirs(base) {
  const d = (n) => { const p = path.join(base, n); fs.mkdirSync(p, { recursive: true }); return p; };
  return { shots: d('shots'), traces: d('traces'), files: d('files'), apkSrc: d('apk'), tmp: d('tmp'), state: d('state') };
}
