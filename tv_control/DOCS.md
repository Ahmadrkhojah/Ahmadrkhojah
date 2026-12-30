# TV Control

ADB control and frame measuring of Android TVs for Claude, through Home Assistant's MCP server. Read `README.md`
in this folder for install, the ADB key copy (no prompt on the TVs), options, tools, the safety rules and undo.

## Seeing a screenshot
`screenshot` returns text (size, brightness, path) because Home Assistant's MCP server passes tool results as text.
Each call also writes `/share/tv-control/shots/latest-<tv>.png` (atomically). Give Home Assistant one `local_file`
camera per TV on that path (entity `camera.tv_control_shot_<tv>`) and add `/share/tv-control/shots` to
`homeassistant: allowlist_external_dirs`; Claude then reads the camera image and sees the real picture.
Every Home Assistant user can open those cameras, so the file holds the real picture only for about 2 minutes after
a shot; then, and at every app start, it is overwritten with a small blank PNG.
`inline: true` adds a tiny PNG (max 320 px, 60 KB) to the result instead.

## Waking a guarded TV and putting it back
1. Read in Home Assistant that the TV set and the receiver are off. If the TV set is on, on any source, leave the box alone.
2. `key WAKEUP` with `wake: true`. HDMI-CEC goes off first, so the others stay off; the answer says what was switched off, for
   example `hdmi_control_enabled 1 -> 0, hdmi_cec_enabled 1 -> 0`. If one of them doesn't read 0, the TV is not woken.
3. When you are done, read the TV set and the receiver again. Both off: `key SLEEP` with `others_off: true`. It puts the box
   to sleep, switches HDMI-CEC back on and says so.
4. One of them is on: `key SLEEP` without `others_off`. HDMI-CEC stays off; send the call of step 3 later, when both are off
   (it also works while the box sleeps).
5. SLEEP refused as "in use" (for example a paused AirPlay session): don't add `force`. Wait until `list_tvs` says Asleep, then
   send the call of step 3.

Why so strict: switching HDMI-CEC on can take over the TV set's picture, and a SLEEP after it can switch the set off while
somebody uses another source. This app can't see the TV set.
How you'd know it failed: the receiver or the TV set comes on within 20 s of the wake, or `list_tvs` still shows
`hdmi_cec_held_off_since` when nobody is testing any more.

## ui_dump is best effort
`uiautomator dump` fails while a screen animates (video, ambient mode) and pauses accessibility services for a moment
while it runs (on a TCL that includes `com.tcl.eva`, the remote helper). Use it on still screens; when it fails, take
a screenshot instead.
