#!/usr/bin/env bash
# setup-claude-md.sh - install CLAUDE.md through the plugin-local coordinator
# Usage: setup-claude-md.sh <local|global> [overwrite|preserve]

set -euo pipefail

MODE="${1:?Usage: setup-claude-md.sh <local|global> [overwrite|preserve]}"
INSTALL_STYLE="${2:-overwrite}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT_PLUGIN_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
. "$SCRIPT_DIR/lib/config-dir.sh"

# Resolve the current cached plugin rather than trusting a root captured when
# Claude Code started. A candidate is usable only when it contains the complete
# coordinator handshake surface; setup must never fall back to shell merging.
resolve_active_plugin_root() {
  is_valid_plugin_root() {
    local candidate="$1"
    # The skill probe is a canary that the checkout carries real skill content
    # rather than an empty/partial tree. omc-reference was retired in 5.0.0, so
    # this now probes wiki, its canonical replacement.
    [ -d "$candidate" ] \
      && [ -f "${candidate}/scripts/setup-claude-md.sh" ] \
      && [ -f "${candidate}/scripts/lib/config-dir.sh" ] \
      && [ -f "${candidate}/docs/CLAUDE.md" ] \
      && [ -f "${candidate}/bridge/claude-md-coordinator.cjs" ] \
      && [ -s "${candidate}/skills/wiki/SKILL.md" ]
  }

  # Issue #3743: version-manager shims (e.g. Volta on Windows) can truncate a
  # multiline `node -e` argument at the first newline, silently running an empty
  # program. Assemble the program on a single line; version candidates still
  # arrive on stdin.
  select_latest_semver() {
    local semver_prog
    semver_prog="$(printf '%s ' \
      'const fs = require("node:fs");' \
      'const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|[0-9A-Za-z-]+)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]+))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;' \
      'const parse = value => {' \
      'const match = value.match(semver);' \
      'const pre = match?.[4]?.split(".") ?? [];' \
      'return match && !pre.some(identifier => /^\d+$/.test(identifier) && !/^(0|[1-9]\d*)$/.test(identifier))' \
      '? { value, core: match.slice(1, 4).map(Number), pre }' \
      ': null;' \
      '};' \
      'const compare = (left, right) => {' \
      'for (let index = 0; index < 3; index += 1) if (left.core[index] !== right.core[index]) return left.core[index] - right.core[index];' \
      'if (!left.pre.length || !right.pre.length) return left.pre.length ? -1 : right.pre.length ? 1 : 0;' \
      'for (let index = 0; index < Math.max(left.pre.length, right.pre.length); index += 1) {' \
      'if (left.pre[index] === undefined) return -1;' \
      'if (right.pre[index] === undefined) return 1;' \
      'if (left.pre[index] === right.pre[index]) continue;' \
      'const numericLeft = /^\d+$/.test(left.pre[index]);' \
      'const numericRight = /^\d+$/.test(right.pre[index]);' \
      'if (numericLeft && numericRight) return Number(left.pre[index]) - Number(right.pre[index]);' \
      'if (numericLeft !== numericRight) return numericLeft ? -1 : 1;' \
      'return left.pre[index] < right.pre[index] ? -1 : 1;' \
      '}' \
      'return 0;' \
      '};' \
      'const versions = fs.readFileSync(0, "utf8").split(/\r?\n/).filter(Boolean).map(parse).filter(Boolean);' \
      'versions.sort(compare);' \
      'if (versions.length) process.stdout.write(`${versions.at(-1).value}\n`);'
    )"
    node -e "$semver_prog"
  }

  list_cache_versions() {
    local base="$1"
    [ -d "$base" ] || return 0
    local entry
    for entry in "$base"/*; do
      entry="${entry##*/}"
      printf '%s\n' "$entry"
    done
  }

  runtime_cache_choice() {
    local cache_dir="$1" loaded_root="$2" allow_empty="${3:-0}"
    node - "$cache_dir" "$loaded_root" "$allow_empty" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const [cacheDir, loadedRoot, allowEmpty] = process.argv.slice(2);
const parse = (value) => {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/);
  if (!match) return null;
  return { core: match.slice(1, 4).map(Number), pre: match[4] ? match[4].split('.') : [] };
};
const compare = (a, b) => {
  const pa = parse(a); const pb = parse(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) if (pa.core[i] !== pb.core[i]) return pa.core[i] - pb.core[i];
  if (!pa.pre.length || !pb.pre.length) return pb.pre.length - pa.pre.length;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i += 1) {
    const x = pa.pre[i]; const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xn = /^\d+$/.test(x); const yn = /^\d+$/.test(y);
    if (xn && yn) return Number(x) - Number(y);
    if (xn !== yn) return xn ? -1 : 1;
    return x.localeCompare(y);
  }
  return 0;
};
const readJson = (file) => {
  if (!fs.statSync(file).isFile()) throw 0;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
};
let latest = '';
try {
  const names = fs.readdirSync(cacheDir)
    .filter((name) => /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(name))
    .filter((name) => {
      try { return readJson(path.join(cacheDir, name, 'package.json')).version === name; } catch { return false; }
    })
    .sort(compare);
  latest = names.length ? names[names.length - 1] : '';
} catch {}
if (!latest && allowEmpty === '1') process.exit(0);
let loaded = '';
try { loaded = readJson(path.join(loadedRoot, 'package.json')).version || ''; } catch {}
if (latest && (!loaded || compare(latest, loaded) > 0)) process.stdout.write(path.join(cacheDir, latest));
else if (loaded) process.stdout.write(loadedRoot);
else process.exitCode = 1;
NODE
  }

  rootless_cache_choice() {
    local cache_config_dir="$1"
    node - "$cache_config_dir" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const [configDir] = process.argv.slice(2);
const OMC_IDS = ['oh-my-claudecode@omc', 'oh-my-claudecode', 'oh-my-claudecode@oh-my-claudecode'];
const marketplaceOf = (id) => {
  const lower = id.toLowerCase();
  return lower.includes('@') ? lower.slice(lower.indexOf('@') + 1) : 'omc';
};
const parse = (value) => {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/);
  if (!match) return null;
  return { core: match.slice(1, 4).map(Number), pre: match[4] ? match[4].split('.') : [] };
};
const compare = (a, b) => {
  const pa = parse(a); const pb = parse(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) if (pa.core[i] !== pb.core[i]) return pa.core[i] - pb.core[i];
  if (!pa.pre.length || !pb.pre.length) return pb.pre.length - pa.pre.length;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i += 1) {
    const x = pa.pre[i]; const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xn = /^\d+$/.test(x); const yn = /^\d+$/.test(y);
    if (xn && yn) return Number(x) - Number(y);
    if (xn !== yn) return xn ? -1 : 1;
    return x.localeCompare(y);
  }
  return 0;
};
const readJson = (file) => {
  if (!fs.statSync(file).isFile()) throw 0;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
};
let markets = ['omc'];
try {
  const json = readJson(path.join(configDir, 'plugins', 'installed_plugins.json'));
  const plugins = json ? json.plugins ?? json : 0;
  const names = Object.keys(plugins && typeof plugins === 'object' && !Array.isArray(plugins) ? plugins : {})
    .filter((key) => OMC_IDS.includes(key.toLowerCase()))
    .map(marketplaceOf);
  if (names.length) markets = names.filter((name, i) => names.lastIndexOf(name) === i);
} catch {}
const highest = (cacheDir) => {
  try {
    const names = fs.readdirSync(cacheDir)
      .filter((name) => /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(name))
      .filter((name) => {
        try { return readJson(path.join(cacheDir, name, 'package.json')).version === name; } catch { return false; }
      })
      .sort(compare);
    return names.length ? path.join(cacheDir, names[names.length - 1]) : '';
  } catch { return ''; }
};
let choice = '';
for (const market of markets) {
  const latest = highest(path.join(configDir, 'plugins', 'cache', market, 'oh-my-claudecode'));
  if (latest) choice = latest;
}
if (choice) process.stdout.write(choice);
NODE
  }

  local config_dir installed_plugins cache_base active_path latest newest
  config_dir="$(resolve_claude_config_dir)"
  # The doctor's CLAUDE.md fix names the plugin root its diagnostics read. A root outside
  # the managed omc cache is the install the runtime reads (its own package, not a registry
  # cache entry), so bind the repair to it instead of re-execing a registered cache version.
  local doctor_root="${OMC_SETUP_DOCTOR_ROOT:-}" doctor_managed=0
  if [ -n "$doctor_root" ]; then
    # Match the doctor's lexicallyManaged classification on the original path
    # text (never through a link): a root inside this profile's omc cache, or
    # any text ending at a semver under plugins/cache/omc/oh-my-claudecode, is
    # managed even after a profile move. Canonicalize only for execution.
    doctor_managed=$(node - "$config_dir" "$doctor_root" <<'NODE'
const path = require('node:path');
const [configDir, root] = process.argv.slice(2);
const text = root.replace(/[\\/]+$/, '');
const inside = path.relative(path.resolve(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode'), path.resolve(text));
const managed = inside === '' || (inside && !inside.startsWith('..') && !path.isAbsolute(inside)) || /\/plugins\/cache\/omc\/oh-my-claudecode\/\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(text.replace(/\\/g, '/'));
process.stdout.write(managed ? '1' : '0');
NODE
)
    if [ "$doctor_managed" = "0" ]; then
      if ! is_valid_plugin_root "$doctor_root"; then
        echo "ERROR: Doctor plugin root is not a complete OMC plugin install: ${doctor_root}; refusing setup." >&2
        return 1
      fi
      printf '%s\n' "$(normalize_plugin_root "$doctor_root")"
      return 0
    fi
    # Resolve a managed root with the doctor's version policy: the highest
    # complete cache version in the current profile (package.json names its
    # directory) wins only when it is newer than the loaded root's package
    # version; otherwise the loaded root is retained. Manifestless or mismatched
    # cache directories are not candidates.
    local managed_choice
    if ! managed_choice=$(runtime_cache_choice "${config_dir}/plugins/cache/omc/oh-my-claudecode" "$doctor_root" 0); then
      echo "ERROR: Doctor plugin root has no complete OMC version: ${doctor_root}; refusing setup." >&2
      return 1
    fi
    if ! is_valid_plugin_root "$managed_choice"; then
      echo "ERROR: Managed doctor root lacks the required coordinator surface: ${managed_choice}; refusing setup." >&2
      return 1
    fi
    printf '%s\n' "$(normalize_plugin_root "$managed_choice")"
    return 0
  fi
  # A doctor repair with no usable plugin-root variable is compared by the
  # diagnostics against the current profile's cache highest version, even when
  # a registry installPath exists, so resolve and validate that candidate first.
  if [ -n "${OMC_SETUP_DOCTOR_REPAIR:-}" ]; then
    local profile_choice
    if ! profile_choice=$(rootless_cache_choice "$config_dir"); then
      echo "ERROR: Rootless doctor repair cache selection failed; refusing setup." >&2
      return 1
    fi
    if [ -n "$profile_choice" ]; then
      if ! is_valid_plugin_root "$profile_choice"; then
        echo "ERROR: Rootless doctor repair version lacks the required coordinator surface: ${profile_choice}; refusing setup." >&2
        return 1
      fi
      printf '%s\n' "$(normalize_plugin_root "$profile_choice")"
      return 0
    fi
  fi
  installed_plugins="${config_dir}/plugins/installed_plugins.json"
  cache_base="$(dirname "$SCRIPT_PLUGIN_ROOT")"

  latest=$(list_cache_versions "$cache_base" | while IFS= read -r version; do
    is_valid_plugin_root "${cache_base}/${version}" && printf '%s\n' "$version"
  done | select_latest_semver)

  if [ -f "$installed_plugins" ] && command -v node >/dev/null 2>&1; then
    active_path=$(node -e 'const fs = require("fs"); try { const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8").replace(/^\uFEFF/, "")); const plugins = data.plugins ?? data; for (const [key, value] of Object.entries(plugins)) { if (key.startsWith("oh-my-claudecode") && Array.isArray(value) && value[0]?.installPath) { process.stdout.write(String(value[0].installPath)); break; } } } catch {}' "$installed_plugins" 2>/dev/null || true)
    if [ -n "$active_path" ] && is_valid_plugin_root "$active_path"; then
      newest=$(printf '%s\n%s\n' "$(basename "$active_path")" "$latest" | select_latest_semver)
      if [ -n "$latest" ] && [ "$newest" = "$latest" ]; then
        printf '%s\n' "${cache_base}/${latest}"
      else
        printf '%s\n' "$active_path"
      fi
      return 0
    fi
  fi

  if [ -n "$latest" ]; then
    printf '%s\n' "${cache_base}/${latest}"
  elif is_valid_plugin_root "$SCRIPT_PLUGIN_ROOT"; then
    printf '%s\n' "$SCRIPT_PLUGIN_ROOT"
  else
    return 1
  fi
}

# Rules of the OMC block in .git/info/exclude. Git takes the last matching rule, so each re-include
# comes after `.omc/*`. Only .omc/skills/ and .omc/wiki-shared/ are re-included; .omc/wiki/ stays ignored.
OMC_EXCLUDE_BEGIN='# BEGIN OMC local artifacts'
OMC_EXCLUDE_END='# END OMC local artifacts'
OMC_EXCLUDE_RULES=(
  '!/.omc/'
  '.omc/*'
  '!.omc/skills/'
  '!.omc/skills/**'
  '.omx/'
  '!.omc/wiki-shared/'
  '!.omc/wiki-shared/**'
)

ensure_local_omc_git_exclude() {
  local exclude_path line rule tmp_path
  local in_block=0 inserted=0 present=$'\n'
  local missing=()
  if ! exclude_path=$(git rev-parse --git-path info/exclude 2>/dev/null); then
    echo "Skipped OMC git exclude setup (not a git repository)"
    return 0
  fi
  mkdir -p "$(dirname "$exclude_path")"
  if [ ! -f "$exclude_path" ] || ! grep -Fxq "$OMC_EXCLUDE_BEGIN" "$exclude_path"; then
    [ ! -s "$exclude_path" ] || printf '\n' >> "$exclude_path"
    printf '%s\n' "$OMC_EXCLUDE_BEGIN" "${OMC_EXCLUDE_RULES[@]}" "$OMC_EXCLUDE_END" >> "$exclude_path"
    echo "Configured git exclude for local OMC/OMX artifacts (preserving .omc/skills/ and .omc/wiki-shared/)"
    return 0
  fi

  # Collect the rules already inside the block, up to its end marker.
  while IFS= read -r line || [ -n "$line" ]; do
    if [ "$in_block" -eq 0 ]; then
      if [ "$line" = "$OMC_EXCLUDE_BEGIN" ]; then in_block=1; fi
      continue
    fi
    if [ "$line" = "$OMC_EXCLUDE_END" ]; then break; fi
    present+="$line"$'\n'
  done < "$exclude_path"
  for rule in "${OMC_EXCLUDE_RULES[@]}"; do
    case "$present" in
      *$'\n'"$rule"$'\n'*) ;;
      *) missing+=("$rule") ;;
    esac
  done
  if [ "${#missing[@]}" -eq 0 ]; then
    echo "OMC git exclude already configured"
    return 0
  fi

  # Write a copy with the missing rules before the end marker, then replace the file in one rename.
  # A block without an end marker gets the rules and the marker at its end.
  tmp_path="${exclude_path}.omc-tmp.$$"
  in_block=0
  {
    while IFS= read -r line || [ -n "$line" ]; do
      if [ "$in_block" -eq 1 ] && [ "$inserted" -eq 0 ] && [ "$line" = "$OMC_EXCLUDE_END" ]; then
        printf '%s\n' "${missing[@]}"
        inserted=1
      fi
      if [ "$in_block" -eq 0 ] && [ "$line" = "$OMC_EXCLUDE_BEGIN" ]; then in_block=1; fi
      printf '%s\n' "$line"
    done < "$exclude_path"
    if [ "$in_block" -eq 1 ] && [ "$inserted" -eq 0 ]; then
      printf '%s\n' "${missing[@]}" "$OMC_EXCLUDE_END"
    fi
  } > "$tmp_path"
  mv -f "$tmp_path" "$exclude_path"
  echo "Updated OMC git exclude for local OMC/OMX artifacts"
}

