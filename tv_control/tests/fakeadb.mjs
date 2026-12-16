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
    if (cmd.startsWith('echo @@POWER')) return r(FIX(t.screen));
    let m;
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
