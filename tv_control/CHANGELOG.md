# Changelog

## 0.1.10 (30 Dec 2026)
- A paused AirPlay session (`io.github.jqssun.airplay`) no longer makes a TV "in use", unless that app is in front. It stays
  paused for days with nobody watching. Playing always counts, and every other paused app counts as before.

## 0.1.9 (30 Dec 2026)
- Guarded wake: HDMI-CEC is now really switched off. The Google TV Streamer obeys `hdmi_cec_enabled`
  (`cmd hdmi_control cec_setting`), not `hdmi_control_enabled`: the old guard switched only the latter off and said
  "HDMI-CEC off", but 3 s after the wake the receiver came on and 11 s after it the TV set. Now both are switched off
  and both must read 0, or WAKEUP is not sent. The answer says which of the two were switched off. An unclear answer to
  either question also means no wake. A TV that says it doesn't have the second command works as before.
- New argument `others_off: true` for `key SLEEP`: you have just read that the TV set and the receiver are both off. Only
  then does `hdmi_cec_enabled` go back on, and only then does the box get one more SLEEP if that wakes it (not if something
  plays, another app came up or a key was pressed). Why: switching it on can take over the TV set's picture, and a SLEEP
  after it can switch the set off while somebody uses another source. This app can't see the TV set.
- SLEEP without it works as before and says that `hdmi_cec_enabled` is still off and how to end that. The confirmed call
  also works on a box that already sleeps. The 5-minute check puts back only `hdmi_control_enabled` and sends no key.
  `list_tvs` shows the hold, also while the TV is offline: `hdmi_cec_held_off_since` and `hdmi_cec_still_off`.
- If the TV stops answering during the switch back, the answer says what may be on. While `hdmi_cec_enabled` is noted as off, a
  SLEEP without `others_off` goes out only if it really reads 0.
- A TV with `no_sleep` that knows `hdmi_cec_enabled` gets no guarded wake: the hold could never be ended.
- The old values are noted before the first change, so an app restart in the middle loses nothing. A note made by 0.1.8
  (one value) is still restored.
- **Before going back to 0.1.8, restoring an app backup or uninstalling: end the hold first** (README, Undo). 0.1.8 doesn't
  know the second setting: it drops the note and HDMI-CEC stays off for good.
- Tested with a fake TV only; the first real wake is the test.

## 0.1.8 (25 Dec 2026)
- screenshot: a TV that prints lines of its own before the picture works too (first 4 KB). The Haier's graphics driver
  prints two such lines; there `screenshot` always said "not a PNG".
- When it still isn't a picture, the message says how many bytes came and what the first 16 are.

## 0.1.7 (24 Dec 2026)
- Back to Alpine 3.24.4 (adb 35, Node 24), the same pinned image as 0.1.5. With 0.1.6 no home TV could be reached: every
  TV read "missing" on the Pi, three times in a row, while 0.1.5 had reached all of them 25 minutes earlier. adb 37 logged
  no error, so the cause is not known.
- Kept from 0.1.6: an adb that can't start stops the build, and the gateway's own adb calls carry `ADB_MDNS=0`.

## 0.1.6 (24 Dec 2026)
- The base image moves from Alpine 3.24.4 to 3.25.1, pinned by version and digest as before. This changes the major version
  of the two programs the app is built on: adb goes from 35 to 37 and Node from 24 to 26. Tailscale (only used with
  `tailnet_node`) goes from 1.98 to 1.104.
- No tool, rule or option changes.
- An adb that can't start now stops the build, so the running version stays in place.
- Alpine now builds adb with mDNS (network discovery) included. The start script already switched it off (`ADB_MDNS=0`),
  and adb 37 obeys that, so TVs still come only from the options. The gateway's own adb calls now carry the same setting.
- adb 37 may write harmless lines to the log: one about a missing `/dev/bus/usb` at each start, and `Netlink: SUBSYSTEM
  not found` when hardware on the host changes. The app does not use USB.
- Tested before release with the app's tests on Node 26, and with adb 37 built from the same source (for a PC, not
  for the Pi's processor and libraries) against a stand-in TV. Tailscale 1.104 was not run. The image itself could not be built where this was made: the first real build, and the first contact with a real TV,
  are on the Pi.

## 0.1.5 (23 Dec 2026)
- The base image is pinned at last: plain Alpine 3.24.4 by version and digest, in the Dockerfile. Until now Supervisor
  refused the `build.yaml` line and built on whatever Home Assistant base image was newest that day (audit APPS-3).
  The Alpine line is the one that already ran (3.24), so adb, node and tailscale do not change with this version.