install_reference_skill() {
  local source="$1"
  local marker_path digest_cmd target_sha256 source_sha256 recorded_sha256 skill_sha256
  [ -s "$source" ] || { echo "Skipped wiki skill install (canonical skill source unavailable)"; return 0; }
  mkdir -p "$(dirname "$SKILL_TARGET_PATH")"
  marker_path="$(dirname "$SKILL_TARGET_PATH")/.omc-managed"
  if command -v sha256sum >/dev/null 2>&1; then digest_cmd="sha256sum"; else digest_cmd="shasum -a 256"; fi
  # Without OMC's marker the existing skill is the user's own: replace it only when it already matches the bundled copy.
  if [ -e "$SKILL_TARGET_PATH" ] && [ ! -e "$marker_path" ] && ! cmp -s "$source" "$SKILL_TARGET_PATH"; then
    echo "Warning: $(dirname "$SKILL_TARGET_PATH") has no OMC marker and differs from the bundled wiki skill, so it was kept as a user-managed entry. If it is an old OMC copy and not your own, remove or rename it and run setup again to get the current version."
    return 0
  fi
  # With the marker, a copy that differs from the bundled one is OMC's only while its digest equals the one recorded at
  # install time, or the bundled copy's digest (the installer accepts both). A marker without a SKILL.md digest line records
  # nothing, so an edited copy is kept, as the installer keeps it. Digests read CRLF as LF, as the installer does.
  if [ -e "$SKILL_TARGET_PATH" ] && [ -e "$marker_path" ] && ! cmp -s "$source" "$SKILL_TARGET_PATH"; then
    target_sha256=$(sed "s/$(printf '\r')\$//" < "$SKILL_TARGET_PATH" | $digest_cmd | cut -d' ' -f1)
    source_sha256=$(sed "s/$(printf '\r')\$//" < "$source" | $digest_cmd | cut -d' ' -f1)
    recorded_sha256=$(sed "s/$(printf '\r')\$//" < "$marker_path" | sed -n 's/^\([0-9a-f]*\)  SKILL\.md$/\1/p' || true)
    if [ "$target_sha256" != "$source_sha256" ] && [ "$target_sha256" != "$recorded_sha256" ]; then
      echo "Warning: $SKILL_TARGET_PATH has user edits, so it was kept and the bundled wiki skill was not installed over it. Remove or rename it to enable OMC's version."
      return 0
    fi
  fi
  cp "$source" "$SKILL_TARGET_PATH"
  # The marker tells the installer that this copy is OMC's. Its digest line lets later installs tell an unedited copy
  # from one the user changed. The digest is read from stdin with CRLF read as LF, the same form the installer uses.
  skill_sha256=$(sed "s/$(printf '\r')\$//" < "$SKILL_TARGET_PATH" | $digest_cmd | cut -d' ' -f1)
  printf 'omc-managed\n%s  SKILL.md\n' "$skill_sha256" > "$marker_path"
  echo "Installed wiki skill to $SKILL_TARGET_PATH"
}

