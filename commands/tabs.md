---
description: List open tabs in the webread Chrome profile
allowed-tools: mcp__webread__tabs
---

List the open tabs with the webread `tabs` tool.

Each tab comes back as `index. title — url`. Use an index, or a distinctive substring of the url/title, as the `tab` argument of `read`, `snap`, `find`, or `scrollread`. If Chrome is not reachable you'll get a typed `chrome_unreachable` error with a launch hint (scripts/launch-chrome.sh) — surface that hint to me instead of retrying.
