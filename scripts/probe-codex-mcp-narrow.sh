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
#   narrowed      the server is listed as enabled without the key and as disabled with it.
#   not narrowed  codex refuses the key, the server is not listed as enabled without the key (no baseline), or it is
#                 not listed as disabled with the key. The Codex read roles then keep their MCP servers, and the owner
#                 decides whether the Codex narrowing stays.
# The server is matched by its whole name in the Name column (the first field) of `codex mcp list`, never as a part of
# another name or as a value of another column.
set -uo pipefail

home="${CODEX_HOME:-$HOME/.codex}"
name="$(sed -n 's/^\[mcp_servers\.\([A-Za-z0-9_-]*\)\]$/\1/p' "$home/config.toml" 2>/dev/null | head -n 1)"
if [ -z "$name" ]; then
  echo "no [mcp_servers.<name>] table in $home/config.toml: add one server and run again" >&2
  exit 2
fi

out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT

# Status word of the server $1 in the list file $2: the word at the character position of the Status header of the table
# that holds the server's row. Codex prints one table per transport (stdio and HTTP) with its own Status position, so every
# Name header sets the position again. The other columns, Args included, are never read.
server_status() {
  awk -v name="$1" '
    $1 == "Name" { pos = index($0, "Status"); next }
    pos && $1 == name { word = substr($0, pos); split(word, field, " "); print field[1]; exit }
  ' "$2"
}

codex mcp list > "$out/mcp-list-base.txt" 2>&1
codex -c "mcp_servers.$name.enabled=false" mcp list > "$out/mcp-list.txt" 2>&1
status=$?
base_status="$(server_status "$name" "$out/mcp-list-base.txt")"
keyed_status="$(server_status "$name" "$out/mcp-list.txt")"

echo "server: $name"
echo "without the key: ${base_status:-none}"
echo "with the key: ${keyed_status:-none}"

if [ "$status" -ne 0 ]; then
  echo "verdict: not narrowed (codex refused the key)"
elif [ "$base_status" != "enabled" ]; then
  echo "verdict: not narrowed (no baseline: server not listed as enabled without the key)"
elif [ "$keyed_status" = "disabled" ]; then
  echo "verdict: narrowed"
else
  echo "verdict: not narrowed (server not listed as disabled with the key)"
fi
