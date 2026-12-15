# Changelog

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