# The plugin counts as active when enabled in the profile or in the project's .claude settings.
plugin_is_active() {
  local settings_path
  for settings_path in "${CONFIG_DIR}/settings.json" "$(pwd)/.claude/settings.json" "$(pwd)/.claude/settings.local.json"; do
    [ -f "$settings_path" ] || continue
    plugin_enabled_in_settings "$settings_path" && return 0
  done
  return 1
}

plugin_enabled_in_settings() {
  local settings_path="$1"
  node - "$settings_path" <<'NODE'
const fs = require('node:fs');
const [settingsPath] = process.argv.slice(2);
let settings;
try {
  settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
} catch {
  process.exit(1);
}
if (!settings || typeof settings !== 'object' || Array.isArray(settings)) process.exit(1);
const active = [settings.enabledPlugins, settings.plugins].some(candidate => {
  if (Array.isArray(candidate)) {
    return candidate.some(id => typeof id === 'string' && id.toLowerCase().includes('oh-my-claudecode'));
  }
  return candidate && typeof candidate === 'object'
    && Object.entries(candidate).some(([id, value]) => id.toLowerCase().includes('oh-my-claudecode') && value !== false);
});
process.exit(active ? 0 : 1);
NODE
}

# Issue #3743: installed_plugins.json can record Windows-style installPath
# values that never string-match POSIX/MSYS roots, which made the re-exec guard
# exec the same script forever. Canonicalize both sides physically; equal roots
# must continue in this process instead of re-exec.
normalize_plugin_root() {
  local root="$1" canonical
  case "$root" in
    *\\*)
      if command -v cygpath >/dev/null 2>&1; then
        root="$(cygpath -u "$root" 2>/dev/null || printf '%s\n' "$root")"
      fi
      ;;
  esac
  if canonical="$(cd "$root" 2>/dev/null && pwd -P)"; then
    printf '%s\n' "$canonical"
  else
    printf '%s\n' "$root"
  fi
}

