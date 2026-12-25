---
name: omc-doctor
description: Diagnose and fix oh-my-claudecode installation issues
level: 3
---

# Doctor Skill

Note: All `~/.claude/...` paths in this guide respect `CLAUDE_CONFIG_DIR` when that environment variable is set. Surrounding spaces are ignored and an empty value means `~/.claude`. A value that is `~`, or starts with `~/` or `~\`, means the home directory (OMC's runtime reads it that way; the shell does not expand a `~` stored in a variable), and a `~` anywhere else is literal. The checks that read the plugin installation are commands of one script that ships with the plugin, `scripts/omc-doctor.mjs`, which expands the variable with one expression, and each shell block that does not run it starts with the same expansion line; expand a path you read or write yourself the same way. Run every shell block whole, in one Bash call: the tool keeps no variable from one call to the next, so a line that uses `$C` or `$S` alone, without the first line of its block that sets it, sees an empty value. How a `..` in the value is folded and how the locator line of a block finds the script: guide section `paths-and-locator`.

## Task: Run Installation Diagnostics

You are the OMC Doctor - diagnose and fix installation issues.

### Guide: the details on request

This text leaves out the details of the rarer cases. They are in `scripts/omc-doctor-guide.md`, beside the script, one section per name: `channel-unknown`, `channel-plugin-dir`, `latest-grammar`, `versions-order`, `paths-and-locator` and `cache-guard` (read one when a rule below sends you there and you need the reason or the exact rule; the cache guard is read before every cache repair command, see "Fix: Outdated Plugin"). The steps and fixes below that say to print a section by name are sections too: `step-7`, `step-8`, `step-9`, `fix-legacy-hooks`, `fix-legacy-script-files`, `fix-stale-cache`, `fix-missing-claude-md` and `fix-legacy-curl-content`. Print a section by running this block with the name in place of `SECTION`; it ends with exit code 1 and a message when the file is missing, and with exit code 2 for a name that is no section:

```bash
# Print one section of the guide (cross-platform)
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/omc-doctor" "${OMC_PLUGIN_ROOT:-}/skills/omc-doctor"; do [ -f "$H/locate.sh" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] || exit 1; H="$N/oh-my-claude-sisyphus/skills/omc-doctor"; }; . "$H/locate.sh" "${CLAUDE_PLUGIN_ROOT}" || exit 1
node "$S" guide SECTION
```

### Step 1: Check Plugin Version

```bash
# Get the plugin ID, install channel (marketplace, plugin-dir or npm), installed version, the channel's latest version and its updater (cross-platform)
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/omc-doctor" "${OMC_PLUGIN_ROOT:-}/skills/omc-doctor"; do [ -f "$H/locate.sh" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] || exit 1; H="$N/oh-my-claude-sisyphus/skills/omc-doctor"; }; . "$H/locate.sh" "${CLAUDE_PLUGIN_ROOT}" || exit 1
node "$S" step1
# npm latest: for a Channel: npm install only; a marketplace channel's latest is its own Latest: line above, never this one
node "$S" npm-latest
```

**Diagnosis**:
- If a block of this step printed `omc-doctor: plugin files not found`, no root variable and no global npm package names a directory that holds `scripts/omc-doctor.mjs`: the plugin install is incomplete, or the install is too old to ship the script. That is the diagnosis: CRITICAL - plugin files missing (reinstall or update the plugin with the line the message names, then run the doctor again). Name no channel, version or updater, and do not run the other script commands (Steps 4 and 6 and the cache fixes print the same line)
- Read the `Channel:` line of each plugin before any rule below: it decides what that plugin's other lines mean, and a rule that reads `Installed:`, `Latest:` or `Updater:` applies only to the channels it names. `Channel: unknown` prints none of the three lines (none of them is missing). `Channel: plugin-dir` is a loaded checkout: it has no install record and no update channel, its `Installed:` is whatever version the checkout's own files hold, and `Latest: (unavailable)` and `Updater: none` are fixed answers, not failed checks. `Channel: npm` and `Channel: marketplace` are installs: `Installed: (none)` means nothing is installed (only `Channel: npm` prints it), and `Installed: (unknown)` means an install is there whose version cannot be established
- If no version installed (`Installed: (none)` under `Channel: npm`, never under `Channel: marketplace`, where a registry entry is an install whose version may be unknown (next rule), and never under `Channel: plugin-dir`): CRITICAL - plugin not installed
- If `Installed: (unknown)` under `Channel: marketplace` or `Channel: npm`: WARN - an install is there (a registry entry, or the root the session runs) but its version cannot be established, which is not a missing install and never CRITICAL. A `Registry mismatch:` line names the two versions an entry gives (its `version` and the one its `installPath` names: neither is the code, and no manifest of the running root settles it); a `Note:` line says why when nothing names a version (an entry with only an `installPath` that names none, a manifest of the running root without a usable version, a plugin cache that cannot be read, a `.omc-version.json` without a readable version). Recommend the `Updater:` line, compare nothing with `Latest:` and report no outdated WARN
- If `Channel: unknown`: CRITICAL - the install channel cannot be established, so the install cannot be diagnosed. Say so, name no updater and do not compare versions (what makes a channel unknown: guide section `channel-unknown`)
- If `Channel: plugin-dir`: the session loads the checkout named by `OMC_PLUGIN_ROOT` (or `CLAUDE_PLUGIN_ROOT`). `Installed:` is the version in that checkout's `package.json` or `.claude-plugin/plugin.json` (`(none)` means it has neither, or that the version it holds is not a semantic version of that grammar, or that reading it failed), there is no channel latest, so no outdated WARN, and the `npm latest:` line is ignored. `Installed: (none)` here is an unknown version of a checkout the session is running, not a missing install: it is never `CRITICAL - plugin not installed`, the Plugin Version check is OK with the detail `plugin-dir checkout, version unknown`, and the report names the checkout (`Plugin root:`) and does not call the plugin absent (how a checkout becomes the install, and which roots are ignored: guide section `channel-plugin-dir`)
- LATEST comes from the install channel the registry records, never from a fixed source: for `Channel: marketplace` it is the `Latest:` line the command prints (the version in that marketplace clone, accepted only when it is a semantic version in the grammar of the runtime's `parseSemver` in `scripts/session-start.mjs`: optional leading `v`, three numeric parts without leading zeros, optional prerelease and build metadata; Step 1 drops the `v`, and anything else, such as `999x.0.0`, `1.2`, `1.2.3.4` or `01.2.3`, is `Latest: (unavailable)`, which no update is recommended from), and `npm view` (the `npm latest:` line, printed by a command of its own that gives npm 20 seconds) is consulted only for `Channel: npm`, so ignore that line for a marketplace install. A marketplace install is never compared with an npm-only release, because the marketplace update cannot install one. If Step 1 lists several plugin IDs, judge each against its own `Latest:` line (the version grammar and what counts as a version: guide section `latest-grammar`)
- Order versions as semantic versions, never as text: numeric parts compare as numbers of any size (`5.10.0` is newer than `5.9.0`, and `5.1000000000000000000000.0` is newer than `5.999999999999999999999.0`: the commands compare digit strings, leading zeros dropped, the longer one is the larger number and equal lengths compare as text, because a number past 2^53 is not exact) and a prerelease is older than the stable release it precedes (`5.9.0-beta` is older than `5.9.0`, `5.9.0-beta.2` is older than `5.9.0-beta.10`). `Installed:` is the highest version in that order, among the registry entries of a plugin ID (among the cache versions of its marketplace when no entry of it names a version) or, for the npm channel, the version `.omc-version.json` records (among the cache versions only when that file is missing), and the `Latest cached plugin version` of Step 4 is chosen the same way. When that root holds a `package.json` or `.claude-plugin/plugin.json` with a semantic version, `Installed:` is that version (the code the session loads) and a different recorded version is printed on a `Registry mismatch:` line: WARN - registry and loaded code disagree (a partial update or a damaged registry), update or reinstall through the `Updater:` line; a manifest without a usable version leaves the registry's version and prints a `Note:` line (INFO); no manifest changes nothing, except that an entry whose `version` and `installPath` version (its last component if that is a version name, else the manifest under it) differ, build metadata and a leading `v` aside, gives `Installed: (unknown)` and a `Registry mismatch:` line, no `Note:`. (the cache read by Steps 4 and 6, scopes, a `v` prefix and ties: guide section `versions-order`)
- If INSTALLED is older than LATEST on the channel's own latest (same order): WARN - outdated plugin (it is updated through the `Updater:` line Step 1 printed for that plugin ID, see "Fix: Outdated Plugin"; the cache commands only clean up and never update it). If INSTALLED equals the channel's latest, there is no WARN, and there is none when it is newer than that latest either. If `Latest: (unavailable)` on a marketplace channel or `npm latest: (unavailable)` on the npm channel: report that the latest version could not be checked, not a WARN
- If multiple versions exist: WARN - stale cache

### Step 2: Check for Legacy Hooks in settings files

Read the profile-level `${CLAUDE_CONFIG_DIR:-~/.claude}/settings.json` and the primary working directory's `.claude/settings.json`, then resolve every project-local settings file Claude Code may read before checking hooks. In a normal checkout, inspect the repository-root `.claude/settings.local.json`. In a linked Git worktree, inspect the main checkout root's `.claude/settings.local.json`, not just the linked worktree's file; identify the main checkout with `git worktree list --porcelain`. On Windows, and whenever Claude Code keeps the local file beside the shared `.claude/settings.json`, inspect `.claude/settings.local.json` beside that shared settings file, including in a worktree. Also inspect any starting-directory `.claude/settings.local.json` left by Claude Code versions before 2.1.211; Claude Code can still read it alongside the root file. Deduplicate identical paths. If the main checkout root or any applicable local settings file cannot be resolved or read, treat settings and script references as inconclusive and do not remove hooks or scripts. Check whether any applicable file has a `"hooks"` key with entries like:
- `bash ${CLAUDE_CONFIG_DIR:-$HOME/.claude}/hooks/keyword-detector.sh`
- `bash ${CLAUDE_CONFIG_DIR:-$HOME/.claude}/hooks/persistent-mode.sh`
- `bash ${CLAUDE_CONFIG_DIR:-$HOME/.claude}/hooks/session-start.sh`
- `bash ${CLAUDE_CONFIG_DIR:-$HOME/.claude}/hooks/stop-continuation.sh`
- `bash ${CLAUDE_CONFIG_DIR:-$HOME/.claude}/hooks/silent-auto-update.sh`

Also recognize standalone Node hook registrations under the active config directory's `hooks/` folder: `.mjs` files named `keyword-detector`, `persistent-mode`, `session-start`, `session-end`, `pre-tool-use`, `post-tool-use`, `post-tool-use-failure`, `code-simplifier`, `skill-state-expansion`, or `stop-continuation`. For the historical `keyword-detector`, `persistent-mode`, `session-start`, and `stop-continuation` basenames, `.cjs` and `.js` variants are legacy too. For example, `node "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/hooks/keyword-detector.mjs"` is a legacy registration. On Windows, recognize paths such as `node "%USERPROFILE%\.claude\hooks\keyword-detector.mjs"` and `%CLAUDE_CONFIG_DIR%\hooks\<filename>` (or their expanded absolute equivalents) with backslash separators as the same active config directory. Match only exact listed filenames invoked with `node` from that directory; do not match plugin-root commands or similarly named scripts in other directories.

A command is an auto-fix candidate only when it is a plain direct invocation of exactly one listed file: `bash <exact .sh path>`, `node <exact Node path>`, or the exact executable script path alone when the target has execute permission (for example, `$HOME/.claude/hooks/keyword-detector.sh`). No form may include extra arguments, shell operators, or other commands. If a command merely mentions the path, adds custom behavior (for example, `bash legacy.sh && run-my-check`), or cannot be parsed unambiguously, report it for manual cleanup and leave the hook object unchanged.

Before diagnosing a standalone registration as a duplicate, resolve plugin enablement with the runtime's precedence: managed and command-line settings first (read-only), then every applicable project-local settings file resolved above, then the primary working directory's `./.claude/settings.json`, then `${CLAUDE_CONFIG_DIR:-~/.claude}/settings.json`. Include the main-checkout, Windows side-by-side, and legacy starting-directory local paths when they apply. For duplicate keys between the root local file and a pre-2.1.211 starting-directory file, the root local value wins; never ignore a `false` from the effective local file or fall through to a project/profile `true`. The first scope that explicitly mentions any supported OMC ID decides; unmentioned scopes are transparent. The supported marketplace IDs are `oh-my-claudecode`, `oh-my-claudecode@omc`, and `oh-my-claudecode@oh-my-claudecode`. When the current session loads OMC from an inline source such as `--plugin-dir`, `--plugin-url`, or `CLAUDE_CODE_PLUGIN_DIRS`, also consider `oh-my-claudecode@inline` only after the active root's `.claude-plugin/plugin.json` has `"name": "oh-my-claudecode"` and the session source confirms that root is loaded. Treat that inline plugin as active for the session unless its manifest sets `"defaultEnabled": false` or an applicable settings source disables it; an explicit applicable `true` overrides the manifest default. `CLAUDE_PLUGIN_ROOT` is only a locator, not proof that a plugin is enabled; an explicit effective `false` always blocks automatic removal. Within each scope, `enabledPlugins` is canonical, and legacy `plugins` is consulted only if `enabledPlugins` does not mention any supported OMC ID. Thus a canonical `false` overrides a stale legacy `true`, and a higher-precedence `false` overrides any lower-precedence `true`. If applicable local sources conflict and the effective value cannot be determined, supported IDs in the winning field conflict, a relevant file is unreadable or malformed, or no effective enabled result can be established, treat plugin activity as inconclusive and do not auto-remove. Inspect every hook source for the active root read-only: the optional `.claude-plugin/plugin.json` `hooks` field accepts a path, an inline hooks object, or an array mixing paths and inline objects; resolve declared file paths relative to the plugin root and include `hooks/hooks.json` when present. A malformed, unreadable, or unresolved declared source makes event ownership inconclusive. A cached plugin version is insufficient. Also resolve the standalone script file and compare its bytes or SHA-256 with the shipped OMC payload for that exact filename; for historical `.sh` files, use the versioned fingerprints below. A matching name or path alone does not prove ownership. If the plugin is inactive, does not provide that event, no payload or fingerprint exists, the target cannot be read, or the content differs, treat the entry as potentially user-owned and do not recommend removal.

For known standalone payloads, verify the expected plugin event as well as the payload identity. The known OMC filename-to-event mapping is:

| Standalone payload basename | Canonical plugin event |
|---|---|
| `keyword-detector` | `UserPromptSubmit` |
| `session-start` | `SessionStart` |
| `session-end` | `SessionEnd` |
| `pre-tool-use` | `PreToolUse` |
| `post-tool-use` | `PostToolUse` |
| `post-tool-use-failure` | `PostToolUseFailure` |
| `skill-state-expansion` | `UserPromptExpansion` |
| `persistent-mode`, `stop-continuation`, `code-simplifier` | `Stop` |

For a historical payload, verify its event mapping from that version's trusted manifest or installer source; if unavailable, leave it for manual review. The active plugin must provide the canonical or specifically verified equivalent handler under the registration's event, and that handler must replace the payload's behavior. Merely finding any plugin handler for that event is insufficient. For example, a `session-start` script registered under `Stop` is not a duplicate even if the active plugin defines unrelated `Stop` handlers. If event or behavior equivalence is uncertain, preserve the hook and script.

The tracked historical OMC Bash-hook payload fingerprints (SHA-256) are:
- `keyword-detector.sh`: `abe4dd5e4b16231060166264d271a51e781f08a31c6aa402b26976f9c40d424e` (`96266316`), `748463911b2a8b7fffed51137c9731c962b656d490a1e4b27ef7ab10dbbbaff5` (`3a02feb1`), `1eaced21774916c31bec5b149a87009d014ffd8027ecf8e9d6ae6a36bdd79a40` (`bef486f1`)
- `persistent-mode.sh`: `c131c6846573f0f69b6e39aed1e6db8f05279131a8976f604c1511a46f564ce5` (`96266316`), `219e50bf42b7a7a0e52fb142844dce21faca7c327d9acf346fa70f074ac982ac` (`3a02feb1`), `02f4d0d63a9ce092fe5be02ce6e79f275710b773d4b8d75ff33f272540451eff` (`bef486f1`)
- `session-start.sh`: `d87571c326c43cc43b6948aca661a9616faa6943cfe1d1131f482bd30f638134` (`96266316`), `a9607c64a14d9f8e9fa990b9f38879ef095d85652f548b1232e28d14641214eb` (`3a02feb1`), `cf7aa2b008829784c8942766c3f00d348ef33a1aab66dd3f96536e95560fd56b` (`bef486f1`)
- `stop-continuation.sh`: `f74deb67479c7861b0966bc959ffd3917152b8872ac83d9243a03c7cb707b51f` (`96266316`)

No tracked OMC payload fingerprint is available for `silent-auto-update.sh` or historical `.js`/`.cjs` variants. Treat those files as ownership-inconclusive; do not automatically remove their hook registrations or files.

For Node hooks, compare against the active plugin payload, any validated retained package under `${CLAUDE_CONFIG_DIR:-~/.claude}/plugins/cache/omc/oh-my-claudecode/<version>/` (`omc` is the marketplace of the legacy and the bare plugin ID; for another supported ID it is the part after the `@`, as Step 1 derives it), and the adjacent `node-hook-fingerprints.json` index. The index records SHA-256 fingerprints with exact stable release-tag provenance for every shipped Node module under `templates/hooks/**/*.mjs`, including hook helpers; search by payload path and inspect only that block rather than loading the entire index. If it is missing, malformed, or has no matching fingerprint, leave the entry for manual review. Preserve these additional trusted historical `keyword-detector.mjs` fingerprints from commits not necessarily represented by a release tag: `22d612620f54f360797e42fe608bf7f98155b92a3b0bba187fd89e216395d65a` (`fb125b37`), `180fc09840baa8ada1661bcc5a13821c9ca802f43ac52cb4e517ca2cba75838a` (`387956a4`), and `71a01806c1b0e29d8e553797de3900b7172654091980ae644d74e5e9291b8af2` (`0b46a595`).

**Diagnosis**:
- If a direct command is verified as OMC-owned and the active plugin provides the payload's canonical or specifically verified equivalent handler under the registration's event: CRITICAL - duplicate legacy hook
- If a composite or ambiguous command mentions a legacy path: WARN - manual cleanup required; never remove it automatically
- If the plugin is inactive, does not provide the event, or ownership cannot be verified: WARN - standalone hook may be active or user-owned; do not recommend removal

### Step 3: Check for Legacy Bash Hook Scripts

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/omc-doctor" "${OMC_PLUGIN_ROOT:-}/skills/omc-doctor"; do [ -f "$H/config-dir.sh" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] || exit 1; H="$N/oh-my-claude-sisyphus/skills/omc-doctor"; }; . "$H/config-dir.sh" || exit 1
ls -la "$C"/hooks/*.sh 2>/dev/null
```

