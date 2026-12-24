#!/usr/bin/env sh

resolve_claude_config_dir() {
  # Match the JS helpers: CLAUDE_CONFIG_DIR, then OMC_CLAUDE_CONFIG_DIR (set for a provider worker's child whose environment was scrubbed of
  # CLAUDE_CONFIG_DIR), then ~/.claude. A blank value counts as unset.
  # Pure shell on purpose: this helper runs before find-node.sh reads the stored nodeBinary, often under a minimal PATH without tr.
  configured="${CLAUDE_CONFIG_DIR:-}"
  case "$configured" in
    *[![:space:]]*) ;;
    *) configured="${OMC_CLAUDE_CONFIG_DIR:-}" ;;
  esac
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
