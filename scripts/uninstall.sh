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
echo "  - OMC block in CLAUDE.md (your other text is kept)"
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
# Older OMC command files name the plugin; a user's own file with the same name does not. Unrecognized files are kept.
is_omc_command() {
  local file="$1"
  [[ -f "$file" && ! -L "$file" ]] && grep -Fq 'oh-my-claudecode' "$file"
}
# A linked commands directory may be shared with another config; never delete through it.
if [[ ! -L "$CLAUDE_CONFIG_DIR/commands" ]]; then
  kept_commands=()
  for name in coordinator omc ultrawork deepsearch planner orchestrator; do
    command_file="$CLAUDE_CONFIG_DIR/commands/$name.md"
    if is_omc_command "$command_file"; then
      rm -f "$command_file"
    elif [[ -e "$command_file" || -L "$command_file" ]]; then
      kept_commands+=("$name.md")
    fi
  done
  if [[ ${#kept_commands[@]} -gt 0 ]]; then
    echo "Kept ${kept_commands[*]} in $CLAUDE_CONFIG_DIR/commands: not recognized as OMC commands."
  fi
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

# Settings and CLAUDE.md edits run in node (found by find-node.sh), so jq is not needed. Modes of omc_uninstall_js:
#   filter <settings> <roots-re> <hook-names-re> <user-hud-re>  print settings.json without OMC hooks and the OMC statusLine
#   mentions <settings> <text>  exit 0 when a string in settings.json contains text, 1 when none does, 2 when unreadable
#   status <settings> <text>    print "unused" when the statusLine command does not contain text
#   claude-md <file>            remove the OMC:START..OMC:END block after backing up; exit 3 on unpaired markers
#   companion <file>            the same for CLAUDE-omc.md; the file is deleted when only the OMC block was in it
#   import <file>              remove the exact OMC:IMPORT block (three lines) from CLAUDE.md after backing up
#   backup <file>               copy the file to a backup name that does not exist yet and print that name
omc_uninstall_js() {
  cat <<'JS'
const fs = require('node:fs');
const [mode, file, first, second, third] = process.argv.slice(1);

// The command of a hook entry or of a statusLine (string or object); anything else has no command.
const commandOf = (entry) => {
  if (typeof entry === 'string') return entry;
  return entry && typeof entry.command === 'string' ? entry.command : '';
};
const strings = (value) => {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  return value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
};
// A byte order mark is not JSON; Claude Code writes settings.json with one on some systems.
const readSettings = () => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
// Copies the file to a backup name that no file has yet: <file>.bak, then <file>.bak-<date>, then <file>.bak-<date>-<n>.
const backupOf = (target) => {
  const stamp = new Date().toISOString().replace(/\.\d+Z$/, '').replace(/[-:]/g, '');
  for (let n = 0; ; n += 1) {
    const candidate = n === 0 ? `${target}.bak` : `${target}.bak-${stamp}${n === 1 ? '' : `-${n}`}`;
    try {
      fs.copyFileSync(target, candidate, fs.constants.COPYFILE_EXCL);
      return candidate;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
};

const BOM = '\uFEFF';
const OMC_START = '<!-- OMC:START -->';
const OMC_END = '<!-- OMC:END -->';
const OMC_IMPORT = ['<!-- OMC:IMPORT:START -->', '@CLAUDE-omc.md', '<!-- OMC:IMPORT:END -->'];
// Lines of the markdown file without its byte order mark, which writeMarkdown puts back.
const readMarkdown = () => {
  const text = fs.readFileSync(file, 'utf8');
  const bom = text.startsWith(BOM);
  return { bom, lines: (bom ? text.slice(1) : text).split('\n') };
};
const writeMarkdown = (doc) => fs.writeFileSync(file, (doc.bom ? BOM : '') + doc.lines.join('\n'));
// Removes the single OMC:START..OMC:END block. Returns 'none', 'removed', or 'unpaired'.
const stripOmcBlock = (doc) => {
  const bare = doc.lines.map((line) => line.replace(/\r$/, ''));
  const starts = bare.flatMap((line, index) => (line === OMC_START ? [index] : []));
  const ends = bare.flatMap((line, index) => (line === OMC_END ? [index] : []));
  if (starts.length === 0 && ends.length === 0) return 'none';
  if (starts.length !== 1 || ends.length !== 1 || ends[0] < starts[0]) return 'unpaired';
  doc.lines = doc.lines.filter((_, index) => index < starts[0] || index > ends[0]);
  return 'removed';
};
if (mode === 'filter') {
  const roots = first;
  const names = second;
  const userHuds = third;
  const installed = (command, path) =>
    new RegExp(`(^|[\\s"'])(${roots})/${path}($|[\\s"'<>|&;()])`).test(command);
  const base = `["']?(${roots})/hooks/`;
  const bootstrap = `(sh|bash)\\s+${base}find-node[.]sh["']?`;
  const omcHook = new RegExp(`^\\s*(?:(?:node|bash|sh|${bootstrap})\\s+)?${base}(${names})($|[\\s"'<>|&;()])`);

  const settings = readSettings();
  if (settings.hooks) {
    for (const [event, groups] of Object.entries(settings.hooks)) {
      if (!Array.isArray(groups)) continue;
      settings.hooks[event] = groups
        .map((group) => {
          if (group && group.hooks) group.hooks = group.hooks.filter((hook) => !omcHook.test(commandOf(hook)));
          return group;
        })
        .filter((group) => group == null || group.hooks == null || group.hooks.length > 0);
    }
    for (const event of Object.keys(settings.hooks)) {
      if (Array.isArray(settings.hooks[event]) && settings.hooks[event].length === 0) delete settings.hooks[event];
    }
    if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  }

  // Drop the statusLine that runs the HUD script this uninstall deletes, but keep one that runs a HUD file the user owns.
  const status = commandOf(settings.statusLine);
  if (installed(status, 'hud/omc-hud([.]mjs|-cache[.]sh)') && !installed(status, `hud/(${userHuds})`)) {
    delete settings.statusLine;
  }
  process.stdout.write(`${JSON.stringify(settings, null, 2)}\n`);
} else if (mode === 'mentions') {
  let settings;
  try {
    settings = readSettings();
  } catch {
    process.exitCode = 2;
  }
  if (settings !== undefined) process.exitCode = strings(settings).some((text) => text.includes(first)) ? 0 : 1;
} else if (mode === 'status') {
  try {
    if (!commandOf(readSettings().statusLine).includes(first)) process.stdout.write('unused\n');
  } catch {
    // An unreadable file keeps the status command in use.
  }
} else if (mode === 'claude-md' || mode === 'companion') {
  const doc = readMarkdown();
  const result = stripOmcBlock(doc);
  if (result === 'none') {
    process.stdout.write(`${file}: no OMC block\n`);
  } else if (result === 'unpaired') {
    process.stdout.write(`${file}: the OMC markers are unpaired or repeated, so the file was not changed\n`);
    process.exitCode = 3;
  } else {
    const backup = backupOf(file);
    if (mode === 'companion' && doc.lines.join('').trim() === '') {
      fs.rmSync(file);
      process.stdout.write(`${file}: held only the OMC block, so it was removed; backup: ${backup}\n`);
    } else {
      writeMarkdown(doc);
      process.stdout.write(`${file}: removed the OMC block; backup: ${backup}\n`);
    }
  }
} else if (mode === 'import') {
  const doc = readMarkdown();
  const lineAt = (index) => doc.lines[index]?.replace(/\r$/, '');
  const found = doc.lines.flatMap((_, index) => (OMC_IMPORT.every((line, offset) => lineAt(index + offset) === line) ? [index] : []));
  if (found.length === 0) {
    process.stdout.write(`${file}: no OMC import\n`);
  } else {
    const backup = backupOf(file);
    doc.lines = doc.lines.filter((_, index) => !found.some((start) => index >= start && index < start + OMC_IMPORT.length));
    writeMarkdown(doc);
    process.stdout.write(`${file}: removed the OMC import; backup: ${backup}\n`);
  }
} else if (mode === 'backup') {
  process.stdout.write(`${backupOf(file)}\n`);
} else {
  process.exitCode = 2;
}
JS
}
omc_node() {
  sh "$SCRIPT_DIR/find-node.sh" -e "$(omc_uninstall_js)" -- "$@"
}

SETTINGS_FILE="$CLAUDE_CONFIG_DIR/settings.json"
SETTINGS_BACKUP=''
if [ -f "$SETTINGS_FILE" ]; then
    echo -e "${BLUE}Removing hook configurations from settings.json...${NC}"

    # Back up settings.json before any edit. The backup name is never an existing file; without a backup nothing is edited.
    if ! SETTINGS_BACKUP=$(omc_node backup "$SETTINGS_FILE"); then
      SETTINGS_BACKUP=''
      echo -e "${YELLOW}⚠ Could not back up settings.json, so it was left unchanged${NC}"
    fi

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

    # node drops the OMC hook registrations and the OMC statusLine; the regexes come from the bash lists above.
    if [[ -n "$SETTINGS_BACKUP" ]] && omc_node filter "$SETTINGS_FILE" "$config_roots_re" "$hook_names_re" "$user_hud_names" > "$TEMP_SETTINGS" 2>/dev/null &&
        [ -s "$TEMP_SETTINGS" ]; then
        if [[ -L "$SETTINGS_FILE" ]]; then
            # A symlink is written through, so the file it points to is updated and the link stays.
            cat "$TEMP_SETTINGS" > "$SETTINGS_FILE"
            rm -f "$TEMP_SETTINGS"
        else
            mv "$TEMP_SETTINGS" "$SETTINGS_FILE"
        fi
        echo -e "${GREEN}✓ Removed OMC hooks from settings.json${NC}"
        echo -e "${YELLOW}  Backup saved to: $SETTINGS_BACKUP${NC}"
    else
        rm -f "$TEMP_SETTINGS"
        echo -e "${YELLOW}⚠ Could not modify settings.json automatically${NC}"
        echo "  Please manually remove OMC hooks from the 'hooks' section"
    fi
fi

# Hook entrypoints and helpers are removed after the settings filter, so they are judged by the registrations that survive.
# True when a settings.json string that survives the filter contains the path. Unknown counts as present, so the file stays.
settings_mentions() {
  [[ -f "$SETTINGS_FILE" ]] || return 1
  # Without node the surviving registrations cannot be inspected; a failed run keeps the file.
  local rc=0
  omc_node mentions "$SETTINGS_FILE" "$1" >/dev/null 2>&1 || rc=$?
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
    for name in atomic-write.mjs beads-detect.mjs bounded-git-timeout.mjs cache-occupancy.mjs completion-claim.mjs config-dir.mjs conflict-scan.mjs context-text-sanitize.mjs discipline.mjs edit-apply.mjs edit-file-targets.mjs effect-accept.mjs effect-guard.mjs end-gates.mjs finalize-config.mjs finalize-receipts.mjs finalize-verdict.mjs kernel-path.mjs model-routing-override-message.mjs patch-targets.mjs precompact-publisher.mjs precompact-restore.mjs private-tags.mjs regular-file.mjs research-gate.mjs sandbox-guard.mjs secret-audit.mjs secret-hook.mjs secret-literals.mjs secret-mask.mjs secret-store.mjs secret-substitute.mjs session-guard.mjs shell-options.mjs shell-parse.mjs shell-wrappers.mjs skill-curator-lock.mjs skill-entitlements.mjs skill-state-gates.mjs skill-states.mjs state-root.mjs stdin.mjs tool-groups.mjs utf8-bom.mjs whats-new-manifest.mjs whats-new-notice.mjs windows-search.mjs work-context.mjs workflow-profile-runtime.mjs workflow-stage-prompts.mjs wishlist.mjs; do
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
      [[ "$(omc_node status "$SETTINGS_FILE" "$1" 2>/dev/null)" == unused ]]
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

# Remove only the OMC block from CLAUDE.md. Text outside OMC:START and OMC:END is kept; a symlink is left alone.
if [[ -f "$CLAUDE_CONFIG_DIR/CLAUDE.md" && ! -L "$CLAUDE_CONFIG_DIR/CLAUDE.md" ]]; then
  echo -e "${BLUE}Removing the OMC block from CLAUDE.md...${NC}"
  if ! omc_node claude-md "$CLAUDE_CONFIG_DIR/CLAUDE.md"; then
    echo -e "${YELLOW}⚠ CLAUDE.md was not changed. Delete the lines from <!-- OMC:START --> to <!-- OMC:END --> by hand.${NC}"
  fi
fi

# CLAUDE-omc.md is the companion of the preserve layout: CLAUDE.md imports it through an OMC:IMPORT block.
# The companion loses its OMC block and is deleted when nothing else was in it. The import goes only with the companion,
# so text of your own that stays in CLAUDE-omc.md keeps loading.
if [[ -f "$CLAUDE_CONFIG_DIR/CLAUDE.md" && ! -L "$CLAUDE_CONFIG_DIR/CLAUDE.md" ]]; then
  CLAUDE_OMC_MD="$CLAUDE_CONFIG_DIR/CLAUDE-omc.md"
  if [[ -f "$CLAUDE_OMC_MD" && ! -L "$CLAUDE_OMC_MD" ]]; then
    echo -e "${BLUE}Removing the OMC block from CLAUDE-omc.md...${NC}"
    if ! omc_node companion "$CLAUDE_OMC_MD"; then
      echo "  CLAUDE-omc.md was not changed; delete its OMC block by hand."
    fi
  fi
  if [[ -e "$CLAUDE_OMC_MD" ]]; then
    echo "  CLAUDE-omc.md is still there (it has text of its own, or it is a link), so the OMC import in CLAUDE.md was kept."
  elif ! omc_node import "$CLAUDE_CONFIG_DIR/CLAUDE.md"; then
    echo "  CLAUDE.md was not changed; delete the OMC import block by hand."
  fi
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
echo "  - backups written by this uninstall (the backup: lines above, named *.bak or *.bak-<date>): delete them when the originals are not needed"
if [[ -n "$SETTINGS_BACKUP" ]]; then echo "  - settings.json backup: rm $SETTINGS_BACKUP"; fi
echo ""
echo "To verify complete removal, check:"
echo "  ls -la $CLAUDE_CONFIG_DIR/"
