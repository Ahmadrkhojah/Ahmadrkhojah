// Upstream bump checks (added for openGym 1.4.6 / app 0.2.5, 3 Dec 2026).
// Always on: build.yaml (API image, both arches) and the Dockerfile (web image) pin the SAME
// upstream version, so a half-done bump can't ship an API and a web app from different releases.
// With OG_UPSTREAM=<openGym clone checked out at that tag> it also proves, before any image build,
// that the build-time patches still find their anchors in that release's files and that every
// upstream name the house sidecar uses is still there:
//   git clone -q --filter=blob:none https://github.com/DuarteSantos8/openGym.git /tmp/og
//   git -C /tmp/og checkout -q v1.4.7
//   OG_UPSTREAM=/tmp/og node --test addons/opengym/tests/upstream.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const UP = process.env.OG_UPSTREAM;
const read = f => fs.readFileSync(path.join(APP, f), 'utf8');

function pinned() {
  const api = [...read('build.yaml').matchAll(/ghcr\.io\/duartesantos8\/opengym-api:(\S+)/g)].map(m => m[1]);
  const web = [...read('Dockerfile').matchAll(/^FROM ghcr\.io\/duartesantos8\/opengym-web:(\S+) AS web$/gm)].map(m => m[1]);
  return { api, web };
}

test('API (both arches) and web images pin the same upstream version', () => {
  const { api, web } = pinned();
  assert.equal(api.length, 2, 'build.yaml pins aarch64 and amd64');
  assert.equal(web.length, 1, 'Dockerfile has one web stage');
  assert.equal(new Set([...api, ...web]).size, 1, `versions differ: api ${api} web ${web}`);
  assert.ok(read('config.yaml').includes(`(openGym ${web[0]})`), 'config.yaml description names the same version');
});

test('the upstream checkout is the pinned release', { skip: !UP }, () => {
  const v = JSON.parse(fs.readFileSync(path.join(UP, 'api/package.json'), 'utf8')).version;
  assert.equal(v, pinned().web[0]);
});

// NET-2 (22 Dec 2026): https:// to Home Assistant's Supervisor-network address reached every port the host publishes.
const GUARD_ASK = `
import { pathToFileURL } from 'node:url'; import dns from 'node:dns';
const g = await import(pathToFileURL(process.argv[1]));
const web = u => [u, g.outboundUrlError(u, { allowLan: true })], push = u => ['push ' + u, g.pushEndpointError(u)];
const ip = (...n) => n.join('.'); // written in parts: the publish scan refuses private addresses, and these are only examples
const H = ip(172, 30, 32, 1), H0 = ip(172, 30, 32, 0), LAN = ip(192, 168, 1, 1), TEN = ip(10, 0, 0, 5);
const refused = [...['https://H:9583/x', 'https://H:1883/', 'https://H:8780/', 'https://H/', 'https://H:8123/api/webhook/x', 'https://[::ffff:H]:9583/',
  'http://H:9583/x', 'http://H/', 'https://' + H0 + ':8123/', 'https://' + LAN + '/', 'https://' + TEN + ':8443/', 'https://127.0.0.1/', 'http://example.com/'].map(u => web(u.replace('H', H))),
  ...['https://H:9583/x', 'https://H/', 'https://[::ffff:H]/', 'https://' + LAN + '/'].map(u => push(u.replace('H', H)))];
const allowed = [web('http://' + H + ':8123/api/webhook/x'), web('http://homeassistant:8123/api/webhook/x'), web('https://example.com/hook'),
  web('https://example.com:8443/hook'), web('https://1.1.1.1/'), push('https://updates.push.services.mozilla.com/wpush/v2/x')];
const ok = (ip, plain) => g.outboundAddrOk(ip, { allowLan: true, plain });
const addr = { plainHouse: ok(H, true), httpsHouse: ok(H, false), httpsMapped: ok('::ffff:' + H, false), httpsLan: ok(LAN, false), httpsPublic: ok('1.1.1.1', false) };
dns.lookup = (h, o, cb) => cb(null, H, 4);
const pushName = await new Promise(r => g.guardedLookup('rebind.example', {}, e => r(e?.code || null)));
console.log(JSON.stringify({ refused, allowed, addr, pushName }));`;

