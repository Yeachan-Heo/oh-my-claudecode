#!/usr/bin/env bash
# Oh-My-ClaudeCode Uninstaller
# Completely removes all OMC-installed files and configurations

set -e

BLUE='\033[0;34m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

echo -e "${BLUE}Oh-My-ClaudeCode Uninstaller${NC}"
echo ""

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$SCRIPT_DIR/lib/config-dir.sh"

# A bare $CLAUDE_CONFIG_DIR in a hook command names the selected root only when this environment sets it.
config_dir_env_set=false
if [[ -n "${CLAUDE_CONFIG_DIR//[[:space:]]/}" ]]; then config_dir_env_set=true; fi

# Claude Code config directory (defaults to ~/.claude)
CLAUDE_CONFIG_DIR="$(resolve_claude_config_dir)"
# Match the installer's lexical normalization without following directory links.
CLAUDE_CONFIG_DIR="$(sh "$SCRIPT_DIR/find-node.sh" -p 'require("node:path").normalize(process.argv[1])' -- "$CLAUDE_CONFIG_DIR")"
# The hook bootstrap exits successfully even when it cannot find Node.
if [[ -z "$CLAUDE_CONFIG_DIR" ]]; then
  echo "Unable to normalize the configuration directory. Uninstallation cancelled." >&2
  exit 1
fi
if [[ "$CLAUDE_CONFIG_DIR" != / ]]; then
  CLAUDE_CONFIG_DIR="${CLAUDE_CONFIG_DIR%/}"
fi

echo "This will remove ALL OMC components from:"
echo "  $CLAUDE_CONFIG_DIR"
echo ""
echo "Components to be removed:"
echo "  - Agents identical to bundled definitions (modified and legacy files kept)"
echo "  - Unmodified bundled files in marked skill directories"
echo "  - Hooks (keyword-detector, session-start, persistent-mode, etc.) and hooks/lib"
echo "  - HUD statusline (hud/)"
echo "  - Version and state files"
echo "  - OMC hook entries and statusLine in settings.json"
echo "  - Commands and hooks left by older releases"
echo ""
if [ -t 0 ]; then
    read -p "Continue? (y/N) " -n 1 -r
    echo
else
    # Try reading from terminal if script is piped
    if [ -c /dev/tty ]; then
        echo -n "Continue? (y/N) " >&2
        read -n 1 -r < /dev/tty
        echo
    else
        echo "Non-interactive mode detected or terminal not available. Uninstallation cancelled."
        exit 1
    fi
fi

if [[ ! $REPLY =~ ^[Yy]$ ]]; then
    echo "Cancelled."
    exit 0
fi

# Whether a file is a regular, unlinked copy that is byte-identical to its bundled copy.
is_bundled_copy() {
  local installed="$1" bundled="$2"
  [[ -f "$bundled" && -f "$installed" && ! -L "$installed" && ! "$bundled" -ef "$installed" ]] &&
      cmp -s "$bundled" "$installed"
}

# Remove a file only when it is byte-identical to its bundled copy. Install skips existing
# files and some names (agents, hooks, HUD) are generic, so a matching name alone does not prove ownership.
remove_if_bundled() {
  local installed="$1" bundled="$2"
  if is_bundled_copy "$installed" "$bundled"; then
    rm -f "$installed"
  fi
}

# The installer writes hooks/lib/state-lock.mjs as a generated bridge (its paths vary per install), not a byte copy.
# Recognize that generated structure; any other file with this name belongs to the user.
is_state_lock_bridge() {
  local file="$1"
  [[ -f "$file" && ! -L "$file" ]] || return 1
  grep -Fq 'OMC state-lock bridge' "$file" &&
    grep -Fqx 'const canonical = await import(pathToFileURL(HELPER_PATH).href);' "$file" &&
    grep -Fqx 'export const isEmergencyOwnerLive = canonical.isEmergencyOwnerLive;' "$file"
}

# The installer writes hud/omc-hud.mjs and hud/omc-hud-cache.sh from package templates that carry these headers.
# Any other file under those names is the user's own (the HUD may have been skipped), so it is kept with a statusLine that runs it.
is_omc_hud_file() {
  local file="$1" header="$2"
  [[ -f "$file" && ! -L "$file" ]] && grep -Fq "$header" "$file"
}

