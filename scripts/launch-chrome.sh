#!/usr/bin/env bash
# Launch a dedicated Chrome profile on 127.0.0.1:9222 for webread's tab tools.
# This profile is separate from your normal browser: webread only ever reads
# tabs you deliberately open in it, and it aborts non-GET requests while
# attached. Chrome itself is never killed by webread.
set -euo pipefail

PORT="${WEBREAD_CDP_PORT:-9222}"
PROFILE="${WEBREAD_BROWSER_PROFILE:-$HOME/.claude-browser}"

CHROME=""
for c in google-chrome-stable google-chrome chromium-browser chromium; do
  if command -v "$c" >/dev/null 2>&1; then CHROME="$(command -v "$c")"; break; fi
done
if [ -z "$CHROME" ]; then
  echo "error: no Chrome/Chromium found on PATH" >&2
  exit 1
fi

if curl -s "http://127.0.0.1:${PORT}/json/version" >/dev/null 2>&1; then
  echo "Chrome already running on 127.0.0.1:${PORT} (profile: ${PROFILE})"
  exit 0
fi

mkdir -p "$PROFILE"
"$CHROME" \
  --remote-debugging-address=127.0.0.1 \
  --remote-debugging-port="$PORT" \
  --user-data-dir="$PROFILE" \
  --no-first-run \
  --no-default-browser-check \
  "$@" >/dev/null 2>&1 &

for _ in $(seq 1 50); do
  if curl -s "http://127.0.0.1:${PORT}/json/version" >/dev/null 2>&1; then
    echo "Chrome ready on 127.0.0.1:${PORT} (profile: ${PROFILE})"
    exit 0
  fi
  sleep 0.2
done

echo "error: Chrome did not expose DevTools on 127.0.0.1:${PORT} within 10s" >&2
exit 1
