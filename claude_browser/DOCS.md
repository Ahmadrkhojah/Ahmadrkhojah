# Claude Browser

A headless Chromium that belongs to Claude, for reading live public pages (prices, stock).
Built on Microsoft's Playwright MCP (pinned by tag and digest in the `Dockerfile`). Vault: `sops/claude-browser.md`.

## How it is reached
claude.ai → Home Assistant's MCP server (`/api/mcp`, Home Assistant login) → the `mcp`
integration entry "Claude Browser" → this app's gateway (port 8931, internal Supervisor network
only, bearer token from Supervisor discovery) → Playwright MCP (127.0.0.1:8930) → Chromium →
filtering proxy (127.0.0.1:3128) → the internet.

## What it refuses
- Any request to the gateway without the token or on another path: 404.
- Home, Pi, Supervisor, tailnet and other private or special addresses, checked after DNS in
  the proxy (Chromium can't skip the proxy, loopback included). Ports other than 80/443.
- `file://`, `chrome://`, `view-source:`; tools that upload files, run code, read cookies or
  storage, write files or change routes.

## Tabs: one per agent, no fixed number (0.2.0)
Every tool takes a `tab` name. Each name is its own page with its own cookies and cart, and tabs work at the
same time. Agents that work together each use a unique name (`job-shop1`) in every call. Without a name they
share the page called `main`. Every result starts with the name of the tab it was read from.

## Limits
Memory is the only limit on tabs, because the Pi also runs the house. Above 80 % of `memory_cap_mb` (default
2500), or with less than `min_free_mb` (default 1000) left on the whole Pi, the tab unused for longest is closed.
Its next read says so and never shows an empty or other page. Above the cap, or under half of `min_free_mb`,
the browser restarts (for low free memory at most once in 5 minutes), and no new page opens at all. Near the limits
new pages open one after the other. If memory stays short for
more than three checks (30 s), or is under half of `min_free_mb`, tabs in use are closed too, unless the browser itself
uses under 500 MB.
`parallel_calls` (default 4, one per core) run at once; the others wait their turn.
A call may take 25 s, a tab closes after `idle_minutes` (default 15) without use, there are no pop-ups, and page text
is cut at `max_result_chars`.

## Turn it off
Stop the app (Settings → Apps → Claude Browser → Stop). Nothing else depends on it.
