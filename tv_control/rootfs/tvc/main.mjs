// TV Control entry point (started by run.sh as user tvgw). Reads the options, builds the TV list,
// starts the tailnet relays for away TVs, and serves MCP on :8935.
import fs from 'node:fs';
import path from 'node:path';
import { Adb, execRunner } from './adb.mjs';
import { createTools } from './tools.mjs';
import { createServer, makeAudit, tokenHashFrom, ensureDir, VERSION } from './gateway.mjs';
import { normaliseTvs, parseNeverList, parseLan, PACKAGE, DEFAULT_IDLE_APPS } from './policy.mjs';
import { startRelay } from './relay.mjs';

const log = (m) => process.stdout.write(`[gateway] ${new Date().toISOString()} ${m}\n`);
const env = process.env;
let o = {};
try { o = JSON.parse(fs.readFileSync(env.TVC_OPTIONS || '/run/tvc/options.json', 'utf8')); } catch (e) { log(`options unreadable (${e.message}); no TVs`); }

const lan = parseLan(o.allowed_lan) ? o.allowed_lan : '192.168.1.0/24';
const tvs = normaliseTvs(o.tvs, { lan });
const pkgs = (v) => (Array.isArray(v) ? v.map(String).filter((p) => PACKAGE.test(p.replace(/[.*]$/, '').replace(/\.$/, '')) || /^[A-Za-z][\w.]*\.$/.test(p)) : []);
const share = env.TVC_SHARE || '/share/tv-control';
const dirs = {
  shots: ensureDir(path.join(share, 'shots')), traces: ensureDir(path.join(share, 'traces')),
  files: ensureDir(path.join(share, 'files')), apkSrc: env.TVC_APK_SRC || '/share/tmp',
  tmp: ensureDir(env.TVC_TMP || '/data/tvc-tmp'), state: ensureDir(env.TVC_STATE || '/data/tvc-state'),
};
const opts = {
  idleApps: [...DEFAULT_IDLE_APPS, ...pkgs(o.idle_apps)],
  panelApps: pkgs(o.panel_apps),
  neverList: parseNeverList(fs.readFileSync(env.TVC_NEVER_FILE || new URL('./never-disable.txt', import.meta.url), 'utf8')),
  neverExtra: pkgs(o.never_disable_extra),
  ownPrefix: /^([A-Za-z][A-Za-z0-9_]*\.){1,4}$/.test(String(o.own_app_prefix || '')) ? o.own_app_prefix : '',
  webviewPackage: PACKAGE.test(String(o.webview_package || '')) ? o.webview_package : '',
  apkHosts: (Array.isArray(o.apk_hosts) ? o.apk_hosts : []).map(String).filter((h) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(h)),
  maxResultChars: Number.isInteger(o.max_result_chars) ? o.max_result_chars : 40000,
  maxApkMb: Number.isInteger(o.max_apk_mb) ? o.max_apk_mb : 300,
  requireHouseKey: o.require_house_key !== false,
};

// Away TVs: one local relay each, through the SOCKS5 proxy into the tailnet (if one is configured).
const relays = {};
const socks = /^([A-Za-z0-9.-]{1,253}):(\d{2,5})$/.exec(env.TVC_SOCKS || '');
let nextPort = 15601;
for (const t of tvs.filter((x) => x.away && !x.problem)) {
  if (!socks) { log(`${t.id}: away TV, but no tailnet path (tailnet_node off and tailnet_proxy empty)`); continue; }
  const port = nextPort++;
  // With the app's own tailnet node, run.sh writes TVC_TAILNET_OK only after it saw the node running with shields up.
  const okFile = env.TVC_TAILNET_OK || '';
  const gate = () => (okFile && !fs.existsSync(okFile) ? 'the tailnet node is not confirmed running with shields up (see the app log)' : null);
  startRelay({ listenPort: port, host: t.host, port: t.port, proxyHost: socks[1], proxyPort: Number(socks[2]), log, gate });
  relays[t.id] = port;
}

const adb = new Adb({ run: execRunner() });
const tools = createTools({
  adb, tvs, opts, dirs, relays, log, houseKey: env.TVC_HOUSE_KEY === '1',
  audit: makeAudit(path.join(share, 'audit.log')),
});
const server = createServer({ tools, tokenHash: tokenHashFrom(env.TVC_TOKEN_FILE || '/run/tvc/token') });
setInterval(() => { tools.housekeeping().catch(() => {}); }, 5 * 60_000).unref();
server.listen(Number(env.TVC_PORT || 8935), '0.0.0.0', () => {
  log(`TV Control ${VERSION} listening on :${env.TVC_PORT || 8935} (path /mcp, token required); `
    + `${tvs.length} TVs (${tvs.filter((t) => t.problem).map((t) => `${t.id}: ${t.problem}`).join('; ') || 'all valid'}); `
    + `house key ${env.TVC_HOUSE_KEY === '1' ? 'present' : 'absent'}; away relays ${Object.keys(relays).length}`);
});