if [ "$MODE" != "local" ] && [ "$MODE" != "global" ]; then
  echo "ERROR: Invalid mode '$MODE'. Use 'local' or 'global'." >&2
  exit 1
fi
if [ "$INSTALL_STYLE" != "overwrite" ] && [ "$INSTALL_STYLE" != "preserve" ]; then
  echo "ERROR: Invalid install style '$INSTALL_STYLE'. Use 'overwrite' or 'preserve'." >&2
  exit 1
fi

if ! ACTIVE_PLUGIN_ROOT="$(resolve_active_plugin_root)"; then
  echo "ERROR: Active plugin root lacks the required coordinator artifact and canonical source; refusing setup." >&2
  exit 1
fi
ACTIVE_PLUGIN_ROOT_NORMALIZED="$(normalize_plugin_root "$ACTIVE_PLUGIN_ROOT")"
SCRIPT_PLUGIN_ROOT_NORMALIZED="$(normalize_plugin_root "$SCRIPT_PLUGIN_ROOT")"
if [ "$ACTIVE_PLUGIN_ROOT_NORMALIZED" = "$SCRIPT_PLUGIN_ROOT_NORMALIZED" ]; then
  # Same physical plugin root: continue with the canonical path. The logical
  # SCRIPT_PLUGIN_ROOT preserves a symlinked invocation path (e.g. a
  # repair-plugin-cache.mjs compat symlink), which the coordinator rejects;
  # the normalized form is the same directory without the link (issue #3980).
  ACTIVE_PLUGIN_ROOT="$ACTIVE_PLUGIN_ROOT_NORMALIZED"
