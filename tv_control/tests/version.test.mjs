// The version comes from config.yaml only (TV-6: every release until 0.1.3 called itself 0.1.0).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { VERSION, versionFromConfig, readVersion } from '../rootfs/tvc/version.mjs';
import * as gateway from '../rootfs/tvc/gateway.mjs';

const at = (f) => fileURLToPath(new URL(`../${f}`, import.meta.url));
const conf = fs.readFileSync(at('config.yaml'), 'utf8');
const want = /^version: "(\d+\.\d+\.\d+)"$/m.exec(conf)[1];

test('the reported version is config.yaml\'s, and the changelog starts with it', () => {
  assert.equal(VERSION, want);
  assert.equal(gateway.VERSION, want);
  assert.equal(/^## (\S+)/m.exec(fs.readFileSync(at('CHANGELOG.md'), 'utf8'))[1], want);
});

test('no version number is typed in the code or the Dockerfile label', () => {
  for (const f of ['gateway.mjs', 'main.mjs', 'version.mjs']) {
    assert.doesNotMatch(fs.readFileSync(at(`rootfs/tvc/${f}`), 'utf8'), /['"]\d+\.\d+\.\d+['"]/, f);
  }
  assert.match(fs.readFileSync(at('Dockerfile'), 'utf8'), /io\.hass\.version="\$\{BUILD_VERSION\}"/);
  assert.ok(!fs.existsSync(at('rootfs/tvc/VERSION')), 'VERSION is made by the build, never committed');
});

test('the base image is pinned by full version and digest in the one FROM line; build.yaml names the same version', () => {
  const docker = fs.readFileSync(at('Dockerfile'), 'utf8');
  const from = docker.match(/^FROM .+$/gm);
  assert.equal(from.length, 1);
  const m = /^FROM docker\.io\/library\/alpine:(\d+\.\d+\.\d+)@sha256:[0-9a-f]{64}$/.exec(from[0]);
  assert.ok(m, from[0]);
  const lines = [...fs.readFileSync(at('build.yaml'), 'utf8').matchAll(/^ {2}(?:aarch64|amd64): (.+)$/gm)].map((x) => x[1]);
  assert.deepEqual(lines, Array(2).fill(`docker.io/library/alpine:${m[1]}`));
  // Supervisor 2026.12.4, supervisor/apps/validate.py RE_DOCKER_IMAGE_BUILD: another form drops the whole file.
  for (const l of lines) assert.match(l, /^([a-zA-Z\-.:\d{}]+\/)*?([\-\w{}]+)\/([\-\w{}]+)(:[.\-\w{}]+)?$/);
});

test('the start log names the packages of the build, and the clock has its time zones', () => {
  const docker = fs.readFileSync(at('Dockerfile'), 'utf8');
  assert.match(docker, /apk add --no-cache [^;]*\btzdata\b/);
  assert.match(docker, /> \/tvc\/PACKAGES;/);
  assert.match(fs.readFileSync(at('rootfs/tvc/run.sh'), 'utf8'), /log "built with: \$\(tr '\\n' ' ' < \/tvc\/PACKAGES\)"/);
});

test('build step: writes VERSION from config.yaml; another BUILD_VERSION or an unreadable version stops the build', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tvcver-'));
  const out = path.join(dir, 'VERSION');
  const run = (...a) => spawnSync(process.execPath, [at('rootfs/tvc/version.mjs'), ...a], { encoding: 'utf8' });
  assert.equal(run(at('config.yaml'), out, '9.9.9').status, 1);
  assert.ok(!fs.existsSync(out));
  assert.equal(run(at('config.yaml'), out, '').status, 0); // a plain docker build without BUILD_VERSION
  assert.equal(run(at('config.yaml'), out, want).status, 0);
  assert.equal(fs.readFileSync(out, 'utf8'), `${want}\n`);
  assert.equal(readVersion({ file: out, config: '/nope' }), want);
  fs.writeFileSync(out, 'junk');
  assert.equal(readVersion({ file: out, config: at('config.yaml') }), 'unknown');
  assert.equal(readVersion({ file: path.join(dir, 'none'), config: path.join(dir, 'none') }), 'unknown');
  assert.throws(() => versionFromConfig('name: x\n'), /version/);
  assert.throws(() => versionFromConfig('version: "1.2.3"\nversion: "1.2.4"\n'), /version/);
  assert.equal(versionFromConfig('x:\n  version: "9.9.9"\nversion: 1.2.3\n'), '1.2.3');
});

test('adb never searches the network (mDNS), and an adb that cannot start fails the build', async () => {
  const run = fs.readFileSync(at('rootfs/tvc/run.sh'), 'utf8');
  const start = /^start_adb\(\) \{\n([\s\S]*?)^\}/m.exec(run)[1];
  assert.match(start, /"\$\{BASE_ENV\[@\]\}"[^\n]* ADB_MDNS=0 [\s\S]*\badb -L /); // after env -i, before adb
  const { execRunner } = await import('../rootfs/tvc/adb.mjs');
  const r = await execRunner({ bin: process.execPath })(['-p', 'process.env.ADB_MDNS']);
  assert.equal(r.stdout, '0\n');
  // `adb version | head` alone hides adb's exit code (no pipefail in the build's sh).
  assert.match(fs.readFileSync(at('Dockerfile'), 'utf8'), /^RUN set -eu; [\s\S]*?\badb version >\/dev\/null;/m);
});