**Diagnosis**:
- If a listed script exists, call it a duplicate only when the active plugin provides the payload's canonical or specifically verified equivalent handler under the registration's event and the file matches a shipped payload or historical fingerprint; otherwise mark ownership as unknown or treat it as an active standalone hook.

### Step 4: Check CLAUDE.md

First check whether CLAUDE.md management is disabled. Read `${CLAUDE_CONFIG_DIR:-~/.claude}/.omc-config.json`; only an explicit `"claudeMdEnabled": false` disables it (missing file, missing key, or any other value means enabled; a file that cannot be used is unknown, see below).

```bash
# Check if the user opted out of global CLAUDE.md management (cross-platform; expands ~ in CLAUDE_CONFIG_DIR like getClaudeConfigDir)
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/omc-doctor" "${OMC_PLUGIN_ROOT:-}/skills/omc-doctor"; do [ -f "$H/locate.sh" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] || exit 1; H="$N/oh-my-claude-sisyphus/skills/omc-doctor"; }; . "$H/locate.sh" "${CLAUDE_PLUGIN_ROOT}" || exit 1
node "$S" claude-md-optout
```

Continue with the CLAUDE.md checks below only when the probe printed exactly `CLAUDE.md management enabled`.

- If it prints `CLAUDE.md management disabled by claudeMdEnabled: false`, report that line as INFO, skip the rest of this step and the "Fix: Missing/Outdated CLAUDE.md" fix, and never create or overwrite `CLAUDE.md` or `CLAUDE-omc.md`.
- If it prints neither line, or the command fails (for example `node` is not on `PATH`, which Step 5 diagnoses, or the plugin files are missing, which the message `omc-doctor: plugin files not found` reports), report WARN - could not check the `claudeMdEnabled` opt-out, skip the rest of this step and the "Fix: Missing/Outdated CLAUDE.md" fix, and never create or overwrite `CLAUDE.md` or `CLAUDE-omc.md`. A third line, `CLAUDE.md management unknown: could not read .omc-config.json (<reason>)`, is such a case: the file is there and cannot be used (<reason> is an error code for a link to nothing or no permission, `not a regular file`, `has a byte order mark` (the runtime cannot read such a file either; it is to be saved without one) or `not valid JSON` for an empty file too), so the opt-out may be in it.

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/omc-doctor" "${OMC_PLUGIN_ROOT:-}/skills/omc-doctor"; do [ -f "$H/config-dir.sh" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] || exit 1; H="$N/oh-my-claude-sisyphus/skills/omc-doctor"; }; . "$H/config-dir.sh" || exit 1
# Check if CLAUDE.md exists
ls -la "$C"/CLAUDE.md 2>/dev/null

