# Plain Alpine, pinned by full version AND by the digest of its multi-arch index (one value for aarch64 and amd64; read
# from registry-1.docker.io on 23 Dec 2026; 3.24.4 was pushed on 8 Nov 2026). Same Alpine line as the Home Assistant base
# every version up to 0.1.4 was really built on, so adb, node and tailscale stay the ones that run today. Written here
# because Supervisor accepts no digest in build.yaml. Bump version and digest together, and build.yaml.
# Alpine 3.25.1 (adb 37, Node 26) was 0.1.6 on 24 Dec 2026: every home TV read "missing" on the Pi. Don't go there again
# before adb 37 has connected to a real TV on aarch64 (docs/packages/tv-control.md).
# The packages below still come from that Alpine line's repository at build time (security fixes included).
FROM docker.io/library/alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf
ARG BUILD_ARCH

# Three users, so the parts can't read each other's secrets:
#   tvadb - the adb server (holds the ADB keys)
#   tvgw  - the MCP gateway (holds the access token; no keys)
#   tvts  - optional userspace tailscaled for away TVs (holds its node key)
# tzdata: Home Assistant's base had it; without it the start log's clock would be UTC.
# gcompat + libgcc: trace_processor_shell is a glibc build (needs GLIBC_2.17-2.23 symbols only).
RUN set -eu; \
    apk add --no-cache bash nodejs android-tools tailscale tini setpriv gcompat libgcc libstdc++ ca-certificates tzdata; \
    for u in tvadb tvgw tvts; do addgroup -S "$u"; adduser -S -D -H -G "$u" -s /sbin/nologin "$u"; done; \
    node -e 'if (typeof WebSocket !== "function") { console.error("node has no WebSocket"); process.exit(1); }'; \
    adb version >/dev/null; node --version; adb version | head -n 2; command -v setpriv tini tailscaled tailscale >/dev/null; \
    mkdir -p /tvc; { echo "alpine-$(cat /etc/alpine-release)"; apk info -v 2>/dev/null | grep -E '^(android-tools|nodejs|tailscale|gcompat|setpriv|tini|bash)-[0-9]' | sort; } > /tvc/PACKAGES; \
    echo "resolved packages:"; cat /tvc/PACKAGES

# Perfetto trace_processor_shell v59.1 for the perfetto_trace analysis, pinned by sha256.
# Hashes: computed 15 Dec 2026 from the official GCS bucket perfetto-luci-artifacts, after the file's md5
# matched the bucket's own object metadata (arm64 md5 eIn4glkmVVu9Ux1EBqj6jA==, amd64 ESZSklEk/Lt1Ry5jTiNHpg==).
# A failed download leaves the tool without analysis (traces still saved); a wrong hash fails the build.
RUN set -eu; \
    case "${BUILD_ARCH:-aarch64}" in \
      aarch64) A=linux-arm64; S=sha256:a08e4836171c87be3ba5834eef3489aa8803476d35f292ed7feaccae252747d0 ;; \
      amd64)   A=linux-amd64; S=sha256:2434129a3af4dc9e2034a476f7b76447b490975213e301769310d3bd0d5d6458 ;; \
      *) echo "no trace_processor for ${BUILD_ARCH}"; exit 0 ;; \
    esac; \
    mkdir -p /opt/perfetto; \
    node -e ' \
      const [url, out, want] = process.argv.slice(1); \
      (async () => { \
        const r = await fetch(url, { signal: AbortSignal.timeout(300000) }); \
        if (!r.ok) { console.log("trace_processor download HTTP " + r.status + ": analysis will be unavailable"); return; } \
        const b = Buffer.from(await r.arrayBuffer()); \
        const got = "sha256:" + require("crypto").createHash("sha256").update(b).digest("hex"); \
        if (got !== want) { console.error("trace_processor sha256 MISMATCH: " + got); process.exit(1); } \
        require("fs").writeFileSync(out, b, { mode: 0o755 }); console.log("trace_processor v59.1 verified"); \
      })().catch((e) => console.log("trace_processor download failed (" + e.message + "): analysis will be unavailable"));' \
      "https://commondatastorage.googleapis.com/perfetto-luci-artifacts/v59.1/${A}/trace_processor_shell" /opt/perfetto/trace_processor_shell "$S"

COPY rootfs/tvc/ /tvc/
# The version the app reports (start log, MCP serverInfo) comes from config.yaml, here, at build time (0.1.4).
# BUILD_VERSION is what Supervisor builds for (the same config.yaml); a different number fails the build.
ARG BUILD_VERSION=""
COPY config.yaml /tmp/config.yaml
RUN node /tvc/version.mjs /tmp/config.yaml /tvc/VERSION "${BUILD_VERSION}" && rm /tmp/config.yaml
RUN chmod 0755 /tvc && chmod 0644 /tvc/*.mjs /tvc/*.txt /tvc/VERSION /tvc/PACKAGES && chmod 0755 /tvc/run.sh

ENTRYPOINT ["/sbin/tini", "-s", "-g", "--", "/tvc/run.sh"]
# No number typed here: Supervisor passes config.yaml's version (and sets the same labels itself).
LABEL io.hass.type="addon" io.hass.version="${BUILD_VERSION}"
