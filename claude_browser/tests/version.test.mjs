// The version and the browser image pin are written in several files; these tests keep them the same.
//   node --test addons/claude_browser/tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
const all = (text, re) => [...text.matchAll(re)].map((m) => m[1]);

test('config.yaml, the Dockerfile label and the gateway report one version', () => {
  const want = all(read('config.yaml'), /^version: "([^"]+)"$/gm);
  assert.equal(want.length, 1); assert.match(want[0], /^\d+\.\d+\.\d+$/);
  assert.deepEqual(all(read('Dockerfile'), /io\.hass\.version="([^"]*)"/g), want);
  assert.deepEqual(all(read('rootfs/cb/gateway.mjs'), /^const VERSION = '([^']+)';$/gm), want);
});

test('the image is pinned by tag and digest in the one FROM line; build.yaml and the description name the same tag', () => {
  const from = all(read('Dockerfile'), /^FROM (.+)$/gm);
  assert.equal(from.length, 1);
  const m = /^mcr\.microsoft\.com\/playwright\/mcp:v(\d+\.\d+\.\d+)@sha256:[0-9a-f]{64}$/.exec(from[0]);
  assert.ok(m, from[0]);
  assert.deepEqual(all(read('build.yaml'), /^ {2}(?:aarch64|amd64): (.+)$/gm), Array(2).fill(`mcr.microsoft.com/playwright/mcp:v${m[1]}`));
  assert.ok(read('config.yaml').includes(`(Playwright MCP ${m[1]})`));
});

test('build.yaml stays in the form Supervisor accepts (a digest there would drop the whole file)', () => {
  // Supervisor 2026.12.4, supervisor/apps/validate.py RE_DOCKER_IMAGE_BUILD.
  const re = /^([a-zA-Z\-.:\d{}]+\/)*?([\-\w{}]+)\/([\-\w{}]+)(:[.\-\w{}]+)?$/;
  for (const v of all(read('build.yaml'), /^ {2}\w+: (.+)$/gm)) assert.match(v, re);
});