else
  if [ -n "${OMC_SETUP_DOCTOR_REPAIR:-}" ] || [ -n "${OMC_SETUP_DOCTOR_ROOT:-}" ]; then
    # Keep this repair-safe driver and invoke the selected root's coordinator
    # instead of delegating to an older cached setup script that may predate
    # the wiki-skill and version safeguards.
    ACTIVE_PLUGIN_ROOT="$ACTIVE_PLUGIN_ROOT_NORMALIZED"
  else
    # Bounded re-exec (issue #3743): a defect that makes the guard compare
    # unequal roots forever must terminate loudly, not hang the user's shell.
    REEXEC_DEPTH=$(( ${OMC_SETUP_REEXEC_DEPTH:-0} + 1 ))
    if [ "$REEXEC_DEPTH" -gt 2 ]; then
      echo "ERROR: setup re-exec loop detected (depth $REEXEC_DEPTH); refusing to continue." >&2
      exit 1
    fi
    exec env OMC_SETUP_REEXEC_DEPTH="$REEXEC_DEPTH" bash "${ACTIVE_PLUGIN_ROOT}/scripts/setup-claude-md.sh" "$MODE" "$INSTALL_STYLE"
  fi
fi
COORDINATOR="${ACTIVE_PLUGIN_ROOT}/bridge/claude-md-coordinator.cjs"
CANONICAL_CLAUDE_MD="${ACTIVE_PLUGIN_ROOT}/docs/CLAUDE.md"
CANONICAL_REFERENCE_SKILL="${ACTIVE_PLUGIN_ROOT}/skills/wiki/SKILL.md"
if [ ! -f "$COORDINATOR" ] || [ ! -f "$CANONICAL_CLAUDE_MD" ] || [ ! -s "$CANONICAL_REFERENCE_SKILL" ]; then
  echo "ERROR: Coordinator artifact or canonical source is unavailable; refusing setup." >&2
  exit 1
