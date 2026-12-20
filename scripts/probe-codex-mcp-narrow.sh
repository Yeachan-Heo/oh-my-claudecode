#!/usr/bin/env bash
# Host probe for the Codex half of the restricted surface of read-only turns (scripts/lib/restricted-surface.mjs).
#
# A read-only run switches each MCP server of the Codex config off with `-c mcp_servers.<name>.enabled=false`. This
# probe checks that the installed Codex honours that key: `codex mcp list` must show the server as disabled.
#
# It needs the codex CLI and one [mcp_servers.<name>] table in $CODEX_HOME/config.toml (default ~/.codex), so the
# owner runs it on a host that has one. It reads the table name only, never the command, env or token of a server.
#
# Verdicts:
#   narrowed      the server is listed as disabled with the key set.
#   not narrowed  codex refuses the key, or the server is still listed as enabled. The Codex read roles then keep
#                 their MCP servers, and the owner decides whether the Codex narrowing stays.
set -uo pipefail

home="${CODEX_HOME:-$HOME/.codex}"
name="$(sed -n 's/^\[mcp_servers\.\([A-Za-z0-9_-]*\)\]$/\1/p' "$home/config.toml" 2>/dev/null | head -n 1)"
if [ -z "$name" ]; then
  echo "no [mcp_servers.<name>] table in $home/config.toml: add one server and run again" >&2
  exit 2
fi

out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT

codex --version > "$out/codex-version.txt" 2>&1 || echo "codex --version failed" >> "$out/codex-version.txt"
codex -c "mcp_servers.$name.enabled=false" mcp list > "$out/mcp-list.txt" 2>&1
status=$?

echo "server: $name"
echo "codex: $(cat "$out/codex-version.txt")"
echo "exit: $status"
cat "$out/mcp-list.txt"

if [ "$status" -ne 0 ]; then
  echo "verdict: not narrowed (codex refused the key)"
elif grep -F "$name" "$out/mcp-list.txt" | grep -qi disabled; then
  echo "verdict: narrowed"
else
  echo "verdict: not narrowed (server still listed as enabled)"
fi
