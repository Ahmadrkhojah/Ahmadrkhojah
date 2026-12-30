# TV Control

ADB control and frame measuring of Android TVs for Claude, as a Home Assistant app. Claude reaches it only
through Home Assistant's own MCP server (`/api/mcp`, Home Assistant login). The app has no host port, no host
network, no privileges and no Home Assistant token, and it refuses OK and long presses on the house panel apps and
inside any key sequence, so it can't press panel tiles. A single OK is checked against a fresh read of the screen
(focused window and focused app, the screensaver's home app, 5 s after any launch); text is refused on the panels too.

## How it is reached
Claude → Home Assistant MCP server (`/api/mcp`) → the `mcp` integration entry "TV Control" (made by Supervisor
discovery) → this app's gateway (port 8935, internal Supervisor network only, token in the URL path) →
adb server (abstract socket `tvc-adb`, inside the app only) → TV port 5555 on the home LAN. The gateway answers
only clients on the Supervisor network (172.30.32.0/23).
Away TVs (in another home): adb → a relay on 127.0.0.1 inside the app → SOCKS5 → the tailnet → the TV.

## Install
1. Add the app repository, install **TV Control**. Do not start it yet.
2. Options (below): check `tvs`, `allowed_lan`, the app-name options.
3. **ADB key (no "Allow USB debugging?" prompt on any TV).** Home Assistant's Android TV integration already holds a
   key the TVs trust. Copy it once into this app's config folder, from a terminal that maps `/config` and
   `/addon_configs` (the slug prefix is the repository's, shown in the app's URL):
   ```sh
   D=/addon_configs/$(ls /addon_configs | grep '_tv_control$')
   cp /config/.storage/androidtv_adbkey "$D/androidtv_adbkey" && cp /config/.storage/androidtv_adbkey.pub "$D/androidtv_adbkey.pub"
   chmod 600 "$D/androidtv_adbkey" "$D/androidtv_adbkey.pub"; ls -l "$D"
   ```
   The start log then says `Home Assistant's ADB key found and loaded (not shown)`. Until then, with
   `require_house_key: true` (default), home TVs are not contacted at all. Key material is never printed or logged.
4. Start. The log shows `discovery sent ... -> HTTP 200`.
5. Settings → Devices & services → Discovered → **TV Control** → Add. Refresh the MCP connector's tools.
6. Check: `list_tvs`, then one `screenshot` of a TV (asleep is fine: it comes back black).
7. Add the app to the automatic backup's app list (it is not added by itself when that list is fixed).

## Options
| Option | Meaning |
| --- | --- |
| `tvs` | `id` (a-z0-9_), `name`, `host`, `port` (5555), `family` (a TV others use), `away` (another home, over the tailnet), `rules`: `no_home` (HOME is never sent), `no_sleep` (SLEEP is never sent), `guarded_wake` (WAKEUP needs `wake: true`; HDMI-CEC is switched off first). A TV with an empty host is listed as "not set up yet". |
| `allowed_lan` | Private range home TVs must be in (default `192.168.1.0/24`). Away TVs need a tailnet address (100.64.0.0/10) or a MagicDNS name (`<machine>.<tailnet>.ts.net`). |
| `own_app_prefix` | Package prefix of your own TV apps: `files` may read/write only their `/sdcard/Android/data/<app>/files`. Empty = only `/data/local/tmp`. |
| `webview_package` | App whose WebView `webview_trace` reads. |
| `idle_apps` | Extra packages that count as "not in use" when in front (launchers, screensaver). Built in: the Google TV launchers, Aerial Views, CleanYourTV UI. TV Settings and System UI are not idle. |
| `panel_apps` | House panel apps: while one is in front only DPAD moves, BACK, SLEEP and WAKEUP are sent (SLEEP and WAKEUP are system keys that never reach the app; a guarded TV still needs `wake: true`); never OK/ENTER, a long press, text or another key, not even with force; `launch` opens them only at their launcher activity. A panel app is not idle unless also listed in `idle_apps`. |
| `never_disable_extra` | Extra packages that are never disabled, uninstalled or force-stopped (on top of `never-disable.txt`). |
| `apk_hosts` | Hosts `install_apk` may download from (https only; GitHub only for `/owner/repo/releases/download/`). `http://homeassistant:8123/local/...` is always allowed. |
| `require_house_key` | Home TVs only with Home Assistant's key present (default true). |
| `tailnet_node`, `tailnet_hostname`, `tailnet_proxy` | Away TVs: see below. |
| `max_result_chars`, `max_apk_mb` | Output and download caps. |

## Tools
Reads are always allowed: `list_tvs` (away TVs are never contacted by it), `screenshot` (text by default: size,
brightness/blank check, saved path; `inline: true` adds a PNG of at most 320 px and 60 KB; the picture is written to
`/share/tv-control/shots/latest-<tv>.png` for a Home Assistant `local_file` camera), `ui_dump` (on-screen text,
best effort: uiautomator fails on animated screens and briefly pauses accessibility services such as the TCL's
`com.tcl.eva`), `dumpsys` (gfxinfo, gfxinfo_reset, meminfo, window, power, display, media_session,
package, activity_top), `logcat` (bounded; `buffer` = main, crash, events or system, for example a crash that has rolled out of the main log), `settings_get` (allowlist), `files` list/pull, `job_result`.

Actions are refused while the TV is **in use** (something playing; or the screen is on and either something is
paused or an app other than an idle app is in front; or the state can't be read; a paused AirPlay session,
`io.github.jqssun.airplay`, counts only while that app is in front), unless `force: true`:
`key`, `text`, `launch`, `force_stop`, `install_apk`, `manage_package` (disable / enable / uninstall,
`confirm` = the package name), `settings_put` (allowlist and value patterns, `confirm` = the key), `files` push,
and the key sequences of `frame_test`, `webview_trace`, `perfetto_trace`.

Never, not even with force: any input (key, text, launch, key sequence) to a `guarded_wake` TV that is not awake,
except WAKEUP with `wake: true` and one plain SLEEP while the screen reads Dreaming (screensaver); OK/ENTER/long press/text while a `panel_apps` app is in front (or is the home app
under the screensaver, or within 5 s of a launch); OK/ENTER or a long press with `repeat` above 1; anything but DPAD
moves and BACK in a key sequence (`frame_test`, `webview_trace`, `perfetto_trace`; open a screen with one `key` OK
first, then walk it); HOME on a `no_home`
TV, SLEEP on a `no_sleep` TV, KEYCODE_POWER, a raw shell, a
package on the never-disable list or the launcher in use, a file outside the allowed folders, an APK whose sha256
doesn't match, a push to a `family` TV other than panel/layout/state/config/remote.json, or one that isn't valid
JSON or carries a room key or value anywhere (long base64 strings are decoded and checked). Read-only settings:
accessibility, long_press_timeout, install verification, and `hdmi_control_enabled` on `guarded_wake` TVs;
screensavers only from a known list; timeouts -1 or at least 60000; the sleep timers (`screen_off_timeout`,
`sleep_timeout`, `attentive_timeout`) read only on `no_sleep` and `guarded_wake` TVs, `attentive_timeout` at least
14400000 (4 h) or -1 elsewhere. A TV that answers "unauthorized" is left alone
for 12 h (only `adb get-state` is asked meanwhile, which shows no prompt; it ends the wait once the key is accepted). Disable/uninstall is refused when the Wi-Fi owners can't be read. Pulls without a name stay in the app's
private tmp. Keys: at most 10 a second per TV, sequences included. Logs and pulled files pass a redaction that hides webhook ids, tokens,
passwords and long ids.

**Through Home Assistant, images arrive as text.** Home Assistant's MCP server wraps every tool result in one
JSON text block (Core `mcp_server/server.py`, read 15 Dec 2026), so image content reaches Claude as base64 text.
That is why `screenshot` returns text by default. To see the picture, add a `local_file` camera on
`/share/tv-control/shots/latest-<tv>.png` (and `/share/tv-control/shots` in `allowlist_external_dirs`), then read
the camera's image.

Long work runs as a job (frame_test, webview_trace, perfetto_trace, install_apk): the call waits up to about
20 s, then returns a job id for `job_result` (Home Assistant allows 30 s per call).

`guarded_wake`: `key WAKEUP wake: true` switches two settings off, reads both back (no wake if one isn't 0), then wakes
the TV: `hdmi_control_enabled` (`settings`) and `hdmi_cec_enabled` (`cmd hdmi_control cec_setting`; the one the Google TV
Streamer obeys). A TV that says it doesn't have the second command uses the first alone; an unclear answer means no wake.
The answer names what was switched off. What was on is noted before the first change and survives restarts
(`/data/tvc-state`). Both go back only while the screen is Asleep, and are read again:
- `hdmi_control_enabled`: after any SLEEP through this app, or by the 5-minute check.
- `hdmi_cec_enabled`: **only by `key SLEEP` with `others_off: true`**, which means you have just read that the TV set this
  box is plugged into and the receiver are both off. Switching it on can take over the TV set's picture, and a SLEEP after
  it can switch the set off while somebody uses another source; this app can't see the TV set. The call sends SLEEP
  first, or no key if the box already sleeps. Switching it on wakes the Streamer: the app looks twice in 4 s (once more if
  it woke in between) and sends SLEEP once more, unless something plays, another app came up or a key was pressed.
  If the TV stops answering during this, the answer says that it may be on. While it is noted as off, a SLEEP without
  `others_off` is sent only if it really reads 0, force or not.
  Without `others_off` it stays off, and the answer and `list_tvs` say so (`hdmi_cec_held_off_since`, `hdmi_cec_still_off`,
  also while the TV is offline).
  A TV with `no_sleep` that knows this setting gets no guarded wake: its hold could never be ended.
  While it is off, that box can't switch the TV set or the receiver on, also not for a person with the remote.
After any plain SLEEP the app reads the screen again 2 s later; if the screensaver is up it sends SLEEP once more
(audited as a follow-up). With CEC on, a SLEEP may also send CEC Standby and switch the TV set and receiver off: that
is a switch-off, never a wake.

## Measuring
- `frame_test`: `dumpsys gfxinfo <process> reset`, the key sequence, `dumpsys gfxinfo`: frames, janky, p50/p90/p99,
  slow UI thread, slow bitmap uploads, slow issue-draw commands. Some apps draw in a named process (`app:home`).
- `webview_trace`: forwards `webview_devtools_remote_<pid>` and speaks the DevTools protocol (Node's own
  WebSocket, no extra package, nothing sent anywhere else): Performance metrics plus a Tracing capture.
  Returns frames presented/dropped, long tasks (top 5), layout/style/paint/raster/script/GC time. Raw trace:
  `/share/tv-control/traces/`. The app must have WebView debugging on; otherwise the tool says the socket is missing.
- `perfetto_trace`: `perfetto` on the TV (Android 11+; the frame timeline needs 12+), trace pulled to
  `/share/tv-control/traces/`, analysed with trace_processor v59.1 (pinned by sha256 in the Dockerfile). If that
  binary is missing or won't run, the trace is still saved and the tool says "analysis unavailable".

## Away TVs (another home, over the tailnet)
The Home Assistant Tailscale app in **userspace** mode gives app containers no route into the tailnet, and it has no
SOCKS5/HTTP outbound proxy option (its options and `tailscaled` start flags, checked 15 Dec 2026). So this app can
run its **own** userspace tailscale node. Away TVs are used only once the app has seen the node Running with
shields up (`tailscale status` and its prefs, checked every 30 s; otherwise the relay refuses and the log says why).
`tailnet_node: true` starts `tailscaled --tun=userspace-networking
--socks5-server=127.0.0.1:1055` (loopback inside this app only), `--shields-up` (nothing comes in), no routes,
no DNS changes, random UDP port. The first start logs a `login.tailscale.com` link: opening it and approving the
node is the tailnet owner's step. Restrict it in the tailnet policy to the away TVs' port 5555. If some other
SOCKS5 proxy into the tailnet exists, give it as `tailnet_proxy: host:port` instead.

**Don't change the Tailscale app's options for this.** If you ever do, check its `advertise_routes` afterwards: a
write of the options can reset it (this house's value: `192.168.1.0/24`).

An away TV is used only while it is online, and only after its owner has accepted this app's key on her screen
("Allow USB debugging?"): that acceptance is the consent. Until then every call says so.

## Files and folders
`/share/tv-control/`: `audit.log` (every action: time, tool, TV, arguments; typed text only as a length),
`shots/` (newest 30, plus `latest-<tv>.png`), `traces/` (newest 20), `files/` (push sources, pulled files). `/share/tmp`: APKs for
`install_apk share_file`. `/data`: token, own ADB key (`adbhome`), tailnet node state: all left out of backups.

## Undo / turn off
**First end a held-off HDMI-CEC**, before going back to 0.1.8 or older, restoring an app backup or uninstalling: `list_tvs` must
show no `hdmi_cec_held_off_since` (if it does: `key SLEEP` with `others_off: true`, see `guarded_wake`), and on the TV
`cmd hdmi_control cec_setting get hdmi_cec_enabled` must say `= 1`. Otherwise the note is lost and it stays off for good.

Stop the app (Settings → Apps → TV Control → Stop) and remove its entry in Settings → Devices & services →
Model Context Protocol. To remove: uninstall the app; its own ADB key goes with it. TVs keep the key prompt
history; revoke on a TV with Developer options → Revoke USB debugging authorizations (that also revokes Home
Assistant's key there). With `tailnet_node` on: also remove the node in the tailnet admin.

## How we'd know it failed
- The log lacks `listening on :8935`, or the discovery line is not `HTTP 200`: Home Assistant never sees the tools.
- `list_tvs` shows `offline` with "wait for Home Assistant's existing ADB key": the key copy (step 3) is missing.
- A TV shows "Allow USB debugging?" after install: the copied key is not the one the TV trusts. Decline it.
- One thing to watch: the start log line `house key 1` and `/share/tv-control/audit.log` (one line per action).