fi

CONFIG_DIR="$(resolve_claude_config_dir)"
if [ "$MODE" = "local" ]; then
  CONFIG_ROOT="$(pwd)/.claude"
  SKILL_TARGET_PATH="${CONFIG_ROOT}/skills/wiki/SKILL.md"
  COORDINATOR_MODE="local"
else
  CONFIG_ROOT="$CONFIG_DIR"
  SKILL_TARGET_PATH="${CONFIG_ROOT}/skills/wiki/SKILL.md"
  if [ "$INSTALL_STYLE" = "preserve" ]; then COORDINATOR_MODE="global-preserve"; else COORDINATOR_MODE="global-overwrite"; fi
fi

claude_md_management_is_disabled() {
  node - "${CONFIG_DIR}/.omc-config.json" <<'NODE'
const fs = require('node:fs');
const [configPath] = process.argv.slice(2);
try {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (config && typeof config === 'object' && !Array.isArray(config) && config.claudeMdEnabled === false) {
    process.exit(0);
  }
} catch {}
process.exit(1);
NODE
  }

run_claude_md_coordinator() {
# The coordinator owns the build handshake. Independently hashing the canonical
# source binds its authority to the exact bytes this invocation will request.
set +e
HANDSHAKE=$(node "$COORDINATOR" --handshake)
HANDSHAKE_STATUS=$?
set -e
if [ "$HANDSHAKE_STATUS" -ne 0 ]; then
  echo "ERROR: Coordinator handshake is unavailable; refusing setup." >&2
  exit "$HANDSHAKE_STATUS"
fi
if ! HANDSHAKE=$(node - "$HANDSHAKE" "$CANONICAL_CLAUDE_MD" "$ACTIVE_PLUGIN_ROOT" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const [raw, source, pluginRoot] = process.argv.slice(2);
try {
  const handshake = JSON.parse(raw);
  if (!handshake || typeof handshake !== 'object' || handshake.schemaVersion !== 1 || typeof handshake.engineVersion !== 'string' || !handshake.engineVersion || typeof handshake.sourceSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(handshake.sourceSha256)) {
    throw new Error('invalid coordinator handshake response');
  }
  const sourceSha256 = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
  if (sourceSha256 !== handshake.sourceSha256) throw new Error('canonical source hash does not match coordinator handshake');
  let selectedVersion = '';
  try {
    const manifestPath = path.join(pluginRoot, 'package.json');
    if (fs.statSync(manifestPath).isFile()) {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (manifest && typeof manifest.version === 'string' && manifest.version) selectedVersion = manifest.version;
    }
  } catch {}
  if (selectedVersion && handshake.engineVersion !== selectedVersion) throw new Error(`coordinator engine version ${handshake.engineVersion} does not match selected plugin version ${selectedVersion}`);
  process.stdout.write(JSON.stringify({ engineVersion: handshake.engineVersion, sourceSha256 }));
} catch (error) { process.stderr.write(`ERROR: ${error instanceof Error ? error.message : String(error)}`); process.exit(1); }
NODE
); then
  echo "ERROR: Coordinator handshake validation failed; refusing setup." >&2
  exit 1
fi
mkdir -p "$CONFIG_ROOT"

REQUEST=$(node - "$HANDSHAKE" "$COORDINATOR_MODE" "$CONFIG_ROOT" "$ACTIVE_PLUGIN_ROOT" "$CANONICAL_CLAUDE_MD" <<'NODE'
const [handshakeJson, mode, configRoot, pluginRoot, sourcePath] = process.argv.slice(2);
const handshake = JSON.parse(handshakeJson);
process.stdout.write(JSON.stringify({ schemaVersion: 1, engineVersion: handshake.engineVersion, mode, configRoot, pluginRoot, sourcePath, sourceSha256: handshake.sourceSha256, sourceVersion: handshake.engineVersion }));
NODE
)

set +e
RESPONSE=$(printf '%s' "$REQUEST" | node "$COORDINATOR")
COORDINATOR_STATUS=$?
node - "$RESPONSE" "$COORDINATOR_STATUS" <<'NODE'
const [raw, status] = process.argv.slice(2);
try {
  const response = JSON.parse(raw);
  const exitCode = Number(status);
  if (!response || typeof response !== 'object' || typeof response.ok !== 'boolean' || response.exitCode !== exitCode || response.ok !== (exitCode === 0)) {
    throw new Error('malformed coordinator response, ok/exit disagreement, or exit-code mismatch');
  }
  const print = (label, values) => Array.isArray(values) && values.forEach(value => console.log(`${label}: ${typeof value === 'string' ? value : value.path}`));
  print('Coordinator backup', response.backups);
  print('Coordinator mutated path', response.mutatedPaths);
  print('Coordinator note', response.warnings);
  if (!response.ok) {
    console.error(`Coordinator failure: ${response.error || 'unspecified failure'}`);
    if (response.failedPath) console.error(`Coordinator failure path: ${response.failedPath}`);
    if (Array.isArray(response.rollback)) response.rollback.forEach(item => console.error(`Coordinator rollback path: ${item.path} (${item.ok ? 'restored' : `failed: ${item.error || 'unspecified failure'}`})`));
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
NODE
  VALIDATOR_STATUS=$?
  set -e
  if [ "$VALIDATOR_STATUS" -ne 0 ]; then
    exit "$VALIDATOR_STATUS"
fi
}

if [ "$MODE" != "local" ] && claude_md_management_is_disabled; then
  # The tracked bridge can predate the source coordinator's opt-out guard.
  # Enforce the global opt-out at this shipped entrypoint before invoking it.
  echo "Coordinator note: Skipped CLAUDE.md (claudeMdEnabled is false in .omc-config.json)"
else
  run_claude_md_coordinator
fi
if [ -z "${OMC_SETUP_DOCTOR_ROOT:-}" ] && [ -z "${OMC_SETUP_DOCTOR_REPAIR:-}" ]; then
  if plugin_is_active; then
    echo "Skipped wiki skill install (OMC plugin is active)"
  else
    install_reference_skill "$CANONICAL_REFERENCE_SKILL"
  fi
fi
ensure_local_omc_git_exclude

if [ "$MODE" = "global" ]; then
  for legacy_hook in keyword-detector.sh stop-continuation.sh persistent-mode.sh session-start.sh; do
    legacy_hook_path="$CONFIG_DIR/hooks/$legacy_hook"
    if [ -f "$legacy_hook_path" ]; then
      echo "NOTE: Preserved unverified legacy hook at $legacy_hook_path; only coordinator-verified configuration is mutated."
    fi
  done
  SETTINGS_FILE="$CONFIG_DIR/settings.json"
  if [ -f "$SETTINGS_FILE" ] && node -e 'const fs = require("fs"); const pattern = /(^|[^A-Za-z0-9_-])(keyword-detector|stop-continuation|persistent-mode|session-start)(\.(sh|mjs|cjs|js))?([^A-Za-z0-9_-]|$)/; const hasLegacy = (node) => Array.isArray(node) ? node.some(hasLegacy) : (node !== null && typeof node === "object") && Object.entries(node).some(([key, value]) => (key === "command" && typeof value === "string" && pattern.test(value)) || hasLegacy(value)); try { process.exit(hasLegacy(JSON.parse(fs.readFileSync(process.argv[1], "utf8").replace(/^\uFEFF/, ""))) ? 0 : 1); } catch { process.exit(1); }' "$SETTINGS_FILE" >/dev/null 2>&1; then
    echo "NOTE: Found legacy OMC hook entries in settings.json. Remove only the legacy OMC hook entries from $SETTINGS_FILE; third-party hook entries can remain."
  fi
fi

if plugin_is_active; then
  echo "Plugin verified"
else
  echo "Plugin NOT found - run: claude /install-plugin oh-my-claudecode"
fi
