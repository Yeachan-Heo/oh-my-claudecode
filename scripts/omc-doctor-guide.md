# omc-doctor guide

The details that `skills/omc-doctor/SKILL.md` leaves out, one section per `## name` heading. The command `node omc-doctor.mjs guide <name>` prints one section; the skill names the section a rule needs. The text is the one the skill used to carry in its own body.

## channel-unknown

What makes `Channel: unknown` (the rule of Step 1 that says the channel cannot be established):

Step 1 reads `installed_plugins.json` by the rules of the cache commands (section `cache-guard`): it must be a regular file (a FIFO is never opened, and a link to nothing is a file that cannot be read, not an absent one) holding valid JSON, and every entry list under a supported plugin ID must be a non-empty array of entries that each have a non-blank string `version` or `installPath`, and a `version` there must be a semantic version of the grammar of the `Latest:` line (section `latest-grammar`) (`999x.0.0`, `1.2` and `1.2.3.4` are not), as must be the version an entry that has only an `installPath` gets from it when that path names one (the version `package.json` or `.claude-plugin/plugin.json` holds there); a `version` of an entry under another plugin's key is not an OMC version and has to be a non-blank string only; otherwise the channel is unknown (an existing `OMC_PLUGIN_ROOT` that is not a registry install answers first, see section `channel-plugin-dir`). It is unknown too when the registry has no supported plugin ID but holds an empty or non-array entry list under some key, a malformed entry in a list under some other key (the rule of the cache commands, stricter than the installer's resolver, which skips the entries of other plugins: `null`, not an object, a nested array, neither field, or a blank or non-string one; a `null` field counts as missing), or a look-alike key such as `oh-my-claudecode-fork` (the installer's resolver calls that ambiguous, so npm is not assumed from it), unless `OMC_PLUGIN_ROOT` or `CLAUDE_PLUGIN_ROOT` names the active checkout (section `channel-plugin-dir`); and when the two variables name different existing directories (two spellings of one directory are one directory, compared by filesystem identity, and two directories whose names differ only in letter case are two directories on a volume that tells letter case apart, and where the file system gives no inode two spellings that differ only in letter case or Unicode form cannot be told from two directories, so the channel is unknown there too (every path comparison of Step 1); a variable that names no existing directory is ignored, see section `channel-plugin-dir`), whatever the registry holds.

## channel-plugin-dir

How a checkout becomes the install, and which roots Step 1 ignores (the rule of Step 1 for `Channel: plugin-dir`):

A variable whose path is not an existing directory names no checkout (the runtime wrapper skips it and falls through to the managed cache; it skips an existing root without a built HUD too, which Step 1 does not test), so Step 1 ignores it everywhere: it makes no plugin-dir install, no conflict and no channel, and an npm or marketplace install is diagnosed as if the variable were unset. `OMC_PLUGIN_ROOT` is the explicit override, the highest-priority root of the runtime resolution (`omc --plugin-dir` sets it; the runtime skips a root that does not exist), so Step 1 takes an existing one before the registry's channel, whatever the registry holds (a stale supported entry or a registry that cannot be read included), unless it names the install a supported entry pins: its `installPath`, or, for an entry that has no `installPath`, the cache directory `plugins/cache/<marketplace>/oh-my-claudecode/<version>` that its `version` names, compared by filesystem identity (by exact text where the file system reports inode 0, and unknown where the two spellings then differ only in letter case or Unicode form) so that a link counts, and a letter-case alias counts where the volume ignores letter case. Every path Step 1 compares or reads (the variables, an `installPath`, a pinned version's directory) is resolved in the order the file system reads its components, so `<dir>/shortcut/..` with `shortcut` pointing to `5.9.0/nested` names `5.9.0`, the parent of the link's target, and not `<dir>`, the folder that holds the link (on win32 `..` is folded as text first, as Windows does). That is the registry's own install and the registry decides its channel. Where a directory lies excuses nothing else: another cache version than the pinned one (cache `5.7.0` while the registry pins `5.8.0`), a directory in the cache of another plugin and a path below a version are explicit roots like any other, so Step 1 reports `Channel: plugin-dir` for them, and the cache commands still keep that directory protected. Only when the registry cannot be read completely, a root inside `plugins/cache/` cannot be told from the pinned install, and Step 1 then says `Channel: unknown`. `CLAUDE_PLUGIN_ROOT` is only a locator (Claude Code sets it for marketplace installs too), so it names the checkout only when the registry parses and holds no supported plugin ID (a malformed entry under another key does not make it unreadable here).

## latest-grammar

The grammar of the versions Step 1 reads, and which of them may be a target of an update (the `LATEST` rule of Step 1):

