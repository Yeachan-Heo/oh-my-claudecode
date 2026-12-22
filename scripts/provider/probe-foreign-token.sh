#!/usr/bin/env bash
# Owner probe: checks whether the provider accepts a token of another account through the local
# provider proxy. Run it by hand in a plain terminal, in an environment logged in with account A.
# Do not run it from an agent's shell tool or a "!" shell escape.
#
# Usage: probe-foreign-token.sh <token-file-of-account-B> [result-dir]
#   The token file comes from "claude setup-token", saved by the owner with mode 0600.
#   The result directory defaults to $HOME/.omc/state/foreign-token-probe and gets mode 0700.
#   The proxy writes the answer headers of every POST /v1/messages answer to headers.jsonl.
set -u
TOKEN_FILE="${1:?pass the token file of account B}"
OUT="${2:-$HOME/.omc/state/foreign-token-probe}"
HERE="$(cd "$(dirname "$0")" && pwd)"
PROXY="$HERE/provider-proxy.mjs"
fail() { echo "RESULT: ERROR $1"; exit 2; }
[ -r "$TOKEN_FILE" ] || fail "token file not readable"
for v in ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_BASE_URL; do
  [ -z "${!v:-}" ] || fail "variable $v is set"
done
claude auth status | grep -Eq '"authMethod": *"claude\.ai"' || fail "session is not logged in with claude.ai"
mkdir -p "$OUT" && chmod 700 "$OUT" || fail "cannot create the result directory"
STATE="$(mktemp -d)"
node "$PROXY" start --upstream https://api.anthropic.com --api-key-file "$TOKEN_FILE" \
  --state-dir "$STATE" --port 0 --client-token none \
  --retry-max-attempts 1 --retry-after-cap-ms 0 \
  --record-headers-file "$OUT/headers.jsonl" >/dev/null || fail "proxy did not start"
PORT="$(cat "$STATE/proxy.port")"
ANTHROPIC_BASE_URL="http://127.0.0.1:$PORT" claude -p "ok" --output-format json >"$OUT/claude.json" 2>"$OUT/claude.err"
CODE=$?
node "$PROXY" stop --state-dir "$STATE" >/dev/null 2>&1
ROWS="$(grep -E 'POST /v1/messages' "$STATE/proxy.log" | grep -v count_tokens)"
STATUSES="$(printf '%s\n' "$ROWS" | sed -n 's/.* status=\([0-9]*\).*/\1/p' | sort -u | tr '\n' ' ')"
cp "$STATE/proxy.log" "$OUT/proxy.log"; rm -rf "$STATE"
case "$STATUSES" in
  "200 ") if [ "$CODE" -eq 0 ]; then RESULT="POSITIVE"; else RESULT="UNDECIDED exit=$CODE"; fi ;;
  *400*|*401*|*403*) RESULT="NEGATIVE statuses=$STATUSES body=$(head -c 512 "$OUT/claude.json" | tr '\n' ' ')" ;;
  "") RESULT="UNDECIDED no-rows exit=$CODE" ;;
  *) RESULT="UNDECIDED statuses=$STATUSES" ;;
esac
echo "RESULT: $RESULT" | tee "$OUT/result.txt"
