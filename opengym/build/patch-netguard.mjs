// Build-time patch of openGym's net-guard.js (run once by the Dockerfile, after the
// ALLOWED_PRIVATE_IPS narrowing). ALLOWED_PRIVATE_IPS is the host's Supervisor-network range, so
// every port the host publishes sits behind it (ha-mcp, Mosquitto, Google Drive Backup, z2m,
// openGym itself), and a webhook's answer tells its sender which of them are open. What stays
// open is Home Assistant's own port 8123, and only over the plain http:// it speaks there.
//  1. Audit 23 Nov 2026: plain http:// webhooks go to port 8123 only.
//  2. NET-2, 22 Dec 2026: https:// never goes to that range, on any port. Webhooks and browser-push
//     endpoints both, for a written address and for a name that resolves to one.
// Fails the build if an anchor is not there exactly once.
import fs from 'node:fs';
const file = process.argv[2] || '/app/net-guard.js';
const PATCHES = [
  ['plain http webhooks pinned to port 8123',
    "  if (!host) return 'url is not valid';\n",
    "  if (!host) return 'url is not valid';\n  if (plain && (u.port || '80') !== '8123') return 'plain http:// webhooks may only go to Home Assistant on port 8123';\n"],
  ['https webhooks never to a house address',
    '  if (!isPrivateAddr(v)) return true;\n',
    '  if (isAllowedPrivateAddr(v)) return false; // https (NET-2)\n  if (!isPrivateAddr(v)) return true;\n'],
  ['push endpoints: names',
    '    if (list.some(a => isPrivateAddr(a.address))) {\n',
    '    if (list.some(a => isPrivateAddr(a.address) || isAllowedPrivateAddr(a.address))) { // NET-2\n'],
  ['push endpoints: written addresses',
    "    if (isPrivateAddr(host)) return 'endpoint must not point at a private address';\n",
    "    if (isPrivateAddr(host) || isAllowedPrivateAddr(host)) return 'endpoint must not point at a private address'; // NET-2\n"],
];
let src = fs.readFileSync(file, 'utf8');
for (const [what, from, to] of PATCHES) {
  const n = src.split(from).length - 1;
  if (n !== 1) { console.error(`patch-netguard: ${what}: expected the line once, found ${n}`); process.exit(1); }
  src = src.replace(from, () => to);
}
fs.writeFileSync(file, src);
const now = fs.readFileSync(file, 'utf8');
for (const [what, , to] of PATCHES) if (!now.includes(to)) { console.error(`patch-netguard: ${what}: did not land`); process.exit(1); }
console.log(`patch-netguard: ${PATCHES.map(([what]) => what).join('; ')}`);