Only a latest version is a target an update is recommended to, so only a latest version must be a semantic version of that grammar: an `npm latest:` value that is not one is a damaged answer and counts as `(unavailable)`: the command itself prints `(unavailable)` for an error, a timeout or a value that is not one, so the line is never a bare string. The versions that report what is installed (a registry `version`, a cache directory name, the `version` of a checkout's `package.json` or `.claude-plugin/plugin.json`) are shown as recorded and ordered by the rule of section `versions-order`, and are never a target. A version a user's data claims, a registry `version` under a supported plugin ID or the `version` of a `package.json` or `plugin.json`, must be a semantic version of that same grammar (one definition, `semver`, in `scripts/omc-doctor.mjs`, used by every command) before it is ordered, because the order ranks a core that is not numeric above the numeric ones: an entry whose `version` is not one is a damaged registry (`Channel: unknown`, no update recommended, nothing moved by the cache commands), and a checkout whose `version` is not one has none (`Installed: (none)`). A cache directory is a version directory only when its name is exactly a semantic version of that grammar (without a `v` and without spaces) and the entry is not certainly something else than a directory (a regular file or a FIFO of that name, or a link to one, is no installed version; an entry that cannot be resolved, a link to nothing or a loop, stays a version entry and is judged by the protection rules): Step 1, Step 4, Step 6 and the cache commands take no other name for a version, so `1e3`, `4.15.7L` or `v5.7.0` takes no part in the order, is not counted and is never moved (the runtime reads such a name as 0 or below, never as the newest), and for an entry that has only an `installPath` the last component of the path names the version only when it is one of that grammar (otherwise its `package.json` is read).

## versions-order

Where the versions of Steps 1, 4 and 6 come from, and how scopes, ties and a leading `v` are handled (the ordering rule of Step 1):

Steps 4 and 6 read the cache of the marketplace Step 1 names (`plugins/cache/<marketplace>/oh-my-claudecode`, where `<marketplace>` is the part after the `@` of each supported plugin ID the registry holds: `omc` for the bare `oh-my-claudecode`, and when the registry holds none or cannot be read); with several IDs Step 4 reads the cache of the marketplace whose entry holds the plugin root the session runs (Step 1's match: `(unknown)` and the check skipped where the match is unknown for any ID, and where `OMC_PLUGIN_ROOT` and `CLAUDE_PLUGIN_ROOT` name different directories or cannot be told apart from one directory, as in Step 1, or where the entries of more than one marketplace record the same plugin root, or where an existing `OMC_PLUGIN_ROOT` is a checkout that no supported entry names, or where `CLAUDE_PLUGIN_ROOT` alone is the root and the registry holds no supported ID, or where the matched entry's root lies outside the plugin cache (the `package.json` of that root names the version then, compared as written, so a `v` in it is drift), Step 1's `Channel: plugin-dir`, which no cache says anything about), and only where no entry holds a root (none set, a checkout outside the registry) the last ID of the registry whose cache holds a version; Step 6 prints one line per marketplace, led by its name, and counts only the entries that are real directories (a link, such as the one SessionStart or a cache command leaves at the name of an old version, is no version there), and the cache commands take the marketplaces by name. A directory named `<version>.omc-stale-<pid>` (what an interrupted cache relink leaves) is no version in Step 1, Step 4, Step 6 or the cache commands: none of them lists, counts, names it as the newest, dates or moves it. When a plugin ID has entries for several scopes and `OMC_PLUGIN_ROOT` or `CLAUDE_PLUGIN_ROOT` names an existing directory that is the `installPath` of some of them or lies inside it (compared by filesystem identity), `Installed:` comes from those entries alone, because the session runs that install and not a newer entry of another scope; if they name no version it is `(unknown)`, never the highest of the others or of the cache. Two names that are the same version in that order (`5.9` and `5.9.0`, or build metadata only) are told apart by their text, so the choice does not depend on the order of the directory listing. A leading `v` is dropped in one place (`dropV`), everywhere a version is compared, validated or named: `v5.8.0` and `5.8.0` are one version, as in the runtime (`parseSemver` in `scripts/session-start.mjs` and `parseVersion` in `src/utils/semver-compare.ts` both accept the optional `v`), so with the registry entries `v5.8.0` and `5.9.0` in different scopes `Installed:` is `5.9.0`. Step 1 prints the bare form on the `Installed:` line as it does on the `Latest:` line, which is how the runtime shows a version (its update notice writes `v` in front of a bare one). A cache directory is named by the bare version, so a version `v5.8.0` recorded in the registry names the directory `5.8.0`, and Step 4 compares the `OMC:VERSION` marker with the cached version without the `v` of the cached one; a marker the runtime cannot read is drift (the runtime reads only `<!-- OMC:VERSION:<digits...> -->`, with exactly those single spaces and that letter case, so a `v`, a missing space or another case is drift; where a file holds both, the first exact marker is the one read and compared, whatever variant spelling stands before it), and a cached directory counts as a version only when its `package.json` names exactly that version, as in the runtime, and a root is called managed by its text only (never through a link) as the runtime does, deciding by `CLAUDE_PLUGIN_ROOT` alone (the root the runtime reads) where it is set, and a path whose link chain cannot be read (a loop) is never equal to or inside anything, its comparisons being unknown, any other root being judged by its own manifest, and a managed root keeps the raw `version` of its own `package.json` (a root refreshed in place may differ from its directory name, which then is no cached version) unless a complete cached version is newer, as `getPluginVersion` does, compared with the marker as written, whatever the type of that value (a damaged `package.json` may hold a number or an object, which is printed as JSON and is drift against every marker; a falsy version is none), and Step 4 names the newest cached version exactly as the runtime does (`getLatestPluginCacheVersion` and its `semverCompare`, copied into the script and checked against the runtime by `omc-doctor-runtime-parity.test.ts`): the names that are digits and an optional prerelease (no build metadata such as `5.9.0+build`) whose `package.json` names that name, ordered by the runtime comparison, which says equal for a name its parser rejects (such as `5.10.0-..`), so the result may depend on the order of the directory listing, and, for a root spelled inside the `omc` cache, always from the `omc` cache whichever registry key records the root

## cache-guard

The rest of the guard of the cache repair commands (`cache-outdated`, `cache-stale`), the part that "Fix: Outdated Plugin" in SKILL.md does not carry. It applies to both commands:

Paths are compared after resolving symlinks one link at a time, and every link on the way is protected, not only the final directory (a pin on `5.7.0` in `5.7.0 -> 5.8.0 -> 5.9.0` protects all three; more than 40 links or a loop counts as unresolvable; the components of a path are read in the order the file system reads them, so a `..` after a regular file (`<dir>/file/..`) names nothing, as the file system answers ENOTDIR, and a `..` after a link (`<dir>/shortcut/..`, where `shortcut` points to `5.9.0/nested`) names the parent of the link's target, and a `..` in a link's own target is read the same way, never folded as text first, except on win32, where Windows folds `..` first; every path that protects (the `installPath` of a pin or of another plugin, `OMC_PLUGIN_ROOT`, `CLAUDE_PLUGIN_ROOT`, an occupancy record) protects what it names read that way and also what the runtime reads from it, the same text folded, so `<cache>/ext/../5.9.0`, where `ext` is a link to a directory outside the cache, protects `5.9.0` by its text; a pinned `version` written with a leading `v` also pins the directory of the bare version, `v5.8.0` pins `5.8.0`; a pinned `version` is read in the cache of every marketplace of the registry (and of `omc`), not only in the one being cleaned, so where the pinned directory of one marketplace is a link into the cache of another, the link's target stays in place); a link that nothing refers to is not protected just because its target is. Paths that exist are also compared by filesystem identity (device and inode), so two spellings of one directory are that directory on a volume that ignores letter case even where the platform reports `linux` (WSL2 on a Windows drive), and two directories whose names differ only in letter case stay two directories on a volume that tells letter case apart even where the platform reports `darwin` or `win32` (a case-sensitive volume): letter case is never folded by the name of the platform; the one exception only adds protection: the SessionStart publisher stores the plugin root of an occupancy record in lower case on win32 and the runtime compares records in that form, so on win32 a record also protects the version it names or lies inside by a lower-case comparison. Where a file system reports inode 0 (or a `stat` of the path fails) it gives no identity, on either side of a comparison, and nothing is then guessed from the spelling of a path: a path is judged by its exact text only when that text lies inside a cache version (or above the cache directory, where it names no version), and on win32 an occupancy record is also judged by the lower-case form above; every other path that protects or may protect a version, whatever the source (the `installPath` of a pin or of another plugin, `OMC_PLUGIN_ROOT` or `CLAUDE_PLUGIN_ROOT`, an occupancy record, a link on the way, a pinned `version` that names no directory by its exact spelling but a directory by another letter case; a path that does not exist is judged by its nearest existing parent), could be another name of a cached version that cannot be ruled out, so the command prints `Nothing moved: identity unavailable` and moves nothing, also when that path lies outside the cache on such a file system (two names of one directory that differ in letter case are then different, so the two variables naming one directory by two spellings count as a conflict and nothing moves). An exact spelling still protects the version it names and the free versions still move. If `installed_plugins.json`, an occupancy record or a path in them cannot be read or resolved completely (a path that does not exist adds no protection of its own, only through its nearest existing parent as described above; a key that contains `oh-my-claudecode` without being a supported ID, an empty or non-array entry list under any key, an entry under any key (also of an unrelated plugin) that is not an object or has neither a `version` nor an `installPath` or has one that is not a non-blank string (a `null` field counts as missing), and under a supported plugin ID a `version` that is not a semantic version (`999x.0.0`, `1.2`, `1.2.3.4`; the grammar of Step 1's `Latest:`, with the optional `v`; a `version` of another plugin has to be a non-blank string only), and, under a supported plugin ID, an `installPath` of any plugin that is a foreign-system path naming an OMC or plugin cache tree, and, under a supported plugin ID, an `installPath` written as a Windows path (a drive letter such as `C:` followed by a backslash or a slash, or a UNC path, also with forward slashes, `//server/share`, unless that names an existing directory here) on a system other than Windows, where it names nothing that can be read (a registry written by Windows and read from WSL, say), an occupancy record whose plugin root is a Windows path on a POSIX host, a POSIX path rooted with a forward slash on a Windows host (a current-drive-rooted `\path` is local there), or not absolute, or whose process start identity is a Windows tick count (`ticks:`), or a plugin root variable written as a Windows path or not absolute, since neither the owner nor the root can be judged here, an `installPath` of any entry that is not absolute (it names another directory for each directory the command runs in), and `OMC_PLUGIN_ROOT` and `CLAUDE_PLUGIN_ROOT` naming different directories (a variable that names no existing directory takes no part in that comparison, as in Step 1, but a path it names still protects the version it points into) all count as unreadable; the two variables are compared after resolving links and by filesystem identity, so two names of one directory are not a conflict), move nothing, and the message names the first cause it found in the registry (the key and the `version` or `installPath` of the entry, or that the file is not a regular file or not JSON of the expected shape); the cause may also be an entry of an unrelated plugin, an occupancy record or a plugin root variable, which the message does not name. The registry pins, the occupancy records and the plugin root variables are read again just before each version is moved, and a version that has become protected, or whose protection can no longer be read completely, is skipped and reported; only the instant between that last read and the rename remains open, because a SessionStart that has not yet published its record cannot be seen and the command holds no lock shared with the publisher. A version directory is not moved either when it, or any entry anywhere below it, was modified in the last 10 minutes (the same threshold, `STALE_THRESHOLD_MS` in `src/utils/paths.ts`, that SessionStart's own cleanup uses to leave a directory alone while an update may still be installing it; every entry at any depth counts because an update that refreshes an existing version overwrites its files in place and need not change the date of the directory itself or of any level above the file; a link is dated itself and never followed, and so is the version directory when it is a link: a redirect that SessionStart created a moment ago, such as `5.7.0 -> 5.8.0`, is as new as the link whatever the dates in its target and is left in place, and an old one is moved as the link only, so its target, in or outside the cache, is not touched): it is left in place and reported, and the command can be run again later; a version with a modification date more than 5 minutes in the future (a wrong clock, or files extracted from an archive) is left in place too and reported as that, not as a recent change. A version with more than 20000 entries (a cached version holds about 9000), or one whose entries cannot all be read, cannot be judged: it is left in place and reported (`Could not judge`). The updater (`copyPluginSyncPayload` in `src/installer/index.ts`) copies into the version directory in place and leaves no marker or lock file that the command could test, so an update that starts writing after the date scan has read the files it rewrites, up to the rename (the rest of the scan and the re-read of the registry, the records and the root variables run in between), cannot be seen; closing that window needs a lock or marker shared with the updater, which is a change in `src/installer` and not in this skill. The registry is read before any cache directory is looked for: when it cannot be read completely the command says so and stops, whatever namespace the cache lies in. The cache directory is `${CLAUDE_CONFIG_DIR:-~/.claude}/plugins/cache/<marketplace>/oh-my-claudecode`, where `<marketplace>` is the part after the `@` of each supported plugin ID the registry holds (`omc` for the bare `oh-my-claudecode`, and when the registry holds none): every such directory that exists is read and judged (its versions, its protection, the backup directory) before the first version of any is moved, so one that cannot be read moves nothing from the others, and then each is handled in turn, a pinned version protects the version of that name in each of them, and a backup from a marketplace other than `omc` carries its name in front (`<marketplace>-<version>-<time>`), and when more than one such directory exists every report line starts with `<marketplace>:` and its counts are those of that directory. A directory named `<version>.omc-stale-<pid>` (a name ending in `.omc-stale-` and a pid, what an interrupted cache relink leaves beside a missing or unusable original path) is not a version: the command does not list, protect, date or move it, because the reconciliation of SessionStart's own purge (`purgeStalePluginCacheVersions` in `src/utils/paths.ts`) restores it as the only intact copy and moving it to `plugins/backups` would prevent that. A directory whose name is not a semantic version of the grammar of Step 1 (`1e3`, `4.15.7L`, `v5.7.0`) is no version either: the command does not list, protect, date or move it, and leaves it where it is. A cache directory that exists but cannot be read (any error other than its absence, such as `EACCES` or `EIO`, or a file where the directory should be) is not an absent cache: the command prints `Nothing moved: could not read <directory> (<error code>)`, moves nothing and stops, and `No plugin cache found` or `No cache to clean` is printed only for a directory that does not exist (`ENOENT` with nothing on the path: a link to nothing is there and cannot be read, so it gives `Nothing moved: could not read <directory> (ENOENT: a link on the way points at nothing)`). The same holds for the registry file and the occupancy directory: an `ENOENT` is an absence only when nothing is on the path, and a link to nothing in their place, or in place of a directory above them (`.omc`), cannot be read, so the command refuses.

The modification dates of a version are judged again after the read of the protection that precedes the last one, and the version is then moved first: with it already in the backup the dates are read once more and the protection last, and a version that shows use (an update touched it, or a session started to occupy it) is moved back to where it was; when its place has been taken again in that instant it stays in the backup and the command says so (exit code 1). A session that picked the root of a version before the move and publishes its record only after the last read is not seen by that read, so the root it publishes would name a directory that is gone; the command therefore leaves a link at the name of every version it moved that was a real directory, after that last read, to the newest protected version (pinned, in use by a running session, or holding the running script) that is a real directory of the cache, complete (its `package.json` names that version, as the runtime counts a cached version) and settled (not modified in the last 10 minutes, not dated more than 5 minutes ahead, and readable to the end, so that a version an update is still writing is never the target) (a relative link, a junction with an absolute target on Windows, as the cleanup of SessionStart makes it; none when no such version is left, and a line saying that no link was made when it cannot be made, the version being in the backup in either case), and puts a link to a directory that it moved back at its name with the same target (one that leads nowhere leaves none), and so the root still opens. The time between the move and the making of the link, which includes that last read, is the one window that remains: a root opened in it does not exist, as in SessionStart where the directory is removed before its link is made. Like every link the new one is dated itself, so a run within 10 minutes leaves it alone, and a later run moves it as a link and puts the same link back unless a record or a pin names it. The backup directory is settled before the first move. `plugins/backups/oh-my-claudecode` is resolved the way the file system does, through every link on the way (for what does not exist yet, through its nearest existing parent), and the moves go to that real directory. It has to lie outside the plugin cache (the cache directory of every marketplace lies inside it) and each cache namespace where it really lies (a link may take one out of the cache), the directory a `skill-bodies` link of a cached version leads to (the plugin's skill compaction removes and rewrites `skill-bodies/<skill>` through it), the marketplace clones, the occupancy records, the standalone skills of the profile (the setup of the installer removes a skill there as a whole when it duplicates one of the plugin, or carries its managed marker), the launch directory of the profile (`.omc-launch` and its `.prev` and `.next` siblings, which the launcher of the CLI replaces and deletes at every launch), the session state of the profile (`.omc/state/sessions`, where the delivery guard of the session start removes a session directory whose state is older than 14 days), the plugin root variables, the package the script runs from (the global npm package when the locator of the skill fell back to it, which an update replaces as a whole) and every `installPath` of the registry (each as written and as a link makes it), and none of those may lie inside it: a link in the way that leads into a cached version would put the only recovery copy back where the next cleanup removes or relinks it. A tree that holds the destination as the configuration writes it, with no link involved (a plugin root that is the configuration directory itself), is no reason to refuse, but a link inside such a tree that leads the destination to another spot of it is a link involved. A plugin cache or a cache namespace that cannot be listed, or an entry of a namespace (a version link, or the `skill-bodies` link inside a version) that cannot be examined (any error but absence; a file in the place of a namespace, an entry that is gone and a link that leads nowhere are none) ends the command too, with `Nothing moved: the plugin cache ... could not be read completely`. An overlap, a destination that cannot be resolved (a link to nothing, a loop, a part of the path that cannot be examined) and one that cannot be compared (the file system reports no identity) end the command with `Nothing moved: the backup directory ...`, exit code 1, naming the destination and the tree. A destination on another file system than the cache is refused as well (a rename cannot cross file systems), before the directory is created. A link that leads somewhere outside those trees on the cache file system is allowed, and the `Moved` line then adds `(really <directory>)`. The check runs again before each move, with the registry read again each time, and a destination that has changed fails the move with exit code 1.

## paths-and-locator

How a `..` in `CLAUDE_CONFIG_DIR` is folded, and how the locator line of each shell block finds the script (the note at the top of SKILL.md):

A `..` in the value is folded as text, as the runtime does (`path.normalize`: `.`, `..` and repeated separators), in the script and in the shell blocks alike, whether or not the directory exists (a path that goes through a link and then `..` names the parent of the link, not of its target, and a profile that is not there yet is created where the text names it; a relative value is read against the physical working directory, `pwd -P`, which is where `process.cwd()` and the file system start when the shell was entered through a link, not the logical `pwd -L`; the shell blocks make it absolute that way first and then fold the text themselves). A value that is a path of Windows (`C:\...`, `C:/...`, `\\host\share`, `//host/share`, `\...`) is kept as written in the shell blocks, not put under the working directory: the script reads it as absolute on Windows, where the file system folds a `..` in it as text. A relative path cannot be read once the working directory was deleted: the blocks and the script then print `current directory no longer exists` and end with exit code 1. The shell block of each script command starts with the same locator line: it takes the first of `CLAUDE_PLUGIN_ROOT` and `OMC_PLUGIN_ROOT` (surrounding spaces ignored) whose directory holds `scripts/omc-doctor.mjs`, skipping one that is unset or names no such file, then the global npm package `oh-my-claude-sisyphus` (`npm root -g`, asked through `node` with a limit of 5 seconds so that a hanging npm cannot stall the block, and only when neither variable has the file, so an install without a plugin root, such as `Channel: npm`, is still reached), and otherwise prints `omc-doctor: plugin files not found` and ends the block with exit code 1 (`CLAUDE_PLUGIN_ROOT` comes first because the skill was loaded from that plugin, so its script is the one that matches this text; the script reads both variables itself and decides the install channel from them, whichever copy of the file runs it).

## step-7

The checks of Step 7, printed by the skill with this section:

Check for legacy agents, commands, and skills installed via curl (before plugin system).
**Important**: Only flag files whose names match actual plugin-provided names. Do NOT flag user's custom agents/commands/skills that are unrelated to OMC.

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/omc-doctor" "${OMC_PLUGIN_ROOT:-}/skills/omc-doctor"; do [ -f "$H/config-dir.sh" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] || exit 1; H="$N/oh-my-claude-sisyphus/skills/omc-doctor"; }; . "$H/config-dir.sh" || exit 1
# Check for legacy agents directory
ls -la "$C"/agents/ 2>/dev/null

# Check for legacy commands directory
ls -la "$C"/commands/ 2>/dev/null

# Check for legacy skills directory
ls -la "$C"/skills/ 2>/dev/null
```

**Diagnosis**:
- If `~/.claude/agents/` exists with files matching plugin agent names: WARN - legacy agents (now provided by plugin)
- If `~/.claude/commands/` exists with files matching plugin command names: WARN - legacy commands (now provided by plugin)
- If `~/.claude/skills/` exists with files matching plugin skill names: WARN - legacy skills (now provided by plugin)
- If custom files exist that do NOT match plugin names: OK - these are user custom content, do not flag them

**Known plugin agent names** (check agents/ for these):
`architect.md`, `document-specialist.md`, `explore.md`, `executor.md`, `debugger.md`, `planner.md`, `analyst.md`, `critic.md`, `verifier.md`, `test-engineer.md`, `designer.md`, `writer.md`, `qa-tester.md`, `scientist.md`, `security-reviewer.md`, `code-reviewer.md`, `git-master.md`, `code-simplifier.md`

**Known plugin skill names** (check skills/ for these):
`ai-slop-cleaner`, `ask`, `autopilot`, `cancel`, `configure-notifications`, `deep-interview`, `deepinit`, `external-context`, `hud`, `omc-doctor`, `omc-setup`, `plan`, `project-session-manager`, `ralph`, `ralplan`, `release`, `skill`, `team`, `visual-verdict`, `wiki`

**Known plugin command names** (check commands/ for these):
`deepsearch.md`


## step-8

The checks of Step 8, printed by the skill with this section (the rule that says when to run it stays in the skill):

Run `omc jev status --json` first: it reads the state of the points, the breaker, the request count and the last error from local files (the shadow log and its rotated archives, at most 256 KiB read in all) and sends no request. Then run `omc doctor jev --json`: it reads the same configuration and sends one probe request to the configured endpoint, with a fixed question and no user data. It sends nothing when Jev is off, no point is enabled, the endpoint is not https (plain http is probed only for localhost, 127.0.0.1 and [::1]), or the key is missing and the endpoint is not a literal loopback address (127.0.0.1 or [::1]; localhost needs the key). If either `--json` command prints the literal `null` instead of an object, a field name of its output holds part of the key: report that the output is withheld and do not report the points or the checks as missing.

Report what the commands print and nothing more:
- A check with status `warn` is a WARN with its message. A rejected key (HTTP 401 or 403) is a WARN; never repeat the key.
- A check with status `info` is INFO with its message (a calibration version the registry does not record, or a body that is not read).
- A check with status `skip` is INFO with the reason it was not sent.
- Every check `ok` is OK.

The variables are read from the process environment first, then from the `env` block of the settings file of the configuration directory; project settings are not read. Say so when a key is reported missing. If `omc doctor jev` exits 1 with `[OMC] Failed to load Jev configuration: settings file ...`, that settings file cannot be read or is not a JSON object: report it as a WARN naming the file, and do not report the key or the points as missing.

Never print the key, a part of it, or the body of an endpoint response, and never write the key into a file. The served model name that `omc doctor jev` shows is the only part of an endpoint response it prints; it is shown only when the command shows it as a plain name. Jev has no automatic fix: changing `OMC_JEV`, the key or the endpoint is the user's decision. State the change; do not make it.


## step-9

The check of Step 9, printed by the skill with this section (the rule for what the printed text means stays in the skill):

```bash
[ "${OMC_SECRET_HINT:-}" = 1 ] || exit 0
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/omc-doctor" "${OMC_PLUGIN_ROOT:-}/skills/omc-doctor"; do [ -f "$H/locate.sh" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] || exit 1; H="$N/oh-my-claude-sisyphus/skills/omc-doctor"; }; . "$H/locate.sh" "${CLAUDE_PLUGIN_ROOT}" || exit 1
node "$S" secret-scan-hint
```


## fix-legacy-hooks

The fix for a legacy hook in a settings file (the rule of "Fix: Legacy Hooks in settings.json" in the skill):

For each affected profile-level, project-level, or project-local settings file:
1. Remove a hook only when all Step 2 checks pass: the command is a plain direct invocation (including the direct executable-path form only when the target has execute permission), the active plugin provides the payload's canonical or specifically verified equivalent handler under the registration's event, and the target file matches a shipped or trusted versioned OMC payload. A same-event handler that implements unrelated behavior does not qualify. Do not match other scripts merely because they are under a `hooks/` directory, plugin-root commands, or similarly named scripts in other directories.
2. Remove only those matching objects from their `hooks.<event>[].hooks[]` arrays. Preserve every unmatched hook object and every matcher group that still has hooks, including user and third-party hooks. If a command is composite or ambiguous, leave it unchanged and report it for manual cleanup. If removing matched objects leaves a matcher group with no hooks, remove that now-empty group; remove an event key when no groups remain and remove the top-level `"hooks"` key when no events remain. Leave all other settings unchanged.


## fix-legacy-script-files

The fix for a legacy bash hook script (the rule of "Fix: Legacy Script Files" in the skill):

Before deleting any script, inspect active session-scoped hook references in skill and subagent frontmatter, enabled plugin manifests, and settings sources. Skill frontmatter hooks remain active for the rest of the session after invocation; subagent frontmatter hooks remain active while that subagent runs. Inspect the source frontmatter of every active skill and running subagent for commands referencing the candidate script. If an active hook references the script, keep it until that skill or subagent is no longer active, then repeat the reference check. If active skill/subagent sources cannot be conclusively enumerated or read, leave the script in place.

Also enumerate every enabled or loaded plugin root, including marketplace plugins and local/inline plugins supplied through `--plugin-dir`, `--plugin-url`, or `CLAUDE_CODE_PLUGIN_DIRS`. Resolve marketplace installs through the effective plugin registry (for example, `${CLAUDE_CONFIG_DIR:-~/.claude}/plugins/installed_plugins.json` and its recorded install paths), and include active `@skills-dir` plugin roots under user or project `.claude/skills/`. Read each plugin's `.claude-plugin/plugin.json` and `hooks/hooks.json` read-only. Parse the manifest's optional `hooks` field as a `.json` path, an inline hooks object, or an array mixing paths and inline objects; resolve every declared file path relative to that plugin root and inspect the command handlers from every declared source and the default `hooks/hooks.json` for references to the candidate script, resolving config/home environment variables and platform path separators. A registry entry under any plugin ID, also an unrelated one, that is not an object, has neither a `version` nor an `installPath`, or has one that is not a non-blank string cannot be read, so it counts as not conclusively enumerated (an entry with only a `version` names no root to read). If any enabled/loaded plugin root, manifest, or declared hook source cannot be conclusively enumerated, resolved, or read, leave the script in place; if any source references it, leave the script in place.

Claude Code retains the current session's hook snapshot after a settings file is edited. If this session removes a matching hook registration, keep its script in place until the user restarts Claude Code; never delete a target in the same session that removed its settings hook. In a later session, repeat the complete reference scan and final checks below before deleting the script.

The canonical event and equivalent-handler requirements from Step 2 also gate script deletion; an unrelated plugin handler under the same event cannot justify deleting a standalone payload.

The settings scan alone does not establish that no references remain; the active skill/subagent and enabled-plugin manifest scans above must also be complete and clean before deleting the target. A plugin manifest reference blocks deletion even when its command is registered under a different event.

After handling every relevant user/project settings file, re-check `${CLAUDE_CONFIG_DIR:-~/.claude}/settings.json`, the primary working directory's `.claude/settings.json`, every applicable project-local `.claude/settings.local.json` path resolved above (main-checkout, Windows side-by-side, and legacy starting-directory paths where applicable), for references to each legacy script, including references in composite or ambiguous commands. Also inspect managed hook sources read-only: `/etc/claude-code/managed-settings.json` on Linux/WSL, `/Library/Application Support/ClaudeCode/managed-settings.json` on macOS, `C:\Program Files\ClaudeCode\managed-settings.json` on Windows, and any applicable MDM, server-managed, or command-line `--settings` sources (see [Claude Code managed-settings locations](https://code.claude.com/docs/en/managed-settings#deploy-a-managed-settings-file)). Never edit those sources. Remove a script only when no configured hook references remain in any source, the active plugin provides the same event, and its content matches the shipped OMC payload already verified in Step 2. If any applicable project-local path, main checkout root, managed source, or command-line source cannot be resolved or inspected, if any source references the script, the user declined the relevant settings change, a file could not be updated, no shipped payload exists, or verification is inconclusive, leave the corresponding script in place. Never run an unconditional `rm -f` based on basename.


## fix-stale-cache

The fix for several cached versions (the rule of "Fix: Stale Cache (multiple versions)" in the skill):

**Stale cache guard**: Diagnostics do not authorize removal or setup changes. Do not prune cache versions by age, lexical/version order, or presence of a newer version. Everything the **Cache guard** of "Fix: Outdated Plugin" in the skill says applies to the command of this section unchanged: the protection sources (the pins in `installed_plugins.json`, the `installPath` of other plugins, the plugin root variables, the occupancy records, every link on the way), the fail-closed refusals with exit code 1, the 10-minute freshness rule with its other limits, the unreadable and missing cache directories, the names that are not versions and the backups in `plugins/backups/oh-my-claudecode/`, outside `plugins/cache/` and resolved before the first move. Move aside only unprotected versions, and report the protected versions kept. Before the command of this section, print guide section `cache-guard` with the Guide block of the skill, as for the command of "Fix: Outdated Plugin", and do not run the command of this section if that block fails.
```bash
# Keep protected versions; never prune by age, lexical/version order, or presence of a newer version; move only unprotected versions to plugins/backups
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/omc-doctor" "${OMC_PLUGIN_ROOT:-}/skills/omc-doctor"; do [ -f "$H/locate.sh" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] || exit 1; H="$N/oh-my-claude-sisyphus/skills/omc-doctor"; }; . "$H/locate.sh" "${CLAUDE_PLUGIN_ROOT}" || exit 1
node "$S" guide cache-guard >/dev/null || exit 1
node "$S" cache-stale
```


## fix-missing-claude-md

The fix for a missing or outdated CLAUDE.md (the rule of "Fix: Missing/Outdated CLAUDE.md" in the skill, whose condition the skill keeps):

Write `${CLAUDE_CONFIG_DIR:-~/.claude}/CLAUDE.md` through the coordinator script of the active plugin, never from a download. If CLAUDE.md is a link that leads into `plugins/cache` or `plugins/marketplaces` of the configuration directory, write nothing and say where it leads: the cache cleanup and the marketplace update remove or replace what lies there. The script writes the plugin's own `docs/CLAUDE.md` block: in `preserve` style when a `CLAUDE-omc.md` companion exists (the file-split layout that Step 4 accepts), so the companion is updated and `CLAUDE.md` keeps its import; otherwise in `overwrite` style (`global`), so the text of the file outside the OMC block stays and the OMC block is written inline in CLAUDE.md. It runs with `CLAUDE_CONFIG_DIR` set to the normalized configuration directory (`$C`), so it reads the same profile as the diagnostics. If a `CLAUDE-omc.md` companion has content outside its OMC block or no single managed block at all, the block refuses and writes nothing rather than replace that content. If `CLAUDE.md` ends inside an open code fence, HTML comment, or raw HTML block while a companion exists, the block refuses as well: the coordinator appends the companion import after that block, where it would not load. If `CLAUDE.md` names a `CLAUDE-*.md` companion other than a direct `CLAUDE-omc.md` (a different name, case variant, or path-qualified import), the block refuses and writes nothing: the coordinator can only keep the `CLAUDE-omc.md` split, and an inline OMC block beside that import would load both versions. The block also binds the script to the plugin root the diagnostics read (`CLAUDE_PLUGIN_ROOT` when it exists or is a managed-cache path, otherwise an existing `OMC_PLUGIN_ROOT`; if neither is usable, setup keeps its cache resolution and also prefers a newer complete version of the current profile's cache over its own package); when that root lies outside the managed plugin cache, setup repairs with it instead of a registered cache installation, and a missing managed-cache root keeps the current profile's cache policy, so the version written is the one the diagnostics compare. The script backs up an existing file before it changes it, and its `Coordinator backup:` lines give each path. The script refuses a symlinked target. The script refuses a symlinked target. It does not install the optional `wiki` skill, so an existing skill in the configuration directory is left untouched. Run this block whole, in one Bash call:
```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/omc-doctor" "${OMC_PLUGIN_ROOT:-}/skills/omc-doctor"; do [ -f "$H/config-dir.sh" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] || exit 1; H="$N/oh-my-claude-sisyphus/skills/omc-doctor"; }; . "$H/config-dir.sh" || exit 1
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/omc-doctor" "${OMC_PLUGIN_ROOT:-}/skills/omc-doctor"; do [ -f "$H/locate.sh" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] || exit 1; H="$N/oh-my-claude-sisyphus/skills/omc-doctor"; }; . "$H/locate.sh" "${CLAUDE_PLUGIN_ROOT}" || exit 1
if ! node - "$C" "$C/CLAUDE.md" "$S" <<'NODE'
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
(async () => {
const [configDir, file, scriptPath] = process.argv.slice(2);
const instructions = require(path.join(path.dirname(scriptPath), 'provider', 'lib', 'instructions.cjs'));
const pluginRoot = path.dirname(path.dirname(scriptPath));
const { analyzeLegacyClaudeMd } = await import(pathToFileURL(path.join(pluginRoot, 'dist', 'installer', 'claude-md-analysis.js')).href);
let configDirReal = path.resolve(configDir);
try { configDirReal = fs.realpathSync(configDir); } catch {}
const defaultCompanion = path.resolve(configDirReal, 'CLAUDE-omc.md');
const IMPORT_REFUSAL = 'it imports a CLAUDE-*.md companion other than the direct CLAUDE-omc.md of this directory or contains unmigrated legacy OMC instructions, which this repair cannot migrate safely; an inline OMC block would load beside that content. Move or remove the import or migrate the legacy guide to a managed OMC block, then retry.';
const refuse = (reason) => { process.stderr.write(`Refusing CLAUDE.md: ${reason}\n`); process.exit(1); };
const lstatPresent = (target) => { try { fs.lstatSync(target); return true; } catch { return false; } };
let endsHidden = false;
const stripCode = (text) => {
  const lines = text.replace(/\r\n|\r/g, '\n').split('\n');
  const active = [];
  const breakBlock = () => { if (active.length && active[active.length - 1] != '') active.push(''); };
  const defRe = /^ {0,3}\[(?!\s*\])(?:\\.|[^[\]\\])+\]: *(?:<[^>\n]*>|[^<\s][^\s]*)(?: +(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\([^()]*\)))? *$/;
  const defOpenRe = /^ {0,3}\[(?!\s*\])(?:\\.|[^[\]\\])+\]:[ \t]*$/;
  const defDestinationRe = /^ {0,3}(?:<[^>\n]*>|[^<\s][^\s]*)[ \t]*$/;
  const defDestinationWithTitleRe = /^ {0,3}(?:<[^>\n]*>|[^<\s][^\s]*)[ \t]+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\([^()]*\))[ \t]*$/;
  const defTitleRe = /^ {0,3}(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\([^()]*\))[ \t]*$/;
  const fenceSource = (line) => line.replace(/^(?: {0,3}(?:>|[*+-](?=[ \t])|\d{1,9}[.)](?=[ \t]))[ \t]?)+/, '');
  const fenceCloser = (line, fence) => {
    const source = fence.container
      ? (() => { const stripped = fenceSource(line); return stripped.slice(Math.min(stripped.length - stripped.trimStart().length, fence.column)); })()
      : line;
    return source.match(/^ {0,3}([~`]+)[ \t]*$/);
  };
  const inFenceContainer = (line, fence) => {
    if (/^[ \t]*$/.test(line)) return !fence.quoteDepth;
    if (fence.listColumn >= 0 && indentWidth(fence.quoteDepth ? line.replace(/^(?: {0,3}>[ \t]?)+/, '') : line) < fence.listColumn) return false;
    const source = fenceSource(line);
    if (fence.quoteDepth) {
      const depth = (line.slice(0, line.length - source.length).match(/>/g) || []).length;
      if (depth < fence.quoteDepth) return false;
    }
    return source != line || line.length - line.trimStart().length >= fence.column;
  };
  const fenceListBreak = (line, fence) => {
    if (fence.listColumn < 0) return false;
    const body = line.replace(/^(?: {0,3}>[ \t]?)+/, '');
    const marker = body.match(/^( {0,3})(?:[*+-]|\d{1,9}[.)])[ \t]/);
    return Boolean(marker) && marker[1].length < fence.listColumn;
  };
  const markerInfo = (line) => {
    const body = line.replace(/^(?: {0,3}>[ \t]?)+/, '');
    const marker = body.match(/^([ \t]*)((?:[*+-])|(?:\d{1,9}[.)]))([ \t]+)/);
    if (!marker) return null;
    let indent = 0;
    for (const character of marker[1]) indent += character == '\t' ? 4 : 1;
    return { indent, contentCol: indent + marker[2].length + marker[3].length };
  };
  const containerKey = (line) => {
    const quote = (line.match(/^(?: {0,3}>[ \t]?)+/) || [''])[0];
    const marker = markerInfo(line);
    return `${(quote.match(/>/g) || []).length}:${marker ? marker.indent : -1}`;
  };
  const listStartOf = (line) => markerInfo(line) != null;
  const headingLine = (line) => {
    const body = fenceSource(line);
    return /^ {0,3}#{1,6}(?:[ \t]|$)/.test(body) || /^ {0,3}(?:(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,}|-+|=+) *$/.test(body);
  };
  const blankLine = (line) => /^[ \t]*$/.test(fenceSource(line));
  const itemMarkerIndent = (line) => {
    const marker = markerInfo(line);
    return marker ? marker.indent : -1;
  };
  const itemContentColumn = (line) => {
    const marker = markerInfo(line);
    return marker ? marker.contentCol : -1;
  };
  const indentWidth = (line) => {
    let width = 0;
    for (const character of line.match(/^[ \t]*/)[0]) width += character == '\t' ? 4 : 1;
    return width;
  };
  const deindentLine = (line) => {
    if (currentItemCol <= 0) return line;
    const quote = (line.match(/^(?: {0,3}>[ \t]?)+/) || [''])[0];
    const rest = line.slice(quote.length);
    let remove = 0, width = 0;
    while (remove < rest.length && width < currentItemCol) {
      if (rest[remove] === ' ') width += 1;
      else if (rest[remove] === '\t') width += 4;
      else break;
      remove += 1;
    }
    return quote + rest.slice(remove);
  };
  const codeIndented = (line) => indentWidth(line) >= (currentItemCol >= 0 ? currentItemCol + 4 : 4);
  const itemEnded = (line) => {
    if (currentItemCol < 0) return false;
    const body = fenceSource(line);
    return !/^[ \t]*$/.test(body) && indentWidth(body) < currentItemCol;
  };
  const openFence = (line) => {
    if (comment) return false;
    const fenceLine = fenceSource(line);
    const open = fenceLine.match(/^ {0,3}(`{3,}|~{3,})/);
    if (!open || (open[1][0] == '`' && fenceLine.slice(open[0].length).includes('`'))) return false;
    inParagraph = false;
    code = 0;
    tag = null;
    const prefix = line.slice(0, line.length - fenceLine.length);
    const bodyLine = line.replace(/^(?: {0,3}>[ \t]?)+/, '');
    const listMarker = bodyLine.match(/^( {0,3})(?:[*+-]|\d{1,9}[.)])[ \t]/);
    const column = line.length - fenceLine.length + fenceLine.indexOf(open[1]);
    const inherited = !listMarker && currentItem >= 0 && line.length - line.trimStart().length > currentItem;
    fence = { marker: open[1], container: fenceLine != line || inherited, quoteDepth: (prefix.match(/>/g) || []).length, column, listColumn: inherited ? currentItemCol : listMarker ? column - (line.length - bodyLine.length) : -1 };
    breakBlock();
    return true;
  };
  const openRaw = (line) => {
    if (inParagraph && !line.startsWith('<')) return false;
    const raw = !comment && line.match(/^ {0,3}<(pre|script|style|textarea)(?=[\s>]|$)/i);
    if (!raw) return false;
    inParagraph = false;
    code = 0;
    tag = null;
    rawTag = raw[1].toLowerCase();
    rawTagItem = itemMarkerIndent(line) >= 0 ? itemMarkerIndent(line) : currentItem;
    if (new RegExp(`</${rawTag}>`, 'i').test(line.slice(raw[0].length))) { rawTag = null; rawTagItem = -1; }
    breakBlock();
    return true;
  };
  const containerContinues = (line) => Number(containerKey(line).split(':')[0]) >= lastDepth;
  let lastKey = '';
  let lastDepth = 0;
  let inParagraph = false;
  let inIndented = false;
  let defLines = 0;
  let fence = null;
  let comment = false;
  let commentItem = false;
  let commentOwner = null;
  let code = 0;
  let tag = null;
  let rawTag = null;
  let rawTagItem = -1;
  const itemStack = [];
  let currentItem = -1;
  let currentItemCol = -1;
  let rawUntil = null;
  let rawUntilItem = -1;
  let rawBlock = false;
  let rawBlockItem = -1;
  const withoutComments = (line) => {
    let out = '';
    let at = 0;
    while (at < line.length) {
      if (tag) {
        const start = at;
        let quote = tag.quote;
        let end = at;
        while (end < line.length && !(line[end] === '>' && !quote)) {
          const character = line[end];
          if (quote) { if (character === quote) quote = ''; }
          else if (character === '"' || character === "'") quote = character;
          end += 1;
        }
        if (line[end] === '>') {
          out += line.slice(start, end + 1);
          at = end + 1;
          tag = null;
          continue;
        }
        out += line.slice(start);
        tag.quote = quote;
        return out;
      }
      if (comment) {
        const end = line.indexOf('-->', at);
        if (end < 0) return out;
        comment = false;
        commentItem = false;
        commentOwner = null;
        at = end + 3;
        continue;
      }
      if (code) {
        let close = -1;
        for (let i = at; i < line.length;) {
          if (line[i] === '`') {
            let j = i;
            while (j < line.length && line[j] === '`') j += 1;
            if (j - i === code) { close = j; break; }
            i = j;
          } else i += 1;
        }
        if (close < 0) return out + line.slice(at);
        out += line.slice(at, close);
        at = close;
        code = 0;
        continue;
      }
      if (line[at] === '\\' && at + 1 < line.length) {
        out += line.slice(at, at + 2);
        at += 2;
        continue;
      }
      if (line[at] === '<' && /^<\/?[a-z][\w:-]*/i.test(line.slice(at))) {
        let end = at + 1;
        let quote = '';
        while (end < line.length && !(line[end] === '>' && !quote)) {
          const character = line[end];
          if (quote) { if (character === quote) quote = ''; }
          else if (character === '"' || character === "'") quote = character;
          end += 1;
        }
        if (line[end] === '>') { out += line.slice(at, end + 1); at = end + 1; continue; }
        out += line.slice(at);
        tag = { quote };
        return out;
      }
      if (line.startsWith('<!-->', at)) { at += 5; continue; }
      if (line.startsWith('<!--->', at)) { at += 6; continue; }
      if (line.startsWith('<!--', at)) {
        const end = line.indexOf('-->', at + 4);
        if (end >= 0) { at = end + 3; continue; }
        if (fenceSource(line.slice(0, at)).trim() === '') { comment = true; return out; }
        out += line.slice(at, at + 4);
        at += 4;
        continue;
      }
      if (line[at] === '`') {
        let end = at;
        while (end < line.length && line[end] === '`') end += 1;
        code = end - at;
        out += line.slice(at, end);
        at = end;
        continue;
      }
      out += line[at];
      at += 1;
    }
    return out;
  };
  for (let line of lines) {
    if (rawTag) {
      const indent = itemMarkerIndent(line);
      const sibling = rawTagItem >= 0 && indent >= 0 && indent <= rawTagItem;
      if (!sibling && !itemEnded(line) && containerContinues(line)) {
        if (new RegExp(`</${rawTag}>`, 'i').test(line)) { rawTag = null; rawTagItem = -1; }
        continue;
      }
      rawTag = null;
      rawTagItem = -1;
    }
    if (rawUntil) {
      const indent = itemMarkerIndent(line);
      const sibling = rawUntilItem >= 0 && indent >= 0 && indent <= rawUntilItem;
      if (sibling || itemEnded(line) || !containerContinues(line)) { rawUntil = null; rawUntilItem = -1; }
      else {
        const end = rawUntil.exec(line);
        if (!end) continue;
        rawUntil = null;
        rawUntilItem = -1;
        line = line.slice(end.index + end[0].length);
        if (!line) continue;
      }
    }
    if (rawBlock) {
      const indent = itemMarkerIndent(line);
      const sibling = rawBlockItem >= 0 && indent >= 0 && indent <= rawBlockItem;
      if (/^[ \t]*$/.test(line) || sibling || itemEnded(line)) { rawBlock = false; rawBlockItem = -1; }
      else continue;
    }
    if (fence) {
      const inContainer = !fence.container || (!fenceListBreak(line, fence) && inFenceContainer(line, fence));
      const close = inContainer ? fenceCloser(line, fence) : null;
      if (close && close[1].startsWith(fence.marker)) { fence = null; continue; }
      // A line that leaves the fence's container ends the container and the fence; the line itself is read again below.
      if (inContainer) continue;
      fence = null;
    }
    if (defLines) {
      const definition = defLines === 2
        ? defDestinationRe.test(line) || defDestinationWithTitleRe.test(line)
        : defTitleRe.test(line);
      defLines = !definition ? 0 : defLines === 2 && !defDestinationWithTitleRe.test(line) ? 1 : 0;
      if (definition) continue;
    }
    // An inline-code span cannot continue across a blank line, a heading, a thematic break, a Setext underline, or a new container or list item.
    const blockLine = headingLine(deindentLine(line));
    const key = containerKey(line);
    const depth = Number(key.split(':')[0]);
    const marker = markerInfo(line);
    const rawBlankLine = /^[ \t]*$/.test(line);
    let newItem = false;
    if (!rawBlankLine) {
      const bodyIndent = indentWidth(line.replace(/^(?: {0,3}>[ \t]?)+/, ''));
      if (marker) {
        while (itemStack.length && itemStack[itemStack.length - 1].contentCol > marker.indent) itemStack.pop();
        const base = itemStack.length ? itemStack[itemStack.length - 1].contentCol : 0;
        if (marker.indent - base <= 3) {
          itemStack.push({ markerCol: marker.indent, contentCol: marker.contentCol });
          newItem = true;
        }
      } else {
        while (itemStack.length && itemStack[itemStack.length - 1].markerCol >= bodyIndent) itemStack.pop();
      }
      currentItem = itemStack.length ? itemStack[itemStack.length - 1].markerCol : -1;
      currentItemCol = itemStack.length ? itemStack[itemStack.length - 1].contentCol : -1;
    }
    if (!rawBlankLine) {
      if (commentItem && !itemStack.includes(commentOwner)) { comment = false; commentItem = false; commentOwner = null; }
      if (newItem && commentItem) { comment = false; commentItem = false; commentOwner = null; }
      if (depth < lastDepth) { comment = false; commentItem = false; commentOwner = null; code = 0; tag = null; }
      else if (key != lastKey) { code = 0; tag = null; }
      lastDepth = depth;
      lastKey = key;
    } else if (comment && depth < lastDepth) {
      comment = false;
      commentItem = false;
      commentOwner = null;
    }
    if (code && (/^[ \t]*$/.test(line) || blockLine || newItem)) code = 0;
    if (tag && (/^[ \t]*$/.test(line) || blockLine || newItem)) tag = null;
    // A fenced code block interrupts a paragraph, so its opener is read before an open inline-code span suppresses blocks.
    if (openFence(line)) continue;
    const rawBlank = /^[ \t]*$/.test(line);
    const rawIndented = codeIndented(line);
    // HTML blocks of types 1-6 interrupt a paragraph, so they are read before an open inline-code span suppresses blocks.
    if (openRaw(line)) continue;
    // A block that ends mid-line leaves a suffix that can open another block of its own: read it again.
    let restClaimed = false;
    for (;;) {
      if (comment) break;
      const pi = line.match(/^ {0,3}<\?/);
      const cdata = line.match(/^ {0,3}<!\[CDATA\[/i);
      const decl = line.match(/^ {0,3}<![A-Z]/i);
      const opener = pi || cdata || decl;
      if (!opener) break;
      const term = pi ? '?>' : cdata ? ']]>' : '>';
      if (inParagraph && line.indexOf(term, opener[0].length) < 0) break;
      inParagraph = false;
      code = 0;
      breakBlock();
      const end = line.indexOf(term, opener[0].length);
      if (end < 0) { rawUntil = pi ? /\?>/ : cdata ? /\]\]>/ : />/; rawUntilItem = currentItem; restClaimed = true; break; }
      line = line.slice(end + term.length);
      if (!line) { restClaimed = true; break; }
      if (openFence(line) || openRaw(line)) { restClaimed = true; break; }
    }
    if (restClaimed) continue;
    const blockTag = !comment && /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|meta|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[ ]+|\/?>|$)/i.test(line);
    if (blockTag && (!inParagraph || line.startsWith('<'))) { inParagraph = false; code = 0; tag = null; rawBlock = true; rawBlockItem = itemMarkerIndent(line) >= 0 ? itemMarkerIndent(line) : currentItem; breakBlock(); continue; }
    if (!comment && !code) {
      if (inIndented) {
        if (rawBlank || rawIndented) continue;
        inIndented = false;
        inParagraph = true;
      } else if (rawIndented && !inParagraph) {
        inIndented = true;
        breakBlock();
        continue;
      }
      if (!inParagraph && defOpenRe.test(line)) { breakBlock(); defLines = 2; continue; }
      if (!inParagraph && defRe.test(line)) { breakBlock(); continue; }
      if (!inParagraph && (/^ {0,3}<(?!script|pre|style|textarea)[a-z][\w-]*(?: +[a-zA-Z:_][\w.:-]*(?: *= *"[^"\n]*"| *= *'[^'\n]*'| *= *[^\s"'=<>`]+)?)*? *\/?>[ \t]*$/i.test(line) || /^ {0,3}<\/(?!script|pre|style|textarea)[a-z][\w-]*\s*>[ \t]*$/i.test(line))) { inParagraph = false; rawBlock = true; rawBlockItem = itemMarkerIndent(line) >= 0 ? itemMarkerIndent(line) : currentItem; breakBlock(); continue; }
    }
    const hadComment = comment;
    const stripped = withoutComments(line);
    if (!hadComment && comment && (newItem || currentItem >= 0)) { commentItem = true; commentOwner = itemStack.length ? itemStack[itemStack.length - 1] : null; }
    const contentLine = deindentLine(stripped);
    const blank = /^[ \t]*$/.test(stripped);
    const indented = codeIndented(stripped);
    if (inIndented) {
      if (blank || indented) continue;
      inIndented = false;
      inParagraph = true;
      active.push(contentLine);
      continue;
    }
    if (indented) {
      if (inParagraph) active.push(contentLine);
      else inIndented = true;
      continue;
    }
    if (blank) { inParagraph = false; active.push(stripped); continue; }
    active.push(contentLine);
    inParagraph = !/^ {0,3}#{1,6}(?:[ \t]|$)/.test(contentLine);
    if (blockLine) code = 0;
  }
  const stripInlineCode = (text) => {
    let out = '';
    for (let at = 0; at < text.length;) {
      if (text[at] === '\\' && at + 1 < text.length) {
        out += text.slice(at, at + 2);
        at += 2;
        continue;
      }
      if (text[at] === '<') {
        let end = -1;
        if (text.startsWith('<!-->', at)) end = at + 5;
        else if (text.startsWith('<!--->', at)) end = at + 6;
        else if (text.startsWith('<!--', at)) { const close = text.indexOf('-->', at + 4); if (close >= 0) end = close + 3; }
        else if (text.startsWith('<?', at)) { const close = text.indexOf('?>', at + 2); if (close >= 0) end = close + 2; }
        else if (/^<!\[CDATA\[/i.test(text.slice(at))) { const close = text.indexOf(']]>', at + 9); if (close >= 0) end = close + 3; }
        else if (/^<![A-Z]/i.test(text.slice(at))) { const close = text.indexOf('>', at + 2); if (close >= 0) end = close + 1; }
        else if (/^<\/?[a-z][\w:-]*/i.test(text.slice(at))) {
          let pos = at + 1, quote = '';
          while (pos < text.length && !(text[pos] === '>' && !quote)) {
            const character = text[pos];
            if (quote) { if (character === quote) quote = ''; }
            else if (character === '"' || character === "'") quote = character;
            pos += 1;
          }
          if (text[pos] === '>') end = pos + 1;
        }
        if (end > at) { out += text.slice(at, end); at = end; continue; }
      }
      if (text[at] === '`') {
        let end = at;
        while (end < text.length && text[end] === '`') end += 1;
        const len = end - at;
        let close = -1;
        for (let i = end; i < text.length;) {
          if (text[i] === '`') {
            let j = i;
            while (j < text.length && text[j] === '`') j += 1;
            if (j - i === len) { close = j; break; }
            i = j;
          } else i += 1;
        }
        if (close >= 0) { at = close; continue; }
        out += text.slice(at, end);
        at = end;
        continue;
      }
      out += text[at];
      at += 1;
    }
    return out;
  };
  const blocks = [];
  let block = [];
  const flushBlock = () => { if (block.length) { blocks.push(block.join('\n')); block = []; } };
  for (const line of active) {
    if (blankLine(line)) { flushBlock(); lastKey = ''; continue; }
    const key = containerKey(line);
    if (key != lastKey || listStartOf(line)) { flushBlock(); lastKey = key; }
    if (headingLine(line)) {
      flushBlock();
      blocks.push(line);
      continue;
    }
    block.push(line);
  }
  flushBlock();
  endsHidden = Boolean(fence || comment || rawTag || rawUntil);
  return blocks.map(stripInlineCode).join('\n');
};
const queue = [{ file: path.resolve(file), depth: 0 }];
const seen = new Set();
let rootReal = path.resolve(file);
try { rootReal = fs.realpathSync(file); } catch {}
while (queue.length) {
  const item = queue.shift();
  let real = item.file;
  try { real = fs.realpathSync(item.file); } catch {}
  if (seen.has(real)) continue;
  seen.add(real);
  let text = '';
  let hadBom = false;
  try {
    if (!fs.statSync(item.file).isFile()) continue;
    text = fs.readFileSync(item.file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) { hadBom = true; text = text.slice(1); }
  } catch { continue; }
  const baseDir = path.dirname(real);
  const analysis = analyzeLegacyClaudeMd(text);
  const hasLegacy = analysis.exactMatches.length > 0 || analysis.manualFindings.length > 0;
  if (real === rootReal) {
    if (analysis.manualFindings.length > 0 || (hadBom && hasLegacy)) refuse(IMPORT_REFUSAL);
  } else if (path.resolve(item.file) != defaultCompanion && (/<!--\s*OMC:(?:START|END|VERSION)\b/i.test(text) || hasLegacy)) {
    refuse(IMPORT_REFUSAL);
  }
  let scannedText = text;
  if (real === rootReal) {
    const companionPresent = lstatPresent(defaultCompanion);
    if (companionPresent) {
      stripCode(text);
      if (endsHidden) refuse('its content ends inside an open code fence, HTML comment, or raw HTML block, and the companion layout appends the @CLAUDE-omc.md import after that block, where it would not load; close the block in CLAUDE.md, then retry.');
    }
    const drop = analysis.markers.managedRanges.map((range) => [range.start, range.end]);
    for (const match of analysis.exactMatches) drop.push([match.start, match.end]);
    const generatedHeaders = new Set(['<!-- User customizations -->', '<!-- User customizations (recovered from corrupted markers) -->']);
    for (let index = 1; index < analysis.markers.lines.length; index += 1) {
      const header = analysis.markers.lines[index];
      const separator = analysis.markers.lines[index - 1];
      if (!generatedHeaders.has(header.text) || separator.text != '') continue;
      if (analysis.markers.managedRanges.some((range) => range.end === separator.start)) drop.push([separator.start, header.eolEnd]);
    }
    const markerLines = analysis.markers.lines;
    const importBlocks = [];
    for (let index = 0; index + 2 < markerLines.length; index += 1) {
      if (markerLines[index].text === '<!-- OMC:IMPORT:START -->' && markerLines[index + 1].text === '@CLAUDE-omc.md' && markerLines[index + 2].text === '<!-- OMC:IMPORT:END -->') {
        importBlocks.push([markerLines[index].start, markerLines[index + 2].eolEnd]);
        index += 2;
      }
    }
    const outsideImportBlocks = importBlocks.filter(([start, end]) => analysis.markers.outsideRanges.some((outside) => start >= outside.start && end <= outside.end));
    for (const match of outsideImportBlocks) drop.push(match);
    drop.sort((left, right) => left[0] - right[0]);
    // Every cleaned range is a generated import block, so the coordinator keeps the original bytes.
    const alreadyOwned = importBlocks.length > 0 && drop.length === importBlocks.length;
    let rest = '';
    let at = 0;
    for (const [start, end] of drop) {
      if (start < at) continue;
      rest += text.slice(at, start);
      at = end;
    }
    rest += text.slice(at);
    if (companionPresent) {
      if (alreadyOwned && analysis.markers.managedRanges.length > 0) refuse('its preserve layout would retain a stale inline OMC block while only updating CLAUDE-omc.md, so the inline instructions would stay out of date; merge the inline block into CLAUDE-omc.md or repair CLAUDE.md by hand, then retry.');
      scannedText = alreadyOwned ? text : `${rest}${rest.length ? '\n\n' : ''}<!-- OMC:IMPORT:START -->\n@CLAUDE-omc.md\n<!-- OMC:IMPORT:END -->\n`;
      const projectedImports = instructions.instructionImports(scannedText, baseDir, process.env.HOME || os.homedir(), process.platform, null);
      if (!projectedImports.some((importPath) => path.resolve(baseDir, importPath) === defaultCompanion)) refuse('its companion layout removes the managed block and appends the @CLAUDE-omc.md import after content that keeps it from loading; close that block or repair CLAUDE.md by hand, then retry.');
    } else {
      scannedText = rest;
    }
  }
  const prose = stripCode(scannedText);
  for (const raw of prose.match(/\S+/g) || []) {
    const token = raw.replace(/^[([{]+/, '').replace(/[()[\]{}.,;:!?'"?]+$/, '');
    if (token.startsWith('@') || !/CLAUDE-.*\.md$/i.test(token)) continue;
    if ((token === 'CLAUDE-omc.md' || token === '@CLAUDE-omc.md') && path.resolve(baseDir, 'CLAUDE-omc.md') === defaultCompanion) continue;
    refuse(IMPORT_REFUSAL);
  }
  if (item.depth >= 4) continue;
  const notes = [];
  const imports = instructions.instructionImports(scannedText, baseDir, process.env.HOME || os.homedir(), process.platform, notes);
  if (notes.length) {
    if (!notes.every((note) => note.includes('inline markup'))) refuse(IMPORT_REFUSAL);
    const normalized = prose.split('\n').map((line) => line.replace(/^(?: {0,3}>[ \t]?)+/, '')).join('\n');
    for (const match of normalized.matchAll(/(?:^|(?<=[\s(*_\[]))@(\S+)/g)) {
      const token = `@${match[1]}`.replace(/[()[\]{}.,;:!?'"*_~`]+$/, '');
      if (token === '@CLAUDE-omc.md' && path.resolve(baseDir, 'CLAUDE-omc.md') === defaultCompanion) continue;
      refuse(IMPORT_REFUSAL);
    }
  }
  for (const importPath of imports) {
    const targetPath = path.resolve(importPath);
    let resolvedTarget = targetPath;
    try { resolvedTarget = fs.realpathSync(targetPath); } catch {}
    const base = resolvedTarget.split(/[\\/]/).pop();
    if (/^CLAUDE-.*\.md$/i.test(base)) {
      if (targetPath === defaultCompanion && base === 'CLAUDE-omc.md') {
        queue.push({ file: targetPath, depth: item.depth + 1 });
        continue;
      }
      refuse(IMPORT_REFUSAL);
    }
    queue.push({ file: targetPath, depth: item.depth + 1 });
  }
}
})().catch((error) => refuse(`the guard could not finish reading it${error && error.message ? `: ${error.message}` : ''}; fix that and retry.`));
NODE
then exit 1; fi
STYLE=overwrite; if [ -e "$C/CLAUDE-omc.md" ] || [ -L "$C/CLAUDE-omc.md" ]; then STYLE=preserve; fi
if [ -f "$C/CLAUDE-omc.md" ] && [ ! -L "$C/CLAUDE-omc.md" ] && ! awk '{ sub(/\r$/, ""); if ($0 ~ /^<!-- OMC:START -->$/) { if (inblock || seen) bad = 1; inblock = 1; seen = 1; next } if ($0 ~ /^<!-- OMC:END -->$/) { if (!inblock) bad = 1; inblock = 0; next } if (!inblock && $0 !~ /^[[:space:]]*$/) bad = 1 } END { if (inblock) bad = 1; exit bad ? 1 : 0 }' "$C/CLAUDE-omc.md"; then echo "Refusing CLAUDE-omc.md: it has content outside its OMC block (or no single managed block), so preserve mode would replace it; merge that content into CLAUDE.md or remove it, then retry." >&2; exit 1; fi
export OMC_SETUP_DOCTOR_REPAIR=1
CLAUDE_ROOT_MANAGED=0; CLAUDE_ROOT_SELECTED=
if [ -n "${CLAUDE_PLUGIN_ROOT:-}" ]; then
  CLAUDE_ROOT_SELECTED=$(printf '%s' "$CLAUDE_PLUGIN_ROOT" | sed 's|[\\/][\\/]*$||')
  CLAUDE_ROOT_MANAGED=$(node - "$C/plugins/cache/omc/oh-my-claudecode" "$CLAUDE_ROOT_SELECTED" <<'NODE'
const path = require('node:path');
const [cacheDir, root] = process.argv.slice(2);
const text = root.replace(/[\\/]+$/, '');
const inside = path.relative(path.resolve(cacheDir), path.resolve(text));
const managed = inside === '' || (inside && !inside.startsWith('..') && !path.isAbsolute(inside)) || /\/plugins\/cache\/omc\/oh-my-claudecode\/\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(text.replace(/\\/g, '/'));
process.stdout.write(managed ? '1' : '0');
NODE
)
fi
if [ -n "$CLAUDE_ROOT_SELECTED" ] && { [ -d "$CLAUDE_ROOT_SELECTED" ] || [ "$CLAUDE_ROOT_MANAGED" = 1 ]; }; then export OMC_SETUP_DOCTOR_ROOT="$CLAUDE_ROOT_SELECTED"; elif [ -n "${OMC_PLUGIN_ROOT:-}" ] && [ -d "$OMC_PLUGIN_ROOT" ]; then export OMC_SETUP_DOCTOR_ROOT="$OMC_PLUGIN_ROOT"; else unset OMC_SETUP_DOCTOR_ROOT; fi
CLAUDE_CONFIG_DIR="$C" bash "$(dirname "$(dirname "$S")")/scripts/setup-claude-md.sh" global "$STYLE"
```
Report the script's output as it is: its `Coordinator backup:` lines name the backups. If it exits with 1, do not retry it and do not copy or write CLAUDE.md by hand; its `Coordinator rollback path:` lines say what it restored.


## fix-legacy-curl-content

The fix for legacy agents, commands or skills installed by curl (the rule of "Fix: Legacy Curl-Installed Content" in the skill):

**Legacy content guard**: Diagnostics do not authorize deletion or setup changes. Before moving anything, record the exact target, its ownership evidence, and its contents (a file list of what is being moved and why).
Do not move entire `agents/`, `commands/`, or `skills/` roots to resolve a mixed installation. Never touch `agents/` or `skills/` roots containing any file that is not a verified OMC payload (those roots hold user custom agents and skills); with any such file present, report the mixed installation instead of fixing it.
The only allowed cleanup is a reversible move (`mv`) to a sibling backup that does not exist yet, `<name>.bak-<UTC time>-<pid>`, made by `K` below, which stops when that name exists (a fixed `.bak` name is replaced or nested into by a second run); deletion (`rm -rf`, `rm`) is never allowed. Move a whole root only when every file inside matches a name shipped in the active plugin's own `agents/`, `commands/`, or `skills/` directory. A `commands/` root that also holds a custom (non-OMC) file is not moved as a whole: move only the individually verified OMC-owned files into one new backup directory (`K commands <file>...`) and leave every other file in place. An `agents/` or `skills/` root that holds a custom file is only reported, as stated above: nothing in it is moved.

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/omc-doctor" "${OMC_PLUGIN_ROOT:-}/skills/omc-doctor"; do [ -f "$H/config-dir.sh" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] || exit 1; H="$N/oh-my-claude-sisyphus/skills/omc-doctor"; }; . "$H/config-dir.sh" || exit 1
# Backup first (optional - ask user): K moves "$C/<name>", or only the files listed after it, to a new "$C/<name>.bak-<UTC time>-<pid>" (a name that is a link is moved as the link, and refused when files are listed)
K() { D="$C/$1.bak-$(date -u +%Y%m%d%H%M%S)-$$"; [ ! -e "$D" ] && [ ! -L "$D" ] || { echo "Nothing moved: $D exists" >&2; return 1; }; if [ $# -eq 1 ]; then mv -- "$C/$1" "$D"; else N=$1; shift; [ ! -L "$C/$N" ] || { echo "Nothing moved: $C/$N is a link, so the files in it are not in this configuration directory" >&2; return 1; }; mkdir -- "$D" && ( cd -- "$C/$N" && mv -n -- "$@" "$D"/ ); fi; }
# K agents
# K commands
# K skills
# K commands deepsearch.md
# Never rm -rf here: the only allowed form is the reversible move above, after the guards above
```

**Note**: Only move (never delete) if these contain oh-my-claudecode-related files. If user has custom agents/commands/skills, warn them and ask before moving.

## step-10

The load check of Step 10, printed by the skill with this section, and the diagnosis of its output.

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

## step-5

The Ralph checks of Step 5, printed by the skill with this section (the rule for what the printed text means stays in the skill):

```bash
node --version || echo "Node for Ralph: MISSING"
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/omc-doctor" "${OMC_PLUGIN_ROOT:-}/skills/omc-doctor"; do [ -f "$H/config-dir.sh" ] && break; H=; done; [ -n "$H" ] || { command -v node >/dev/null 2>&1 && { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && H="$N/oh-my-claude-sisyphus/skills/omc-doctor"; }; }; if [ -n "$H" ] && [ -f "$H/config-dir.sh" ]; then . "$H/config-dir.sh"; else C="${CLAUDE_CONFIG_DIR:-}"; case "$C" in *[![:space:]]*);; *) C="${OMC_CLAUDE_CONFIG_DIR:-}";; esac; C=${C#"${C%%[![:space:]]*}"}; C=${C%"${C##*[![:space:]]}"}; case "$C" in '') C=$HOME/.claude;; '~') C=$HOME;; '~/'*|'~\'*) C=$HOME/${C#??};; esac; case $C in [A-Za-z]:[/\\]*|\\*|//[!/]*);; *) case $C in /*);; *) L=$(pwd -P 2>/dev/null) || { echo "omc-doctor: current directory no longer exists" >&2; exit 1; }; C=$L/$C;; esac; O=; R=$C; while [ -n "$R" ]; do P=${R%%/*}; case $R in */*) R=${R#*/};; *) R=;; esac; case $P in ''|.);; ..) case $O in ''|*/..) case $C in /*);; *) O=$O/..;; esac;; *) O=${O%/*};; esac;; *) O=$O/$P;; esac; done; case $C in /*) C=${O:-/};; *) C=${O#/}; C=${C:-.};; esac;; esac; fi
mkdir -p "$C" 2>/dev/null
touch "$C/.omc-write-probe" 2>/dev/null && rm -f "$C/.omc-write-probe" && echo "Config dir writable" || echo "Config dir NOT writable"
```

## report-issue

The user can paste this text into the issue report. The block prints the versions, the install channel, the system, the results of the checks above and the last rows of the crash journal, with paths, addresses and secrets removed; nothing is sent.

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/omc-doctor" "${OMC_PLUGIN_ROOT:-}/skills/omc-doctor"; do [ -f "$H/locate.sh" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] || exit 1; H="$N/oh-my-claude-sisyphus/skills/omc-doctor"; }; . "$H/locate.sh" "${CLAUDE_PLUGIN_ROOT}" || exit 1
node "$S" report
```

## step-5

The Ralph checks of Step 5, printed by the skill with this section (the rule for what the printed text means stays in the skill):

```bash
node --version || echo "Node for Ralph: MISSING"
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/omc-doctor" "${OMC_PLUGIN_ROOT:-}/skills/omc-doctor"; do [ -f "$H/config-dir.sh" ] && break; H=; done; [ -n "$H" ] || { command -v node >/dev/null 2>&1 && { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && H="$N/oh-my-claude-sisyphus/skills/omc-doctor"; }; }; if [ -n "$H" ] && [ -f "$H/config-dir.sh" ]; then . "$H/config-dir.sh"; else C="${CLAUDE_CONFIG_DIR:-}"; case "$C" in *[![:space:]]*);; *) C="${OMC_CLAUDE_CONFIG_DIR:-}";; esac; C=${C#"${C%%[![:space:]]*}"}; C=${C%"${C##*[![:space:]]}"}; case "$C" in '') C=$HOME/.claude;; '~') C=$HOME;; '~/'*|'~\'*) C=$HOME/${C#??};; esac; case $C in [A-Za-z]:[/\\]*|\\*|//[!/]*);; *) case $C in /*);; *) L=$(pwd -P 2>/dev/null) || { echo "omc-doctor: current directory no longer exists" >&2; exit 1; }; C=$L/$C;; esac; O=; R=$C; while [ -n "$R" ]; do P=${R%%/*}; case $R in */*) R=${R#*/};; *) R=;; esac; case $P in ''|.);; ..) case $O in ''|*/..) case $C in /*);; *) O=$O/..;; esac;; *) O=${O%/*};; esac;; *) O=$O/$P;; esac; done; case $C in /*) C=${O:-/};; *) C=${O#/}; C=${C:-.};; esac;; esac; fi
mkdir -p "$C" 2>/dev/null
touch "$C/.omc-write-probe" 2>/dev/null && rm -f "$C/.omc-write-probe" && echo "Config dir writable" || echo "Config dir NOT writable"
```

## sqlite

The SQLite engine check (the full-text, code and semantic indexes) of Step 5, printed by the skill with this section, and the diagnosis of its output.

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/omc-doctor" "${OMC_PLUGIN_ROOT:-}/skills/omc-doctor"; do [ -f "$H/locate.sh" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] || exit 1; H="$N/oh-my-claude-sisyphus/skills/omc-doctor"; }; . "$H/locate.sh" "${CLAUDE_PLUGIN_ROOT}" || exit 1
node "$S" sqlite
```

**Diagnosis**:
- If it prints `sqlite: better-sqlite3 has FTS5`: OK
- If it prints `sqlite: node:sqlite serves the indexes`: OK - the indexes work on the built-in engine; the next line is the rebuild command for better-sqlite3 (optional)
- If it prints `sqlite: no engine has FTS5`: WARN - the full-text, code and semantic indexes are off until the next line's rebuild command is run (it needs a C compiler and the Node headers)