- The start log names the package versions the image was built with (Supervisor's log doesn't show the build's output).

## 0.1.4 (22 Dec 2026)
- logcat: new option `buffer` (main, crash, events, system; nothing else). `buffer: crash` shows app crashes after the
  main log has rolled over (about 15 seconds on one TV). Without `buffer` the command is the same as before (the TV's own
  mix of main, system and crash). With `buffer: events` the default priority is I, because that log has almost no W lines.
- The version in the start log and in the MCP banner now comes from config.yaml while the image is built (they said
  0.1.0 in every version until now). The build stops if it doesn't match the version Supervisor is building.
- Known, not changed: Supervisor ignores this app's `build.yaml` base image (see the note there), so the app is built on
  Home Assistant's own base image, not on plain Alpine 3.23.
- Includes 0.1.3, which was reviewed but never published.

## 0.1.3 (16 Dec 2026, Cloud Code Session)
- A Streamer asleep with its house panel app in front could not be woken: WAKEUP was refused by the panel rule, and every
  other key by the guarded-wake rule. WAKEUP is now allowed with a panel app in front, like SLEEP: the system's power
  manager handles it and it never reaches the app. The guarded-wake rule still asks for `wake: true` and still turns
  HDMI-CEC off first. OK, ENTER, long presses and text stay refused there.

## 0.1.2 (16 Dec 2026, same session)
- A TV with the guarded wake rule that sat in its screensaver refused every key, SLEEP included, so it could not be
  put to sleep (the Streamer went into Aerial Views a few minutes after a SLEEP). One plain SLEEP is now let through
  while the screen reads Dreaming; every other key, and a long SLEEP, is still refused there.
- After SLEEP the app reads the screen again 2 s later; if it reads Dreaming it sends SLEEP once more, then puts
  HDMI-CEC back as before. The second SLEEP is audited as a follow-up, skipped if the TV now reads in use (unless
  force), and its failure is reported. Panel refusal text now names SLEEP (allowed there since 0.1.0; it never reaches the app).

## 0.1.1 (16 Dec 2026, from the first live session on the Streamer)
- Key rate limit: a sequence spaced 1000 ms or more (frame_test, webview_trace, perfetto_trace at the default
  1200 ms) was always refused ("max 10 a second") because the free-slot check went below zero. Now never below 0.
- launch: an app with two TV launcher entries (a house panel app with its panel and a control center) resolved to the system
  chooser and was refused. It now opens the first launcher entry Android lists for that app (manifest order unless an entry sets a priority). A panel app still takes no
  named activity.
- A refused key sequence now says how long the earlier keys still hold the TV, not "max 10 a second".
- Known, not changed: a paused media session with the screen on counts as "in use" (kept on purpose: someone may
  have paused to come back); `perfetto_trace` saves the trace but says trace_processor does not run here (to check
  on the Pi: the pinned binary may need glibc on Alpine); `webview_trace` reports 0 presented frames from
  PipelineReporter on the WebView (main-thread timings are right; use frame_test for frame counts).

## 0.1.0 (15 Dec 2026)
- First version. MCP gateway on the Supervisor network (token from discovery, 404 otherwise, event-stream
  keep-alive every 2 s, 27 s deadline, jobs for long work).
- 18 tools: list_tvs, screenshot, ui_dump, key, text, launch, force_stop, install_apk, manage_package,
  settings_get, settings_put, dumpsys, logcat, files, frame_test, webview_trace, perfetto_trace, job_result.
- Rules in code: per-TV no_home / no_sleep / guarded_wake, in-use refusal unless force, never-disable list and the
  launcher in use, settings allowlist, file path allowlist, APK host allowlist + sha256, key rate 10/s,
  no room files to family TVs, audit log, redaction of secret-looking values.
- Home Assistant's androidtv ADB key reused from the app config folder (no prompt); own key otherwise.
- Away TVs over the tailnet: optional own userspace tailscaled with a loopback SOCKS5 proxy, or a given proxy.
- Alpine 3.23 (android-tools 35.0.2, Node 24), trace_processor v59.1 pinned by sha256.
- Review round 2 (15 Dec 2026): no input at all to a `guarded_wake` TV that is not awake (only WAKEUP with
  `wake: true`); house panel apps (`panel_apps`) get only DPAD moves and BACK (no OK/ENTER, long press or text, not
  even with force) and are no longer idle; TV Settings and System UI no longer idle; unknown focus while awake = in
  use (mFocusedApp fallback); CEC restore under the TV lock; accessibility, long_press_timeout and (guarded_wake)
  hdmi_control_enabled read-only, screensavers from a list, timeouts -1 or >= 60000; screenshot text by default
  (inline max 320 px / 60 KB) plus `shots/latest-<tv>.png` for a camera; adb on an abstract socket; gateway answers
  only 172.30.32.0/23; tailnet relay only while the node is Running with shields up; 12 h back-off after
  "unauthorized", away TVs only on an explicit call; family pushes only to known JSON files, keys and decoded base64
  checked; fail closed without Wi-Fi owners; nameless pulls stay private; logcat tags checked and quoted; rate limit
  counts sequence keys; resolved apk versions in the build log.
- Review round 3 (15 Dec 2026): key sequences are DPAD moves and BACK only on every TV (no OK, MENU, digits or long
  press); OK/ENTER and long presses never repeat; a single OK/long press gets a fresh screen read right before it is
  sent (refused on a panel app as focused window or focused app, under the screensaver when the home app is a panel
  app, within 5 s of a launch, or when the screen can't be read); `launch` uses `am start -W`. During the 12 h
  back-off only `adb get-state` is asked, and "device" ends it. Sleep timers read only on no_sleep/guarded_wake TVs,
  attentive_timeout at least 4 h elsewhere. `latest-<tv>.png` is blanked about 2 minutes after each shot and at start.
  The tailnet watcher is stopped before tailscaled restarts.
- Round 3 lows: `text` gets the same fresh screen check as a single OK; NUMPAD_ENTER is a key (an OK key, so the OK
  checks cover it); the rate limit no longer depends on calls landing in the same millisecond.
