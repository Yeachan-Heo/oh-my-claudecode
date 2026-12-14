#!/usr/bin/env bash
# setup-progress.sh - Save/clear/resume setup progress helpers
# Usage:
#   setup-progress.sh save <step_number> <config_type>
#   setup-progress.sh clear
#   setup-progress.sh resume
#   setup-progress.sh complete <version>

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$SCRIPT_DIR/lib/config-dir.sh"

STATE_FILE=".omc/state/setup-state.json"
CONFIG_DIR="$(resolve_claude_config_dir)"
CONFIG_FILE="$CONFIG_DIR/.omc-config.json"

# Print one top-level field of a JSON file, or the default when it is missing or null.
# Fails when the file is missing or is not valid JSON.
json_field() {
  # Volta on Windows can truncate multiline evals at the first newline (#3743).
  local prog
  printf -v prog '%s ' \
    'const data = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8").replace(/^\uFEFF/, ""));' \
    'const value = data[process.argv[2]];' \
    'process.stdout.write(value === undefined || value === null || value === false ? process.argv[3] : String(value));'
  node -e "$prog" "$1" "$2" "$3"
}

# Cross-platform ISO date to epoch conversion
iso_to_epoch() {
  local iso_date="$1"
  local epoch=""
  # Try GNU date first (Linux)
  epoch=$(date -d "$iso_date" +%s 2>/dev/null) || true
  if [ -n "$epoch" ] && [ "$epoch" != "0" ]; then
    echo "$epoch"
    return 0
  fi
  # Try BSD/macOS date
  local clean_date
  clean_date=$(echo "$iso_date" | sed 's/[+-][0-9][0-9]:[0-9][0-9]$//' | sed 's/Z$//' | sed 's/T/ /')
  epoch=$(date -j -f "%Y-%m-%d %H:%M:%S" "$clean_date" +%s 2>/dev/null) || true
  if [ -n "$epoch" ] && [ "$epoch" != "0" ]; then
    echo "$epoch"
    return 0
  fi
  echo "0"
}

cmd_save() {
  local step="$1"
  local config_type="${2:-unknown}"
  mkdir -p .omc/state
  cat > "$STATE_FILE" << EOF
{
  "lastCompletedStep": $step,
  "timestamp": "$(date -Iseconds)",
  "configType": "$config_type"
}
EOF
  echo "Progress saved: step $step ($config_type)"
}

cmd_clear() {
  rm -f "$STATE_FILE"
  echo "Setup state cleared."
}

cmd_resume() {
  if [ ! -f "$STATE_FILE" ]; then
    echo "fresh"
    return 0
  fi

  if ! command -v node >/dev/null 2>&1; then
    echo "ERROR: node is required to resume setup safely. Existing setup state was not modified." >&2
    return 1
  fi

  # Check if state is stale (older than 24 hours)
  if ! TIMESTAMP_RAW=$(json_field "$STATE_FILE" timestamp "" 2>/dev/null); then
    echo "ERROR: Setup state is invalid JSON. Existing setup state was not modified." >&2
    return 1
  fi
  if [ -n "$TIMESTAMP_RAW" ]; then
    TIMESTAMP_EPOCH=$(iso_to_epoch "$TIMESTAMP_RAW")
    NOW_EPOCH=$(date +%s)
    STATE_AGE=$((NOW_EPOCH - TIMESTAMP_EPOCH))
  else
    STATE_AGE=999999  # Force fresh start if no timestamp
  fi

  if [ "$STATE_AGE" -gt 86400 ]; then
    echo "Previous setup state is more than 24 hours old. Starting fresh."
    rm -f "$STATE_FILE"
    echo "fresh"
    return 0
  fi

  if ! LAST_STEP=$(json_field "$STATE_FILE" lastCompletedStep 0 2>/dev/null) \
    || ! TIMESTAMP=$(json_field "$STATE_FILE" timestamp "" 2>/dev/null) \
    || ! CONFIG_TYPE=$(json_field "$STATE_FILE" configType unknown 2>/dev/null); then
    echo "ERROR: Setup state is invalid JSON. Existing setup state was not modified." >&2
    return 1
  fi
  echo "Found previous setup session (Step $LAST_STEP completed at $TIMESTAMP, configType=$CONFIG_TYPE)"
  echo "$LAST_STEP"
}

cmd_complete() {
  local version="${1:-unknown}"

  if ! command -v node >/dev/null 2>&1; then
    echo "ERROR: node is required to update $CONFIG_FILE safely." >&2
    echo "Install node and rerun setup. Existing config was not modified." >&2
    return 1
  fi

  # Clear temporary state
  rm -f "$STATE_FILE"

  # Clear skill-active-state left over from nested skill invocations (e.g. mcp-setup
  # invoked inside omc-setup). Without this, the stop hook blocks with "skill still
  # executing" even though setup has finished.
  local sid="${CLAUDE_SESSION_ID:-${CLAUDECODE_SESSION_ID:-}}"
  if [ -n "$sid" ]; then
    # Validate session ID: alphanumeric, hyphens, underscores only (matches TS SESSION_ID_REGEX)
    if [[ "$sid" =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$ ]]; then
      rm -f ".omc/state/sessions/${sid}/skill-active-state.json" 2>/dev/null || true
    fi
  else
    # No session ID: fall back to cleaning stale files only (>30min, matching heavy TTL)
    find .omc/state -name "skill-active-state.json" -mmin +30 -delete 2>/dev/null || true
  fi

  # Mark setup as completed in persistent config
  mkdir -p "$(dirname "$CONFIG_FILE")"

  local tmp_file
  tmp_file=$(mktemp "${CONFIG_FILE}.tmp.XXXXXX")
  trap 'rm -f "$tmp_file"' RETURN

  # Keep this eval on one line too, and never replace settings with empty output.
  local prog
  printf -v prog '%s ' \
    'const fs = require("fs");' \
    'const [file, out, timestamp, ver] = process.argv.slice(1);' \
    'const existing = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")) : {};' \
    'fs.writeFileSync(out, JSON.stringify({ ...existing, setupCompleted: timestamp, setupVersion: ver }, null, 2) + "\n");'
  node -e "$prog" "$CONFIG_FILE" "$tmp_file" "$(date -Iseconds)" "$version"
  if [ ! -s "$tmp_file" ]; then
    echo "ERROR: Empty setup output. Existing config was not modified." >&2
    return 1
  fi
  mv "$tmp_file" "$CONFIG_FILE"
  trap - RETURN

  echo "Setup completed successfully!"
  echo "Note: Future updates will only refresh CLAUDE.md, not the full setup wizard."
}

# Main dispatch
case "${1:-}" in
  save)
    cmd_save "${2:?step number required}" "${3:-unknown}"
    ;;
  clear)
    cmd_clear
    ;;
  resume)
    cmd_resume
    ;;
  complete)
    cmd_complete "${2:-unknown}"
    ;;
  *)
    echo "Usage: setup-progress.sh {save <step> <config_type>|clear|resume|complete <version>}" >&2
    exit 1
    ;;
esac
