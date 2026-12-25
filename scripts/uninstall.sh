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

# Commands that older releases shipped. Their bundled files are gone, so a file goes only when its bytes equal a version
# committed in git history (sha256): under commands/, or as COMMAND_DEFINITIONS written by the installer (bdff3eefab..969980890a).
# coordinator.md and omc.md appear in neither, so they stay.
file_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

retired_command_digests() {
  case "$1" in
    ultrawork) echo "f13b3e748c4c21a947ee579116cd534f96d7d9b679632c79d7a601ff1602bbab c20fc0ee8a34da652934149f3a96cfd9c53a9536581a8f967a69cd7b6d9cc98a 015fe0ae46ece29bcc19c42453f511fdef9cb0ad45985acd9767d5be23fb1052 172045b9eb1bbaea067a43393828fbdce9b383f4e3dc7ffcb86eaf1b8ecb999d 19fa2ef12af8065868227f92790321d8c2611e3f074342fbfaf1b32346217a63 599d96619a046031ebcf9fc736e05a9f7f4bfd0cdf354931194f20fc028a47bd 6e976e97dfcbada3a83b6332f0ecd8c35a68a03ec437d0f1a629c6b7f6515ffa 779571a4d2949f1ab92eac552008ca0fb43b21d75911c226abd2651aaa8627ba d30692fafe9ac2d296eced9edb6338d690bb14626d8f03a007340a25e35d4089 d731ed0be92d38b9e3730283e969a8e35094b0d40cce648b61ac68967c2d6f08 e4ca1c45a4817ec07d47b40942891e18aaf1910cca2a991b754f5d05d66ad564 e67c538a324f846b3d52ceeb4d5a56b13cb415814d835fdf448aa7400b7ec0f6 e99f9765ddb298bef2caddad44726ec72423a98c30b4ff43a50a14ce656d512c eb741cc5df34b391b851dc0aea833a062e780452133c5cd21cefe2e779f3ebea f5089b64aab41ee3529fc9ed0a4e9317e7aeb4cb46d29dd30650f704aeb2d667" ;;
    deepsearch) echo "c85e8fa2391365acbf5f2260eb34b82ba739c20c3472bd7576eb0b9126297a8d 2a0f0d30e72afbc51d800a00ec3c773b2c8cee68dce06a374b0aeb16ec8cffd9 3d31f148e71ea23e30d594bda3fbc785a3433365d6807da3245fc605628ec5a4 7868589721c97d859da396bd222634f9a683fdbf144df0828d58d030a178d94a a6458f98374c7dc0e42e91311a3e2cfeab5a319db432ea1a1f8b8e6b85e2f01c" ;;
    analyze) echo "af9d88f9fd8eda84b175e0261e9f49bb137f7d4911b08c0e93f591f611ad50fc" ;;
    sisyphus) echo "09022010629e5fd7650e11c2b131019afcd3f6df01df8114cc68c523f195c389 5913ea42772aa9afeef062eb44309288e1738de884f61575faaecb2b00c88d8d" ;;
    sisyphus-default) echo "96d89160e3c7486c8a3348b0380c3376d60ab583d907e02d986d2d33171b0b26" ;;
    plan) echo "6e9cd044e3b65c719eb26aa06d0db995ef3bb5af72ddd7e146fbb0259efd3b2d" ;;
    review) echo "abe5c8b4929d7d1e379bec367ded07c8cd8b2de957f09e8918212b3fa9267431" ;;
    prometheus) echo "4fe00300fadb51a8fcb564d1b19367d95d9e0ae11ffc0ff44753958b76bbf7de" ;;
    ralph-loop) echo "de0c82baf3d5e53aed5bc107d1fcfff0dc3610bb66fd7701c38657728b6cdbd7 dda6607e94b6ad47e1b8fb613a48b65ed71615ea0533e482144174728adee14f" ;;
    cancel-ralph) echo "8361e8d2ed02f293c3be9ba7cd9f74a74b5422016b9d91669859b43285ff347d" ;;
    update) echo "12af7d56faf993a86e06540eb041d890278face08e49ddf1134ae8bafda4f2b5" ;;
    planner) echo "25b891c269b93bdcafc8cd4c2eb817de17dd6d54cb54a08f611f3d945c2a882b e21f520b938ad96b6ffff82e93fba53b7d7efc4566e9db6f1d4061d6d3febba8" ;;
    orchestrator) echo "3aea97913c7893ac564a2e93b7a97cec9524d0cd5f0ee2ed699d89b61567191a 02198073d0f7358a592f2e81ef9a70f44e88436552847b651a1e2ab74a7653e0 1bf8e877d514929686394ddfb2b849ebe8b9fb94a12e74a8777380cfe5c27aeb 579ccf0ea207522757e6742d83e6e6dcd95ab84e36ac4936aa560a2e22f53628 8a1fb05049ae52739718887af1aae8af0b3b9b0c2373afc3b3863574cf02eee1 a6553e4702bd49e7ea810f33650b846d5821a0670f65522a17cc715ab85c22bd e3a5bc8ad818bb5be380e20bd9e2ce6801866f40336d658edeb12eb012e253dd fb14f9d3d4bd484262a598e7437b82f6c500256e242b2bd6b78e923ae72576f3" ;;
  esac
}

remove_if_retired_command() {
  local installed="$1" name="$2" digest
  [[ -f "$installed" && ! -L "$installed" ]] || return 0
  digest="$(file_sha256 "$installed")"
  case " $(retired_command_digests "$name") " in
    *" $digest "*) rm -f "$installed" ;;
  esac
}

# Remove commands (older releases only; current installs write none)
echo -e "${BLUE}Removing commands...${NC}"
# A linked commands directory may be shared with another config; never delete through it.
if [[ ! -L "$CLAUDE_CONFIG_DIR/commands" ]]; then
  for name in ultrawork deepsearch analyze sisyphus sisyphus-default plan review prometheus orchestrator ralph-loop cancel-ralph update planner; do
    remove_if_retired_command "$CLAUDE_CONFIG_DIR/commands/$name.md" "$name"
  done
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
    for name in atomic-write.mjs beads-detect.mjs bounded-git-timeout.mjs cache-occupancy.mjs completion-claim.mjs config-dir.mjs conflict-scan.mjs context-text-sanitize.mjs discipline.mjs edit-apply.mjs edit-file-targets.mjs effect-accept.mjs effect-guard.mjs end-gates.mjs finalize-config.mjs finalize-receipts.mjs finalize-verdict.mjs kernel-path.mjs model-routing-override-message.mjs patch-targets.mjs precompact-publisher.mjs precompact-restore.mjs private-tags.mjs regular-file.mjs research-gate.mjs session-guard.mjs shell-options.mjs shell-parse.mjs shell-wrappers.mjs skill-curator-lock.mjs skill-entitlements.mjs skill-state-gates.mjs skill-states.mjs state-root.mjs stdin.mjs tool-groups.mjs utf8-bom.mjs whats-new-manifest.mjs whats-new-notice.mjs windows-search.mjs work-context.mjs workflow-profile-runtime.mjs workflow-stage-prompts.mjs wishlist.mjs; do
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
