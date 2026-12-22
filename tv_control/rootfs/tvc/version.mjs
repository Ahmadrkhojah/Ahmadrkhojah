// The app's version, from ONE place: `version:` in config.yaml (0.1.4; 0.1.0 to 0.1.3 all called themselves 0.1.0
// because the number was typed here by hand). The Dockerfile runs `node version.mjs config.yaml VERSION` while the
// image is built, so the running app reads VERSION next to this file; config.yaml itself is not shipped.
// In the source tree (tests) there is no VERSION file and config.yaml is read directly.
import fs from 'node:fs';

const VERSION_RE = /^\d+\.\d+\.\d+$/;

/** The version in a config.yaml text; throws unless there is exactly one top-level `version: "x.y.z"` line. */
export function versionFromConfig(text) {
  const found = [...String(text).matchAll(/^version:[ \t]*"?([^"\s#]+)"?[ \t]*$/gm)].map((m) => m[1]);
  if (found.length !== 1 || !VERSION_RE.test(found[0])) throw new Error('config.yaml: expected one line version: "x.y.z"');
  return found[0];
}

/** What the running app reports. A broken image says "unknown"; it still starts. */
export function readVersion({ file = new URL('./VERSION', import.meta.url), config = new URL('../../config.yaml', import.meta.url) } = {}) {
  try {
    const v = fs.readFileSync(file, 'utf8').trim();
    return VERSION_RE.test(v) ? v : 'unknown';
  } catch { /* no VERSION file: source tree */ }
  try { return versionFromConfig(fs.readFileSync(config, 'utf8')); } catch { return 'unknown'; }
}

export const VERSION = readVersion();

// Build step: node version.mjs <config.yaml> <out> [BUILD_VERSION from Supervisor]. A bad or different version fails the build.
if (process.argv[1]?.endsWith('/version.mjs')) {
  const [config, out, want] = process.argv.slice(2);
  const v = versionFromConfig(fs.readFileSync(config, 'utf8'));
  if (want && want !== v) throw new Error(`config.yaml says ${v}, the build was started for ${want}`);
  fs.writeFileSync(out, `${v}\n`);
  console.log(`TV Control version ${v}`);
}
