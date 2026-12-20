#!/usr/bin/env sh

resolve_claude_config_dir() {
  # Match the JS helpers: CLAUDE_CONFIG_DIR, then OMC_CLAUDE_CONFIG_DIR (set for a provider worker's child whose environment was scrubbed of
  # CLAUDE_CONFIG_DIR), then ~/.claude. A blank value counts as unset.
  configured="${CLAUDE_CONFIG_DIR:-}"
  if [ -z "$(printf '%s' "$configured" | tr -d '[:space:]')" ]; then
    configured="${OMC_CLAUDE_CONFIG_DIR:-}"
  fi
  configured="${configured#${configured%%[![:space:]]*}}"
  configured="${configured%${configured##*[![:space:]]}}"
  configured="${configured:-$HOME/.claude}"
  if [ "$configured" != "/" ]; then
    configured="${configured%/}"
  fi
  case "$configured" in
    \~)
      printf '%s\n' "$HOME"
      ;;
    \~/*)
      configured="${configured#\~/}"
      printf '%s/%s\n' "$HOME" "$configured"
      ;;
    \~\\*)
      configured="${configured#\~}"
      configured="${configured#\\}"
      printf '%s/%s\n' "$HOME" "$configured"
      ;;
    *)
      printf '%s\n' "$configured"
      ;;
  esac
}
