# npm download trend

Source: npm public Downloads API, package `dsh-mcp-connector`. Daily UTC counts
are collected from npm package creation date through the last available day.
Both charts show cumulative counts from the same `npm-downloads.json` snapshot.
An increasing cumulative total does not imply accelerating recent growth.
The PNG renderer uses Noto CJK fonts in CI to preserve Chinese labels.

Downloads include upgrades, repeat installations and automation. These are not
unique users, successful installations or connector-card connection counts.
Historical values may be revised by npm; do not force monotonic snapshots.

Run `node scripts/build-download-trend.mjs` to regenerate the JSON and both SVGs.
The scheduled workflow runs at 03:20 UTC (11:20 Asia/Shanghai), renders both PNGs
and updates one maintenance PR. Merge the PR to refresh both charts on main.
Errors or missing days stop generation. The last published snapshot stays visible
with its original cutoff. No user telemetry or QCC backend is involved.

The Chinese Connector README and the Registry README share `npm-downloads.png`.
The English Connector README uses `npm-downloads.en.png`. Both images use
absolute URLs so they can refresh independently of npm releases, subject to
platform image caching.
