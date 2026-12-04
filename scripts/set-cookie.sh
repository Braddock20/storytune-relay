#!/usr/bin/env bash
# Set the YT_COOKIE secret on the StoryTune relay.
#
#   ./scripts/set-cookie.sh "SID=...; SSID=...; SAPISID=...; APISID=...; HSID=...; VISITOR_INFO1_LIVE=..."
#
# Needs RENDER_CLI_TOKEN in the environment. The cookie is a signed-in YouTube
# session: it lifts the "Sign in to confirm you're not a bot" check on the
# player endpoint and the playback block on the CDN.
set -euo pipefail

SERVICE_ID="${SERVICE_ID:-srv-dc9juqnavr4c73d24100}"
COOKIE="${1:-}"

if [ -z "$COOKIE" ]; then
  echo "usage: $0 \"SID=...; SSID=...; SAPISID=...\"" >&2
  exit 2
fi
if [ -z "${RENDER_CLI_TOKEN:-}" ]; then
  echo "RENDER_CLI_TOKEN is not set" >&2
  exit 2
fi

printf '%s' "$COOKIE" > /workspace/.tmp/ytd_cookie.txt 2>/dev/null || true
TMP=$(mktemp)
printf '%s' "$COOKIE" > "$TMP"

curl -s -X POST \
  -H "Authorization: Bearer $RENDER_CLI_TOKEN" \
  -H "Content-Type: application/json" \
  --data-binary "$(python3 - "$TMP" <<'PY'
import json, sys
value = open(sys.argv[1]).read()
print(json.dumps({"key": "YT_COOKIE", "value": value}))
PY
)" \
  "https://api.render.com/v1/services/$SERVICE_ID/env-vars"

rm -f "$TMP"
echo
echo "YT_COOKIE set on the relay. Redeploy for it to take effect:"
echo "  curl -X POST -H \"Authorization: Bearer \$RENDER_CLI_TOKEN\" -H \"Content-Type: application/json\" \\"
echo "    -d '{\"clearCache\":\"do_not_clear\"}' https://api.render.com/v1/services/$SERVICE_ID/deploys"
