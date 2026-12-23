#!/bin/bash
# TV Control start script (root under tini). It
# 1. reads the options, makes the access token (in /data, never printed),
# 2. sets up the ADB keys: the app's own key (made by adb in /data on first start) and, if a copy was
#    placed in this app's config folder, Home Assistant's existing androidtv key (the TVs already trust
#    it, so no "Allow USB debugging?" prompt appears). Key material is never printed,
# 3. announces the MCP server to Home Assistant through Supervisor discovery, then drops the Supervisor token,
# 4. starts, each as its own user: the adb server (tvadb, abstract socket tvc-adb, holds the keys), the optional
#    userspace tailscaled for away TVs (tvts, SOCKS5 on 127.0.0.1:1055 only, used only after shields-up is confirmed) and the MCP gateway
#    (tvgw, :8935, holds the token, no keys),
# 5. watches them: a dead gateway stops the app (Supervisor's watchdog restarts it); a dead adb server
#    or tailscaled is restarted.
set -euo pipefail

OPT=/data/options.json
log() { echo "[run] $(date -Iseconds) $*"; }
opt() { node -e '
  const fs=require("fs"); let o={}; try{o=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{}
  const v=o[process.argv[2]]; process.stdout.write(v===undefined||v===null?process.argv[3]:String(v));' "$OPT" "$1" "$2"; }

TS_NODE=$(opt tailnet_node false)
TS_HOST=$(opt tailnet_hostname tv-control)
[[ "$TS_HOST" =~ ^[a-z0-9][a-z0-9-]{0,40}$ ]] || TS_HOST=tv-control
TS_PROXY=$(opt tailnet_proxy "")
[[ "$TS_PROXY" =~ ^[A-Za-z0-9.-]{1,253}:[0-9]{2,5}$ ]] || TS_PROXY=""

[ -r /tvc/PACKAGES ] && log "built with: $(tr '\n' ' ' < /tvc/PACKAGES)"

umask 077
mkdir -p /run/tvc && chmod 0711 /run/tvc

# ---- token: 256 random bits; root and tvgw only.
if [ ! -s /data/token ]; then
  node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("base64url"))' > /data/token
  log "new access token created (stored in /data/token, not shown)"
fi
install -o tvgw -g tvgw -m 0400 /data/token /run/tvc/token
[ -s "$OPT" ] || echo '{}' > /data/options.empty.json
install -o tvgw -g tvgw -m 0400 "$( [ -s "$OPT" ] && echo "$OPT" || echo /data/options.empty.json )" /run/tvc/options.json

# ---- folders. /share/tv-control: screenshots, traces, files, audit.log (owned by the gateway).
for d in /share/tv-control /share/tv-control/shots /share/tv-control/traces /share/tv-control/files; do
  if [ -L "$d" ]; then log "ERROR: $d is a symlink; refusing to start"; exit 1; fi
  mkdir -p "$d"; chown tvgw:tvgw "$d"; chmod 0750 "$d"
done
mkdir -p /data/tvc-tmp /data/tvc-state /data/adbhome/.android
chown tvgw:tvgw /data/tvc-tmp /data/tvc-state
chown -R tvadb:tvadb /data/adbhome; chmod 0700 /data/adbhome /data/adbhome/.android

# ---- Home Assistant's androidtv ADB key, if a copy is in this app's config folder (/config here =
#      /addon_configs/<this app> on the host). Checked by its first line only; never printed.
HOUSE_KEY=0
VENDOR=""
mkdir -p /run/tvc/keys && chown tvadb:tvadb /run/tvc/keys && chmod 0700 /run/tvc/keys
K=/config/androidtv_adbkey
if [ -f "$K" ] && [ ! -L "$K" ]; then
  if head -n 1 "$K" | grep -q -- '-----BEGIN .*PRIVATE KEY-----'; then
    install -o tvadb -g tvadb -m 0400 "$K" /run/tvc/keys/androidtv_adbkey
    VENDOR=/run/tvc/keys/androidtv_adbkey
    HOUSE_KEY=1
    case "$(stat -c %a "$K")" in 600|400) ;; *) log "WARN: $K is readable by others on the host; chmod 600 it" ;; esac
    log "Home Assistant's ADB key found and loaded (not shown)"
  else
    log "WARN: $K is not a PEM private key; ignored"
  fi