echo -e "${BLUE}Removing agents...${NC}"
if [[ ! -L "$CLAUDE_CONFIG_DIR/agents" ]]; then
  for bundled in "$SCRIPT_DIR"/../agents/*.md; do
    remove_if_bundled "$CLAUDE_CONFIG_DIR/agents/${bundled##*/}" "$bundled"
  done
fi

# Remove commands (older releases only; current installs write none)
echo -e "${BLUE}Removing commands...${NC}"
# A linked commands directory may be shared with another config; never delete through it.
if [[ ! -L "$CLAUDE_CONFIG_DIR/commands" ]]; then
  rm -f "$CLAUDE_CONFIG_DIR/commands/coordinator.md"
  rm -f "$CLAUDE_CONFIG_DIR/commands/omc.md"
  rm -f "$CLAUDE_CONFIG_DIR/commands/ultrawork.md"
  rm -f "$CLAUDE_CONFIG_DIR/commands/deepsearch.md"
  rm -f "$CLAUDE_CONFIG_DIR/commands/planner.md"
  rm -f "$CLAUDE_CONFIG_DIR/commands/orchestrator.md"
fi

# Installation merges into existing directories. Walk only bundled entries, never user links.
remove_skill_copies() {
  local installed="$1" bundled="$2" entry target
  [[ -d "$installed" && ! -L "$installed" ]] || return 0
  for entry in "$bundled"/* "$bundled"/.[!.]* "$bundled"/..?*; do
    [[ -e "$entry" && ! -L "$entry" ]] || continue
    target="$installed/${entry##*/}"
    if [[ -d "$entry" ]]; then
      remove_skill_copies "$target" "$entry"
    else
      remove_if_bundled "$target" "$entry"
    fi
  done
  rmdir "$installed" 2>/dev/null || true
}

echo -e "${BLUE}Removing skills...${NC}"
for bundled in "$SCRIPT_DIR"/../skills/*; do
  skill="$CLAUDE_CONFIG_DIR/skills/${bundled##*/}"
  marker="$skill/.omc-managed"
  [[ -f "$bundled/SKILL.md" && -f "$marker" && ! -L "$marker" ]] || continue
  [[ ! -L "$CLAUDE_CONFIG_DIR/skills" && ! -L "$skill" ]] || continue
  rm -f "$marker"
  # A retained entrypoint can still depend on every bundled file.
  remove_if_bundled "$skill/SKILL.md" "$bundled/SKILL.md"
  [[ ! -e "$skill/SKILL.md" && ! -L "$skill/SKILL.md" ]] || continue
  remove_skill_copies "$skill" "$bundled"
done

# Hook registrations are pruned by name in the settings filter below. An identical known entrypoint is deleted only
# after that filter, and only when no surviving registration still runs it (see "Removing hooks").
known_hooks='keyword-detector session-start session-end pre-tool-use post-tool-use post-tool-use-failure persistent-mode code-simplifier stop-continuation workflow-drift-guard skill-state-expansion'
# The shipped payload a known hook is compared with. workflow-drift-guard.mjs ships from scripts/, the others from templates/hooks/.
bundled_hook_source() {
  if [[ "$1" == workflow-drift-guard ]]; then
    printf '%s\n' "$SCRIPT_DIR/workflow-drift-guard.mjs"
  else
    printf '%s\n' "$SCRIPT_DIR/../templates/hooks/$1.mjs"
  fi
}
hook_names_re='(keyword-detector|silent-auto-update|stop-continuation)[.]sh'
if [[ -L "$CLAUDE_CONFIG_DIR/hooks" ]]; then
  # Nothing under a shared hooks directory belongs to this uninstall.
  hook_names_re='(?!)'
else
  for hook in $known_hooks; do
    installed_hook="$CLAUDE_CONFIG_DIR/hooks/$hook.mjs"
    # Prune removed entrypoints and identical copies. Modified or linked entrypoints keep their registrations.
    if [[ ! -e "$installed_hook" && ! -L "$installed_hook" ]] ||
        is_bundled_copy "$installed_hook" "$(bundled_hook_source "$hook")"; then
      hook_names_re+="|$hook[.]mjs"
    fi
  done