# Check for OMC markers (<!-- OMC:START --> is the canonical marker); only a regular file is read, as grep on a FIFO never returns
if [ -f "$C/CLAUDE.md" ]; then grep -q "<!-- OMC:START -->" "$C/CLAUDE.md" 2>/dev/null; case $? in 0) echo "Has OMC config";; 1) echo "Missing OMC config in CLAUDE.md";; *) echo "Could not read CLAUDE.md";; esac
elif [ -e "$C/CLAUDE.md" ] || [ -L "$C/CLAUDE.md" ]; then echo "Could not read CLAUDE.md"; else echo "Missing OMC config in CLAUDE.md"; fi

# Check companion files for file-split pattern (e.g. CLAUDE-omc.md)
find -L "$C" -maxdepth 1 -type f -iname 'CLAUDE-*.md' -print 2>/dev/null
while IFS= read -r f; do
  grep -q "<!-- OMC:START -->" "$f" 2>/dev/null && echo "Has OMC config in companion: $f"
done < <(find -L "$C" -maxdepth 1 -type f -iname 'CLAUDE-*.md' -print 2>/dev/null)

# Check if CLAUDE.md references a companion file
[ -f "$C/CLAUDE.md" ] && grep -o "CLAUDE-[^ )]*\.md" "$C/CLAUDE.md" 2>/dev/null
```

```bash
# Check CLAUDE.md (or deterministic companion) version marker and compare with latest installed plugin cache version
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/omc-doctor" "${OMC_PLUGIN_ROOT:-}/skills/omc-doctor"; do [ -f "$H/locate.sh" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] || exit 1; H="$N/oh-my-claude-sisyphus/skills/omc-doctor"; }; . "$H/locate.sh" "${CLAUDE_PLUGIN_ROOT}" || exit 1
node "$S" claude-md-version
```

**Diagnosis**:
- If CLAUDE.md missing: CRITICAL - CLAUDE.md not configured
- If `<!-- OMC:START -->` found in CLAUDE.md: OK
- If `<!-- OMC:START -->` found in a companion file (e.g. `CLAUDE-omc.md`): OK - file-split pattern detected
- If no OMC markers in CLAUDE.md or any companion file: WARN - outdated CLAUDE.md; `Could not read CLAUDE.md`: WARN, it is there and unreadable
- If `OMC:VERSION` marker is missing from deterministic CLAUDE source scan (base + the companions it references): WARN - cannot verify CLAUDE.md freshness
- If `CLAUDE.md OMC version` != `Latest cached plugin version`: WARN - version drift detected (run `omc update` or `omc setup`); the verdict line of the command decides: a CLAUDE.md marker the runtime cannot read (written with a leading `v`, without the single spaces, or in another letter case) is `VERSION DRIFT`, a leading `v` on the cached version is ignored, and a half-written cache directory (its `package.json` does not name that version) is no cached version; no drift is claimed when the command printed `VERSION CHECK SKIPPED` (`(none)`, `(unknown)` and `(unreadable)` are no versions). `(unreadable)` as the CLAUDE.md version or a `Note:` about an unreadable plugin cache or an unusable `installed_plugins.json`: WARN - name the file or directory; it is there, not missing

### Step 5: Check Ralph Runtime Prerequisites

Ralph is an agent-driven persistence loop, not a compiled program: its only hard runtime prerequisites are the Node runtime that executes OMC's hook scripts (`persistent-mode.mjs`, `keyword-detector.mjs`) and a writable config directory for `.omc/state/` state files such as `ralph-state.json`.

```bash
node --version || echo "Node for Ralph: MISSING"
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/omc-doctor" "${OMC_PLUGIN_ROOT:-}/skills/omc-doctor"; do [ -f "$H/config-dir.sh" ] && break; H=; done; [ -n "$H" ] || { command -v node >/dev/null 2>&1 && { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && H="$N/oh-my-claude-sisyphus/skills/omc-doctor"; }; }; if [ -n "$H" ] && [ -f "$H/config-dir.sh" ]; then . "$H/config-dir.sh"; else C="${CLAUDE_CONFIG_DIR:-}"; case "$C" in *[![:space:]]*);; *) C="${OMC_CLAUDE_CONFIG_DIR:-}";; esac; C=${C#"${C%%[![:space:]]*}"}; C=${C%"${C##*[![:space:]]}"}; case "$C" in '') C=$HOME/.claude;; '~') C=$HOME;; '~/'*|'~\'*) C=$HOME/${C#??};; esac; case $C in [A-Za-z]:[/\\]*|\\*|//[!/]*);; *) case $C in /*);; *) L=$(pwd -P 2>/dev/null) || { echo "omc-doctor: current directory no longer exists" >&2; exit 1; }; C=$L/$C;; esac; O=; R=$C; while [ -n "$R" ]; do P=${R%%/*}; case $R in */*) R=${R#*/};; *) R=;; esac; case $P in ''|.);; ..) case $O in ''|*/..) case $C in /*);; *) O=$O/..;; esac;; *) O=${O%/*};; esac;; *) O=$O/$P;; esac; done; case $C in /*) C=${O:-/};; *) C=${O#/}; C=${C:-.};; esac;; esac; fi
mkdir -p "$C" 2>/dev/null
touch "$C/.omc-write-probe" 2>/dev/null && rm -f "$C/.omc-write-probe" && echo "Config dir writable" || echo "Config dir NOT writable"
```

**Diagnosis**:
- If Node runs and prints a version: OK - Ralph runtime prerequisite present
- If `node` is missing or fails: CRITICAL - OMC hooks and Ralph cannot run without Node (see https://nodejs.org for installers; nvm/fnm users need Node on the PATH of non-interactive shells)
- If the config dir is not writable: WARN - Ralph state persistence will fail until it is writable

**Native module for team and graph commands**:

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/omc-doctor" "${OMC_PLUGIN_ROOT:-}/skills/omc-doctor"; do [ -f "$H/locate.sh" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] || exit 1; H="$N/oh-my-claude-sisyphus/skills/omc-doctor"; }; . "$H/locate.sh" "${CLAUDE_PLUGIN_ROOT}" || exit 1
node "$S" contained-fs
```

**Diagnosis**:
- If it prints `contained-fs: present at <path>`: OK
- If it prints `contained-fs: missing at <path>`: WARN - `omc team` and graph commands fail until it is built; the next line is the build command for this installation (run it once per installed version; it needs a C compiler and the Node headers)
- If it prints `contained-fs: unable to locate the OMC package`: WARN - the check could not run

**SQLite engine for the full-text, code and semantic indexes**:

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/omc-doctor" "${OMC_PLUGIN_ROOT:-}/skills/omc-doctor"; do [ -f "$H/locate.sh" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] || exit 1; H="$N/oh-my-claude-sisyphus/skills/omc-doctor"; }; . "$H/locate.sh" "${CLAUDE_PLUGIN_ROOT}" || exit 1
node "$S" sqlite
```

**Diagnosis**:
- If it prints `sqlite: better-sqlite3 has FTS5`: OK
- If it prints `sqlite: node:sqlite serves the indexes`: OK - the indexes work on the built-in engine; the next line is the rebuild command for better-sqlite3 (optional)
- If it prints `sqlite: no engine has FTS5`: WARN - the full-text, code and semantic indexes are off until the next line's rebuild command is run (it needs a C compiler and the Node headers)

### Step 6: Check for Stale Plugin Cache

```bash
# Count versions in cache (cross-platform)
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/omc-doctor" "${OMC_PLUGIN_ROOT:-}/skills/omc-doctor"; do [ -f "$H/locate.sh" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] || exit 1; H="$N/oh-my-claude-sisyphus/skills/omc-doctor"; }; . "$H/locate.sh" "${CLAUDE_PLUGIN_ROOT}" || exit 1
node "$S" cache-versions
```

**Diagnosis**:
- If > 1 version (on any line when several marketplaces are printed): WARN - multiple cached versions (cleanup recommended); a link in the cache, such as the one SessionStart or a cleanup command leaves at the name of an old version, is no version and is not counted
- If a line says `could not read <directory> (<code>)`: WARN - the plugin cache cannot be read (name the directory and the code); `0 versions` is printed only for a directory that is not there

### Step 7: Check for Legacy Curl-Installed Content

Print guide section `step-7` with the Guide block above, then run the checks of that section and apply its diagnosis.

---

### Step 8: Check Jev Configuration

Run this step only when the user asks about Jev, or when `OMC_JEV` or `TYPESAFE_API_KEY` is set and the user reports a Jev problem. Jev is the judgment service: `OMC_JEV` switches its points, and `TYPESAFE_API_KEY` is its key. If the `omc` command is not on `PATH`, report that Jev was not checked and why.

Print guide section `step-8` with the Guide block above, then run the Jev commands of that section and report what they print, as it says.

---

### Step 9: Check for a Secret Scanner

Run this step only when `OMC_SECRET_HINT` is `1`. Check the variable first with `printenv OMC_SECRET_HINT`: when it is unset or any other value, skip the step: print no guide section, run no command and leave out the report row.

Print guide section `step-9` with the Guide block above, then run the secret-scan-hint command of that section and report what it prints, as it says.

**Diagnosis**:
- If it prints a recommendation: INFO - no trace of a secret scanner (pre-commit config, git hooks or baseline file) was found in the working directory's repository; show the printed text as it is. Never WARN or CRITICAL
- If it prints nothing: OK (a scanner trace is there, or the directory is not a git repository). The step runs only with the switch at `1`, so silence here is never a skipped step

---

### Step 10: Check That the Plugin Loads

The load check reads the plugin's `hooks/hooks.json` and `.mcp.json`, parses every hook script without running it (`node --check`), imports the `dist` modules the hook scripts import, statically or dynamically, and the HUD module in one child process with a throwaway HOME, and starts each MCP server with an `initialize` request. No hook and no tool runs. It stops at the first failing stage.

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/omc-doctor" "${OMC_PLUGIN_ROOT:-}/skills/omc-doctor"; do [ -f "$H/locate.sh" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] || exit 1; H="$N/oh-my-claude-sisyphus/skills/omc-doctor"; }; . "$H/locate.sh" "${CLAUDE_PLUGIN_ROOT}" || exit 1
node "$S" load-check
```

**Diagnosis**:
- If it prints `load: hooks ok`, `load: modules ok` and `load: mcp ok`: OK
- If it prints `load: hooks FAILED: <detail>`: CRITICAL - a file that a hook names is missing or does not parse, so that hook cannot run in a session; name the file from the detail. A manifest that cannot be read or is invalid is a plugin manifest error: point to `/plugin` for it and do not diagnose the manifest here
- If it prints `load: modules FAILED: CRITICAL missing <path>` or `load: modules FAILED: WARN missing <path>`: CRITICAL for an installed plugin, WARN in a git checkout whose build has not run (the detail carries the severity). Name the path; the fix is to reinstall the plugin through `/plugin`, or to run the build in a checkout
- If it prints `load: modules FAILED: dist import failed: <detail>`: CRITICAL - a dist module throws when imported; name the module from the detail and reinstall the plugin through `/plugin` if the build is broken
- If it prints `load: mcp FAILED: <detail>`: CRITICAL - the MCP server of `.mcp.json` does not start or does not answer `initialize`; name the server and the detail. A `.mcp.json` that cannot be read is a manifest error: point to `/plugin`
- If no `load:` line says FAILED but the output lacks one of the three `ok` lines, or the command fails: WARN - the load check could not run; say so, name no cause

---

## Report Format

After running all checks, output a report:

```
## OMC Doctor Report

### Summary
[HEALTHY / ISSUES FOUND]

### Checks

| Check | Status | Details |
|-------|--------|---------|
| Plugin Version | OK/WARN/CRITICAL | ... |
| Legacy Hooks (settings.json) | OK/WARN/CRITICAL | ... |
| Legacy Scripts (~/.claude/hooks/) | OK/WARN | ... |
| CLAUDE.md | OK/INFO/WARN/CRITICAL | ... |
| Ralph Runtime Prerequisites (Node, config dir) | OK/CRITICAL | ... |
| Native module (contained-fs) | OK/WARN | ... |
| Plugin load (hooks, dist, MCP server) (Step 10) | OK/WARN/CRITICAL | ... |
| SQLite engine (sqlite) | OK/WARN | ... |
| Jev configuration (Step 8, only when run) | OK/INFO/WARN | ... |
| Secret scanner hint (Step 9, only when run) | OK/INFO | ... |
| Plugin Cache | OK/WARN | ... |
| Legacy Agents (~/.claude/agents/) | OK/WARN | ... |
| Legacy Commands (~/.claude/commands/) | OK/WARN | ... |
| Legacy Skills (~/.claude/skills/) | OK/WARN | ... |

### Issues Found
1. [Issue description]
2. [Issue description]

### Recommended Fixes
[List fixes based on issues]
```

---

## Auto-Fix (if user confirms)

If issues found, ask user: "Would you like me to fix these issues automatically?"

If yes, apply fixes. For each affected profile-level, project-level, or project-local settings file, approval of this general question is not enough to authorize removing hooks: show the exact matching hook objects and the non-OMC entries/groups that will remain, then ask for explicit confirmation of that scoped change. Include every applicable project-local file in the proposal, including main-checkout, Windows side-by-side, and legacy starting-directory files when present; changes to the main checkout's local file affect its linked worktrees. Before writing, verify the target is a regular non-symlink file. Create a timestamped backup beside the original with exclusive, no-follow semantics (for example, an `open` using `wx`), without overwriting an existing path. Give the backup permissions no broader than the source (for example, use `0600` for a `0600` source, and retain any stricter mode or ACL); do not rely on the process umask or default file mode. Write the replacement through a same-directory exclusive/no-follow temporary file and atomic replacement, preserving the original mode and restrictive ACLs or applying stricter protections. On Windows, preserve the source ACLs using platform-appropriate operations. If the backup or replacement cannot be kept no broader than the original, leave the settings file untouched and do not apply cleanup. Never edit managed settings or MDM/server policy. If no legacy entries match, leave the file untouched.

### Fix: Legacy Hooks in settings.json
Print guide section `fix-legacy-hooks` with the Guide block above when Step 2 reports a legacy hook in a settings file, and apply that section to each affected file.

### Fix: Legacy Script Files
Print guide section `fix-legacy-script-files` with the Guide block above when Step 3 reports a legacy bash hook script, and apply that section before any deletion.

### Fix: Outdated Plugin
**Update first**: moving cache directories does not update the plugin, and the installed version is normally pinned in `installed_plugins.json`, so the command below often has nothing to move. Tell the user to run the `Updater:` line that Step 1 printed for the active plugin ID, then restart Claude Code. The line is derived from the registry entry of that install (for a marketplace install it refreshes the marketplace clone named in the entry and then updates that plugin ID; for a `Channel: npm` install it is `omc update`), so do not substitute a fixed marketplace or plugin ID. If Step 1 printed `Channel: unknown`, say so and do not guess an updater; for `Channel: plugin-dir` there is no updater line to run, so tell the user to update and rebuild that checkout and run `omc setup --plugin-dir-mode`, and the cache command cannot update it (it only cleans up the other cached versions and keeps that directory when it lies in the cache); if it listed several plugin IDs, update the one that is enabled (resolved with the precedence rules of Step 2). Do not report the plugin as fixed until a later run of Step 1 shows INSTALLED equal to that channel's `Latest:`. The cache command below is only the cleanup of old cached versions afterwards.

**Cache guard**: Diagnostics do not authorize removal or setup changes. Do not prune cache versions by age, lexical/version order, or presence of a newer version. A cache version is protected and must never be moved aside when it is pinned in `${CLAUDE_CONFIG_DIR:-~/.claude}/plugins/installed_plugins.json` (by `version` or by `installPath`, under any supported OMC plugin ID: `oh-my-claudecode@omc`, `oh-my-claudecode` or `oh-my-claudecode@oh-my-claudecode`, in any letter case; the registry is read like the installer reads it, from its `plugins` object or, when there is none, from its top level), when the `installPath` of any other plugin or `OMC_PLUGIN_ROOT` or `CLAUDE_PLUGIN_ROOT` points into it, or when it holds the running script (the parent of the `scripts` directory of `omc-doctor.mjs`, whatever the variables name), or when a running session occupies it (a record in `${CLAUDE_CONFIG_DIR:-~/.claude}/.omc/cache-occupancy/` whose plugin root is that version or inside it; a local record is ignored only when its owner is proven gone: the process id no longer exists, on Linux the process start time differs from the recorded one, or the record is dated more than 5 minutes in the future (a record that names another host or PID namespace in its `host` field is never judged by a local process probe, and is ignored only once its `updatedAt` is more than 30 days old; a machine is told apart from another by its machine id (the machine-id file on Linux, the MachineGuid on Windows, the IOPlatformUUID on macOS, each read once per process with a one second limit) and, on Linux, its PID namespace, not by its host name, which changes with a rename, so machines that share a machine id (clones of one image) and the namespace of init are taken for one; a machine that cannot read any machine id is unknown, so every record is foreign to it, its own included, and each is ignored only once its `updatedAt` is more than 30 days old (or sooner, when you delete the record files by hand as described below); a record without a `host` field, written by an older plugin version, is treated the same way (never judged by a local process probe, and ignored only once its `updatedAt` is more than 30 days old), so when the session that wrote it no longer runs, delete its file `<hash>.json` from `<config>/.omc/cache-occupancy/` (`<config>` is `CLAUDE_CONFIG_DIR` or `~/.claude`; the JSON has no `host` key and its `pid` does not run on the machine that wrote it) to free the version; a record of another place whose plugin root lies in no cache of this system (a profile mounted under another path on that host) stops the command before anything is moved; a record of another place is ignored only once its `updatedAt` is more than 30 days old (the runtime then removes its file); when that machine no longer exists, deleting its file from `<config>/.omc/cache-occupancy/` by hand frees the version sooner; an older plugin version on another machine of a profile shared by several machines does not know the `host` field, reads every record as its own and deletes one whose process does not run there, so update every machine of a shared profile before relying on the records of other machines); an old date alone never ignores a local record, and this command never deletes one). Every refusal (`Nothing moved: ... could not be read completely`, `identity unavailable`, `could not read <directory>`) and a failed move (`Cache move failed`) ends the command with exit code 1, so that it cannot be taken for a success; a finished move, `Nothing to move`, `Nothing moved: no pinned ...` and a missing cache end with 0. If every cached version is protected, move nothing and report the protection instead of running the command below. Backups go to `${CLAUDE_CONFIG_DIR:-~/.claude}/plugins/backups/oh-my-claudecode/`, outside `plugins/cache/`: OMC's stale cache purge can remove any cache directory that is not the active version, so a backup left inside the cache may not survive. The command resolves that directory through every link on the way before the first move and refuses (exit code 1, nothing moved) when it is, lies inside or contains a cache, marketplace, plugin root, occupancy or registered install tree, or cannot be resolved; a link that leads elsewhere is allowed and the `Moved` line then names the real directory. A moved version leaves a link at its name to the newest protected version (pinned, in use by a running session, or holding the running script, so one that this run does not move: the same version for every link) that is a real directory of the cache, complete (its `package.json` names that version) and settled (not modified in the last 10 minutes, not dated more than 5 minutes ahead; none when no such version is left), so that a session that still opens its root finds it; the link is dated like every link, so a run within 10 minutes leaves it alone and a later one moves it as a link and puts the same link back, unless a record or a pin names it. The rest of the guard (how paths are compared and by which identity, what makes the registry, a record or a path unreadable, the freshness rule and its limits, the cache directories and the names that are not versions, the trees the backup directory must lie outside) is in the guide section `cache-guard`: before the command below, run the Guide block above with `cache-guard` in place of `SECTION` and read all of it; if that block fails or prints nothing, do not run the command below and tell the user the guide is missing (reinstall or update the plugin).
```bash
# Move unprotected cache versions to plugins/backups (cross-platform); keep versions pinned in installed_plugins.json; never delete
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/omc-doctor" "${OMC_PLUGIN_ROOT:-}/skills/omc-doctor"; do [ -f "$H/locate.sh" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] || exit 1; H="$N/oh-my-claude-sisyphus/skills/omc-doctor"; }; . "$H/locate.sh" "${CLAUDE_PLUGIN_ROOT}" || exit 1
node "$S" guide cache-guard >/dev/null || exit 1
node "$S" cache-outdated
```

### Fix: Stale Cache (multiple versions)
Print guide section `fix-stale-cache` with the Guide block above when Step 6 reports several cached versions, and apply that section, whose cache guard is the one of "Fix: Outdated Plugin" above.

### Fix: Missing/Outdated CLAUDE.md
Skip this fix unless Step 4 printed `CLAUDE.md management enabled`: skip it when Step 4 reported `CLAUDE.md management disabled by claudeMdEnabled: false` or could not check the opt-out, and when it printed `Could not read CLAUDE.md` or the version `(unreadable)`: write nothing through a file that cannot be read.

Print guide section `fix-missing-claude-md` with the Guide block above and apply that section.

### Fix: Legacy Curl-Installed Content
Print guide section `fix-legacy-curl-content` with the Guide block above when Step 7 reports legacy content, and apply that section, whose legacy content guard comes before any move.

## Post-Fix

After applying fixes, inform user:
> Fixes applied. **Restart Claude Code** for changes to take effect.
