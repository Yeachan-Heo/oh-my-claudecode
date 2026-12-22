#!/bin/sh
# Owner probe: capture the real `claude mcp list` output of this host.
#
# Usage: scripts/probe-mcp-list.sh <project-dir> <output-file>
#
# Prepare <project-dir> first with one working server, one broken server, one .mcp.json
# entry that is not approved yet, and one disabled server. The script only runs
# `claude mcp list` there and saves its stdout. Copy the saved file to
# src/__tests__/fixtures/mcp-list-<label>.txt and check that every row has a name and one
# of the statuses that scripts/lib/mcp-health.mjs recognises. If the rows have no stable
# pattern, report that: the parser then needs a `claude mcp get <name>` fallback.
set -eu

if [ "$#" -ne 2 ]; then
  echo "usage: $0 <project-dir> <output-file>" >&2
  exit 2
fi

project_dir=$1
output_file=$2

# A relative output path is relative to the caller's directory, so resolve it before the cd below.
case "$output_file" in
  /*) ;;
  *) output_file=$PWD/$output_file ;;
esac

cd "$project_dir"
claude mcp list > "$output_file"
echo "saved $(wc -l < "$output_file") lines to $output_file" >&2