fi

# Remove version, state, and config files
echo -e "${BLUE}Removing state and config files...${NC}"
rm -f "$CLAUDE_CONFIG_DIR/.omc-version.json"
rm -f "$CLAUDE_CONFIG_DIR/.omc-silent-update.json"
rm -f "$CLAUDE_CONFIG_DIR/.omc-update.log"
# Must match STANDALONE_PACKAGE_ROOT_FILE in src/installer/index.ts: the package root record beside the copied skill helpers.
rm -f "$CLAUDE_CONFIG_DIR/scripts/lib/omc-package-root.json"

# HUD entrypoints the user owns, as a regex alternation for the settings filter ("(?!)" matches none).
user_hud_names='(?!)'
note_user_hud_entry() {
  local name="$1" header="$2" file="$CLAUDE_CONFIG_DIR/hud/$1"
  [[ -e "$file" || -L "$file" ]] || return 0
  is_omc_hud_file "$file" "$header" || user_hud_names+="|${name//./[.]}"
}
# Linked HUD directories are not cleaned, but their entries are still judged by content before the status line is pruned.
note_user_hud_entry omc-hud.mjs 'OMC HUD - Statusline Script'
note_user_hud_entry omc-hud-cache.sh 'OMC HUD cached statusLine launcher'

# Remove hook configurations from settings.json
SETTINGS_FILE="$CLAUDE_CONFIG_DIR/settings.json"
if [ -f "$SETTINGS_FILE" ] && command -v jq &> /dev/null; then
    echo -e "${BLUE}Removing hook configurations from settings.json...${NC}"

    # Create a backup
    cp "$SETTINGS_FILE" "$SETTINGS_FILE.bak"

    # Remove OMC-specific hooks from settings.json
    # This removes hooks that reference omc hook scripts
    TEMP_SETTINGS=$(mktemp)

    # Config dir spellings the installer writes into settings.json: the literal default
    # ("~/.claude" for older installs) or the absolute CLAUDE_CONFIG_DIR path. Regex-escaped.
    escape_regex() { printf '%s' "$1" | sed -e 's#[][\\.*^$+?(){}|/]#\\&#g'; }
    config_roots_re='\$\{CLAUDE_CONFIG_DIR:-\$HOME/\.claude\}'
    # The jq matcher adds the path separator itself, so a root of "/" must contribute an empty prefix, not "//".
    config_roots_re="$config_roots_re|$(escape_regex "${CLAUDE_CONFIG_DIR%/}")"
    # quoteCommandPath escapes embedded double quotes before storing commands.
    if [[ "$CLAUDE_CONFIG_DIR" == *'"'* ]]; then
      quoted_root="${CLAUDE_CONFIG_DIR//\"/\\\"}"
      config_roots_re+="|$(escape_regex "$quoted_root")"
    fi
    # HOME may carry a trailing slash or dot segments, so compare against its normalized default root.
    default_claude_dir="$(sh "$SCRIPT_DIR/find-node.sh" -p 'require("node:path").normalize(process.argv[1])' -- "${HOME}/.claude")"
    if [[ "$CLAUDE_CONFIG_DIR" == "$default_claude_dir" ]]; then
      config_roots_re+='|~/\.claude|\$HOME/\.claude|\$\{HOME\}/\.claude'
    fi
    if [[ "$config_dir_env_set" == true ]]; then
      config_roots_re+='|\$CLAUDE_CONFIG_DIR|\$\{CLAUDE_CONFIG_DIR\}'
    fi

    # Use jq to filter out OMC hooks
    jq --arg roots "$config_roots_re" --arg names "$hook_names_re" --arg user_huds "$user_hud_names" '
      # A hook command belongs to OMC when it runs a script from <config dir>/hooks/ under its installed name
      def installed_script(path_re):
        test("(^|[\\s\"\\x27])(" + $roots + ")/" + path_re + "($|[\\s\"\\x27<>|&;()])");
      # Match the script operand, never a later argument of a custom hook.
      def omc_hook:
        ("[\"\\x27]?(" + $roots + ")/hooks/") as $base
        | ("(sh|bash)\\s+" + $base + "find-node[.]sh[\"\\x27]?") as $bootstrap
        | (.command // "") | test("^\\s*(?:(?:node|bash|sh|" + $bootstrap + ")\\s+)?"
            + $base + "(" + $names + ")($|[\\s\"\\x27<>|&;()])");

      # Remove OMC hooks from every event, then drop groups left without hooks
      if .hooks then
        .hooks |= with_entries(
          .value |= (
            map(if .hooks then .hooks |= map(select(omc_hook | not)) else . end)
            | map(select(.hooks == null or (.hooks | length) > 0))
          )
        )
        | .hooks |= with_entries(select(.value | length > 0))
        | if .hooks == {} then del(.hooks) else . end
      else . end |

      # Remove the statusLine that runs the HUD script this script deletes, but keep one that runs a HUD file the user owns
      (.statusLine | if type == "string" then . elif type == "object" then (.command // "") else "" end) as $statusCommand
      | if ($statusCommand | installed_script("hud/omc-hud([.]mjs|-cache[.]sh)"))
          and ($statusCommand | installed_script("hud/(" + $user_huds + ")") | not)
        then del(.statusLine) else . end
    ' "$SETTINGS_FILE" > "$TEMP_SETTINGS" 2>/dev/null

    if [ $? -eq 0 ] && [ -s "$TEMP_SETTINGS" ]; then
        mv "$TEMP_SETTINGS" "$SETTINGS_FILE"
        echo -e "${GREEN}✓ Removed OMC hooks from settings.json${NC}"
        echo -e "${YELLOW}  Backup saved to: $SETTINGS_FILE.bak${NC}"
    else
        rm -f "$TEMP_SETTINGS"
        echo -e "${YELLOW}⚠ Could not modify settings.json automatically${NC}"
        echo "  Please manually remove OMC hooks from the 'hooks' section"
    fi
else
    if [ -f "$SETTINGS_FILE" ]; then
        echo -e "${YELLOW}⚠ jq not installed - cannot auto-remove hooks from settings.json${NC}"
        echo "  Please manually edit $SETTINGS_FILE and remove the hook entries that run"
        echo "  $CLAUDE_CONFIG_DIR/hooks/<omc-hook>.mjs and the statusLine that runs omc-hud"
    fi
fi

# Hook entrypoints and helpers are removed after the settings filter, so they are judged by the registrations that survive.
# True when a settings.json string that survives the filter contains the path. Unknown counts as present, so the file stays.
settings_mentions() {
  [[ -f "$SETTINGS_FILE" ]] || return 1
  # Without jq the surviving registrations cannot be inspected.
  command -v jq &> /dev/null || return 0
  local rc=0
  jq -e --arg name "$1" '[.. | strings | contains($name)] | any' "$SETTINGS_FILE" >/dev/null 2>&1 || rc=$?
  # Exit 1 is a settled no-match; any other failure (for example unreadable settings) keeps the file.
  [[ $rc -ne 1 ]]
}

echo -e "${BLUE}Removing hooks...${NC}"
if [[ ! -L "$CLAUDE_CONFIG_DIR/hooks" ]]; then
  # Legacy entrypoints are removed before the helper scan, so the scan does not count them as surviving hooks.
  rm -f "$CLAUDE_CONFIG_DIR/hooks/keyword-detector.sh"
  rm -f "$CLAUDE_CONFIG_DIR/hooks/stop-continuation.sh"
  rm -f "$CLAUDE_CONFIG_DIR/hooks/silent-auto-update.sh"
  # A copy that a surviving registration still runs stays, with the helpers it loads.
  for hook in $known_hooks; do
    installed_hook="$CLAUDE_CONFIG_DIR/hooks/$hook.mjs"
    if is_bundled_copy "$installed_hook" "$(bundled_hook_source "$hook")" && ! settings_mentions "hooks/$hook.mjs"; then
      rm -f "$installed_hook"
    fi
  done

  # Keep the whole dependency tree while anything that survives needs it: a registered find-node.sh, or a remaining
  # hook file that loads lib/ or find-node.sh (or is a link or unreadable). A bundled find-node.sh is a helper itself.
  keep_helpers=false
  if settings_mentions "hooks/find-node.sh"; then keep_helpers=true; fi
  for entry in "$CLAUDE_CONFIG_DIR"/hooks/* "$CLAUDE_CONFIG_DIR"/hooks/.[!.]*; do
    [[ -e "$entry" || -L "$entry" ]] || continue
    if [[ -d "$entry" && ! -L "$entry" ]] || is_bundled_copy "$entry" "$SCRIPT_DIR/find-node.sh"; then continue; fi
    if [[ -L "$entry" || ! -f "$entry" || ! -r "$entry" ]] || grep -Eq 'lib/|find-node[.]sh' "$entry"; then
      keep_helpers=true
    fi
  done
  if [[ "$keep_helpers" == false && ! -L "$CLAUDE_CONFIG_DIR/hooks/lib" ]]; then
    remove_if_bundled "$CLAUDE_CONFIG_DIR/hooks/find-node.sh" "$SCRIPT_DIR/find-node.sh"
    # Must match STANDALONE_HOOK_LIB_FILES in src/installer/index.ts (enforced by tests/scripts/uninstall.test.ts).
<<<<<<< HEAD
    for name in atomic-write.mjs beads-detect.mjs bounded-git-timeout.mjs cache-occupancy.mjs completion-claim.mjs config-dir.mjs conflict-scan.mjs context-text-sanitize.mjs discipline.mjs edit-apply.mjs edit-file-targets.mjs effect-accept.mjs effect-guard.mjs end-gates.mjs finalize-config.mjs finalize-receipts.mjs finalize-verdict.mjs kernel-path.mjs model-routing-override-message.mjs patch-targets.mjs plan-turn-guard.mjs precompact-publisher.mjs precompact-restore.mjs private-tags.mjs regular-file.mjs research-gate.mjs session-guard.mjs shell-options.mjs shell-parse.mjs shell-wrappers.mjs skill-curator-lock.mjs skill-entitlements.mjs skill-state-gates.mjs skill-states.mjs state-root.mjs stdin.mjs tool-groups.mjs utf8-bom.mjs whats-new-manifest.mjs whats-new-notice.mjs windows-search.mjs work-context.mjs workflow-profile-runtime.mjs workflow-stage-prompts.mjs wishlist.mjs; do
=======
    for name in atomic-write.mjs beads-detect.mjs bounded-git-timeout.mjs cache-occupancy.mjs completion-claim.mjs config-dir.mjs effect-accept.mjs effect-guard.mjs end-gates.mjs finalize-config.mjs finalize-receipts.mjs finalize-verdict.mjs kernel-path.mjs model-routing-override-message.mjs patch-targets.mjs precompact-publisher.mjs precompact-restore.mjs regular-file.mjs research-gate.mjs session-guard.mjs shell-options.mjs shell-parse.mjs shell-wrappers.mjs skill-curator-lock.mjs skill-entitlements.mjs state-root.mjs stdin.mjs utf8-bom.mjs whats-new-manifest.mjs whats-new-notice.mjs windows-search.mjs work-context.mjs workflow-profile-runtime.mjs workflow-stage-prompts.mjs; do
>>>>>>> 9597c180c4eb81efeebed43ea8f43f592650503e
      remove_if_bundled "$CLAUDE_CONFIG_DIR/hooks/lib/$name" "$SCRIPT_DIR/lib/$name"
    done
    # Retired: an earlier standalone install copied it (RETIRED_STANDALONE_HOOK_LIB_FILES).
    remove_if_bundled "$CLAUDE_CONFIG_DIR/hooks/lib/plan-turn-guard.mjs" "$SCRIPT_DIR/lib/plan-turn-guard.mjs"
    remove_if_bundled "$CLAUDE_CONFIG_DIR/hooks/lib/config-dir.sh" "$SCRIPT_DIR/lib/config-dir.sh"
    if is_state_lock_bridge "$CLAUDE_CONFIG_DIR/hooks/lib/state-lock.mjs"; then
      rm -f "$CLAUDE_CONFIG_DIR/hooks/lib/state-lock.mjs"
    else
      remove_if_bundled "$CLAUDE_CONFIG_DIR/hooks/lib/state-lock.mjs" "$SCRIPT_DIR/lib/state-lock.mjs"
    fi
    rmdir "$CLAUDE_CONFIG_DIR/hooks/lib" 2>/dev/null || true
  fi
fi

# Check the surviving status command before removing shared HUD helpers.
echo -e "${BLUE}Removing HUD statusline...${NC}"
hud="$CLAUDE_CONFIG_DIR/hud"
if [[ ! -L "$hud" ]]; then
  if is_omc_hud_file "$hud/omc-hud.mjs" 'OMC HUD - Statusline Script'; then rm -f "$hud/omc-hud.mjs"; fi
  # A user renderer can still run through the bundled cache launcher.
  status_unused() {
    [[ ! -f "$SETTINGS_FILE" ]] || {
      command -v jq &> /dev/null && jq -e --arg name "$1" '
        .statusLine | if type == "object" then .command else . end
        | (. // "") | contains($name) | not
      ' "$SETTINGS_FILE" >/dev/null
    }
  }
  if is_omc_hud_file "$hud/omc-hud-cache.sh" 'OMC HUD cached statusLine launcher' &&
      status_unused omc-hud-cache.sh; then
    rm -f "$hud/omc-hud-cache.sh"
  fi
  # Shared helpers stay while the surviving status command or another HUD file still references them.
  # Only exit 1 (no match) removes them; exit 2 (grep error) keeps them.
  hud_refs=0
  grep -rIqE --exclude=find-node.sh --exclude=config-dir.mjs --exclude=config-dir.sh 'find-node[.]sh|config-dir[.](mjs|sh)' "$hud" || hud_refs=$?
  if status_unused find-node.sh && [[ $hud_refs -eq 1 ]]; then
    remove_if_bundled "$hud/find-node.sh" "$SCRIPT_DIR/find-node.sh"
    if [[ ! -L "$hud/lib" ]]; then
      remove_if_bundled "$hud/lib/config-dir.mjs" "$SCRIPT_DIR/lib/config-dir.mjs"
      remove_if_bundled "$hud/lib/config-dir.sh" "$SCRIPT_DIR/lib/config-dir.sh"
      rmdir "$hud/lib" 2>/dev/null || true
    fi
  fi
  rmdir "$hud" 2>/dev/null || true
fi

# .omc-config.json holds the nodeBinary that a retained find-node.sh launcher (HUD or hooks) needs, so keep it while one remains.
if [[ ! -e "$CLAUDE_CONFIG_DIR/hud/find-node.sh" && ! -L "$CLAUDE_CONFIG_DIR/hud/find-node.sh" &&
      ! -e "$CLAUDE_CONFIG_DIR/hooks/find-node.sh" && ! -L "$CLAUDE_CONFIG_DIR/hooks/find-node.sh" ]]; then
  rm -f "$CLAUDE_CONFIG_DIR/.omc-config.json"
fi

# Remove .omc directory if it exists (plans, notepads, drafts)
if [ -d "$CLAUDE_CONFIG_DIR/../.omc" ] || [ -d ".omc" ]; then
    echo -e "${YELLOW}Note: .omc directory (plans/notepads) was not removed.${NC}"
    echo "  To remove project plans and notepads, run:"
    echo "    rm -rf .omc"
fi

echo ""
echo -e "${GREEN}Uninstallation complete!${NC}"
echo ""
echo -e "${YELLOW}Items NOT removed (manual cleanup if desired):${NC}"
echo "  - CLAUDE.md: rm $CLAUDE_CONFIG_DIR/CLAUDE.md"
echo "  - settings.json backup: rm $CLAUDE_CONFIG_DIR/settings.json.bak"
echo ""
echo "To verify complete removal, check:"
echo "  ls -la $CLAUDE_CONFIG_DIR/"