else
  log "no Home Assistant ADB key in this app's config folder: home TVs stay untouched until it is copied (README step 3)"
fi

# ---- announce to Home Assistant (the mcp integration keeps only the URL, so the token rides in it).
if [ -n "${SUPERVISOR_TOKEN:-}" ]; then
  node -e '
    const fs=require("fs"); const tok=fs.readFileSync("/data/token","utf8").trim();
    const H={authorization:"Bearer "+process.env.SUPERVISOR_TOKEN,"content-type":"application/json"};
    (async()=>{
      let host=require("os").hostname();
      try{const r=await fetch("http://supervisor/addons/self/info",{headers:H,signal:AbortSignal.timeout(5000)});const j=await r.json();if(j?.data?.hostname)host=j.data.hostname;}catch{}
      const body={service:"mcp",config:{url:`http://${host}:8935/mcp/${tok}`}};
      const r=await fetch("http://supervisor/discovery",{method:"POST",headers:H,body:JSON.stringify(body),signal:AbortSignal.timeout(10000)});
      console.log(`[run] discovery sent for http://${host}:8935/mcp -> HTTP ${r.status}`);
    })().catch(e=>{console.log("[run] discovery failed: "+e.message);});'
else
  log "WARN: no SUPERVISOR_TOKEN, discovery skipped"
fi
unset SUPERVISOR_TOKEN HASSIO_TOKEN || true

as() { local u=$1; shift; setpriv --reuid="$u" --regid="$u" --init-groups --no-new-privs "$@"; }
BASE_ENV=(env -i PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8)

start_adb() {
  log "adb server on localabstract:tvc-adb"
  # Abstract unix socket: reachable only inside this app's network namespace. No mDNS: TVs come only from the options.
  as tvadb "${BASE_ENV[@]}" HOME=/data/adbhome ADB_VENDOR_KEYS="$VENDOR" ADB_MDNS=0 ADB_MDNS_AUTO_CONNECT= \
    ADB_SERVER_SOCKET=localabstract:tvc-adb adb -L localabstract:tvc-adb server nodaemon > >(awk '{print "[adb] " $0; fflush()}') 2>&1 & ADB_PID=$!
}
SOCKS=""
TAILNET_OK=""
start_tailscale() {
  # Review F7-r2: one shields-up watcher at a time: stop the old one before a restart starts a new one.
  if [ -n "${TSW_PID:-}" ]; then kill "$TSW_PID" 2>/dev/null || true; wait "$TSW_PID" 2>/dev/null || true; fi
  rm -f /run/tvc/tailnet-ok
  mkdir -p /data/tailscale /run/tvc/ts; chown tvts:tvts /data/tailscale /run/tvc/ts; chmod 0700 /data/tailscale
  # Userspace networking: no tun device, no host network, no privileges. SOCKS5 on loopback inside this
  # container only. --port=0: a random UDP port, nothing to forward on the router.
  as tvts "${BASE_ENV[@]}" HOME=/data/tailscale tailscaled --tun=userspace-networking --socks5-server=127.0.0.1:1055 \
    --statedir=/data/tailscale --socket=/run/tvc/ts/tailscaled.sock --port=0 --no-logs-no-support \
    > >(awk 'tolower($0) !~ /nodekey|machinekey|authkey/ {print "[tailscaled] " $0; fflush()}') 2>&1 & TS_PID=$!
  sleep 3
  # Outbound only: shields up (no connections in), no routes, no DNS changes, no exit node. A login link is
  # printed once if this node isn't in the tailnet yet: opening it is the owner's step (README, away TVs).
  ( as tvts "${BASE_ENV[@]}" HOME=/data/tailscale tailscale --socket=/run/tvc/ts/tailscaled.sock up \
      --hostname="$TS_HOST" --accept-dns=false --accept-routes=false --shields-up --timeout=600s 2>&1 \
      | awk 'tolower($0) ~ /login\.tailscale\.com|success|error/ {print "[tailscale] " $0; fflush()}' ) &
  # Review F7: the relays use SOCKS only after the node is Running AND its prefs say ShieldsUp. Until then
  # (or if shields are ever off) /run/tvc/tailnet-ok is absent and every away-TV connection is refused.
  rm -f /run/tvc/tailnet-ok
  ( said=""
    while true; do
      st=$(as tvts "${BASE_ENV[@]}" HOME=/data/tailscale tailscale --socket=/run/tvc/ts/tailscaled.sock status --json 2>/dev/null \
           | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).BackendState))}catch{process.stdout.write("unknown")}})')
      sh_up=$(as tvts "${BASE_ENV[@]}" HOME=/data/tailscale tailscale --socket=/run/tvc/ts/tailscaled.sock debug prefs 2>/dev/null \
           | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).ShieldsUp===true))}catch{process.stdout.write("false")}})')
      if [ "$st" = "Running" ] && [ "$sh_up" = "true" ]; then
        [ -f /run/tvc/tailnet-ok ] || { touch /run/tvc/tailnet-ok; chmod 0644 /run/tvc/tailnet-ok; log "tailnet: node running with shields up; away TVs enabled"; }; said=""
      else
        rm -f /run/tvc/tailnet-ok
        msg="tailnet: away TVs off (state $st, shields up $sh_up)"; [ "$msg" = "$said" ] || { log "$msg"; said=$msg; }
      fi
      sleep 30
    done ) & TSW_PID=$!
}
if [ "$TS_NODE" = "true" ]; then
  start_tailscale; SOCKS=127.0.0.1:1055; TAILNET_OK=/run/tvc/tailnet-ok
  log "tailnet: own userspace node $TS_HOST, SOCKS5 127.0.0.1:1055 (inside this app only)"