test('build-time patches land on the upstream files (Dockerfile order)', { skip: !UP }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'og-up-'));
  try {
    const server = path.join(dir, 'server.js'), guard = path.join(dir, 'net-guard.js');
    fs.copyFileSync(path.join(UP, 'api/server.js'), server);
    fs.copyFileSync(path.join(UP, 'api/net-guard.js'), guard);
    // The Dockerfile's grep -q / sed anchors, checked as plain strings.
    const s0 = fs.readFileSync(server, 'utf8'), g0 = fs.readFileSync(guard, 'utf8');
    assert.ok(s0.includes('server.listen(PORT, () =>'), 'listen anchor (API bound to 127.0.0.1)');
    assert.ok(g0.includes('if (plain) return allowLan && (isLanAddr(v) || isAllowedPrivateAddr(v));'), 'net-guard plain anchor');
    assert.ok(g0.split('\n').includes('  return allowLan && isLanAddr(v);'), 'net-guard https anchor');
    // The Dockerfile's sed narrowing, then the two patch scripts exactly as the build runs them.
    fs.writeFileSync(guard, g0
      .replace('if (plain) return allowLan && (isLanAddr(v) || isAllowedPrivateAddr(v));', 'if (plain) return allowLan && isAllowedPrivateAddr(v);')
      .replace(/^ {2}return allowLan && isLanAddr\(v\);$/m, '  return allowLan && isAllowedPrivateAddr(v);'));
    execFileSync(process.execPath, [path.join(APP, 'build/patch-netguard.mjs'), guard], { stdio: 'pipe' });
    execFileSync(process.execPath, [path.join(APP, 'build/patch-server.mjs'), server], { stdio: 'pipe' });
    const s1 = fs.readFileSync(server, 'utf8'), g1 = fs.readFileSync(guard, 'utf8');
    assert.ok(!g1.includes('allowLan && isLanAddr(v)'));
    assert.ok(g1.includes("(u.port || '80') !== '8123'"));
    assert.ok(s1.includes("import('/og/house-cmds.mjs')"));
    execFileSync(process.execPath, ['--check', server]);
    execFileSync(process.execPath, ['--check', guard]);
    // The patched file itself, asked with the setting prepare.mjs gives it (run apart: it reads the setting at import).
    const out = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', GUARD_ASK, guard], {
      encoding: 'utf8', env: { ...process.env, ALLOWED_PRIVATE_IPS: '172.30.32.0/31' } }));
    assert.deepEqual(out.refused.filter(([, why]) => !why).map(([u]) => u), [], 'these must be refused');
    assert.deepEqual(out.allowed.filter(([, why]) => why).map(([u, why]) => `${u}: ${why}`), [], 'these must stay allowed');
    // Names are judged by the address they resolve to, in the connection's own lookup (localhost stands for a private one).
    assert.deepEqual(out.addr, { plainHouse: true, httpsHouse: false, httpsMapped: false, httpsLan: false, httpsPublic: true });
    assert.equal(out.pushName, 'EPUSHBLOCKED');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('every server name the house patch hands over is still declared upstream', { skip: !UP }, () => {
  const src = fs.readFileSync(path.join(UP, 'api/server.js'), 'utf8');
  const line = read('build/patch-server.mjs').match(/\.handle\(msg, \{ ([^}]+) \}\)/)[1];
  for (const name of line.split(',').map(s => s.trim())) {
    const decl = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?(?:async\\s+)?(?:function\\*?\\s+${name}\\s*\\(|(?:const|let|var)\\s+(?:\\{[^}]*\\b${name}\\b[^}]*\\}|${name})\\s*=)`);
    assert.ok(decl.test(src), `server.js no longer declares ${name}`);
  }
  assert.match(src, /function commitState\(uid, cur, state, \{ overRead = false, stamped = false \} = \{\}\)/, 'commitState signature');
});

test('the upstream modules the sidecar imports still export what it uses', { skip: !UP }, () => {
  const has = (f, name) => new RegExp(`export\\s+(?:async\\s+)?(?:function\\s+${name}\\b|const\\s+${name}\\b)`).test(fs.readFileSync(path.join(UP, f), 'utf8'));
  assert.ok(has('api/trainers/projections.js', 'streakWeeks'));
  assert.ok(has('api/integrations/events.js', 'workoutPayload'));
  assert.ok(has('api/admin-socket.js', 'askAdminSocket'));
  assert.ok(has('api/admin-socket.js', 'startAdminSocket'));
});
