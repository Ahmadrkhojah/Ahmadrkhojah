# Test fixtures

- `gfxinfo-tabs.txt`, `gfxinfo-panel.txt`: `dumpsys gfxinfo` output in Android 14's layout. The frame numbers
  (total, janky, percentiles, slow UI / bitmap / issue-draw counts, 99th gpu percentile) are the real ones from
  two frame tests on the house's Google TV Streamer, 15 Dec 2026 (claude-bridge outbox ha-pi 1240 "TABS" before the
  update, and 1330 "TABS"). Those results kept only the summary lines, so the other lines (legacy count, missed vsync,
  histograms, header) are filled in from Android's format and are not measurements. Package names are replaced.
- `gfxinfo-noproc.txt`: what gfxinfo prints for a package whose UI runs in a named process.
- `state-*.txt`: the output of `STATE_CMD` (parse.mjs) in the shapes Android 11-14 print.
- `ui.xml`: a small uiautomator dump.
- `webview-trace.json`: a hand-made Chrome trace (metadata, PipelineReporter, RunTask, Layout, Paint, RasterTask).