elif [ -n "$TS_PROXY" ]; then
  SOCKS=$TS_PROXY; log "tailnet: SOCKS5 proxy $TS_PROXY"
fi

start_gateway() {
  as tvgw "${BASE_ENV[@]}" HOME=/nonexistent NODE_ENV=production TVC_TOKEN_FILE=/run/tvc/token TVC_OPTIONS=/run/tvc/options.json \
    TVC_HOUSE_KEY="$HOUSE_KEY" TVC_SOCKS="$SOCKS" TVC_TAILNET_OK="$TAILNET_OK" TVC_SHARE=/share/tv-control TVC_TMP=/data/tvc-tmp TVC_STATE=/data/tvc-state \
    node /tvc/main.mjs & GATEWAY_PID=$!
}
shutdown() { log "stopping"; kill "${GATEWAY_PID:-}" "${ADB_PID:-}" "${TS_PID:-}" "${TSW_PID:-}" 2>/dev/null || true; exit "${1:-0}"; }
trap 'shutdown 0' TERM INT

if [ -x /opt/perfetto/trace_processor_shell ] && timeout 20 /opt/perfetto/trace_processor_shell --version >/dev/null 2>&1; then
  log "perfetto analysis: available (trace_processor v59.1)"
else
  log "perfetto analysis: unavailable (traces are still saved)"
fi

start_adb
sleep 1
start_gateway
log "started: adb $ADB_PID, gateway $GATEWAY_PID${TS_PID:+, tailscaled $TS_PID}; house key $HOUSE_KEY"

while true; do
  sleep 5 & wait $! || true
  kill -0 "$GATEWAY_PID" 2>/dev/null || { log "gateway died"; shutdown 1; }
  if ! kill -0 "$ADB_PID" 2>/dev/null; then log "adb server died: restarting it"; start_adb; fi
  if [ -n "${TS_PID:-}" ] && ! kill -0 "$TS_PID" 2>/dev/null; then log "tailscaled died: restarting it"; start_tailscale; fi
done
