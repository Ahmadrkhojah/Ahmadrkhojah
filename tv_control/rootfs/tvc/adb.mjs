// Thin adb client wrapper. Every call is `adb <argv>` through execFile (no local shell). What runs on the
// TV is a fixed command template whose variable parts were validated in policy.mjs and quoted with shq().
// The runner is injectable so tests/fakeadb.mjs can record every command without a TV.
import { execFile } from 'node:child_process';
import net from 'node:net';

// Review F7: the adb server listens on an abstract unix socket, not TCP: only processes inside this app's
// network namespace can reach it (no other container on the Supervisor network).
export const ADB_SOCKET = 'localabstract:tvc-adb';

/** Default runner: adb from PATH, server on the abstract socket tvc-adb (started by run.sh as its own user). */
export function execRunner({ bin = 'adb', env = {} } = {}) {
  return (args, { timeoutMs = 10_000, binary = false, maxBuffer = 4 * 1024 * 1024, input } = {}) => new Promise((resolve) => {
    const child = execFile(bin, args, {
      timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer, encoding: binary ? 'buffer' : 'utf8',
      // ADB_MDNS: a client that finds no server starts one itself; that one must not search the network either.
      env: { PATH: '/usr/bin:/bin', ADB_SERVER_SOCKET: ADB_SOCKET, ADB_MDNS: '0', ...env },
    }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
        killed: !!err?.killed, stdout, stderr: String(stderr || ''),
        error: err && typeof err.code !== 'number' ? String(err.message || err.code) : null,
      });
    });
    if (input !== undefined) { child.stdin.end(input); } else child.stdin.end();
  });
}

/** Is the adb server listening? A client call would otherwise start a second, keyless server. */
export function serverUp(name = 'tvc-adb', timeoutMs = 800) {
  return new Promise((resolve) => {
    const s = net.connect({ path: `\0${name}` }); // leading NUL = Linux abstract socket
    const done = (v) => { s.destroy(); resolve(v); };
    s.setTimeout(timeoutMs, () => done(false));
    s.on('connect', () => done(true));
    s.on('error', () => done(false));
  });
}

export class AdbError extends Error {}

export class Adb {
  constructor({ run = execRunner(), checkServer = serverUp } = {}) { this.run = run; this.checkServer = checkServer; }

  async raw(args, opts = {}) {
    if (!(await this.checkServer())) throw new AdbError('adb server is not running (the app restarts it; try again in a few seconds)');
    const r = await this.run(args, opts);
    if (r.killed) throw new AdbError(`adb ${args.find((a) => !a.startsWith('-') && !a.includes(':')) || args[0]} timed out`);
    return r;
  }

  /** 'device' | 'unauthorized' | 'offline' | 'missing' */
  async state(serial) {
    const r = await this.raw(['-s', serial, 'get-state'], { timeoutMs: 4000 });
    const out = `${r.stdout}${r.stderr}`;
    if (/unauthorized/.test(out)) return 'unauthorized';
    if (r.code === 0 && /^device/m.test(String(r.stdout).trim())) return 'device';
    if (/offline/.test(out)) return 'offline';
    return 'missing';
  }

  async connect(serial) {
    const r = await this.raw(['connect', serial], { timeoutMs: 6000 });
    return `${r.stdout}${r.stderr}`.trim().slice(0, 200);
  }

  async disconnect(serial) { await this.raw(['disconnect', serial], { timeoutMs: 4000 }).catch(() => {}); }

  /** Run one shell command line on the TV. Returns { code, out }. */
  async shell(serial, cmd, { timeoutMs = 10_000, input, maxBuffer } = {}) {
    const r = await this.raw(['-s', serial, 'shell', cmd], { timeoutMs, input, maxBuffer });
    if (r.error && r.code !== 0 && !r.stdout) throw new AdbError(`adb shell failed: ${r.error.slice(0, 160)}`);
    return { code: r.code, out: String(r.stdout || '') + (r.code !== 0 ? String(r.stderr || '') : '') };
  }

  /** Binary stdout of a TV command (screencap -p). */
  async execOut(serial, cmd, { timeoutMs = 15_000, maxBuffer = 64 * 1024 * 1024 } = {}) {
    const r = await this.raw(['-s', serial, 'exec-out', cmd], { timeoutMs, binary: true, maxBuffer });
    if (r.code !== 0) throw new AdbError(`exec-out failed (${r.code}): ${r.stderr.slice(0, 160)}`);
    return r.stdout;
  }

  async push(serial, local, remote, timeoutMs = 120_000) {
    const r = await this.raw(['-s', serial, 'push', local, remote], { timeoutMs });
    if (r.code !== 0) throw new AdbError(`push failed: ${`${r.stderr}${r.stdout}`.slice(0, 200)}`);
  }

  async pull(serial, remote, local, timeoutMs = 60_000) {
    const r = await this.raw(['-s', serial, 'pull', remote, local], { timeoutMs });
    if (r.code !== 0) throw new AdbError(`pull failed: ${`${r.stderr}${r.stdout}`.slice(0, 200)}`);
  }

  /** adb forward tcp:0 <remote>; returns the local port adb picked. */
  async forward(serial, remote) {
    const r = await this.raw(['-s', serial, 'forward', 'tcp:0', remote], { timeoutMs: 5000 });
    const port = Number(String(r.stdout).trim());
    if (r.code !== 0 || !Number.isInteger(port) || port < 1) throw new AdbError(`forward failed: ${r.stderr.slice(0, 160)}`);
    return port;
  }

  async forwardRemove(serial, port) { await this.raw(['-s', serial, 'forward', '--remove', `tcp:${port}`], { timeoutMs: 4000 }).catch(() => {}); }
}
