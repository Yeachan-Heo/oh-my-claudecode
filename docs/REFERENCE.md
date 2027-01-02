# Reference Documentation

Complete reference for oh-my-claudecode. For quick start, see the main [README.md](../README.md).

The plugin ships agents, skills, command files, and one configured MCP server. Agent and skill counts are in the section headings below.

---

## Table of Contents

- [Installation](#installation)
- [Configuration](#configuration)
- [Runtime storage and goal artifacts](#runtime-storage-and-goal-artifacts)
- [Plugin directory flags](#plugin-directory-flags)
- [CLI Commands: ask/team/session](#cli-commands-askteamsession)
- [CLI Commands: refine](#cli-commands-refine)
- [CLI Commands: review](#cli-commands-review)
- [Rate limit auto-resume (omc wait)](#rate-limit-auto-resume-omc-wait)
- [Legacy MCP Team Runtime Tools (Deprecated)](#legacy-mcp-team-runtime-tools-deprecated-opt-in-only)
- [Agents (19 Total)](#agents-19-total)
- [Goal Workflow UX: `/goal`, Ralph, Team, Ultragoal](#goal-workflow-ux-goal-ralph-team-ultragoal)
- [Skills (199 Total)](#skills-199-total)
- [Slash Commands](#slash-commands)
- [Shipyard Methodology](./shipyard.md) — governed delivery & shared harness map
- [Claude Code `/goal` Adapter Design](#claude-code-goal-adapter-design)
- [Hooks System](#hooks-system)
- [Magic Keywords](#magic-keywords)
- [Platform Support](#platform-support)
- [Performance Monitoring](#performance-monitoring)
- [Session advisor (`omc advisor`)](#session-advisor-omc-advisor)
- [Pull request review consent and merge gate](#pull-request-review-consent-and-merge-gate)
- [Troubleshooting](#troubleshooting)
- [Changelog](#changelog)

---

## Installation

OMC has two supported public surfaces. Use the Claude Code plugin for in-session slash commands, hooks, agents, skills, and statusline behavior. Use the npm-installed `omc` CLI for terminal commands, setup/update automation, and CI-safe checks.

### Claude Code Plugin

```bash
# Step 1: Add the marketplace
/plugin marketplace add https://github.com/Yeachan-Heo/oh-my-claudecode

# Step 2: Install the plugin
/plugin install oh-my-claudecode
```

This integrates directly with Claude Code's plugin system and uses Node.js hooks.

### Terminal CLI

```bash
npm i -g oh-my-claude-sisyphus@latest
omc setup
```

> **Known npm warning:** npm may print `deprecated prebuild-install@7.1.3` during the CLI install.
> This currently comes from the upstream `better-sqlite3` native-addon dependency
> (`better-sqlite3 -> prebuild-install`); `prebuild-install@7.1.3` is still the latest
> published version, so there is no safe repo-side dependency bump or override to remove
> the warning yet. The warning is tracked in [#2913](https://github.com/Yeachan-Heo/oh-my-claudecode/issues/2913)
> and does not by itself mean the OMC CLI install failed.

The npm package exposes both `oh-my-claudecode` and `omc`; examples prefer `omc` unless troubleshooting needs the long alias. The CLI does not make in-session slash skills available by itself; install the plugin for `/oh-my-claudecode:autopilot`, `/oh-my-claudecode:ralph`, `/oh-my-claudecode:execute`, `/oh-my-claudecode:team`, and other interactive skills. A single word close to a command name (`omc udpate`; one edit for words up to 5 characters, two from 6) exits 1 with a `Did you mean` suggestion instead of starting Claude with that word as the prompt; `omc launch <word>` still starts Claude.

### Requirements

- [Claude Code](https://docs.anthropic.com/claude-code) installed
- One of:
  - **Claude Max/Pro subscription** (recommended for individuals)
  - **Anthropic API key** (`ANTHROPIC_API_KEY` environment variable)
- [Node.js](https://nodejs.org/) 20, 22, 23, 24, 25, or 26 (see `engines` in `package.json`)
- `jq` (needed by `/omc-setup`)
- `git`: run inside a git repository, or in a directory with an `.omc-workspace` marker; without one, SessionStart skips its state setup

---

## Configuration

### Project-Scoped Configuration (Recommended)

Configure omc for the current project only:

```
/oh-my-claudecode:omc-setup --local
```

- Creates `./.claude/CLAUDE.md` in your current project
- Configuration applies only to this project
- Won't affect other projects or global settings
- **Safe**: Preserves your global CLAUDE.md

### Global Configuration

Configure omc for all Claude Code sessions:

```
/oh-my-claudecode:omc-setup
```

- Creates `~/.claude/CLAUDE.md` globally
- Configuration applies to all projects
- **Default**: explicitly overwrites existing `~/.claude/CLAUDE.md`
- **Optional preserve mode**: keeps the base file, writes OMC to `~/.claude/CLAUDE-omc.md`, and lets `omc` force-load that companion config at launch while plain `claude` stays unchanged

#### Opt out of global CLAUDE.md management

If you maintain your own `~/.claude/CLAUDE.md` and do not want installs or updates to merge the OMC block into it, set `claudeMdEnabled` to `false` in `~/.claude/.omc-config.json`:

```json
{ "claudeMdEnabled": false }
```

- Default is `true`; only an explicit `false` opts out
- `omc install`, `omc update` and the global `/oh-my-claudecode:omc-setup` step then leave `~/.claude/CLAUDE.md` and `~/.claude/CLAUDE-omc.md` untouched and log a skip line
- `omc doctor` reports missing OMC markers as informational (legacy-guide and marker-structure warnings remain); SessionStart omits CLAUDE.md from its drift check, while other component drift notices still apply
- A `CLAUDE-omc.md` left by an earlier preserve-mode install is still loaded by `omc` launch; delete it if you no longer want it
- Project-scoped setup (`--local`) is unaffected
- Removing the key (or setting it to `true`) restores the default merge behavior on the next install, update or setup

### What Configuration Enables

| Feature           | Without     | With omc Config         |
| ----------------- | ----------- | ----------------------- |
| Agent delegation  | Manual only | Automatic based on task |
| Keyword detection | Disabled    | supported prompt triggers |
| Todo continuation | Basic       | Enforced completion     |
| Model routing     | Default     | Smart tier selection    |
| Skill composition | None        | Auto-combines skills    |

### Configuration Precedence

If both configurations exist, **project-scoped takes precedence** over global:

```
./.claude/CLAUDE.md  (project)   →  Overrides  →  ~/.claude/CLAUDE.md  (global)
```

For configurable skill reviews in deep-interview, ralplan, and omc-review, see [Quality Gates Configuration](quality-gates-configuration.md).

### Other config keys

- `autoUpgradePrompt` (`.omc-config.json`, default `true`): standalone installs only. `false` makes the update notice passive: it says `To update later, run: omc update`. Marketplace installs ignore it.
- `bashHistory` (`.omc-config.json`, default `true`): plugin only, not on Windows. Each Bash command that succeeds is appended to `~/.bash_history`. `false`, or `{ "enabled": false }`, stops it.
- `teleport.symlinkNodeModules` (default `true`): `omc teleport` links the parent repository's `node_modules` into a new worktree when `package.json` matches; `false` installs the dependencies instead.
- `omc teleport` on a GitHub pull request sets the push target of its worktree, so `git push` there sends fixes to the pull request's branch. The pull request's source repository is the target when you can push to it, or when the author allows maintainer edits and you can push to the parent repository. Otherwise the worktree is still created, no target is set, and a warning says why. A push target that an earlier checkout set for another branch that still exists stays, and the new worktree gets none. The command never pushes and never uses `--force`. Its git fetches and `ls-remote` set `GIT_TERMINAL_PROMPT=0`, so git does not ask in the terminal for an HTTPS password; the command fails instead.
- SDK sessions only (`createOmcSession`): `permissions.allowBash`, `permissions.allowEdit` and `permissions.allowWrite` leave their tool out of the pre-approved list when `false`. `features.continuationEnforcement` and `features.autoContextInjection` (both on by default) leave out the continuation prompt and the project context files of the system prompt when `false`. Claude Code ignores all of them. `features.lspTools` is described in [TOOLS.md](TOOLS.md#lsp).
- `requires` (`.claude/omc.jsonc`, project only; default unset): the names of the variables and programs the project needs, for example `{ "requires": { "env": ["STRIPE_API_KEY"], "bin": ["ffmpeg"] } }`. Names only: never write a value here. OMC prints these names when something is missing.

### Environment Variables

| Variable                   | Default              | Description                                                                                                                                                                                                                                                                 |
| -------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OMC_STATE_DIR`            | _(unset)_            | Centralized state directory. When set, OMC stores state at `$OMC_STATE_DIR/{project-id}/` instead of `{worktree}/.omc/`. This preserves state across worktree deletions. The project identifier is derived from the git remote URL (or, for a local-only repository, from the path of its main worktree). Every checkout of a repository (its main and linked worktrees) gets the same identifier, so they share one events database here. |
| `OMC_AFK_INCLUDE_USER_SETTINGS` | `0` | Set to `1` to load user-level settings and hooks in factory chain links and `omc ralph afk`; see the AFK settings note below. |
| `OMC_RALPH_WORKER_MODEL` | _(unset)_ | Model for the worker sessions of `omc ralph loop` when `--worker-model` is not given. The loop is registered only with `OMC_RALPH_LOOP=1`. |
| `OMC_RALPH_LOOP` | `0` | Set to `1` to register `omc ralph loop`: up to 20 iterations, each a fresh worker session and then a read-only reviewer session. A SHIP ends the loop only when `omc ralph verify` passes for that iteration: every PRD `feedbackCommand` must exit 0 (no baseline and no closeout record apply). Unset, the subcommand does not exist. |
| `OMC_RALPH_LOOP_SESSION_TIMEOUT_SECONDS` | `7200` | Time bound of one headless session of `omc ralph loop` and of `omc board run`, in whole seconds. `0` means no limit; the largest value is 2147483. A session over the bound is killed with its whole process tree and ends as a failure. The bound is new and applies to each session, not to the whole loop or run: a loop stops when one of its sessions runs past it, and a board run counts that attempt as failed, unless you set `0`. |
| `OMC_BOARD` | _(unset)_ | Set to `1` to register `omc board`, a task list that workers claim and `omc board run` works through within a USD budget. See [`omc board` (opt-in)](#omc-board-opt-in). |
| `OMC_PSM_PR_CONSENT` | _(unset)_ | Set to `1` so `psm.sh` reviews a pull request from outside the repository's collaborators, or one the precheck flags, read-only unless the user approves its exact commit and author. See [Review consent](#review-consent-psm-approve). |
| `OMC_SKILL_SCAN` | _(unset)_ | Set to `1` so a skill import runs [`omc skills scan`](#omc-skills-scan) on the downloaded file before the import decision. |
| `OMC_REVIEW_SUGGEST_UNITS` | _(unset)_ | Set to `1` so [`omc review plan`](#omc-review-plan) reports whether a change is large enough to split into review units. |
| `OMC_WORK_REFS` | _(unset)_ | Set to `1` to get a message when another live session on this computer has the same issue or pull request number in a repository of the same name, and at least one of the two works on it. Nothing is blocked. Plugin only. See [Work refs](./HOOKS.md#work-refs). |
| `OMC_PROCESS_REGISTRY` | _(unset)_ | Set to `1` to record the child processes OMC starts (council seats, language servers, and `omc ask` and `omc infer model run` runs under a Claude session, which are not recorded on Windows) for [`omc doctor processes`](#diagnose-installation-issues). Records written earlier are still listed. A record written in another PID namespace, or before the namespace field, is listed as `unknown` and is removed by a later registration once it is older than 30 days (by its `createdAt`, or the file's mtime when that is not a date); no process is ended. |
| `OMC_DAEMON_HANDOFF` | _(unset)_ | Set to `1` so that a background daemon moves to the installed OMC version after an update: an [`omc wait`](#rate-limit-auto-resume-omc-wait) daemon, a detached `omc event-watch start` daemon (see [Updates while running](./EVENT-WATCH.md#updates-while-running)) and a detached `omc pr-watch daemon start` daemon. Each checks that the new code loads, starts a successor with the same settings (an `omc wait` successor also gets the same list of waiting panes) and exits; pending events stay in their files. If the successor does not start, the old daemon keeps running. A foreground `omc wait` (not detached, so it takes no handoff) logs that a newer OMC is installed at most once per 24 hours and keeps polling. The reply listener (chat replies) moves the same way, with its cursors and state, after it waits up to 10 seconds for its work in progress to finish. A reply listener from before the update (its state records no version) is replaced once at session start by a detached process that the hook does not wait for. The old listener is stopped without waiting for its work: chat turns it is running or has queued (persona and Lark) are interrupted and not resumed, and text it accepted in the last 1.5 seconds before that replacement may be lost. If the successor does not start, it is tried once more; if that also fails, the next start takes over the cursors left on disk. A start with no failed replacement starts from zero cursors, as before. A foreground `omc wait` (`--foreground`) does not move; it writes to its log that it must be restarted. A foreground `omc event-watch` runs in the terminal and does not move either. At session start (plugin only), at most once every 24 hours, a message says how to restart a daemon whose record has no version: one started before the variable was set, which never moves by itself. After setting the variable, restart each running daemon that was started before it: `omc wait --stop` then `omc wait --start`, `omc event-watch stop` then `omc event-watch start` with the same options, and `omc pr-watch daemon stop` then `omc pr-watch daemon start`. Unset, `0` or any other value: a running daemon, the reply listener included, keeps its old code until you stop it and start it again. |
| `OMC_AGENT_CLI_UPDATE_CHECK` | `0` | Set to `1` so each `omc team` start records the agents it uses, and a detached check, started by a team start or a session start (not an off-record or lean one), at most once a day and at once for an agent the last check did not cover, reads the installed and latest version of each agent used in the last 30 days into `agent-cli-updates.json` in the OMC config directory. Claude Code is not checked here; it has its own update line. Off otherwise: team starts query and write nothing. `omc update --agents` also reads the versions; see [Update agent CLIs](#update-agent-clis). |
| `OMC_AGENT_CLI_AUTO_UPDATE` | `0` | Set to `1`, together with `OMC_AGENT_CLI_UPDATE_CHECK=1`, so that the check also updates an agent program that is out of date and not running, with the program's own update command. Its output goes to `agent-cli-updates.log` in the OMC config directory. Programs that are running, and programs another tool installed, are left alone. On Windows nothing is installed; the install command is printed. Off otherwise. See [Update agent CLIs](#update-agent-clis). |
| `OMC_UPDATE_REGISTRY_BASE` | `https://registry.npmjs.org` | Base URL of the npm registry that the update checks and the agent CLI version check read, as `<base>/<package>/latest`. A trailing `/` is removed. |
| `OMC_MEDIA_VIDEO_SPEECH`, `OMC_MEDIA_ASK_REMOTE`, `OMC_MEDIA_REMOTE` | _(unset)_ | Video speech, and the hold on a remote speech-to-text endpoint, of the prompt media hook. All three are described in [Media Frames](./TOOLS.md#media-frames). |
| `OMC_MEMORY_HISTORY` | `0` | Set to `1` to record the changes Claude Code makes to its memory files, for [`omc memory changes`](#omc-memory-changes-omc_memory_history1). Off by default: nothing is recorded, and the list shows only what was recorded before. |
| `OMC_PROFILES_DIR`         | `$XDG_CONFIG_HOME/claude-omc/profiles` | Root directory of the `omc profile` config directories (see [Profiles](#profiles-omc-profile)) |
| `OMC_BRIDGE_SCRIPT`        | _(auto-detected)_    | Path to the Python bridge script                                                                                                                                                                                                                                            |
| `OMC_MODEL_COST`           | `0` (off)            | Set to `1` to enable `omc model-cost`, the cost per model from CodexBar cost reports                                                                                                                                                                                         |
| `OMC_USAGE_REPORT`         | `0` (off)            | Set to `1` to enable `omc usage`, the token use and list-price cost by day, project, worktree, agent or model |
| `OMC_PARALLEL_EXECUTION`   | `true`               | Retired: it changes no agent. The config loader copies it into `features.parallelExecution`, which only the deprecated `omc info` command prints. Use `permissions.maxBackgroundTasks` instead (plugin only; it limits background calls, not foreground agents). |
| `OMC_CODEX_DEFAULT_MODEL`  | _(provider default)_ | Default model for Codex CLI workers                                                                                                                                                                                                                                         |
| `OMC_SECRET_HINT`          | `0`                  | Set to `1` to print the secret scanner hint of deepinit (Step 6) and the doctor (Step 9); unset or `0` prints nothing. The hint is printed by `scripts/omc-doctor.mjs secret-scan-hint` only when the repository shows no trace of a scanner (`.pre-commit-config.yaml`, git hooks, `.secrets.baseline`, `.gitleaks.toml`, husky or lefthook). |
| `OMC_GEMINI_DEFAULT_MODEL`       | _(provider default)_ | Default model for Gemini CLI workers                                                                                                                                                                                                                                    |
| `OMC_ANTIGRAVITY_DEFAULT_MODEL`  | _(provider default)_ | Default model for Antigravity CLI (`agy`) workers                                                                                                                                                                                                                       |
| `OMC_GROK_DEFAULT_MODEL`         | _(provider default)_ | Default model for Grok Build CLI workers                                                                                                                                                                                                                                |
| `OMC_LSP_TIMEOUT_MS`       | `15000`              | LSP timeout in positive whole milliseconds (maximum `2147483647`; invalid or out-of-range values use the default). Increase for large repos or slow language servers                                                                                                                                                                                            |
| `OMC_MIGRATE_LEGACY_STATE` | _(unset)_            | Set to `1` to enable one-shot legacy→session-scoped state migration on next read. See [Legacy state migration](#legacy-state-migration-omc_migrate_legacy_state) below.                                                                                                      |
| `OMC_SECRETS_HELPER` | _(unset)_ | Set to `1` to let OMC run the helper in `secrets.command` of `.omc-config.json` (see [Secrets helper](#secrets-helper-omc_secrets_helper)). Off by default. |
| `OMC_POLICY_SESSION_CHECK` | _(unset)_ | Set to `1` to show the `omc policy` drift notice at SessionStart, as a message for the user and never as model context (see [omc policy](#omc-policy)). Off by default. |
| `OMC_MISSION_BOARD_SERVE` | _(unset)_ | Set to `1` to allow `omc mission-board --serve`, which serves the live mission board over HTTP (`/`, `/snapshot`, `/events`; GET and HEAD only). Binds `127.0.0.1` by default; any other `--host` needs `--token`, and a request must send it as `Authorization: Bearer` or as the `token` query parameter. Unset, the command refuses to serve. |
| `OMC_DESKTOP` | _(unset)_ | Set to `1` to register `desktop_observe` and `desktop_act` (Linux X11 through AT-SPI; needs python3-gi, gir1.2-atspi-2.0 and xdotool for `click` and `key`). `desktop_act` clicks, types and sends keys on the desktop. Unset, the tools are not registered. See [TOOLS.md](TOOLS.md#desktop). |
| `OMC_GEOIP_DB` | _(unset)_ | Path to an MMDB database that `ip_lookup` reads as it is, when `OMC_ENABLE_TOOLS` names `geoip`. It must name an uncompressed MMDB file; any other file, a compressed one included, is refused as not an MMDB file. See [IP Lookup](./TOOLS.md#ip-lookup). |
| `OMC_AGENT_REMINDER` | _(unset)_ | Set to `1` to show, once per session, a reminder that a wider search can go to an agent. It is shown after more than ten searches by the main session (`Grep`, `Glob`, `WebFetch`, `WebSearch`), while the main session has not called `Agent` or `Task` yet. Subagent calls are skipped and not counted. It stays once per session across a compact or clear, and never blocks. Without a session id it is not shown. |
| `OMC_SUBAGENT_QUESTIONS` | _(unset)_ | Set to `1` to let a subagent ask its parent a question: the first line of its report `NEED: question \| option \| option` makes the parent ask the user and resume the agent with SendMessage. Unset, the hook output is unchanged. |
| `OMC_MCP_PAYLOAD_FILTER` | _(unset)_ | Set to `1` to filter the payloads of one MCP server run as `omc mcp-filter -- <server command>`, against the terms in `mcp-payload-filter.json` (or the file named by `--config`). Both the switch and a non-empty term list are needed; otherwise the traffic is forwarded unchanged. Protocol keys (for example `tools`, `inputSchema`, `jsonrpc`) are never rewritten; a term inside an MCP word is reported on stderr at start. A line that no term changes is forwarded byte for byte; in a line that a term changes, numbers beyond 2^53 may lose digits. |
| `OMC_MCP_LIST_RECORD` | _(unset)_ | Set to `1` to record the MCP server list of each session at its start (`mcp-lists/<session id>.json` in the OMC state directory, names and hashes only) and to let `omc mcp stale` compare it with the list now. Unset, SessionStart reads no MCP config and writes nothing, and `omc mcp stale` checks nothing. With it on, `omc mcp share` and `omc mcp unshare` also print how many open sessions keep the list they started with (`N open session(s) keep the MCP server list from before this change`, with the first four characters of each id) and that they need a restart; nothing is printed when no open session is stale. See [omc mcp stale](#omc-mcp-stale). |
| `OMC_MCP_HEALTH` | _(unset)_ | Set to `1` to add a SessionStart notice of the MCP servers that are not connected, from the record of `claude mcp list` that a detached refresh (60 s limit) or `omc doctor mcp` stores per directory. Unset, nothing is read and no `claude` call is made. See HOOKS.md, MCP health. |
| `OMC_RTK_CHECK` | _(unset)_ | Set to `1` to run `omc rtk-check <command...> [--json]`, a dry run of RTK's rewrite of a command (`rtk rewrite`) that never runs the command. Turn it on with `omc features enable rtk-check`, which writes it to settings.json; `omc rtk-check` reads it there, so it also works in a plain shell. Exit 0 on a verdict, 1 when RTK fails or is not installed, 2 when the switch is off. `rtk rewrite` may record a tee-read entry in RTK's own state. |
| `OMC_DISABLE_MULTIREPO`    | _(unset)_            | Set to `1` to disable workspace-marker resolution and fall back to git-root + cwd resolution order. `OMC_STATE_DIR` is still honoured. See [Rollback / disable multi-repo](#rollback--disable-multi-repo-omc_disable_multirepo) below.                                       |
| `OMC_SERVICE` | _(unset)_ | Set to `1` by the user service that `omc service install` writes, not by you. A foreground daemon run under it asks the service launcher which code it would start, and a run that finds its daemon already running exits with 76 without a message, so the service retries it without counting a failure. |
| `OMC_SERVICE_NAME` | _(unset)_ | Name of the service (`wait`, `recover`, `event-watch` or `reply-listener`), set by the service together with `OMC_SERVICE`; the user does not set it. |
| `OMC_SERVICE_LAUNCHER` | _(unset)_ | Path of the program start `launch.mjs` in `~/.omc/services`, set by the service together with `OMC_SERVICE`; the user does not set it. |
| `OMC_STATE_TMP_ROOTS_SENSITIVE` | _(unset)_ | Set to `1` to treat subdirectories of `/tmp` and `/private/tmp` as sensitive locations for non-git state and workspace markers, as `/var` and `/usr` already are. The hook scripts (`scripts/lib/state-root.mjs` and `.cjs`) read it the same way, so a hook without a built `dist` picks the same state root as the CLI. Unset, only the exact paths `/tmp` and `/private/tmp` are refused; the directory named by `TMPDIR` is refused either way. The difference shows only when `TMPDIR` is not `/tmp` (always on macOS). |
| `OMC_JEV_LOCAL_BACKEND` | _(unset)_ | Base URL of the OpenAI-compatible engine for the local Jev server (`node scripts/jev-local-server.mjs --port <N>`). Required to start it. See [Local engine on loopback](JEV.md#local-engine-on-loopback). |
| `OMC_JEV_LOCAL_MODEL` | `gemma3:1b` | Model the local Jev server asks the engine for. |
| `OMC_ALIAS_WARNINGS` | on (unset) | Set to `0` to stop the warning about a workflow alias. `OMC_QUIET=1` also hides it. |
| `OMC_ALIAS_WARNING_OPT_OUT` | _(unset)_ | Older opt-out name with the opposite values: set to `1` (also `true`, `on`, `yes`, `enabled`) to hide the alias warnings. Read only when `OMC_ALIAS_WARNINGS` is unset. |
| `OMC_ALIAS_NO_WARNING` | _(unset)_ | Older opt-out name with the opposite values: set to `1` (also `true`, `on`, `yes`, `enabled`) to hide the alias warnings. Read only when `OMC_ALIAS_WARNINGS` and `OMC_ALIAS_WARNING_OPT_OUT` are unset. |
| `OMC_ALIAS_WARNINGS_DISABLED` | _(unset)_ | Set to `1` to hide the workflow alias warnings. |
| `OMC_DISABLE_ALIAS_RESOLVER` | _(unset)_ | Set to `1` to stop the count of typed workflow commands that `OMC_WORKFLOW_REGISTRY=1` starts. It does nothing when `OMC_ALIAS_RESOLVER_ENABLED` is set to `1` or `0`, because that setting is read first. |
| `OMC_QUIET` | _(unset)_ | Set to `1` to hide the routine hints of the hooks before and after a tool call, and the alias warnings. Set to `2` to also hide the hints about agent spawns and task lists. Enforcement messages stay. |
| `OMC_APPROVAL_MODE` | `default` | Recorded only: the value is copied into the permissions snapshot of the team manifest. |
| `OMC_NETWORK_ACCESS` | `0` | Recorded only: `1` is copied as `network_access: true` into the permissions snapshot of the team manifest. |
| `OMC_BROWSER_PROFILE` | `omc` | Browser profile the browser MCP uses when `--profile` is not given. Profiles are declared under `browser.profiles`. |
| `OMC_BROWSER_SNAPSHOT_DELTA` | `0` | Set to `1` so that, after the first read of a page, a snapshot lists only the changed lines (or says there is no change). An element keeps the uid it has while it stays on the page, and the server refuses a uid whose element is gone. `full: true` on a read gives the whole tree; take_snapshot lists it in its schema only while this is on. Native Chrome profile only (`browser: "chrome"`, `driver: "native"`): other profiles and Firefox are not changed. |
| `OMC_BROWSER_PAGE_GUARD` | `0` | Set to `1` to refuse an action (any tool that is not a read) on a page the native Chrome session did not open. Every action is checked before it runs; reads and `new_page` work on any page. Unset, actions are not checked and go on as before. Native Chrome profile only: other drivers and Firefox are not changed. See the windows section of `skills/browser/reference.md`. |
| `OMC_BROWSER_EFFECTS` | `0` | Set to `1` so that the reply to an action on a page the session opened can end with an `Effects:` list of what the pages did: navigation, new pages, downloads and console errors. Native Chrome profile only. See the effects section of `skills/browser/reference.md`. |
| `OMC_CADENCE_HINT` | `0` | Set to `1` to add the long-task cadence hint to persistent mode. |
| `OMC_CHANNELS_OPS` | `0` | Set to `1` to turn on the channel operations: a queued, retried injection of replies with dead letters, the directory of chats and people, `omc channel status`, `dead-letters` and `directory`, and listener exit when every platform refuses its credentials. |
| `OMC_CHECK_REUSE` | `1` | Set to `0` to turn off the reuse of passes in `omc check`, so every check runs. See the `omc check` section. |
| `OMC_CODEX_DISCOVERY` | `0` | Set to `1` to ask the Codex app server for its model list during provider checks and `omc config --validate`. With `OMC_TEAM_PREFLIGHT=1`, the start of `omc team` with Codex workers does the same, and also reads the usage limits of the Codex account. A start on a container backend (`docker` or `podman`, set with `OMC_TEAM_EXECUTION_BACKEND`) skips that account check. |
| `OMC_CODEX_DISCOVERY_TIMEOUT_MS` | `10000` | Time limit of one Codex model discovery in milliseconds. Non-integer or non-positive values use the default. |
| `OMC_COOKIE_EXPORT` | `0` | Set to `1` to allow `scripts/cookie-export.mjs`. Otherwise it refuses to run. |
| `OMC_COUNCIL_ROSTER` | _(unset)_ | Roster specification read by `omc council`. |
| `OMC_COUNCIL_MAX_PARALLEL` | `2` | Maximum number of council calls run in parallel. Positive integer. |
| `OMC_COUNCIL_PROVIDER_MAX_PARALLEL` | `1` | Parallel calls per provider when the provider-specific variable is not set. |
| `OMC_COUNCIL_MAX_PARALLEL_CLAUDE` | `OMC_COUNCIL_PROVIDER_MAX_PARALLEL` | Parallel calls to the Claude provider. |
| `OMC_COUNCIL_MAX_PARALLEL_CODEX` | `OMC_COUNCIL_PROVIDER_MAX_PARALLEL` | Parallel calls to the Codex provider. |
| `OMC_COUNCIL_MAX_PARALLEL_GEMINI` | `OMC_COUNCIL_PROVIDER_MAX_PARALLEL` | Parallel calls to the Gemini provider. |
| `OMC_COUNCIL_PROVIDER_PROBE` | `0` | Set to `1` to probe the providers before the council runs. |
| `OMC_COUNCIL_REQUIRE_CONTEXT` | `0` | Set to `1` to turn on the context requirement of `omc council`. |
| `OMC_COUNCIL_CHAIR_FALLBACK_MAX` | `1` | Non-negative integer: how many fallback chairs the council may use. |
| `OMC_COUNCIL_QUOTE_VERIFY` | `1` | Set to `0` to turn off verification of the quotes in council answers. |
| `OMC_COUNCIL_REQUIRE_GROUNDED_APPROVE` | `0` | Set to `1` to require grounded approvals in `omc council`. |
| `OMC_COUNCIL_DIFF_BASE` | `HEAD` | Git revision the council diffs against for grounding. |
| `OMC_CURSOR_DEFAULT_MODEL` | _(unset)_ | Legacy fallback for the default Cursor model of the external-model defaults, read only when `OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL` is unset. |
| `OMC_DAILY_CHAIN_LIMIT` | `10` | Chain links allowed per intent per local calendar day. Fractions are floored; values below 1 use the default. |
| `OMC_DEBUG_HOOKS` | _(unset)_ | Set to `1` (or `OMC_DEBUG=1` or `true`) to have `scripts/run.cjs` print the timeout notice of a `UserPromptSubmit` hook, which it otherwise keeps silent. Other hooks always print it. |
| `OMC_DELEGATE` | _(unset)_ | Set to `1` to turn on the delegate guard in the pre-tool enforcer, which denies some tool calls. |
| `OMC_DISCORD_MENTION` | _(unset)_ | Mention text added to Discord notifications. The value is validated before use. |
| `OMC_DISCORD_NOTIFIER_BOT_TOKEN` | _(unset)_ | Discord bot token for notifications. Alternative to `OMC_DISCORD_WEBHOOK_URL`. |
| `OMC_DISCORD_NOTIFIER_CHANNEL` | _(unset)_ | Discord channel ID for the bot notifier. |
| `OMC_DISCORD_WEBHOOK_URL` | _(unset)_ | Discord incoming webhook URL for notifications. |
| `OMC_ENDPOINT_PROFILES_FILE` | `$XDG_CONFIG_HOME/claude-omc/endpoints.jsonc`, usually `~/.config/claude-omc/endpoints.jsonc` | Path of the endpoint profile registry. |
| `OMC_ESCALATION` | `0` | Set to `1` to show the open escalations of the project at session start. |
| `OMC_EXTERNAL_MODELS_DEFAULT_PROVIDER` | _(unset)_ | Default external provider: `codex`, `gemini` or `antigravity`. Other values are ignored. |
| `OMC_EXTERNAL_MODELS_DEFAULT_CODEX_MODEL` | _(unset)_ | Default model for the Codex provider. |
| `OMC_EXTERNAL_MODELS_DEFAULT_GEMINI_MODEL` | _(unset)_ | Default model for the Gemini provider. |
| `OMC_EXTERNAL_MODELS_DEFAULT_ANTIGRAVITY_MODEL` | _(unset)_ | Default model for the Antigravity provider. |
| `OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL` | _(unset)_ | Default model for the Cursor provider. |
| `OMC_EXTERNAL_MODELS_DEFAULT_GROK_MODEL` | _(unset)_ | Default model for the Grok provider. |
| `OMC_EXTERNAL_MODELS_FALLBACK_POLICY` | _(unset)_ | Model-failure fallback: `provider_chain`, `cross_provider` or `claude_only`. Other values are ignored. |
| `OMC_FEISHU_APP_ID` | _(unset)_ | Feishu app ID for notifications. |
| `OMC_FEISHU_APP_SECRET` | _(unset)_ | Feishu app secret for notifications. |
| `OMC_FEISHU_CHAT_ID` | _(unset)_ | Feishu group chat ID (`oc_...`). |
| `OMC_FEISHU_AUTHORIZED_OPEN_IDS` | empty | Comma-separated open IDs (`ou_...`) allowed to inject replies. Empty rejects all senders. |
| `OMC_FEISHU_DOMAIN` | `feishu.cn` | `lark` selects `open.larksuite.com`; any other value selects `open.feishu.cn`. |
| `OMC_FEISHU_PROVIDER` | `0` | Set to `1` to enable the Lark provider through `lark-cli`. |
| `OMC_FEISHU_CONSUME` | `0` | Set to `1` to read Lark events (messages and card clicks) in the reply listener. Needs `OMC_FEISHU_PROVIDER=1`. |
| `OMC_FEISHU_STEWARD_APP_ID` | _(unset)_ | Steward app ID for review notifications. Set together with `OMC_FEISHU_STEWARD_APP_SECRET`, or neither. |
| `OMC_FEISHU_STEWARD_APP_SECRET` | _(unset)_ | Steward app secret. Set together with `OMC_FEISHU_STEWARD_APP_ID`, or neither. |
| `OMC_FOLLOW_THROUGH` | `0` | Set to `1` to turn on the commitment ledger, which records the owner's promises from authorized private conversations. |
| `OMC_HOOK_CONFIG` | `omc_config.hook.json` in the Claude config directory | Path of the hook notification config file. |
| `OMC_HUD_DISABLE_NPM_FALLBACK` | _(unset)_ | Set to `1` to stop the HUD wrapper from falling back to the npm package. |
| `OMC_JEV_ENDPOINT_PROFILE` | _(unset)_ | Name of a `jev` endpoint profile in the endpoint registry. |
| `OMC_JEV_FALLBACK_PROFILE` | _(unset)_ | Profile used while the breaker of the primary profile is open. |
| `OMC_JOBS_DIR` | `team-jobs` in the global OMC state directory | Directory of the team job files. |
| `OMC_LARK_CLI` | `lark-cli` | Binary that runs the Lark CLI. |
| `OMC_LOCK_DEBUG` | _(unset)_ | Any non-empty value writes state-lock diagnostics to stderr. |
| `OMC_LSP_CONTAINER_ID` | _(unset)_ | Container ID used for LSP instead of the detected devcontainer. |
| `OMC_MCP_REGISTRY_PATH` | `mcp-registry.json` in the global OMC config directory | Path of the MCP registry file. |
| `OMC_MEMORY_WEIGHT_STATED` | `1.0` | Ranking weight of memories with origin `stated`. Non-negative number; other values warn and use the default. |
| `OMC_MEMORY_WEIGHT_UNKNOWN` | `0.8` | Ranking weight of memories with origin `unknown`. Same rules as `OMC_MEMORY_WEIGHT_STATED`. |
| `OMC_MEMORY_WEIGHT_INFERRED` | `0.7` | Ranking weight of memories with origin `inferred`. Same rules as `OMC_MEMORY_WEIGHT_STATED`. |
| `OMC_MEMORY_WEIGHT_IMPORTED` | `0.6` | Ranking weight of memories with origin `imported`. Same rules as `OMC_MEMORY_WEIGHT_STATED`. |
| `OMC_MEMORY_WEIGHT_TOOL` | `0.5` | Ranking weight of memories with origin `tool`. Same rules as `OMC_MEMORY_WEIGHT_STATED`. |
| `OMC_NEXTCLOUD_TALK_HOST` | `127.0.0.1` | Address the Nextcloud Talk webhook listens on. |
| `OMC_NEXTCLOUD_TALK_PORT` | `8647` | Port the Nextcloud Talk webhook listens on. |
| `OMC_NEXTCLOUD_TALK_ROOM` | _(unset)_ | Talk room token that receives the notifications. |
| `OMC_NEXTCLOUD_TALK_SECRET` | _(unset)_ | Secret that signs the inbound and outbound Talk messages. |
| `OMC_NOSTR_HOME_CHANNEL` | _(unset)_ | Nostr public key (x-only, hex) that receives the notifications. |
| `OMC_NOSTR_RELAYS` | _(unset)_ | Comma-separated `ws://` or `wss://` relay URLs. |
| `OMC_NOTIFY_OUTBOX` | `0` | Set to `1` to keep chat (Telegram, Discord, Slack), webhook and relay messages that could not be sent and send them again later. It also covers the text blocks of the channel stream (`OMC_CHANNEL_STREAM`): a part the chat refused in a way that may be repeated is kept and sent again, and a part whose outcome is unknown is not sent again. After the daemon starts, the answers of turns that ended in the last hour go out too, once each; a turn already answered is not sent again. Entries are files in the `notify-outbox` folder of the OMC state folder. Without it nothing is queued. See [Outbox](NOTIFICATIONS.md#outbox). |
| `OMC_NOTIFY_TMUX_TAIL_LINES` | `15` | Lines of the tmux pane tail included in notifications. Positive integer; this variable beats `tmuxTailLines` in the config. |
| `OMC_OBSERVER_SLACK_CHANNELS` | _(unset)_ | Comma-separated Slack channel IDs read by `scripts/observe-live-probe.mjs`. |
| `OMC_OBS_REMOTE` | `0` | Set to `1` to queue captured observations for the relay. |
| `OMC_OBS_REMOTE_URL` | _(unset)_ | Relay URL that captured observations are sent to. |
| `OMC_OBS_REMOTE_SECRET_ENV` | _(unset)_ | Name of the environment variable that holds the relay secret. The variable holds the name, not the secret. |
| `OMC_OPENCLAW` | `0` | Set to `1` to turn on OpenClaw wake-up messages. |
| `OMC_OPENCLAW_CONFIG` | _(default location)_ | Path of the OpenClaw config file. |
| `OMC_OPENCLAW_DEBUG` | `0` | Set to `1` to write the OpenClaw wake debug log to a file. |
| `OMC_PERSISTENT_MODE_TIMEOUT_MS` | `18000` | Safety timeout of the persistent-mode stop hook in milliseconds. Positive integer. |
| `OMC_QQBOT_APP_ID` | _(unset)_ | QQ Bot app ID. Required with `OMC_QQBOT_CLIENT_SECRET`. |
| `OMC_QQBOT_CLIENT_SECRET` | _(unset)_ | QQ Bot client secret. Required with `OMC_QQBOT_APP_ID`. |
| `OMC_QQBOT_HOME_CHANNEL` | _(unset)_ | Default target: `c2c:<user openid>` or `group:<group openid>`. |
| `OMC_QQBOT_TOKEN_URL` | `https://bots.qq.com/app/getAppAccessToken` | Endpoint that issues the QQ Bot access token. |
| `OMC_RALPH_VERIFY_RELATED` | `0` | Set to `1`, with `OMC_RALPH_VERIFY_REUSE=1`, so `omc ralph verify` runs only the tests related to the change since the baseline while stories remain. Once every story is complete, or when the baseline did not pass the command, or when no related test is known, the full command runs. A related run is never remembered as a full result. |
| `OMC_RALPH_VERIFY_REUSE` | `0` | Set to `1` to skip a verify command when the commit and the working tree match its last remembered result. It also makes non-reviewer team workers run `omc check` before they report success. |
| `OMC_RALPH_VERIFY_TIMEOUT_SECONDS` | `600` | Per-command timeout of `omc ralph verify` in seconds. `--timeout` overrides it. |
| `OMC_READ_BUDGET` | on | Set to `1` to turn the read-budget gate on even when `context.readBudget.enabled` is `false`; `off` disables it. It is on unless `context.readBudget.enabled` is `false`. |
| `OMC_READ_BUDGET_MAX_LINES` | `1500` | Line threshold of the read budget for one run. Positive integer. |
| `OMC_READ_BUDGET_MAX_BYTES` | `45000` | Byte threshold of the read budget for one run. Positive integer. |
| `OMC_REPLY_CARRY_CURSORS` | `0` | Set to `1` to keep the reply cursors of the last listener run across a restart. |
| `OMC_REPLY_DISCORD_USER_IDS` | _(unset)_ | Comma-separated Discord user IDs allowed to send replies. |
| `OMC_REPLY_SLACK_USER_IDS` | _(unset)_ | Comma-separated Slack user IDs allowed to send replies. |
| `OMC_REPLY_INCLUDE_PREFIX` | `true` | `true` or `false` sets the `[reply:<platform>]` prefix. Without it, the prefix is on unless `includePrefix` is `false` in the config. |
| `OMC_REPLY_POLL_INTERVAL_MS` | `3000` | Polling interval of the reply listener in milliseconds. |
| `OMC_REPLY_RATE_LIMIT` | `10` | Maximum number of reply messages per minute. |
| `OMC_REPLY_TEXT_FILE` | off | Set to `1` to save long or multi-line chat replies to a file. Off by default, and any value other than `1` leaves it off: the reply is then typed as one line and cut at `maxMessageLength`. With it on, a reply tied to a notified session with several lines or over `maxMessageLength` is saved to `inbox/replies` of the project (or to the global notify state folder) and the agent gets one line with its path. A routed delivery is budgeted at the route's `maxInjectChars` first (4000 by default): an over-budget multi-line routed reply is saved cut to that limit and an over-budget one-line routed reply is not saved. Files older than 7 days go when the next one is saved. |
| `OMC_RESEARCH_GATE` | _(unset)_ | Set to `1` to block a Stop while a research run of the session is open, up to three times without progress. |
| `OMC_REVIEW_APPROACH_ROUNDS` | `5` | Review round from which the approach signal may speak. Positive integer. |
| `OMC_REVIEW_NAV_GLOBS` | `docs/**/_meta.ts` | Comma-separated globs for the docs navigation of reviews. Unset or empty uses the default. |
| `OMC_REVIEW_NOTIFY` | _(unset)_ | Set to `1` to enable `omc review-notify`; the command refuses to run otherwise. |
| `OMC_RUNTIME_CLI_PATH` | _(resolved from the package)_ | Path of the team runtime CLI, used instead of the resolved one. A remote worker's panel takes its OMC CLI, `cli.cjs`, from the folder that holds this file. |
| `OMC_SKILL_CURATOR` | _(unset)_ | Set to `1` to turn on the skill curator. With it off, no skill usage is recorded. |
| `OMC_SLACK_BOT_TOKEN` | _(unset)_ | Slack bot token for the Slack bot notifier. |
| `OMC_SLACK_APP_TOKEN` | _(unset)_ | Slack app-level token for receiving Slack replies (Socket Mode). |
| `OMC_SLACK_BOT_CHANNEL` | _(unset)_ | Slack channel ID for the Slack bot notifier. |
| `OMC_SLACK_MENTION` | _(unset)_ | Mention text added to Slack notifications. The value is validated before use. |
| `OMC_SLACK_WEBHOOK_URL` | _(unset)_ | Slack incoming webhook URL for notifications. |
| `OMC_SSH_BIN` | _(resolved by OMC)_ | Path of the `ssh` binary used by the SSH tools. |
| `OMC_SYNOLOGY_CHAT_PORT` | `8648` | Port the Synology Chat webhook listens on. |
| `OMC_SYNOLOGY_CHAT_TOKEN` | _(unset)_ | Token that inbound Synology Chat form posts must carry. |
| `OMC_SYNOLOGY_CHAT_WEBHOOK_URL` | _(unset)_ | Synology Chat incoming webhook URL. It must be `https`. |
| `OMC_TASK_EVENTS_HEARTBEAT_MS` | `20000` | Heartbeat interval of the task events stream in milliseconds. |
| `OMC_TEAM_ACP` | _(unset)_ | Comma-separated list of the providers whose team workers run over an ACP session instead of their own CLI: `gemini`, `opencode` or `codex`. Unset, empty or `0` turns it off. An unknown name stops the start before any pane opens. A worker stays its own CLI when the launch uses a container backend (`OMC_TEAM_EXECUTION_BACKEND`), `OMC_SANDBOX_MODE`, `OMC_WORKER_BINARY_ATTEST=1`, an unreadable ACP config or, for Codex, `OMC_TEAM_WORKER_PERMISSIONS` set to `guarded` or `probe`; the start prints the reason once per provider. |
| `OMC_TEAM_ALLOW_KILL_CURRENT_SESSION` | `0` | Set to `1` to let a team cleanup end the tmux session you work in. |
| `OMC_TEAM_AUTO_INTERRUPT_RETRY` | `1` | Set to `0` to turn off resending a message that stayed unsent after a busy pane became ready. |
| `OMC_TEAM_MAIL_REMINDERS` | `1` | Set to `0` to turn off the `[TEAM MAIL]` line at session start, which lists team work waiting in the project (unread reports, open questions, finished results). It also turns off the one-time Stop hold for each unanswered worker question (see [HOOKS.md](HOOKS.md#team-question-stop-omc_team_mail_reminders)). |
| `OMC_TEAM_MAIL_RETRY` | `0` | Set to `1` to send again a team message that a worker pane did not take, when the cause can clear, such as a trust prompt. A message that may already have reached the pane is never sent twice. It runs only during `omc team wait` and `omc team status`, and it also covers the leader panel. Any other value, or unset, turns it off. |
| `OMC_TEAM_LEADER_DRAFT_GUARD` | `1` | Set to `0` to send a team message at once even while the leader panel holds unsent text. Works only with `OMC_TEAM_MAIL_RETRY=1`; otherwise it has no effect. |
| `OMC_TEAM_LEADER_STALE_MS` | `120000` | Staleness threshold of the team leader in milliseconds. Accepted: 10000 to 600000; other values use the default. Read only by functions the npm package exports; no OMC command or hook calls them. |
| `OMC_TEAM_LEADER_NUDGE_COOLDOWN_MS` | `60000` | Minimum time between two team leader nudges in milliseconds. Accepted: 5000 to 600000. Read only by functions the npm package exports; no OMC command or hook calls them. |
| `OMC_TEAM_LEADER_MAX_NUDGE_COUNT` | `5` | Maximum number of team leader nudges. Accepted: 1 to 100. Read only by functions the npm package exports; no OMC command or hook calls them. |
| `OMC_TEAM_NO_RC` | `0` | Set to `1` to start worker panes without the shell start file. |
| `OMC_TEAM_ROLE_OVERRIDES` | _(unset)_ | JSON object with team role routing overrides. Invalid JSON is ignored with a warning. |
| `OMC_PANE_RULES_FILE` | _(unset)_ | Absolute path of a JSON file that replaces the screen patterns the team reads in the pane of a built-in provider other than Claude. The file has `shared` and/or `providers.<name>`; each holds any of `idlePromptLine` (one `{"source", "flags"}` object) and `busyLines`, `startupBannerLines`, `loadingLines`, `startupStatusLines` (lists of them). An `idlePromptLine` must not match an empty line. Flags are `i` and `u` only; at most 32 patterns per field and 400 characters each. Backreferences, lookbehinds, repeats of groups that can run long, and more than two unbounded repeats in a row are refused. The file is at most 64 KiB and must be a regular file; only the first 1000 characters of each screen line are matched. A relative path, a file that does not check, or one that cannot be read is ignored: the built-in patterns stay, and a warning `Pane rules in <path> were ignored: <reason>` is printed once per reason. A file that cannot be read is tried again at the next check. The file is checked again at most every 5 seconds, so a change takes effect without a restart. A field is taken from the first source that sets it, in this order: the file's `providers.<name>`, the built-in field of that program, the file's `shared`, the built-in `shared`. So a built-in program field, such as Cursor's `busyLines`, is not replaced by `shared`; set `providers.cursor` to change it. Trust dialogs, Claude's dialogs and calls without a program always use the built-in patterns. |
| `OMC_PANE_RULES_UPDATE` | `0` | Set to `1` to let a team with a non-Claude worker fetch the published pane rules: `pane-rules.json` from the GitHub release `pane-rules-v1` of `Yeachan-Heo/oh-my-claudecode`. OMC checks at most once every 4 hours, counted from the last attempt, including failed ones; the check runs when such a team starts and while it runs. The request is a plain download: it sends no token and no project data. The file is saved in the `pane-rules` folder of the OMC state folder and is used only when its version is above the built-in one. Any value other than `1` is off. Off, or with `security.disableAutoUpdate` set (also by `OMC_SECURITY=strict`), nothing is fetched and the saved file is not used; your own `OMC_PANE_RULES_FILE` still applies. |
| `OMC_TEAMS_AUTO_MERGE` | `0` | Set to `1` to merge each worker's edits into the current branch while the team runs. `main` and `master` are refused. |
| `OMC_TEAM_SERVER_DISABLE_AUTOSTART` | `0` | Set to `1` to stop the team MCP server from starting. |
| `OMC_TEAM_SHELL_READY_TIMEOUT_MS` | `5000` | Time to wait for a worker pane shell to be ready, in milliseconds. |
| `OMC_TEAM_START_ACK_TIMEOUT_MS` | `8000` | Time to wait for a worker launch acknowledgement, in milliseconds. |
| `OMC_TEAM_START_ACK_DECISION_TIMEOUT_MS` | `15000` | Time to wait for the decision after a launch acknowledgement, in milliseconds. |
| `OMC_TEAM_START_SUBMIT_TIMEOUT_MS` | `8000` | Time to wait for the start prompt to be submitted, in milliseconds. |
| `OMC_TEAM_TRACK_RECORD` | `0` | Set to `1` in the leader's environment when a team starts, to count each team task that completes or fails per worker CLI and role (`<cli>:<role>`) in `<state root>/state/team-track-record.json`: completions, failures, total time, and `reopened`, which stays 0. The switch is stored with the team, and workers do not read it. A team started with it on gives each worker a trust tier from its completions (1 to 3 tentative, 4 to 10 operational, more than 10 proven), which task allocation uses for the risk of each task. Off by default. |
| `OMC_TEAM_HISTORY` | `0` | Set to `1` to keep a record of each team that closes, for `omc team list` and `omc team show`. |
| `OMC_TEAM_SCALING_ENABLED` | _(unset)_ | Set to `1` (also `true`, `yes`, `on` or `enabled`) to enable dynamic team scaling. Off otherwise. |
| `OMC_TEAM_DISPATCH_LOCK_TIMEOUT_MS` | `15000` | Time to wait for the team dispatch lock in milliseconds. Values are clamped to 1000 to 120000. |
| `OMC_TEAM_PREFLIGHT` | `0` | Set to `1` to turn on the check that runs before a team starts. With it on, a start that would fail is refused before any pane opens, such as Claude workers under the root account, or a worker that does not get a variable named in the `requires` section of `.claude/omc.jsonc`. With it off, team start does not check that section. With it on, the start also lists each worker's model and effort (the values passed to its CLI, not what the provider finally used), and the start JSON and `--dry-run` JSON carry them as `workers` and `configured_agents[].model`, `effort`, `effort_source`; with it off those fields are absent. |
| `OMC_TEAM_PREFLIGHT_SKIP` | _(unset)_ | Comma-separated codes of start checks to skip, read only while `OMC_TEAM_PREFLIGHT=1`: `claude_root_bypass`, `env_missing`, `env_not_passed`, `bin_missing`, `requires_invalid`, `project_config_unreadable`, `agent_cli_updating`, `codex_model_not_listed`, `codex_limit_low`. The last two are warnings from the Codex account, asked only with `OMC_CODEX_DISCOVERY=1`; listing both stops that question. |
| `OMC_KEEP_TEAMS_AFTER_RESTART` | _(unset)_ | Set to `1` to keep a team when the cleanup of its session would run during a computer shutdown (Linux with systemd only) or after the restart. With `OMC_RECOVER=1` the team is also kept when this is unset or empty, so `omc recover` can resume it. Any other set value, such as `0`, lets that cleanup shut the team down. On macOS and Windows only the check after the restart works. |
| `OMC_TEAM_WORKER_REPORTS` | `0` | Set to `1` to have a Claude team worker whose turn ends with a provider error (such as a rate limit or a login problem) write the error code and its class to `provider-failure.json` in the worker's directory under the team state root, and message the leader once: the same error in the same launch attempt sends no second message within 10 minutes, counted from the last message the leader received. Only `1` turns it on. The file never holds the error details or the reply text, nothing is resumed, and a later turn that ends normally removes the file and closes the window. With it on, a Claude worker whose turn ends while its task is still in progress and it has not messaged the leader is sent back once per task claim with a reminder to report. |
| `OMC_TEAM_WORKER_NOTIFY` | `1` | Set to `0` to keep the workers of `omc team` quiet on their start, idle, stop and end notices. Only `0` turns it off; set it where `omc team` starts, because the leader passes it to its workers. Questions and approval requests still go out. |
| `OMC_TELEGRAM_NOTIFIER_BOT_TOKEN` | _(unset)_ | Telegram bot token for notifications (`OMC_TELEGRAM_BOT_TOKEN` is read too). |
| `OMC_TELEGRAM_NOTIFIER_CHAT_ID` | _(unset)_ | Telegram chat ID for notifications. |
| `OMC_TELEGRAM_NOTIFIER_UID` | _(unset)_ | Last fallback for the Telegram chat ID, read after the other chat ID variables. |
| `OMC_TLON_URL` | _(unset)_ | Base URL of the Tlon ship (Eyre channel API). |
| `OMC_TLON_SHIP` | _(unset)_ | Tlon ship of the bot, for example `~zod`. |
| `OMC_TLON_TARGET` | _(unset)_ | Ship whose direct messages carry the notifications. |
| `OMC_TUNER_DAILY_CALLS` | `10` | Model calls per tuner in 24 hours. Positive integer; other values use the default. |
| `OMC_TWITCH_TOKEN` | _(unset)_ | Twitch OAuth token. The `oauth:` prefix is removed. |
| `OMC_TWITCH_NICK` | _(unset)_ | Twitch bot login, lower-cased. |
| `OMC_TWITCH_HOST` | `irc.chat.twitch.tv` | Twitch IRC host. |
| `OMC_TWITCH_PORT` | `6697` | Twitch IRC port. |
| `OMC_ULTRAGOAL_BOUNDARY_REVIEW` | `0` | Set to `1` to require reviewer records at every complete ultragoal checkpoint, not only the final one. |
| `OMC_ULTRAGOAL_INSPECT` | `0` | Set to `1` to enable `omc ultragoal inspect`, a read-only check of `goals.json` against `ledger.jsonl`. |
| `OMC_ULTRAGOAL_STRICT_REVIEWERS` | _(unset)_ | Comma-separated reviewer roles the strict gate requires: `code-reviewer`, `architect`, `critic` (default `code-reviewer,architect`). It does not turn the gate on (`OMC_ULTRAGOAL_STRICT_GATE=1` does); a non-empty value also guards `review-records.jsonl` against direct writes. |
| `OMC_VERIFY_ASSETS_REPO` | _(unset)_ | Overrides `verifyPr.assetsRepo` of the user config. A target needs both a repository and a branch, from the variables or the config. |
| `OMC_VERIFY_ASSETS_BRANCH` | _(unset)_ | Overrides `verifyPr.assetsBranch` of the user config. A target needs both a repository and a branch, from the variables or the config. |
| `OMC_ZALO_BOT_TOKEN` | _(unset)_ | Zalo Bot token. |
| `OMC_ZALO_BOT_SECRET` | _(unset)_ | Secret compared with the `X-Bot-Api-Secret-Token` header of inbound webhooks. |
| `OMC_ZALO_BOT_HOST` | `127.0.0.1` | Address the Zalo Bot webhook listens on. |
| `OMC_ZALO_BOT_PORT` | `8649` | Port the Zalo Bot webhook listens on. |
| `OMC_WORKSPACE` | current working directory | Workspace root used by the factcheck hook. |
| `OMC_TOOL_WORKER_SCRIPT` | _(bundled worker)_ | Path of another tool-worker bundle. The file must exist. |
| `OMC_REPAIR_PLUGIN_CACHE_PLATFORM` | `process.platform` | Platform used when `scripts/repair-plugin-cache.mjs` patches `hooks.json`. |
| `OMC_COORDINATOR_PROBE_STARTER` | `claude` | Command that `scripts/coordinator-probe.mjs` starts. |
| `OMC_PRE_TOOL_ADVISORY_COOLDOWN_MS` | `300000` | Cooldown between repeated pre-tool advisories in milliseconds. Non-negative integer. |
| `OMC_THINKING_VALIDATOR_CURRENT_FAMILIES` | `0` | Set to `1` to let the thinking-block validator treat the 5.x, haiku and fable model families as accepting synthetic thinking blocks. Off by default because the API behaviour for them is not confirmed. Read only by functions the npm package exports; no OMC command or hook calls them. |
| `OMC_CLICKCLACK_URL` | _(unset)_ | Base URL of the ClickClack server. Its realtime socket carries the inbound messages. |
| `OMC_CLICKCLACK_TOKEN` | _(unset)_ | ClickClack API token. |
| `OMC_CLICKCLACK_WORKSPACE` | _(unset)_ | ClickClack workspace whose messages the adapter receives. |
| `OMC_CLICKCLACK_HOME_CHANNEL` | _(unset)_ | ClickClack channel that outbound notifications are posted to through the REST API. |
| `OMC_RALPLAN_INTENT` | _(unset)_ | Set to `1` to allow the `intent` phase of `ralplan`. Without it that phase is refused. |
| `OMC_ESCALATION_ENABLED` | _(unset)_ | Retired. The config loader still copies it into `routing.escalationEnabled`. |
| `OMC_ROUTING_ENABLED` | _(unset)_ | Retired. The config loader still copies `true` or `false` into `routing.enabled`. |
| `OMC_ROUTING_DEFAULT_TIER` | _(unset)_ | Retired. The config loader still copies it into `routing.defaultTier`. |
| `OMC_DELEGATION_ROUTING_ENABLED` | _(unset)_ | Retired. The config loader still copies it into `delegationRouting.enabled`. |
| `OMC_DELEGATION_ROUTING_DEFAULT_PROVIDER` | _(unset)_ | Retired. The config loader still copies it into `delegationRouting.defaultProvider`. |
| `OMC_ADVISOR` | _(unset)_ | Set to `1` to turn on the session advisor: a detached `claude -p` review of the main session transcript, whose notes the next tool call of that session shows. Any other value leaves it off. See [Session advisor](#session-advisor-omc-advisor). |
| `OMC_ADVISOR_EVERY_MIN` | `20` | Minutes since the last review after which the next one is due, when a counted tool call has happened since. |
| `OMC_ADVISOR_EVERY_TOOLS` | `0` | Counted main-session tool calls since the last review after which the next one is due; `0` turns this count off. |
| `OMC_ADVISOR_MODEL` | _(unset)_ | Model passed to each review run (`--model`). Empty uses the default model of `claude`. |
| `OMC_ADVISOR_MAX_USD` | `0.25` | Cost limit passed to each review run (`--max-budget-usd`). |
| `OMC_ADVISOR_SESSION_MAX_USD` | _(unset, no limit)_ | Cost limit for all reviews of one session. A review starts only when its `OMC_ADVISOR_MAX_USD` still fits under the limit next to the cost already spent and the reviews still running; otherwise no review starts. A value that is not a positive number, 0 included, counts as unset: no limit. |
| `OMC_ADVISOR_STOP` | `block` | `note` shows a blocker as a note on the Stop instead of holding one Stop. Any other value is `block`. |
| `OMC_ADVISOR_CLAUDE_BIN` | `claude` | Executable that runs the reviews. |
| `DISABLE_OMC`              | _(unset)_            | Set to `1` or `true` to disable all OMC hooks |
| `OMC_TERM_SESSION`         | _(unset)_            | Session name used by `omc term run` when `--name` is absent (set by `omc term init`). See [Shell Sessions](#shell-sessions-omc-term) |
| `OMC_TERM_CONTEXT_WINDOW`  | `200000`             | Context window size in tokens for the `omc term` prompt segment |
| `OMC_WHATS_NEW_NOTICE`     | _(unset)_            | Set to `1` in the settings.json `env` block to show a session-start line when switches wait for a decision (`omc whats-new` lists them; `omc whats-new record <id> on\|off\|later` answers). Off by default |
| `OMC_SKIP_HOOKS`           | _(unset)_            | Comma-separated list of hook names to skip                                                                                                                                                                                                                                  |
| `OMC_SPARKSHELL`           | _(unset)_            | Set to `1` to enable `omc sparkshell -- <command>`, which runs one command without a shell and prints its exit code and a short `claude -p` summary of its output (default model `haiku`, uses the host's Claude login). Without it the command exits with code 2. The output limit is `--max-bytes` (default 262144, at most 4194304); the output is cut at whole lines, with its start and end kept. Terminal control sequences are removed from the output and from the model's answer before anything is printed or masked. The summary is at most 1500 bytes; when there are matching lines, up to 700 bytes of it are theirs (their whole size when that is less). When the model gives no summary, the line `[no model summary: <reason>]` says why. On Windows a `.cmd` or `.bat` file (such as the `npm` and `npx` shims) runs through `cmd.exe` (as `omc term` starts claude), and each of its arguments is quoted with the `quoteForCmd` rule. Any other program starts directly with no shell, found through the `PATH` entries (a quote around an entry is ignored) and `PATHEXT` in any letter case. Limitation: `cmd.exe` expands `%NAME%` in the arguments of a `.cmd` or `.bat` file, so such an argument with a `%` sign is not guaranteed to arrive unchanged; the Windows path is not run in CI. |
| `OMC_DELIVERY_CHECK_COMMAND` | _(unset)_ | Absolute path to your own delivery check script, outside the repository (on POSIX: mode 0700 or stricter for group and others, owned by you; on Windows: a `.mjs`, `.cjs` or `.js` file that Node runs, owner and mode not checked). When set, the `delivery-check-hook.mjs` PreToolUse handler runs it before `git push` (stage `push`) and `gh pr merge` (stage `merge`) in Bash and in PowerShell calls; `omc delivery check --stage review\|merge\|push` runs it from the CLI. It gets one JSON request on stdin and prints `{"verdict":"accepted\|pending\|repair\|refused","reason":"..."}`; only `accepted` lets the call through. Script-only switch: not in the OMC_* inventory. |
| `OMC_DELIVERY_CHECK_TIMEOUT_S` | `300` | Seconds the delivery check may run before it is refused; capped at 480, shared by the checks of one command. |
| `OMC_GIT_GUARDRAILS`       | _(unset)_            | `1` force-enables the destructive-git PreToolUse guard in any session; `0` disables it (immediate exit), except for a team worker under `OMC_TEAM_PR_FLOW=1`, whose PR flow check runs whatever this says (see [Team worktree mode](TEAM-WORKTREE-MODE.md)). With the variable unset, the guard is on by default while an active unattended mode (ralph/autopilot/team/ultragoal) is detected. |
| `OMC_GIT_NO_PROMPTS`       | _(unset)_            | `1` makes git and ssh fail at once instead of waiting for a password or passphrase. The prompt defaults are `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, an empty `GIT_ASKPASS` and `SSH_ASKPASS`, and `SSH_ASKPASS_REQUIRE=force`. The session shell (through `CLAUDE_ENV_FILE`, written by the SessionStart hook) and team workers get them, except for a name the process already has; `GIT_ASKPASS` is also left out when `SSH_ASKPASS` or `core.askPass` is set, and `SSH_ASKPASS_REQUIRE` when `SSH_ASKPASS` is set. Team workers in a container (docker, podman) get the same five with fixed values, except that `GIT_ASKPASS` is left out when `SSH_ASKPASS` is forwarded into the container and set on the host; host askpass programs are not passed to them, and a name listed in `OMC_TEAM_CONTAINER_ENV` takes precedence. Exceptions: your own askpass program (`GIT_ASKPASS`, `SSH_ASKPASS` or `git config core.askPass`) stays and may still open a window; GPG signing through pinentry is not covered; OpenSSH older than 8.4 may still ask in the terminal. Off by default; only the value `1` turns it on, and any other value, including `0`, leaves it off. |
| `OMC_SSH_AGENT_LINK`       | _(unset)_            | `1` gives a tmux session a stable SSH agent socket path in `~/.omc/run` that is repointed to the live agent after a reconnect. The Bash and Monitor hooks refresh it, and the session environment file gets `SSH_AUTH_SOCK` once. Host team workers get the same path; read-only workers and containers get no agent socket. Not on Windows. Off by default; only the value `1` turns it on. |
| `OMC_PUSH_CHECK` | _(unset)_ | `1` makes a run in ralph, autopilot, ultragoal or team whose prompt asks for a push or a pull request first check whether the push would work: `git push --dry-run` runs at its start, and `gh auth status` too for a pull request. Nothing is pushed. A failed or unanswered check is only a warning and never stops the run. The same check runs when a `/team` prompt is typed in a session (not for `omc team` run from a shell) and in [`omc doctor push`](#diagnose-installation-issues). Off by default. |
| `OMC_SHARED_CHECKOUT_GUARD` | _(unset)_ | `1` refuses once a branch change (`git switch`, `git checkout <branch>` or `-b`, `gh pr checkout`) or a `git worktree remove` in a checkout that another live session or team worker works in. The refusal names those sessions, and the same command run again passes. If the sessions cannot be listed within 3 s, the command passes. Off by default. Plugin only. See [Git Guardrails](HOOKS.md#git-guardrails-git-guardrailsmjs). |
| `OMC_READ_DEDUP`           | _(unset)_            | `1` refuses a Read of a file whose content the agent still holds, unchanged since its last Read; the identical repeat goes through. See [Read dedup](HOOKS.md#read-dedup-scriptslibread-dedupmjs-omc_read_dedup1). |
| `OMC_FORMATTER`            | _(unset)_            | `1` runs the configured formatters on the file that an Edit, Write or MultiEdit changed, and adds a note to the model context when the formatter changed it. Off by default. The probes and runs of one edit share a 2 s budget, inside the 3 s hook timeout. See [Formatter](HOOKS.md#formatter-scriptspost-tool-formattermjs-scriptslibformattermjs). |
| `OMC_PRESERVE_DIRTY`       | _(unset)_            | `1` copies a dirty worktree into `<git common dir>/omc-preserve/` before a destructive git command (`reset --hard`, `clean`, `checkout .`, `restore .`, `branch -D` keeps the branch tips) and before `omc teleport remove --force` and team worktree cleanup. It also records the work tree before the tool calls that run a program, whatever the command says (see [Automatic checkpoints](#automatic-checkpoints-omc_auto_checkpoint-on-in-a-git-repository-by-default)). The copy keeps tracked changes as a stash commit under `refs/omc/preserve/`, plus the untracked files. Files that git ignores are copied only before a `git clean` that would remove them and before a `git worktree remove --force` command (without build folders such as `node_modules`), not before `omc teleport remove --force` or team worktree cleanup. `require` also refuses the destructive step when the copy is incomplete. Snapshots older than 14 days are pruned. Unset, nothing is copied or refused, and the work tree is recorded only in an unattended run (autopilot, ralph, team, ultragoal, graph) and in team workers. `0` turns that off too. |
| `OMC_PRESERVE_MAX_BYTES`   | `104857600`          | Total size in bytes of the file copies in one snapshot (default 100 MB). A file over the limit leaves the snapshot incomplete. In an automatic work point (before a program) the limit applies to each untracked file instead: a larger one is left out of the point, named in the notice, and never removed by a rollback to the point. Invalid values use the default. |
| `OMC_RUN_BUDGET_TOKENS`    | _(unset)_            | Opt-in session token budget for unattended modes. Ralph and autopilot compare spend at iteration/phase boundaries (via the `trace_summary` tool): warn at 90%, stop with a resumable budget report at 100%. Advisory on its own: the model reads the tool output. With `OMC_BUDGET_ENFORCE=hard` a hook refuses tool calls at 100% (see [budget-gate](HOOKS.md#budget-gate-budget-gatemjs)). By default `omc ralph afk` loads neither the `trace_summary` tool nor the budget hooks, so the variable has no effect there. To have tool calls refused at 100%, set both `OMC_BUDGET_ENFORCE=hard` and `OMC_AFK_INCLUDE_USER_SETTINGS=1`, with the plugin installed; with `hard` alone the launch is refused. |
| `OMC_BEADS_DETECT`         | _(unset)_            | Set to `1` to add a short `<beads-context>` hint at session start when the working directory or the git root has a `.beads/` directory. The hint points to `bd prime`, `bd ready` and the `beads` skill. Off by default. |
| `OMC_BEADS_WEB_INSTALL`    | _(unset)_            | Set to `1` to install the `bd` CLI at session start when `taskTool` is `beads`, the session is a Claude Code web session (`CLAUDE_CODE_REMOTE=true`) and `bd` is not on PATH. Runs `npm install -g @beads/bd`, falls back to `go install` when Go is present, then runs `bd init --quiet` when the project has no `.beads/`. Off by default. |
| `OMC_SPEND_CEILING_TOKENS` | _(unset)_           | Opt-in spend ceiling in tokens over the project's usage ledger (`OMC_SPEND_CEILING_USD` is the USD form, priced by the bundled Anthropic table plus the models of `OMC_PRICING_FILE`; a damaged price file, or a model with no price, refuses the launch). Unset means nothing is read. Every measurement first reads the transcripts the ledger knows into it: each session's transcript, its subagent transcripts at any depth (`<session>/subagents/`), and the transcripts of the other sessions recorded in the usage folder. A new Agent or Task launch and an `omc team` start are admitted only when the spend over the window, plus the bounds of the launches still running, plus their own bound, stays within it. Agent and Task launches are checked by the hooks of the plugin only: an install without the plugin checks only `omc team` starts. A team holds one bound per worker from its start until `omc team shutdown`; a team that is gone without a shutdown stops holding it after the pool's 24 h alive TTL. A ledger line that is not JSON is skipped with a stderr note that names the file. A ceiling variable set to a value that is not a positive number refuses the launch in hard mode and warns in soft mode (`spend_ceiling_invalid`). Refusals carry a `[SPEND]` reason. |
| `OMC_SPEND_WINDOW`         | `24h`                | Window of the spend ceiling: `24h` or `7d`. Any other value means `24h`. |
| `OMC_SPEND_MODE`           | `soft`               | `soft` admits a launch with no launch bound (with a warning); `hard` refuses it, and stops a subagent that reaches its bound. A USD ceiling in `hard` refuses every launch (`spend_usd_hard_unsupported`): use `OMC_SPEND_CEILING_TOKENS`. |
| `OMC_SPEND_LAUNCH_BOUND_TOKENS` | _(unset)_       | Worst-case tokens one launch may spend. A team start reserves this per worker. Without it a soft launch is admitted with a warning and a hard launch is refused. |
| `OMC_SPEND_RESPONSE_MARGIN_TOKENS` | `32000`       | Hard mode only: tokens reserved on top of the bound for the last answer of an agent. A team start reserves it for every Claude worker. |
| `OMC_STALE_RUN_HOURS`      | `2`                  | Stale-run watchdog threshold in hours. A SessionStart hook reports unattended-mode state files left `active: true` with no mtime progress for this long (the signature of a crashed run). Advisory only — the watchdog never mutates state or resumes runs.                |
| `OMC_PRECOMPACT_MODES` | _(unset)_ | Set to `1` to add the ralplan phase and the active ultragoal story, its plan artifact and its stop-block count to the PreCompact checkpoint and the restore block after compaction. The ultragoal entry is also limited to the session that runs the ultragoal. Unset or any other value: the checkpoint and its restore block are unchanged. |
| `OMC_FIVE_HOUR_GUARD_CONFIG` | _(unset)_ | Path of the JSON configuration file of the opt-in five-hour limit guard and its settings tool (`tools/five-hour-guard/`). Nothing reads it unless you run those scripts. See [Five-hour limit guard](HOOKS.md#five-hour-limit-guard-opt-in-not-part-of-the-plugin-hook-set). |
| `OMC_SLASH_SEED_AFTER_FILTERS` | _(unset)_ | Set to `1` to seed an explicit workflow slash, such as `/autopilot`, only when the filters keep that mode. Unset: an explicit slash is not filtered and writes its state as before. Plugin only, and only with `taskSizeDetection.enabled: true`: then a small explicit `/ralph` or `/autopilot` runs as its skill without its state. A short `ralph` prompt (15 words or fewer, no path, symbol, issue or PR number, list, error name or test command) goes to `ralplan` with or without this filter; `force:` runs it directly. After an approved `ralplan` plan with a launch hint, a short `ralph` request starts it at once. See HOOKS.md, Task-size filter. |
| `OMC_REPLAY_CYCLE_RECENT_200` | _(unset)_ | Set to `1` to make the session-replay cycle detector search only the last 200 agent starts and try every start offset. Unset: a cycle must start at the first agent start, and the whole session is scanned. |
| `OMC_MAX_BACKGROUND_TASKS` | _(unset)_ | Whole number from 1 to 50: how many background commands and subagents one session may run at once. Overrides `permissions.maxBackgroundTasks`. Plugin only. Counted: a Bash or PowerShell call with `run_in_background: true`; an Agent or Task call with `run_in_background: true` (always counted), or with no `run_in_background` (a teammate with a `name` too), unless the host has `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` set to `1` or `true`, or the call comes from inside a subagent. Not counted: Monitor and SendMessage calls, an Agent or Task call with `run_in_background: false`, and a foreground command that is moved to the background after its timeout. See HOOKS.md, Background task limit. |
| `OMC_CHECK_QUEUE` | _(unset)_ | Unset, or any value other than `0`: `omc queue run -- <command...>` waits for a free slot, and Claude's own heavy commands do not wait. `1` also makes the heavy Bash and Monitor commands of Claude wait. Plugin only. See HOOKS.md, Check queue. `0` turns everything off, so `omc queue run` starts its command at once. Both are bypassed when `CI` is set and on Windows. See Check Queue. |
| `OMC_CHECK_QUEUE_SLOTS` | _(dynamic)_ | Whole number from 1 to 64: how many checks may run at once across sessions. Unset, one slot per 4 cores and per 4 GiB of memory, whichever is less, at least 1. See Check Queue. |
| `OMC_ABANDONED_CLEANUP` | _(unset)_ | Unset or any value other than `report` and `stop`: off. `report` only lists the teams and programs that a session left behind, in `omc doctor processes`. `stop` also puts an idle team to sleep, keeping its reports, tasks and worktrees, and stops an orphaned program, once the grace time passes. Busy and unknown ones are never stopped. `0` turns it off. On Windows only `report` works. The setting is shared by the whole computer: each top-level session start writes it to one file, which the sweep reads before each cycle, so the last start decides. See [`omc doctor processes`](#diagnose-installation-issues). |
| `OMC_ABANDONED_GRACE_MINUTES` | `30` | Whole number from 5 to 1440: minutes a left-behind team or program waits before it is acted on. Any other value means 30. |
| `OMC_HOST_LOAD_GATE` | _(unset)_ | `warn` writes one stderr line when a team start finds the host saturated, and the start goes on; `enforce` refuses the start. Unset: off, unless a threshold is set (then `warn`). `off` or `0` turns it off even when a threshold is set. See Host Load Gate. |
| `OMC_HOST_LOAD_THRESHOLD` | _(dynamic)_ | CPU load threshold (1-minute average). The host counts as saturated above it. Setting it alone selects `warn`. Default: 80% of available cores. Zero is valid; empty, malformed, negative, or non-finite values use the default. |
| `OMC_FREE_MEMORY_THRESHOLD` | `256` | Free memory threshold in MB. The host counts as saturated when free memory falls below this. Setting it alone selects `warn`. Zero is valid; empty, malformed, negative, fractional, or unsafe integer values use the default. |
| `OMC_MAX_SIBLING_SESSIONS` | `8` | Maximum concurrent OMC sessions; checked only when this variable is set, and it then also counts the directories of ended sessions. Setting it alone selects `warn`. Zero is valid; empty, malformed, negative, fractional, or unsafe integer values use the default. |
| `OMC_SKILL_STRICT_FUZZY`   | _(unset)_            | Set to `1` to make learned-skill fuzzy triggers (`matching: fuzzy`) stricter: a prompt word counts as a fragment of a trigger only when it has 4+ characters (bridge) or 3+ characters, is not a common word such as `the` or `for`, and is a prefix of the trigger or at least half its length (matcher). Off by default, so `a` or `the` can still match inside a longer trigger. |
| `OMC_HOST_LOAD_GATE_DISABLED` | _(unset)_ | Set to any value to disable the host load gate entirely. |
| `OMC_RESOURCES` | _(unset)_ | Set to `1` to register `omc resources`, which lists the memory and CPU of the Claude sessions and team workers on this computer. Unset, the command does not exist. See [Resource use](#resource-use-omc-resources). |
| `OMC_MEMORY_PROJECT` | _(unset)_ | With `OMC_ONLY_TOOLS=memory`, the absolute path of the project whose memory the three memory tools use; it may lie in another git repository. A path that is refused returns `Memory refused:` with the reason on each call. See [Memory in another MCP app](./TOOLS.md#memory-in-another-mcp-app). |
| `OMC_MEMORY_MODE` | _(unset)_ | Memory mode of the observer and of the autonomous memory, for example `code--pl` (`code`, `knowledge`, the `--chill` variant, and a language code as a suffix). Unset keeps the observer as it is. A project file `.omc/memory-mode.json` (`{"mode": "..."}`) wins over it. `omc memory mode` shows the active mode and `omc memory mode list` lists the modes; a broken choice is logged to `memory/modes.log` under the OMC state root. |
| `OMC_ONLY_TOOLS` | _(unset)_ | Set to `memory` to list only `memory_save`, `memory_entry` and `recall_search` on the standalone MCP server, and to turn the memory switch on unless `OMC_MEMORY` holds a value. An unknown group stops the server at start. See [Memory in another MCP app](./TOOLS.md#memory-in-another-mcp-app). |
| `OMC_ONBOARDING` | _(unset)_ | Set to `1` to show the first-run onboarding checklist at the start of a top-level session (startup only; not in team workers, subagents or headless runs). The checklist is `onboarding.md` in `<config>/.omc`, where `<config>` is the Claude config folder; it is removed and `onboarding.done` is written there once every item is marked. |
| `OMC_TEAM_STRICT_MANIFEST_READ` | _(unset)_ | Set to `1` to make team config reads reject a corrupt or unreadable `manifest.json` even when `config.json` is revisioned. Unset: a revisioned config is returned and the manifest is ignored. |
| `OMC_TEAM_TASK_FAILURE_LIMIT` | _(unset or invalid: no refusal)_ | Failure limit of a team task, read at team start: a whole number from `0` to `100`. Set above `0` when the team starts, `omc team api claim-task` refuses a task that has failed that many times; the leader runs it again with `omc team retry --override "<reason>"`. Unset or invalid (not a whole number from `0` to `100`): `claim-task` is not refused, but `omc team retry`, `omc team wait`, `omc team status` and the leader message still use 3 failures as the limit. `0` turns all of them off. Failures are counted either way. |
| `OMC_TEAM_TASK_LEASE_MS` | _(unset: 15 min)_ | Team task claim lease length in milliseconds (claim, renewal, recovery adoption). Non-positive or non-numeric values use 15 min; values above 4 h are capped at 4 h. See [Team Task Claim Lease Length](FEATURES.md#team-task-claim-lease-length). |
| `OMC_TEAM_PHASE_GUARD` | _(unset, off)_ | Set to `1` to check the team phase of each team state write (`state_write`): a move into `team-verify` is refused while a task is still open (in progress, or pending with an owner), or, with no task list, while `tasks_completed` is below `tasks_total`; each move into `team-fix` adds a fix loop, and the run moves to `failed` once the count passes `max_fix_loops` (default 3). Within a run, a write cannot lower `fix_loop_count` or raise `max_fix_loops` without `fix_loop_override_reason`; a `team-plan` write over an inactive or terminal state starts from zero, and one over an active state follows the same rules. Unset changes nothing. |
| `OMC_TEAM_PHASE_STRICT_FAILURES` | _(unset)_ | Set to `1` to use the strict failure rules in `inferPhase` (`src/team/phase-controller.ts`), applied once no task is pending, blocked or in progress: a `permanentlyFailed` task never has retries left, and the team is `failed` once nothing is pending or in progress and no explicitly failed task has retries left, even when some tasks completed. A task whose metadata has no `maxRetries` has no retries left. Unset keeps the default rules. |
| `OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS` | _(unset)_ | Set to `1` to count a worker whose provider is dead as neither alive nor idle in the leader hint that the team runtime writes to stderr and `omc team status` shows, even when its pane is still open. With no alive worker left the hint is to launch a new team; with only idle workers left, to reuse the team. Unset, a live pane counts as alive, and the hint stays at waiting for the team with `omc team wait`. |
| `OMC_TEAM_READY_TIMEOUT_MS` | _(unset)_ | Length in milliseconds of a worker's readiness wait. The startup wait (inbox delivery and recovery of an idle worker) is clamped to 30000..120000 and is 30000 when unset or not an integer. The wait of the deprecated `scaleUp` is 45000 when unset or below 5000, with no upper limit. Setting it does not turn a wait off. The retired `OMC_TEAM_SKIP_READY_WAIT` turned off only the `scaleUp` wait. The remote start has its own limits: the link must connect within 60 seconds, then the host has 180 seconds to report the agent started (see [Starting a team with remote workers](TOOLS.md#starting-a-team-with-remote-workers)). |
| `OMC_AGENT_PREFLIGHT_CONTEXT_THRESHOLD` | _(unset)_ | Retired: the agent-spawn preflight context gate was removed, so the variable has no effect. Setting it prints one notice per session at SessionStart. Use `OMC_CONTEXT_GUARD_THRESHOLD` with `context-guard-stop.mjs` instead (see [HOOKS.md](HOOKS.md#pretooluse)). |
| `OMC_STAGE_HINTS` | _(unset)_ | Set to `1` to get one line that names the skill fitting the stage of a plain prompt with no workflow keyword, chosen by work context (`dev` or `knowledge`): a stack trace suggests `debug`, a request to research sources suggests `research`. Each skill is hinted once per session; the line is at most 160 bytes. Unset changes nothing. |
| `OMC_KNOWLEDGE_GATES` | _(unset)_ | Set to `1` to add a completion criterion when a workflow starts on knowledge work (work context `knowledge` with medium or high confidence, see `omc km`). The keyword hook then adds an `[OMC CONTEXT: knowledge]` block with one criterion line for the first resolved workflow that has one (`ralplan`, `autopilot`, `ralph` or `ultragoal`; review workflows get none); `dev` work and prompts without a workflow keyword get nothing. The keyword hook in `scripts/` and the standalone hook in `templates/hooks/` (installed without the plugin) read the same switch. |
| `OMC_KEEP_AWAKE` | _(unset)_ | Set to `1` to keep the computer awake while a session works. Each tool use and prompt extends the session lease to 900 s. The Stop hook shortens it to 300 s (`STOP_GRACE_SEC` in `scripts/lib/keep-awake.mjs`), so the computer may sleep about 300 s after a turn ends; the next tool use or prompt extends it again. When the Stop payload lists background work (`background_tasks` or `session_crons` is non-empty), the Stop hook keeps the 900 s lease instead. A host whose Stop payload carries neither field gives OMC no such signal, so background work there does not keep the computer awake after a Stop. Background work that runs longer than the lease does not keep the computer awake, unless a tool call runs in the meantime. The session end releases the lease. This works only when OMC is installed as a plugin: a standalone install (`templates/hooks`) runs none of these hooks, so the variable does nothing there and prints nothing. A detached holder runs one OS inhibitor (`caffeinate` on macOS, `systemd-inhibit` on Linux, `powershell.exe` on WSL, PowerShell on Windows) while any lease is live; the holder runs in the keep-awake state directory, not in the directory the session started in. Lease files that ended more than an hour ago are removed when the holder checks them. If the inhibitor program is not on `PATH`, one `systemMessage` says so. On WSL the program is `powershell.exe`, which WSL puts on `PATH` by default. `WSL_INTEROP` is not checked: with interop off, the start fails and the failure is reported as below. A container on the WSL2 kernel (for example Docker Desktop) also counts as WSL, and has no `powershell.exe` on `PATH`, so it gets this message instead of the `systemd-inhibit` one. On WSL the Windows host is meant to be kept awake, not the WSL VM. The inhibitor reads one line per poll on its stdin and ends when stdin closes or when no line comes for six polls, or for 30 s if that is longer (a poll of 5 s or more makes the limit six polls). A holder that ends closes stdin and waits up to 5 s for the inhibitor to exit before it kills it; a killed holder closes stdin through the operating system. The tests use a fake `powershell.exe` on Linux and the real Windows PowerShell on Windows; the path has not been run on a real WSL host, so whether the end of stdin reaches `powershell.exe` through interop, and whether the Windows host then sleeps again, is not yet verified. If the inhibitor exits or fails while a lease is live, the holder ends, one `systemMessage` says so, and OMC starts a new holder only after 10 minutes. Warning: with the screen locked the session keeps running, and on Linux manual suspend is blocked too. |
| `OMC_KEEP_AWAKE_TTL_SEC` | `900` | Lease length in seconds used with `OMC_KEEP_AWAKE=1` when it is longer than 900, for tools that run more than 15 minutes without a hook. Values that are not positive numbers are ignored. |
| `OMC_KEEP_AWAKE_POLL_MS` | `5000` | How often the holder checks the leases, in milliseconds. Positive integers only; other values use the default. |
| `OMC_POLICY` | _(unset)_ | Set to `1` so that `omc doctor conflicts` adds the findings of `.omc/policy.jsonc` in the working directory to its report. A directory without that file is reported as missing (nothing checked), and a file that cannot be read as an error. See [Policy check](#policy-check). |
| `OMC_AGENT_EXTRA_DISALLOWED_TOOLS` | _(unset)_ | Comma-separated tool names or patterns appended to every agent's `disallowedTools` list, for example `mcp__server__*`; the value `desktop` expands to the eight desktop-app patterns. Unset or empty changes nothing. Reaches the SDK agent definitions and the legacy `~/.claude/agents/` copy, not agent files that Claude Code reads from the plugin; the bundled agent files already list the desktop patterns themselves. See [Extra disallowed tools](#extra-disallowed-tools-omc_agent_extra_disallowed_tools). |
| `OMC_TRACE_EVENTS` | _(unset, off)_ | Set to `1` to put hook runs and tool calls into the session trace that `trace_timeline` and `trace_summary` read: `scripts/run.cjs` also writes its hook rows (with session, owner and exit code), and the PostToolUse and PostToolUseFailure hooks write a `tool_end` event per call (no arguments, no output). Unset changes nothing; see HOOKS.md. |
| `OMC_REFERENCES` | _(unset, off)_ | Set to `1` to list the described project references (`.omc/references.json` and `references.json` in the OMC config directory; a reference without a description is not listed) in the session context, and expand `@alias` mentions in prompts. A repository is read from the user `references.json` only. Repositories are cloned with `git` into the reference cache in the background at session start (needs network); `omc references sync` runs the clone by hand. A clone is refreshed by `omc references sync`, and at session start in the background at most once a day per repository; a failed refresh keeps the old clone whole and does not block the session; a syntax error in the project `references.json` does not stop the background clone of the user's repositories, and `omc references sync` reports it (`omc references rm` removes only the alias). The context block is the first to be dropped when the session-start budget is full. Other values and unset leave it off. |

#### Policy check

`omc policy check` compares the Claude Code configuration with the reviewed policy in `.omc/policy.jsonc`: exit 0 when clean, 1 with findings, 2 on error. The team rules (`team.roleRouting`, `team.workers`) are checked for every canonical team role except the orchestrator, which is pinned to claude. A role without a `roleRouting` entry takes `team.ops.defaultAgentType`, or claude. A `scopes` entry applies to the roles it names. `--role <role>` checks one role alone. `--severity-min error` shows only the errors: a rule that cannot be checked (`policy/omc-state-unobservable`) is an error and stays shown, while `policy/sandbox-allowlist-missing` is a warning. `omc doctor policy` reports the same findings and exits 0 also with findings. `team.roleRouting` lists name the built-in providers; a custom provider of `team.customProviders` cannot be named, so `allowProviders` excludes it. `ingress.reply` checks every enabled reply input: `allowPlatforms` can name `discord-bot`, `slack-bot` and `telegram`, while Feishu, the inbound chat adapters and the X adapter cannot be named, so an allow-list excludes them.

#### Headless factory and AFK settings

Factory chain links and `omc ralph afk` use Claude Code's `project,local` setting sources by default, so user-level settings and hooks do not run in these unattended sessions. Set `OMC_AFK_INCLUDE_USER_SETTINGS=1` in the environment that launches OMC to include the `user` source (`user,project,local`). Factory chains capture this choice in the initial link ledger and carry it through later links and recovery, so a recovering process's environment cannot change the chain's setting sources. This is opt-in because user-level settings may run arbitrary hooks in unattended sessions; enable it only when those hooks are trusted.

#### Host Load Gate

The host load gate checks host resources (CPU load, free memory, and the number of live OMC sessions) before a team starts. It is off unless a switch names it:

- `OMC_HOST_LOAD_GATE=warn` writes one line to stderr when the host is saturated, and the team starts.
- `OMC_HOST_LOAD_GATE=enforce` refuses the start with `host_load_gate_refused:<reason>`, before any state, lock, pane or spend reservation is made.
- An explicit threshold (`OMC_HOST_LOAD_THRESHOLD`, `OMC_FREE_MEMORY_THRESHOLD` or `OMC_MAX_SIBLING_SESSIONS`) selects `warn` when no mode is set.
- `OMC_HOST_LOAD_GATE_DISABLED` turns the gate off whatever the other switches say.

**Behavior**:
- The gate runs once, at the start of a team (`startTeamV2`). It does not run for `scaleUp` (adding workers to a running team), and it does not gate browser launches, test runners or package installs. Nothing waits: a saturated host is reported or refused at once.
- **Fail-open**: when the host metrics cannot be read, the gate allows the start.
- **Session count**: `OMC_MAX_SIBLING_SESSIONS` is checked only when it is set. The count also includes the directories of ended sessions.
- **Default thresholds** (used when no value is set): CPU load above 80% of the cores, or free memory below 256 MB, counts as saturated.

**Example**: refuse a team start on a saturated host, with at most 4 concurrent sessions:

```bash
export OMC_HOST_LOAD_GATE=enforce
export OMC_MAX_SIBLING_SESSIONS=4
```

#### Check Queue

`omc queue` is a shared pool of check slots for the whole computer, so several sessions that run full test suites at once take turns. Nothing uses it unless a command is wrapped or `OMC_CHECK_QUEUE=1` is set (see [Check queue in HOOKS.md](HOOKS.md#check-queue-opt-in-omc_check_queue1)):

- `omc queue` prints the slots in use and the runs waiting for one.
- `omc queue run -- <command...>` waits for a free slot, then starts the command without a shell. Arguments are passed as they are, a space included. SIGTERM and SIGHUP sent to `omc queue run` are passed on to the command. Ctrl+C reaches the command through the terminal, so SIGINT is not passed on again. `omc queue run` exits with the command's exit status; a command that ends by a signal exits with 128 plus the signal number. The slot is released when the command ends, however it ends.

```bash
omc queue run -- npx vitest run
```

Claude's own heavy commands wait only when the hook is on: `omc features enable check-queue --mode 1` (the panel's `On, 1` choice) writes `OMC_CHECK_QUEUE=1`. A plain `omc features enable check-queue` writes `OMC_CHECK_QUEUE=queue`, which makes only `omc queue run` wait; a mode already saved in settings.json is kept.

**Behavior**:
- A run waiting for a slot prints `[OMC] Waiting for a check slot: position 2 of 3 (2 slots). See: omc queue` on stderr when it starts to wait and every 15 seconds after that.
- Time limit: the wait of `omc queue run` is part of the Bash call that runs it. Give that call a time limit (the `timeout` of the Bash tool) longer than the wait plus the run; a call that reaches its limit ends, and its wait ends with it. The hook's wait for a Claude call is outside that limit.
- A run that waits more than 10 minutes, or that finds the queue off or unusable, starts without a slot. A run that cannot take the queue's lock for 3 seconds, for example because the state folder is not writable, is treated the same way. A waiting run whose queue lock stays busy for 30 seconds in a row, for example because a lock was left broken, also starts without a slot; any poll that gets the lock resets that count. A command that is itself started under `omc queue run` (a descendant of the process holding a slot) starts at once. Under a Claude Bash or Monitor call that holds a slot, a process below the call's shell starts at once only when that shell started after the slot was granted and its command line runs the whole command of the call: the argument of an `eval ` in that line, normalized (quotes and backslashes removed, `< /dev/null` dropped, each run of whitespace one space), must equal the call's command normalized the same way. The comparison is of the whole argument, not of a prefix. A nested `omc queue run` of that call is such a process; a parallel call of the same session runs another command and waits.
- Each waiting or holding run is recorded under the OMC state root in `check-queue/` with a short label, never the whole command: for `omc queue run` the program name (`npx` for `npx vitest run`), for a Claude Bash or Monitor call the program and its script or goal (`vitest`, `npm test`). The ticket of a Claude Bash or Monitor call also keeps only the length and SHA-256 of its whole command, normalized the same way, never the text. A record whose process has ended is removed on the next call.
- Plugin only. With `OMC_CHECK_QUEUE=1`, a Bash or Monitor call of Claude whose command is a heavy test, build or type-check command waits for a slot the same way, for at most 9 minutes. Its ticket is released when the call settles, when its permission is denied, at the end of its batch, when its subagent stops, when the main agent stops (Stop releases only the main agent's tickets) or when the session is interrupted (Interrupt releases all its tickets, its subagents included). A command that the call starts in the background keeps the slot until its own process ends, at most 30 minutes after the slot was granted; Stop does not end it. A command run inside a slot that is already held (`OMC_CHECK_QUEUE_HELD=1` in its environment) takes no second slot.
- The queue is bypassed, and the command starts at once, when `CI` is set to a non-empty value, when `OMC_CHECK_QUEUE=0`, on Windows, or when any error prevents the queue from being used. `OMC_CHECK_QUEUE=0` also turns off the hook for Claude's commands.
- With `OMC_CHECK_QUEUE=1`, the HUD bar shows `queue 2/3` (the default English label; `locale` changes it) while a Bash or Monitor call of this session waits for a slot through the hook: the second of three waiting runs. The `checkQueue` element is on in the `focused`, `full` and `dense` presets and off in `minimal` and `opencode`. A run started with `omc queue run` has no session, so it is not shown on the bar; use `omc queue` for it.
- The place on the bar refreshes by itself only when `statusLine` in `settings.json` sets `refreshInterval`; OMC's installer does not set it. Otherwise run `omc queue` for the current place.
- A custom `layout.main` replaces the default element order, so it must list `checkQueue` for the bar to show it.
- With `OMC_CHECK_QUEUE` set to anything but `0`, each team worker is told to run full test suites, builds and type checks through `omc queue run -- <command>`, Claude workers included, except a Claude worker when the value is `1`: its Bash and Monitor calls wait through the PreToolUse hook of the plugin (see HOOKS.md), and that hook is on only with `OMC_CHECK_QUEUE=1`. Without the plugin a Claude worker at `1` has no check queue at all. When a run waits for a slot and that wait ends without one (the 10-minute limit, or a queue lock that stays busy), the command starts without one.

#### Centralized State with `OMC_STATE_DIR`

By default, OMC stores state in `{worktree}/.omc/`. This is lost when worktrees are deleted. To preserve state across worktree lifecycles, set `OMC_STATE_DIR`:

```bash
# In your shell profile (~/.bashrc, ~/.zshrc, etc.)
export OMC_STATE_DIR="$HOME/.claude/omc"
```

> Shell rc files are not sourced by GUI-launched editors. For those sessions the
> supported delivery channel is `settings.json` `env` (verified: keys defined only
> there are present in spawned hook and statusline processes):
>
> ```json
> { "env": { "OMC_STATE_DIR": "/home/you/.claude/omc" } }
> ```
> Set it in `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`).

This resolves to `~/.claude/omc/{project-identifier}/` where the project identifier uses a hash of the git remote URL (stable across worktrees/clones) with a fallback to the directory path hash for local-only repos.

If both a legacy `{worktree}/.omc/` directory and a centralized directory exist, OMC logs a notice. Processes that inherit `OMC_STATE_DIR` use the centralized directory; misconfigured processes that do not inherit it use the legacy directory and now also warn (legacy branch mirrors the centralized-branch check by discovering `OMC_STATE_DIR` from `settings.json` `env` when present). You can then migrate data from the legacy directory and remove it.

#### OMC state, gitignore, worktree, and workspace contract

OMC's project-local state root is `.omc/` unless `OMC_STATE_DIR` or `.omc-workspace` changes the root resolution described below. The default root contains runtime and audit artifacts such as:

- `.omc/state/` and `.omc/state/sessions/{sessionId}/` — mode state, session-scoped state, replay markers, and recovery metadata.
- `.omc/notepad.md` and `.omc/project-memory.json` — local session notes and project memory.
- `.omc/plans/`, `.omc/research/`, `.omc/logs/`, `.omc/artifacts/`, `.omc/handoffs/`, and `.omc/ultragoal/` — generated plans, research outputs, logs, advisor artifacts, team handoffs, and ultragoal ledgers.
- `.omc/team/` — opt-in native team worker worktrees when team worktree mode creates them.
- `.omc/skills/` — the only project-local `.omc` subtree intended to be committed when the team wants to share OMC-authored skills.

Git handling is intentionally conservative. The repository `.gitignore` keeps `.omc/` itself visible, ignores `.omc/*`, and then re-includes `.omc/skills/` plus `.omc/skills/**`. That means generated state stays untracked by default, while project skills can be reviewed and committed explicitly. Do not force-add runtime `.omc` files unless you are deliberately attaching a sanitized artifact to an issue or test fixture; runtime state can include prompts, transcripts, absolute paths, machine identifiers, and workflow history.

Worktree behavior follows the resolved state root:

- **Default single repo / monorepo**: `getOmcRoot()` uses the git toplevel, so every package below one git root shares `{repo}/.omc/`.
- **Git-less directories**: all cwd variants use the canonical `$HOME/.omc/` root; with `OMC_STATE_DIR`, they use `$OMC_STATE_DIR/non-git`. Existing cwd-local `.omc/` trees are never adopted or mutated implicitly. Protected locations such as `~/.ssh`, `~/.claude`, `~/.config`, user content directories, and descendants of system temp/OS roots are rejected as migration sources. Use the explicit `state_migrate_non_git` tool for owner-checked, non-overwriting migration. Session ownership still comes from `session_id`, and no time-based cleanup is performed.
- **Linked git worktrees**: without `OMC_STATE_DIR`, each linked worktree has its own `{worktree}/.omc/`; removing that worktree removes its local OMC state. Re-run setup from the worktree you are actively using so installed hooks and generated instructions match that checkout.
- **Persistent state across worktree deletion**: set `OMC_STATE_DIR`; OMC writes to `$OMC_STATE_DIR/{project-id}/`, where the project id is stable across linked worktrees when a remote or primary git dir is available.
- **Multi-repo workspace**: add `.omc-workspace` to a non-git parent when independent sibling repos should share `{parent}/.omc/`. This is for multi-repo workspaces, not ordinary monorepos.

State MCP tools honor an explicit `workingDirectory`. In a git-less session, it identifies the legacy source for explicit migration while state storage follows the canonical non-git root; in a git-backed session, repository and linked-worktree boundary checks remain enforced. A path from another repository or a failed Git probe is rejected rather than silently substituted with the session cwd.

The `state_migrate_non_git` tool is the only supported non-git legacy migration
path. It requires the exact owning `session_id`, reads only
`.omc/state/sessions/<session_id>/*.json`, copies records whose embedded owner
matches that ID into the canonical root, never overwrites an existing
destination, preserves source bytes, and reports copied/skipped/rejected
filenames. It never deletes or mutates the legacy source and refuses Git,
sensitive, system-temp, and symlinked legacy roots.

#### Session-scoped state cannot capture another session (#3873)

Mode-state files that carry a `session_id` under `.omc/state/sessions/<id>/` are authoritative only for that session. They cannot attach to, resume, or disarm a different session. Only legacy flat-layout files without a `session_id` can bind to whatever session starts next in that directory.

Do not treat idle time as evidence that a session has ended. OMC performs no time-based cancellation of session-scoped state; cleanup tooling must preserve session-owned files and must not use a time threshold to delete active state.

When migrating to `OMC_STATE_DIR`, remember that setting the variable does not migrate existing contents. Copy or migrate legacy state first, then enable the centralized root; otherwise old plans, notepads, and project memory remain in their original `.omc/` location and are no longer visible.

Plan persistence follows the same rule. Default generated plans under `.omc/plans/` are local operational artifacts and are ignored. If a plan should become durable project documentation, move it to a tracked docs path or set `planOutput.directory` to a reviewed directory such as `docs/plans`; the plan skill then copies each saved plan there, keeps the original, and makes no copy for an absolute path, `~`, `..` or over an existing file with other content; keep machine-local session state in `.omc/`.

Cleanup rule of thumb: after OMC sessions are stopped, it is safe to delete ignored runtime subtrees such as `.omc/state/`, `.omc/logs/`, `.omc/artifacts/`, `.omc/research/`, or `.omc/ultragoal/` if you no longer need their recovery/audit history. Do not delete `.omc/skills/` unless you intend to remove project-scoped skills.

#### Multi-repo workspaces with `.omc-workspace`

When you have several independent git repos under one parent directory and the parent itself is **not** a git repo, OMC cannot infer a shared root via `git rev-parse --show-toplevel`. Each sub-repo would get its own isolated `.omc/`. To anchor a single `.omc/` at the parent, drop a `.omc-workspace` marker file there:

```bash
cd /path/to/my-workspace            # parent dir (not a git repo)
echo '{}' > .omc-workspace          # empty JSON is fine
```

From any sub-directory (including inside any sub-git-repo), OMC resolves `.omc/` to `/path/to/my-workspace/.omc/`. The marker may also carry an explicit project identifier so all sessions share state regardless of the parent dir name:

```json
{ "id": "my-org-bidchex" }
```

Resolution order inside `getOmcRoot()`:

1. `OMC_STATE_DIR` (centralized).
2. `.omc-workspace` marker (multi-repo workspace).
3. `git rev-parse --show-toplevel` (monorepo / single repo).
4. `process.cwd()` (last resort).

Once a workspace is anchored, multiple Claude Code sessions in different sub-repos can run `/oh-my-claudecode:ultragoal`, `/oh-my-claudecode:ralph`, `/oh-my-claudecode:execute`, and `/oh-my-claudecode:autopilot` in parallel without bleeding state. For `/oh-my-claudecode:ultragoal` specifically, pass `--plan-id <id>` or `--auto-plan-id` on `create-goals` so each session writes to `.omc/ultragoal/plans/{planId}/` instead of the shared `goals.json` — see "ultragoal multi-plan" below. The PARALLEL SESSION WARNING in `session-start.mjs` performs a PID-aware liveness check and no longer suppresses restore when the owner session is dead.

#### `.omc/handoffs/` shared contract

`.omc/handoffs/` is intentionally **shared across team runs** by design. Its purpose is inter-session message passing: team stage handoffs (plan → prd → exec → verify) accumulate here so a later `team` run can resume from the last non-terminal stage without losing decision history.

**Only the `team` skill writes to `.omc/handoffs/`.** All other code that reads the directory does so read-only. This is enforced by the lint test `tests/lint/handoffs-writers.test.ts`, which scans `src/**` and `templates/**` and fails if any file outside `src/team/` or `src/hooks/team-pipeline/` references `handoffs/` as a write target.

- Handoff files survive team cancellation and OMC state cleanup intentionally — they are post-mortem artifacts. Claude Code 2.1.178+ removed native `TeamCreate`/`TeamDelete`; teams use the implicit agent team with `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`, spawning teammates through the Agent/Task tool with distinct `name` values.
- Do **not** session-scope `.omc/handoffs/` unless the `team` skill explicitly evolves to per-session inboxes (tracked as a follow-up in the ADR).

#### Branded path types (`ReadPath` / `WritePath`)

State-file path resolution returns a branded struct from `resolveSessionStatePaths()` in `src/lib/worktree-paths.ts`:

```ts
interface SessionStatePaths {
  sessionScoped: string;
  legacy: string;
  effectiveRead: ReadPath;   // string & { __brand: 'ReadPath' }
  effectiveWrite: WritePath; // string & { __brand: 'WritePath' }
}
```

The brand prevents a hook from silently passing a read-fallback path to a writer (or vice versa) — TypeScript rejects the cross-assignment at compile time. The only legitimate producer of the brand is `resolveSessionStatePaths()` itself; an ESLint `no-restricted-syntax` rule in `eslint.config.js` blocks `as ReadPath` / `as WritePath` casts anywhere outside `worktree-paths.ts` and its tests. Compile-time regression guard at `src/lib/__tests__/session-state-paths.type-test.ts`.

#### Legacy state migration (`OMC_MIGRATE_LEGACY_STATE`)

With `OMC_MIGRATE_LEGACY_STATE=1`, OMC copies the mission board file `{omcRoot}/state/mission-state.json` into the session folder under the same state root. It does not copy files from `{worktree}/.omc/state/` into `OMC_STATE_DIR` or into a parent workspace; copy those by hand. To turn the session copy on:

```bash
export OMC_MIGRATE_LEGACY_STATE=1
```

Semantics:
- **Trigger**: checked on each mission board read (`readMissionBoardState`); no other state file is migrated.
- **Operation**: copies `{omcRoot}/state/mission-state.json` → `{omcRoot}/state/sessions/{sessionId}/mission-state.json` using an atomic `.migrating` sentinel + rename for crash recovery.
- **Idempotent**: a second run with the flag set is a no-op if the session-scoped file already exists.
- **Opt-in only**: never triggers automatically; only when `OMC_MIGRATE_LEGACY_STATE=1` is set.
- **No auto-trigger**: do not set this permanently in your shell profile; set it once for the migration session, then unset it.

#### Rollback / disable multi-repo (`OMC_DISABLE_MULTIREPO`)

If the workspace-marker resolution causes unexpected behaviour (e.g., after dropping a stale `.omc-workspace` marker), you can disable multi-repo path resolution in one env-var flip:

```bash
export OMC_DISABLE_MULTIREPO=1
```

Exact semantics:
- **Skips** `.omc-workspace` marker detection — `findWorkspaceRoot()` returns `null` immediately.
- **Falls back** to the standard `git rev-parse --show-toplevel` → `process.cwd()` resolution order.
- **Preserves** `OMC_STATE_DIR` if set — centralized state storage still works.
- **Scope**: per-process; set in the shell session where you run `claude`, not project-wide.

To restore multi-repo behaviour, unset the variable:

```bash
unset OMC_DISABLE_MULTIREPO
```

#### Ultragoal multi-plan layout

Default layout (single plan, monorepo / single session):

```
.omc/ultragoal/brief.md
.omc/ultragoal/goals.json
.omc/ultragoal/ledger.jsonl
```

Multi-plan layout, enabled by `--plan-id <id>` or `--auto-plan-id` on `omc ultragoal create-goals`:

```
.omc/ultragoal/plans/{planId}/brief.md
.omc/ultragoal/plans/{planId}/goals.json
.omc/ultragoal/plans/{planId}/ledger.jsonl
```

`--auto-plan-id` derives `{epochMs}-{slug}` from the brief title, so two parallel sessions running `omc ultragoal create-goals --auto-plan-id ...` never collide. Subsequent commands (`status`, `add-goal`, `complete-goals`, `checkpoint`, `record-review-blockers`) auto-resolve the plan when there is exactly one; when there are multiple, they require `--plan-id <id>`. `omc ultragoal list-plans` enumerates the available plan ids. The plan a mutating command (`create-goals`, `add-goal`, `complete-goals`, `checkpoint`, `steer`, `classify-blocker`, `record-user-blocker`, `record-review-blockers`) resolves is recorded as `plan_id` in the session's ultragoal state once the command has succeeded (a refused command leaves `plan_id` unchanged), which the Stop hook reads to find the plan when several exist. `status` and `list-plans` do not record. The session is the first of `OMC_SESSION_ID` and `CLAUDE_CODE_SESSION_ID` (the session id Claude Code sets in Bash commands, with its aliases `CLAUDE_SESSION_ID` and `CLAUDECODE_SESSION_ID`) that has an active ultragoal state. Without either no `plan_id` is written, and with several plans the hooks fall back to the legacy directory, which holds no plan. `omc ralph afk` exports `OMC_SESSION_ID`.

#### Ultragoal review blocker ceiling

`OMC_ULTRAGOAL_MAX_REVIEW_BLOCKERS` caps the goals a plan holds in `review_blocked` status; opt-in: unset (or `0`) means no ceiling. The count is cumulative over the plan, not consecutive rounds. Only digits are a valid value: anything else gives no ceiling with one warning line on stderr. A refused round is kept in `ledger.jsonl` as a `final_review_failed` row with `"capped":true`, and with `OMC_JEV_STOP_PROGRESS=1` the Stop hook releases the turn on it, for the plan the session resolves: the `plan_id` in its state, else the legacy layout or the only plan under `plans/`. See [docs/ultragoal.md](ultragoal.md#review-blocker-ceiling).

### When to Re-run Setup

- **First time**: Run after installation (choose project or global)
- **After updates**: Re-run to get the latest configuration
- **Different machines**: Run on each machine where you use Claude Code
- **New projects**: Run `/oh-my-claudecode:omc-setup --local` in each project that needs omc

> **NOTE**: After updating the plugin (via `npm update`, `git pull`, or Claude Code's plugin update), you MUST re-run `/oh-my-claudecode:omc-setup` to apply the latest CLAUDE.md changes.

### Remote OMC / Remote MCP Access

Issue #1653 asked whether OMC can "connect to a remote OMC" so one development machine can browse files on lab/test machines without opening an interactive SSH session.

The narrow, coherent answer today is:

- **Supported**: connect to a **remote MCP server** through the unified MCP registry
- **Not implemented**: a general "OMC cluster", shared remote filesystem view, or automatic remote-OMC federation
- **Still appropriate for full remote shell workflows**: SSH, worktrees, or a mounted/network filesystem

A server that `claude mcp` edits or removes is carried into the registry at the next sync (`omc setup`, `omc update`) when the registry entry did not change since the last sync and `~/.claude.json` holds an `mcpServers` object; if both changed, the registry version wins and the sync result says so. A config that is empty, not valid JSON, or has no `mcpServers` object changes nothing, so the registry keeps its servers (a server removed last from such a config returns from the registry). A server that `omc mcp add` or `omc mcp remove` writes is not undone by the sync that runs inside that command.

If a remote host already exposes an MCP endpoint, add it to your MCP registry (or Claude settings and then re-run setup so OMC syncs the registry to Codex too):

```json
{
  "mcpServers": {
    "remoteOmc": {
      "url": "https://lab.example.com/mcp",
      "timeout": 30
    }
  }
}
```

Sync rewrites only the fields the registry defines for a server. Fields it does not know (such as `cwd`, `oauth` or `headersHelper`) stay in `~/.claude.json`, and so do entries without a `command` or `url`. A server whose `command` or `url` changed in the registry takes the registry entry as a whole.

This gives OMC a coherent remote connection surface for MCP-backed tools. It does **not** make all remote files magically appear as a local workspace, and it does **not** replace SSH for arbitrary shell access.

If you need richer cross-machine behavior in the future, that would require a separate authenticated remote execution/filesystem design rather than stretching the current local-workspace architecture.

### Company Context via MCP

OMC also supports a narrow company-context contract on top of the existing MCP surface.

Configure it in the standard OMC config files:

- Project: `.claude/omc.jsonc`
- User: `~/.config/claude-omc/config.jsonc`

```jsonc
{
  "companyContext": {
    "tool": "mcp__vendor__get_company_context",
    "onError": "warn",
  },
}
```

- `tool` is the full MCP tool name to call.
- `onError` controls prompt-level fallback: `warn`, `silent`, or `fail`.
- The MCP server itself is still registered through the normal Claude/OMC MCP setup path.

This remains a prompt-level workflow contract, not runtime enforcement. For the full interface, trigger stages, and trust boundary, see [company-context-interface.md](./company-context-interface.md).

### Agent Customization

Edit agent files in `~/.claude/agents/` to customize behavior:

```yaml
---
name: architect
description: Your custom description
tools: Read, Grep, Glob, Bash, Edit
model: opus # or sonnet, haiku
# Optional: effort inherits from the parent Claude Code session unless you add an explicit override.
# effort: high
---
Your custom system prompt here...
```

Bundled OMC agent prompts currently do **not** ship an `effort:` frontmatter field. Any effort language inside `agents/*.md` is behavioral guidance for the prompt body, while runtime effort inherits from the parent Claude Code session unless the agent markdown explicitly declares an override.

#### Session ownership (`OMC_SESSION_OWNERSHIP`)

Default `off`. With `observe`, a prompt sent to a session that another live Claude Code host already owns (for example a second terminal that ran `claude --resume <id>`) gets a notice. With `enforce`, that prompt is blocked.

- The owner is the host process: `OMC_SESSION_OWNER_PID` when set, otherwise the parent process of the hook. Its record is `session-owners/<session_id>.json` under the global OMC state root, so every project and worktree sees the same owner.
- `enforce` blocks the prompt and names the command `claude --resume <id> --fork-session`. `observe` lets the prompt through and adds the same text as a system message.
- A live owner is recognised by PID and start identity. A dead owner, or a PID now used by another process, is taken over without a notice. If the identity probe gives no answer within 500 ms (3 s on Windows, where PowerShell starts slowly), the prompt goes on with a warning.
- SessionStart claims the session and SessionEnd releases it. Neither warns or blocks.
- The check runs only in the plugin install. The standalone install copies its own hook scripts, which do not contain it, so `OMC_SESSION_OWNERSHIP` does nothing there.
- `OMC_SKIP_HOOKS=keyword-detector` and `DISABLE_OMC=1` also turn off this check, because the prompt check runs in the keyword detector. Team workers (`OMC_TEAM_WORKER`) never check.

#### Extra disallowed tools (`OMC_AGENT_EXTRA_DISALLOWED_TOOLS`)

Set `OMC_AGENT_EXTRA_DISALLOWED_TOOLS` to a comma-separated list of tool names or patterns to add them to the `disallowedTools` list of every agent that OMC reads or writes (SDK use and the `~/.claude/agents/` copy; the plugin install does not read the variable, see the table below). Tokens are trimmed, empty tokens and tokens with a line break are ignored, and duplicates are removed. The `~/.claude/agents/` copy is plain YAML text, so there a token that YAML would not read as plain text (a colon followed by a space, a space followed by `#`, a leading `-`, `?`, `#`, `&`, `*`, `!`, `|`, `>`, `%`, `@`, a quote, a backtick, `[` or `{`, an extra line-break character such as U+2028, a control character such as U+0007 or U+007F (or any other character YAML does not allow, such as U+FFFE), or a word YAML reads as null, a boolean or a number) is skipped with one line naming it in the install log; a `*` inside a pattern such as `mcp__server__*` is fine. The extra tokens are appended after the agent's own entries (read-only agents keep `Write, Edit`); the option never removes an entry. The value `desktop` expands to `Artifact`, `ArtifactComments`, `ArtifactData`, `ArtifactCheck`, `mcp__ccd_turn__*`, `mcp__ccd_session__*`, `mcp__visualize__*` and `mcp__Claude_Browser__*`, and can be combined with other tokens, for example `desktop,mcp__server__*`. The bundled `agents/*.md` files already list these patterns after their own entries, so the variable is for further tokens. The bundled lists of `designer`, `test-engineer` and `verifier` stop at the seven patterns before `mcp__Claude_Browser__*`, because these agents may need the browser tool; the `desktop` value is the same for every agent and adds that pattern to them, so list the tokens you want explicitly instead of using `desktop` if one of these agents needs the browser tool. `omc capabilities lock` records the effective list, so run `lock` and `check` with the same value of the variable. With the variable unset or empty, every agent keeps the list of its file. OMC passes each entry through unchanged; how Claude Code matches a name or a `*` pattern is up to Claude Code.

| Path of an agent definition | Reached |
| --- | --- |
| Agent definitions from `getAgentDefinitions` (SDK use, `omc capabilities`, which shows the effective list) | Yes, read on every call |
| `omc install` or `omc setup` without the plugin, which copy `agents/*.md` to `~/.claude/agents/` | Yes, when the files are written: run it with the variable set and `--force`, because existing files are skipped without `--force`. The variable must be in the environment of every forced installation, including `omc update` and the automatic update: a forced installation without it rewrites the files from the bundled ones and the additions are gone. A copy that differs from the bundled file is treated like any file you edited, so OMC's cleanup of stale and plugin-duplicate agent files, which compares exact bytes, leaves it in place; when you move to the plugin or an agent is retired, delete such copies from `~/.claude/agents/` yourself. An existing `disallowedTools:` entry that is empty, a block list, a flow list or followed by a comment is left as it is |
| Plugin install, where Claude Code reads `agents/*.md` from the plugin directory itself | No: no OMC code runs on this path, so the variable has no effect there; the agents carry the `desktop` patterns (without the browser pattern for `designer`, `test-engineer` and `verifier`) in the `disallowedTools:` line of their own files |

For the plugin path, the list comes from the file Claude Code reads, and a plugin install has no persistent switch for it. An edit of the `disallowedTools:` line in the plugin's agent file is lost when the plugin is updated. A copy of the agent file in `~/.claude/agents/` (see Agent Customization above) has the agent name without the `oh-my-claudecode:` prefix, and it has not been shown to replace the plugin agent. Which agent file Claude Code uses, and its permission rules, are described in the Claude Code documentation, not here.

### Project-Level Config

Create `.claude/CLAUDE.md` in your project for project-specific instructions:

```markdown
# Project Context

This is a TypeScript monorepo using:

- Bun runtime
- React for frontend
- PostgreSQL database

## Conventions

- Use functional components
- All API routes in /src/api
- Tests alongside source files
```

### X Mention Adapter (reply routing)

The reply-listener daemon can answer mentions of a bot account on X. It is configured under `notifications.reply.x` and is off unless `enabled` is `true`. The adapter needs a chat bot (`discord-bot`, `telegram`, `slack-bot` or `feishu`) enabled as well; without one the reply configuration is not built, the adapter does not start, and the log says why. The provider credentials (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`) reach the daemon only when `enabled` is `true`, and only the X agent's runs get them. Every `pollIntervalMs` the daemon reads the new mentions of the bot, runs `claude -p` for each one allowed, and posts the answer as a reply. A long answer is posted as a chain of replies, each part at most 280 characters by X's weighted count: CJK characters, emoji and arrows weigh 2, and a URL weighs 23.

An X user access token is valid about 2 hours. With `refreshToken` set, a 401 renews the access token once through `POST https://api.x.com/2/oauth2/token` and repeats the request once. X issues a new refresh token at each renewal, so the newest token pair is kept in the adapter's state file (`x-poll-state.json`, mode `0600`) and used while the configured `refreshToken` is unchanged; after the configured value changes, restart the reply listener. A failed renewal is logged once per poll, with no token in the log. Without `refreshToken` a 401 is logged as an expired token.

| Key | Default | Meaning |
| --- | --- | --- |
| `botUserId` | required | Numeric id of the bot account |
| `accessToken` | required | OAuth2 user token with `tweet.read`, `tweet.write`, `users.read` and `offline.access`. It is sent only to the X API and never logged |
| `refreshToken` | none | Refresh token of the same authorization (with `offline.access`). It renews the access token after a 401 and is sent only to the X token endpoint, never logged |
| `clientId` | required with `refreshToken` | OAuth2 client id of the X app, sent with each renewal |
| `clientSecret` | none | Client secret of a confidential app, sent as HTTP Basic with each renewal. Never logged |
| `allowFrom` | required, at least one id | Numeric ids of the owner's accounts. Their mentions run with the owner's tools in the owner's home directory and resume the owner's session |
| `dailyReadLimit` | `100` | Reads of the mentions endpoint per day. Every page read counts, the failed ones too |
| `guests.enabled` | `false` | Answer mentions from other authors |
| `guests.perAuthorPerDay` | `5` | Answers per other author per day |
| `pollIntervalMs` | `900000` | Time between two polls |

An author who is not in `allowFrom` gets an isolated run only when `guests.enabled` is `true`. An isolated run has no tools, no MCP servers, no settings files, no `CLAUDE.md`, no OMC hooks and no slash commands. It keeps no session on disk, and its prompt goes on stdin, so no text of the post is read as a command-line option. In the prompt, `@` is written as the fullwidth `＠`, so a post cannot pull a file into the run with `@path`.

The owner's mention that quotes or replies to a post by someone else also runs isolated, and keeps no session. An owner's reply to an answer the bot posted from an owner's run keeps the tools. An answer posted from an isolated run does not count as the owner's, so a reply to it runs isolated too.

Risks of guest mode: every guest answer is a public reply. An isolated run cannot read the owner's files or settings, but it still writes whatever text the post asks for. Keep `guests.perAuthorPerDay` low, and leave `guests.enabled` off unless you need guests.

A failed run posts nothing and logs `[x-poll] agent run failed: <reason>` with the reason only: the exit code, `timeout`, a spawn error code, `unreadable output` or `no result text`.

### Slack after a Stop

When Slack is set up (`OMC_SLACK_WEBHOOK_URL`, or `OMC_SLACK_BOT_TOKEN` with `OMC_SLACK_BOT_CHANNEL`), the Stop hook (`scripts/persistent-mode.mjs`) sends Slack a `# Session Continuing` message when it keeps a ralph or autopilot run going: the mode and the iteration as `Iteration: n/max`. It is sent once per run, and only when `events.session-stop.enabled` is `true` in the notification config. Other platforms follow the same rule; see [NOTIFICATIONS.md](NOTIFICATIONS.md#setup).

### Stop Callback Notification Tags

Configure tags for Telegram/Discord stop callbacks with `omc config-stop-callback`.

> Deprecated: `omc config-stop-callback` without `--profile` has no replacement command and will be removed in the next major release. Named profiles (`--profile`) are not deprecated.

```bash
# Set/replace tags
omc config-stop-callback telegram --enable --token <bot_token> --chat <chat_id> --tag-list "@alice,bob"
omc config-stop-callback discord --enable --webhook <url> --tag-list "@here,123456789012345678,role:987654321098765432"

# Incremental updates
omc config-stop-callback telegram --add-tag charlie
omc config-stop-callback discord --remove-tag @here
omc config-stop-callback discord --clear-tags

# Inspect current callback config
omc config-stop-callback telegram --show
omc config-stop-callback discord --show
```

Tag behavior:

- Telegram: `alice` is normalized to `@alice`
- Discord: supports `@here`, `@everyone`, numeric user IDs (`<@id>`), and role tags (`role:<id>` -> `<@&id>`)
- `file` callbacks ignore tag options

### Chat routes (`OMC_REPLY_ROUTES=1`)

With `OMC_REPLY_ROUTES=1` the reply-listener daemon also reads chat messages that are not replies to a notification. `notifications.reply.routes` in `.omc-config.json` names, per chat, the pane or session that receives them. Each route needs `platform` (`telegram`, `discord-bot` or `slack-bot`), `chat`, `target` (exactly one of `pane` or `session`) and `allowFrom` (a non-empty list of sender ids). Optional: `thread`, `scope` (`chat` by default, `thread` or `sender`), `activation` (`mention` by default, or `always`), `mentionPatterns` (regular expressions), `historyLimit` (default `50`) and `maxInjectChars` (default `4000`).

- In `mention` mode a message is injected when it is a reply to a message of this bot (Telegram, Discord: the bot account of the configured token), when it mentions the bot (Telegram: an `@username` mention or a text mention of the bot), or when it matches a `mentionPatterns` entry. Other messages are kept as context for the next mention; the context is cleared after each injection. Slack has no reply-to-bot or mention signal here, so a Slack route in `mention` mode needs `mentionPatterns`. When the daemon has no saved cursor yet, messages sent before its start are skipped, not injected.
- The first `allowFrom` id, the owner, changes the mode with `/activation always` or `/activation mention`. The change lasts until the daemon restarts. After a handover to newer code, or the one-time replacement of a listener from before the update, the new process starts in a new state: the mode goes back to the route's `activation` setting, and the context kept for mentions starts over.
- The length budget counts the text as it is typed into the pane, prefix included. The oldest context is dropped first and the current message is kept whole.
- After a daemon start with an empty cursor, messages sent before the start are not routed. The record that prevents a second injection lives in memory only.
- A route that fails validation turns the routes off and logs a warning; the rest of the reply listener keeps running. A reply to a notification is never routed.
- A message that is not a reply to a notification and has no route is logged and not injected into a pane. OMC sends no reply to it, except that the group persona answers it on a platform adapter that can send to a chat (not Telegram, Discord or Slack) when `OMC_CHANNEL_GROUP_PERSONA=1`; and with `OMC_CHANNEL_MEDIA=1` a file in such a message gets the refusal `File not taken: reply to a message from OMC, or set up a chat route.` when the bot is addressed (a private chat with the configured chat id, a Slack direct message, a message that names the bot, or, on Telegram and Discord, a reply to it); apart from that private chat, only from an authorized sender.

### GitHub channel (`omc channels github`)

`omc channels github --bot <login>` answers GitHub mentions, review requests and assignments, with one headless Claude run per route. It needs `OMC_CHANNEL_GITHUB=1`, and `gh` must be logged in as the `--bot` account (the command checks it with `gh api user` before it starts). A run starts in the directory the command is started from, and `Read`, `Grep` and `Glob` read everything under that directory. Start the command in the repository directory: started from `$HOME`, a run can read `~/.config/gh/hosts.yml` before the text of an outside author. The run has only the tools that `--allowed-tools` names (default `Read`, `Grep`, `Glob`). File attachments are off, and every `@` in a request gets a space after it, so an `@path` in a comment is plain text and loads no file.

### Channel sources (`omc channel`)

`omc channel launch` starts Claude Code with the `omc-channel` MCP server, which pushes events from channel sources into the session. It needs `OMC_CHANNEL=1` and an interactive session (Claude Code channels are a research preview; the organization must also allow them with `channelsEnabled`). The server is kept out of the shared MCP registry, so ordinary sessions do not run its sources.

```bash
OMC_CHANNEL=1 omc channel launch --sources inbox -- --model sonnet
OMC_CHANNEL=1 omc channel print-config --sources inbox
```

Variables read by the server process:

| Variable                      | Default | Description |
| ----------------------------- | ------- | ----------- |
| `OMC_CHANNEL_GROUP_PERSONA`   | off     | `1` answers chat adapters that can send to a chat (`sendToChat`) as one persona per chat. Each chat turn starts with `[<sender>] `, also in a private chat, and a scheduled run starts with `[schedule] `; every sender of the chat shares one session. The turns of a chat run one at a time, and its scheduled runs wait in the same queue; chats and adapters do not wait for each other, and a chat whose scheduled runs are still in progress is skipped by the next tick until they end. The persona has no tools, no MCP servers, no skills or commands, and no settings file (`--setting-sources ""`): no user, project or local settings and no instruction file of those levels reach it, so it cannot read files or run commands. Organization-managed settings still apply. A provider set in the user's `settings.json` does not reach a chat: give it through environment variables: the daemon passes the provider variables of its `PROVIDER_AUTH_ENV` list to the chat runs (credentials, endpoints, model names, and the Bedrock, Vertex and Foundry settings). A run starts in the chat's `workdir`, with attachments and automatic memory off. Each `@` in the text, a sender name, a scheduled prompt or the channel memory is sent with a space after it, so it is not read as a file mention. A message that a reply route takes (`message_tool` or a tmux route) is not answered by the persona. Replies are passive replies to the message (`msg_id`, `msg_seq` 1). Commands: `/clear` (asks for `/clear confirm`; an admin login starts a new session), `/remember <text>` (adds a line to the channel memory, of which the newest 2000 bytes are read into each turn), `/who` (senders in order of first message), `/audit` (last 50 entries of the chat log), `/schedule <cron> <prompt>` (admin only; local time; a due job is sent once), `/schedule list` and `/unschedule <id>` (admin only), `/send <image\|video\|voice\|file> <https URL or file name>` (admin only; see `OMC_CHANNEL_MEDIA`). A chat gets at most 50 runs per local day. QQ limits active messages, so a scheduled run may be refused by the platform: the refusal is logged with its error, and the job moves on to its next time. The persona runs in the chat's fixed `workdir`, which starts empty: it cannot read the repository. State: `<state>/channels/<adapter>/<chat>/`. |
| `OMC_CHANNEL_GROUP_ADMINS`    | empty   | Comma-separated logins that may run `/clear confirm`, `/schedule`, `/schedule list`, `/unschedule` and `/send` while `OMC_CHANNEL_GROUP_PERSONA=1`. An empty list means no admin, so those commands are refused. |
| `OMC_CHANNEL_MEDIA`           | off     | `1` takes files (Telegram photos, videos and documents, Slack files, Discord attachments) into the inbox of the session's project, `<project>/.omc/inbox/<message id>/` (the project's `.omc` root, or `OMC_STATE_DIR` when it is set), and injects them as `[attachment: <path>]`. It is read by the reply daemon and the notification dispatch, not by the omc-channel server process. At most 5 files per message are saved, and `[attachment: skipped N]` tells the session how many were left out; an image is at most 8 MiB, other files at most `notifications.reply.mediaMaxMb` (default 20 MB), and a larger one is skipped as `[attachment: skipped: too large (limit N)]`. A download is tried up to 3 times, with pauses of 500 ms and 1.5 s, and one message gets 120 s in all; a file that still fails gets `[attachment: unavailable]`. A file that is too large, a refused host or redirect, a web page instead of a file, or an HTTP error other than 408 and 429 is not retried. Each file must match a known type by its bytes: PNG, JPEG, GIF, WebP, MP4, Ogg, WAV or PDF. Text files (`.txt`, `.log`, `.md`, `.csv`, `.json`, `.yaml`, `.yml`, `.xml`) must be UTF-8 text with no zero byte in the first 4096 bytes, and Office files (`.docx`, `.xlsx`, `.pptx`) must start with `PK\x03\x04`. Any other file is not saved, and the sender gets a refusal. Discord and Slack files come only from their own https hosts. Slack files need the `files:read` scope; a download that answers with a web page is not saved and gets `[attachment: unavailable]`. On a route (`notifications.reply.routes`) the files of a message from a sender in its `allowFrom` are saved in the same inbox, and the path goes into the text the session gets; an audio file is not downloaded there and gets `[attachment: omitted]`. A route that answers only through the message tool, and a room of `notifications.reply.rooms`, take no file and get `[attachment: omitted]`. If a file on a route cannot be saved, the message still goes on, with `[attachment: omitted]`. Refusals go to the chat in reply to the message: `File not taken: the download failed, please send it again.`, `File not taken: this type is not supported. Send an image, MP4, PDF, text or Office file.`, `File not taken: it is larger than <N> MB.`, `Only 5 files per message are taken, <N> left out.` and `File not taken: this session has no project folder.`. A reply to a notice always gets a refusal; a route message gets one only when the route activates for it. A file from an allowed sender that is neither on a route nor a reply to a notice gets `File not taken: reply to a message from OMC, or set up a chat route.` when the bot is addressed; a photo in a group without a mention of the bot gets no reply. A message with files and no text is injected as `[user sent N attachment(s)]`. Audio files are transcribed (`[voice] <text>`) and not saved; when the transcription fails or no recognizer is set (`OMC_VOICE_STT_CMD` or `OMC_VOICE_STT_URL`), the session gets `[voice: unavailable]`. A recording is not sent to an `OMC_VOICE_STT_URL` outside this machine (not `127.0.0.1` or `[::1]`) when the session is off-record or `disableExternalLLM` is set; this covers Telegram voice messages too. An off-record session gets no phase reactions. Telegram locations and venues are injected in the untrusted-data envelope. The reply shows the turn's phase as a reaction (Telegram 👀 then 👌, Discord 👀 then ✅, Slack `eyes` then `white_check_mark`); the phases need `OMC_CHANNEL_STREAM=progress`, which writes the turn's progress rows. Long notifications are split: Telegram at 4096 characters, Discord at 2000, Slack at `notifications.slack-bot.textChunkLimit` (default 8000). Also: `1` also lets QQ send an image, video, voice or file to a chat (`sendQqMedia`) with `/send <image\ |
| `OMC_CHANNEL_SOURCES`         | `inbox` | Comma-separated source names to start. Unset starts the inbox, the AI comments that `omc watch comments --sink channel` writes; an empty value starts no source. `omc channel launch` sets it from `--sources` (default `inbox`). |
| `OMC_CHANNEL_ALLOWED_SENDERS` | empty   | Comma-separated `<source>:<sender>` entries. An event with a sender reaches the session only when its entry is listed exactly; a bare sender name matches nothing. An event without a sender passes only from a trusted source. |
| `OMC_EMAIL`                   | off     | `1` registers the `email` channel source, which reads the agent's mailbox through the `himalaya` 3.x CLI (3.0.0 or later; the source checks `himalaya --version` at start and stops with one error on any other version). Start it with `email` in `OMC_CHANNEL_SOURCES`. See the `agent-mailbox` skill. The normal path shares the account cursor `<claude config dir>/.omc/mail/<account>.json` and its lease `<account>.lease` with every session of the account: a session lists the mailbox only while it holds the lease. The first session to take the account keeps the lease for the life of the source (refreshed by a timer, released when the source stops); the others wait and take it when the holder stops or its lease goes stale after 30 s. A holder whose three listings in a row fail gives the lease up and does not take it back for 30 s, but only once no trigger job of its own runs or waits: until then it keeps the lease and lists again on each poll. A holder that loses the lease drops its queued mail polls, which the next holder lists again from the cursor; a mail whose run was in progress is run again by the next holder, because its key was not recorded; queued pushes stay queued. With `OMC_MAIL_TRIGGER=1` only the holder polls, runs and records the mail of the trigger (with its `trigger.json`): a push to another session answers 503 and the relay posts again. A session skips a Message-ID already handled. Without an account cursor and without the project's `email/state.json`, the first poll sends only mail of the last 60 minutes (with `OMC_MAIL_TRIGGER=1`, the trigger's `maxAgeMinutes`), and the cursor then passes all listed mail. |
| `MSGRAPH_TENANT_ID`, `MSGRAPH_CLIENT_ID`, `MSGRAPH_CLIENT_SECRET` | unset | App registration of the `msgraph` source and of `omc msgraph`. A missing value is named in the error; no value is printed. |
| `OMC_MSGRAPH_CLIENT_STATE`, `OMC_MSGRAPH_ACCEPTED_RESOURCES`, `OMC_MSGRAPH_PORT` | unset | Required by the `msgraph` channel source, which starts only when `OMC_CHANNEL_SOURCES` names `msgraph`; it refuses to start without them. `OMC_MSGRAPH_ACCEPTED_RESOURCES` lists the `resource` values that a change notification may carry. For transcripts, the subscription resource is one of three forms: `communications/onlineMeetings/getAllTranscripts`, `communications/onlineMeetings/{meetingId}/transcripts` or `users/{userId}/onlineMeetings/getAllTranscripts`. A transcript notification names the transcript under its organizer, so an entry for one of these forms accepts it, and an entry ending in `*` matches by prefix, so `communications/*` or `communications/onlineMeetings*` accepts the transcripts of every organizer. Reading a transcript with an application token uses the organizer's `users/{userId}` path, so the app needs the application permission `OnlineMeetingTranscript.Read.All`, and a tenant administrator must grant the app an application access policy for that user. When Graph refuses the WebVTT format with `SpeakerAttributionNotAllowed` (speaker attribution off in the tenant), the transcript is fetched as plain text and `transcript.vtt` holds that text. A recording notification carries `users/{userId}/onlineMeetings('MEET')/recordings('REC')` with the real ids in place of the placeholders, so the entry `users/*`, or `users/<user-id>/onlineMeetings(*` with the user's id, accepts it. The subscription resource `users/{userId}/onlineMeetings/getAllRecordings` is not a notification resource and matches nothing in this list. |
| `OMC_MSGRAPH_BIND`, `OMC_MSGRAPH_PATH`, `OMC_MSGRAPH_ALLOWED_CIDRS` | `127.0.0.1`, `/msgraph`, empty | The receiver's address. A bind that is not loopback needs `OMC_MSGRAPH_ALLOWED_CIDRS`, a comma list of `addr/prefix` entries. |
| `OMC_MSGRAPH_TRANSCRIPT_RETRY` | off | `1` retries a transcript or recording job that Graph refused with 429 or 5xx, that failed on the network, or whose transcript has no content yet, after 30 s, 2 min and 10 min. Off: one attempt. |
| `OMC_MSGRAPH_STT_CMD` | unset | Speech-to-text command with `{wav}`, the path of the WAV file. It is split on whitespace and run without a shell. Needs `ffmpeg` on PATH. A recording notification (`users/{userId}/onlineMeetings(...)/recordings(...)`) downloads exactly the recording it names, converts it and transcribes it. A meeting whose transcript has the recording's `contentCorrelationId` is not transcribed again. The speech-to-text command may run up to 120 minutes and ffmpeg up to 10 minutes; a run past its limit fails the job with a message that names the limit, and it is not retried. The limits are set in the code, not by a variable. The app needs `OnlineMeetingRecording.Read.All` to read the recording and `OnlineMeetingTranscript.Read.All` to list the meeting's transcripts, both as application permissions; a tenant administrator must also grant the app an application access policy for the user whose meetings it reads. Graph answers 403 to that list when the app lacks the second permission or an administrator has turned transcripts off: then no transcript is known and the recording is transcribed. Without this variable a recording notification downloads nothing, and the session is told that it was not transcribed. Subscribe to recordings with a resource such as `users/{userId}/onlineMeetings/getAllRecordings`. |
| `omc msgraph subscribe --resource <resource> --url <public https URL>` | n/a | Creates a subscription to 70 hours. The URL gets change notifications and lifecycle notifications. |
| `omc msgraph maintain` | n/a | Renews every subscription of the app that expires within 24 hours, to 70 hours. OMC does not schedule it: run it from cron or a timer, or the subscription can expire after three days. While the `msgraph` source runs, it also renews a subscription when Graph asks for reauthorization. It exits 1 when a renewal fails. |
| `OMC_TEAMS_APP_ID`, `OMC_TEAMS_APP_PASSWORD`, `OMC_TEAMS_TENANT_ID`, `OMC_TEAMS_HOME_CHANNEL` | unset | Teams as a chat platform (`OMC_TEAMS=1`). Bot Framework posts to `/api/messages` on `OMC_TEAMS_HOST`:`OMC_TEAMS_PORT` (default 127.0.0.1:8650). Senders are listed in `OMC_TEAMS_ALLOWED_USERS` as `<tenant id>:<AAD object id>`; a sender outside the list is refused before any file is named or fetched. With `OMC_CHANNEL_MEDIA=1` the files of a message are fetched when it is handled, after the webhook has answered, and saved under the global `notify/teams-inbox` folder, limited by `notifications.reply.mediaMaxMb`. Inbound messages need the reply daemon, which needs tmux or Herdr to inject replies, and starts when `notifications.enabled` and `notifications.reply.enabled` are true in `.omc-config.json` and the platform's own switch is set; no other platform is needed. `OMC_TEAMS_HOME_CHANNEL` is required for notifications. `OMC_TEAMS_REQUIRE_MENTION` (default 1; `0` or `false` turns it off). `node scripts/notify-probe.mjs teams` checks the credentials and sends nothing. |
| `OMC_WHATSAPP_CLOUD=1`, `OMC_WHATSAPP_CLOUD_PHONE_NUMBER_ID`, `OMC_WHATSAPP_CLOUD_ACCESS_TOKEN`, `OMC_WHATSAPP_CLOUD_APP_SECRET`, `OMC_WHATSAPP_CLOUD_VERIFY_TOKEN`, `OMC_WHATSAPP_CLOUD_WABA_ID`, `OMC_WHATSAPP_CLOUD_HOME_CHANNEL` | unset | WhatsApp Cloud API as a chat platform. Meta posts to `/whatsapp/webhook` on `OMC_WHATSAPP_CLOUD_HOST`:`OMC_WHATSAPP_CLOUD_PORT` (default 127.0.0.1:8652); a public HTTPS address in front of it is the owner's own tunnel. Senders are listed in `OMC_WHATSAPP_CLOUD_ALLOWED_USERS` by WhatsApp id; a sender outside the list is refused before any file is named or fetched. With `OMC_CHANNEL_MEDIA=1` the files of a message are fetched when it is handled, after the webhook has answered, and saved under the global `notify/whatsapp-cloud-inbox` folder, limited by `notifications.reply.mediaMaxMb`. Inbound messages need the reply daemon, which needs tmux or Herdr to inject replies, and starts when `notifications.enabled` and `notifications.reply.enabled` are true in `.omc-config.json` and the platform's own switch is set; no other platform is needed. `OMC_WHATSAPP_CLOUD_API_VERSION` sets the Graph API version (default `v20.0`). `node scripts/notify-probe.mjs whatsapp-cloud` checks the credentials and sends nothing. |
| `OMC_TEAMS_DELIVERY_MODE`, `OMC_TEAMS_WEBHOOK_URL` | unset | Teams as the one fixed destination of `message_channel`: `incoming_webhook` (an https URL). There is no Graph mode: Graph lets an application token post to a chat only in a migration import. |
| `HASS_URL`, `HASS_TOKEN` | unset | Home Assistant: the `homeassistant` channel source (`OMC_CHANNEL_SOURCES`), the tool group (`OMC_HOMEASSISTANT=1` or `OMC_ENABLE_TOOLS=homeassistant`) and the `message_channel` channel, which needs one of these switches. The source needs a global WebSocket: Node 22 or newer, or Node 20.10+ started with `--experimental-websocket`. |
| `OMC_HA_WATCH_DOMAINS`, `OMC_HA_WATCH_ENTITIES` | empty | The state changes that the `homeassistant` source sends, by domain (`climate`) and by entity id (`light.hall`). With no watch filter (these two and `OMC_HA_WATCH_ALL` all empty or off) the source sends nothing. |
| `OMC_HA_WATCH_ALL` | off | `1` sends the state changes of every entity. |
| `OMC_HA_IGNORE_ENTITIES` | empty | Entity ids that are never sent, even with `OMC_HA_WATCH_ALL=1`. |
| `OMC_HA_COOLDOWN_SECONDS` | 30 | One change per entity per window: a change inside the window is dropped, not sent later. A change of attributes alone is not a change of state, so it is skipped and does not use the window. |
| `OMC_EMAIL_ADDRESS`           | empty   | Required with `OMC_EMAIL=1`: the agent's own mailbox address. Mail from it is never sent to the session. |
| `OMC_EMAIL_POLL_SECONDS`      | 15      | Poll interval of the mailbox, in whole seconds (at least 1). |
| `OMC_EMAIL_AUTHSERV_ID`       | empty   | Authserv-id of the mail provider whose `Authentication-Results` header the source trusts. Without it every mail is dropped. The check passes for `dmarc=pass` with `header.from` equal to the From domain, or for `spf` or `dkim` passing for that domain. |
| `OMC_EMAIL_TRUST_FROM`        | off     | `1` skips the sender authentication check. Use it only when nothing but the owner can write to the mailbox. |
| `OMC_EMAIL_SKIP_ATTACHMENTS`  | off     | `1` does not save attachments to `.omc/email/<id>/`. |
| `OMC_MAIL_TRIGGER`            | off     | `1` gives the mailbox to the trigger: every envelope the `email` source lists is admitted (sender list, freshness, trust level), then either starts one isolated `claude -p` run (`delivery` `isolated`) or goes to the session by the same path as the normal source (thread, `meta.chat_id`, attachments) through the channel gate with the sender of the admission (`inject`: `email:<sender>` must be in `OMC_CHANNEL_ALLOWED_SENDERS`). While it is on, the source sends no mail to the session by its normal path, except a mail the trigger refuses on `sender-not-allowed`, `level-below-min` or `message-too-old`: that mail goes to the normal path with its own gates (sender list, `authserv-id`, channel gate). The trigger and the normal path share one UID cursor per account, `<claude config dir>/.omc/mail/<account>.json`, and both move it. A project's `email/state.json` `lastId` is read only while that account cursor does not exist yet. A refused mail is not recorded as handled, so a later copy with the same Message-ID is still admitted. A temporary DNS error in DMARC or in a DKIM key check is retried, not refused, unless the level from the pinned `Authentication-Results` already meets `min`. A pushed mail that has no mailbox entry is never handed to the normal path. At start, `min` `verified` checks the optional mailauth package with the same import that admission uses. Needs `trigger.json` in `<claude config dir>/.omc/mail/`: `allowedSenders` (addresses or `@domains`, an empty list disables the account), `min` (`verified` by default, or `asserted`, `unverified`), `maxAgeMinutes`, optional `tokens` (address token to the one sender it admits), `delivery` (`isolated` or `inject`), `deliver` (send the reply to the Telegram or Discord bot), and optional `ingress` (`port`, `token`) for the local `POST /hook/mail` receiver. `verified` needs DMARC from the optional `mailauth` package; without it the trigger stays off at startup when `min` is `verified`. A mail with a second `Date`, `Subject`, `To`, `Content-Type` or `Content-Transfer-Encoding` header, or a `Date` more than 5 minutes ahead, is refused. A mail whose run or delivery fails is tried up to 3 times, 30 s apart, then given up and logged. A mail given up before its admission goes to the normal path instead. A refused mail (admission, channel gate, own or automatic mail) is logged and not tried again. A renumbered mailbox (newest UID below the cursor) moves the cursor down with a log line and delivers nothing. The push route `POST /hook/mail` queues into the same queue and skips a Message-ID already handled. A Telegram reply is sent in pieces of at most 4096 characters. |

The inbox source is built in. `homeassistant`, `msgraph` and `email` start only when `OMC_CHANNEL_SOURCES` names them; `email` also needs `OMC_EMAIL=1`. The inbox is delivered directly from its queue and does not pass the sender gate, which applies to events a source sends through its context. `homeassistant` is a trusted singleton, so its events carry no sender and pass the gate. `msgraph` is a trusted durable singleton and `email` is a durable singleton: `channel_ack`, the lease and redelivery apply to them. A durable source must also be a singleton; registering one without it fails.

Without `OMC_CHANNEL=1` in its environment the server starts no source, so the inbox entries stay in the inbox. The entry that `omc channel print-config` and `omc watch comments --print-mcp-config` write does not set it, so a project's `.mcp.json` does not start the inbox in every session: the shell that starts Claude Code exports it. `omc channel launch` sets it in its private config. The `omc channel` commands, and `omc watch comments` with `--sink channel` or `--print-mcp-config`, check `OMC_CHANNEL` before they run.

A durable source keeps each event in `state/channel/<source>/pending.jsonl` until the model calls `channel_ack` with the event's `event_id`, which is the source name, a colon and the id the source gave the event. Unacknowledged events are sent again on the next start with `redelivery` set to their count, up to three times, then they move to `dead.jsonl`. A singleton source runs in one session at a time; its lease is `state/channel/<source>.lease` and a session takes it over at its start when the holder's process is gone or the lease is not refreshed for 30 seconds. A session that is already running does not retry, so the source runs again only in a session that starts after the holder ends. `state/` is the project's OMC state root. Channel content reaches the session framed as untrusted data.

---

## Runtime storage and goal artifacts

OMC documentation should describe goal and workflow artifacts by their logical role first, then map that role to the runtime-specific storage root. Do not treat `.omx/` as a universal path: it is the legacy OMX runtime root, while OMC uses `.omc/` for local project state.

### Runtime root mapping

| Runtime                      | Project-local root     | User/global root            | Notes                                                                                                                                                   |
| ---------------------------- | ---------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OMC                          | `.omc/`                | `~/.omc/`                   | Canonical OMC storage for project-local state, plans, notepads, logs, research, and ask artifacts.                                                      |
| OMX compatibility/runtime-v1 | `.omx/`                | `~/.omx/`                   | Compatibility root for older OMX sessions and cross-runtime handoffs. Mention only when documenting OMX-specific behavior.                              |
| OMO native                   | runtime-owned OMO path | runtime-owned OMO user path | OMO-native storage is owned by that runtime. OMC docs should name the logical artifact role unless an OMO command explicitly documents a concrete path. |

### Logical goal artifact roles

Use these names when writing docs or handoffs so the same concept remains portable across OMC, OMX compatibility, and OMO-native runtimes:

| Logical role            | OMC path                                                                   | OMX compatibility path                                                     | Purpose                                                                                                                                                                            |
| ----------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Goal/spec artifact      | `.omc/specs/<slug>.md` or `.omc/plans/<slug>.md`                           | `.omx/specs/<slug>.md` or `.omx/plans/<slug>.md`                           | Durable statement of the user goal, constraints, acceptance criteria, and execution handoff.                                                                                       |
| Approved execution plan | `.omc/plans/<slug>.md`                                                     | `.omx/plans/<slug>.md`                                                     | Reviewed implementation plan consumed by execution workflows such as team or ralph.                                                                                                |
| Task/runtime state      | `.omc/state/<mode>.json` or `.omc/state/sessions/<session-id>/<mode>.json` | `.omx/state/<mode>.json` or `.omx/state/sessions/<session-id>/<mode>.json` | Machine-readable workflow state. Session-scoped state wins over legacy flat files when present.                                                                                    |
| Team coordination state | `.omc/state/team/<team-name>/...`                                          | `.omx/state/team/<team-name>/...`                                          | Worker task files, mailbox, status, events, and dispatch metadata. Worktree-backed workers should use `OMC_TEAM_STATE_ROOT`/compat env to find the leader-owned coordination root. |
| Ask/advisor artifacts   | `.omc/artifacts/ask/<provider>-<slug>-<timestamp>.md`                      | `.omx/artifacts/ask/<provider>-<slug>-<timestamp>.md`                      | Persisted advisor output from `omc ask` or compatibility wrappers.                                                                                                                 |
| Plan-scoped notepad     | `.omc/notepads/<plan-name>/`                                               | `.omx/notepads/<plan-name>/`                                               | Durable notes gathered while planning or executing a named goal.                                                                                                                   |
| Project memory          | `.omc/project-memory.json` and `.omc/notepad.md`                           | `.omx/project-memory.json` and `.omx/notepad.md`                           | Reusable project facts and session notes.                                                                                                                                          |

When an environment variable such as `OMC_STATE_DIR` centralizes storage, resolve the OMC project-local root through that setting before expanding the paths above. In docs, phrase this as "the OMC state root" or "the team coordination root" when the exact filesystem path may vary.

### `/goal` interoperability notes

Claude Code's `/goal` feature owns its hidden goal state. OMC integrations should not mutate hidden Claude Code goal storage directly. When OMC needs a goal-related artifact, create or update an explicit OMC artifact such as `.omc/specs/<slug>.md`, `.omc/plans/<slug>.md`, or `.omc/state/<mode>.json` and record any `/goal` relationship as metadata or prose in that artifact.

For cross-runtime handoffs:

- Prefer logical names such as "approved execution plan" or "team coordination root" over hardcoded `.omx/...` paths.
- Use `.omc/...` examples for OMC-facing docs and commands.
- Use `.omx/...` examples only for OMX compatibility behavior.
- For OMO-native behavior, link to or quote the OMO command's documented path instead of inventing an OMC/OMX path.

---

## Plugin directory flags

When you launch OMC via a local development checkout instead of the marketplace plugin, you can configure how OMC discovers agents, skills, and commands.

> **Recommended for local development**: Use `omc --plugin-dir <path>` (paired with `omc setup --plugin-dir-mode`). Unlike `claude plugin marketplace add`, this flow loads agents/skills directly from your checkout with **no plugin cache**, so edits are picked up on the next session without `marketplace update` / `plugin update` round-trips — much faster iteration.

### `omc --plugin-dir <path>`

**Usage**: Non-consuming launcher flag that captures your local checkout path.

```bash
omc --plugin-dir /path/to/oh-my-claudecode setup --plugin-dir-mode
```

- **What it does**: Parses `--plugin-dir <path>` (or `--plugin-dir=<path>`), resolves it to an absolute path, sets `OMC_PLUGIN_ROOT` environment variable, then passes the flag through to Claude Code untouched.
- **Non-consuming**: The flag stays in the argument list so Claude Code's plugin loader still sees it.
- **Precedence**: Explicit `--plugin-dir` flag wins over any pre-existing `OMC_PLUGIN_ROOT` env var (with a warning if they disagree).
- **Resolution**: Relative paths are resolved to absolute via `path.resolve()`. Note: `~` is **not** expanded — use `$HOME` or an absolute path instead.
- **Pair with setup**: `--plugin-dir` alone only affects the current Claude session. You must **also** run `omc setup --plugin-dir-mode` (or let auto-detection kick in from `OMC_PLUGIN_ROOT`) so HUD, hooks, and CLAUDE.md are installed for the linked checkout. Skipping this step leaves `~/.claude/` pointing at a stale plugin root.

### `claude --plugin-dir <path>` (direct)

**Usage**: When you launch Claude Code directly without the `omc` shim.

```bash
export OMC_PLUGIN_ROOT=/path/to/oh-my-claudecode
claude --plugin-dir /path/to/oh-my-claudecode
```

- **Requirement**: You must manually set `OMC_PLUGIN_ROOT` environment variable so the HUD wrapper and other env-aware components can resolve the same path as the plugin loader.
- **Why**: The HUD bundle needs to know where agents/skills/commands are located so they stay in sync with the plugin instance.
- **Note**: Plain `claude` (without `omc`) does not automatically capture `--plugin-dir` for you.

### `omc setup --plugin-dir-mode`

**Usage**: Explicit flag to enable dev plugin-dir mode during setup.

```bash
omc setup --plugin-dir-mode
```

- **What it does**: Skips copying agents and bundled skills into `~/.claude/` because the plugin already provides them at runtime via `--plugin-dir`.
- **Still installs**:
  - HUD bundle (`~/.claude/hud/`)
  - Git hooks (`.git/hooks/`, if applicable)
  - CLAUDE.md configuration files
  - `.omc-config.json` state
- **Conflicts with `--no-plugin`**: If both flags are set, `--no-plugin` takes precedence (with a warning).
- **Auto-detection**: If `OMC_PLUGIN_ROOT` is already set in the environment, `--plugin-dir-mode` is auto-enabled (unless `--no-plugin` overrides it).

### `omc doctor --plugin-dir <path>` (NEW)

**Usage**: Run diagnostics with a specific plugin directory.

```bash
omc doctor --plugin-dir /path/to/oh-my-claudecode
omc doctor conflicts --plugin-dir /path/to/oh-my-claudecode
```

- **What it does**: Resolves the provided path to absolute, sets `OMC_PLUGIN_ROOT` before the doctor action runs, matching `launch.ts` semantics.
- **Precedence**: Explicit `--plugin-dir` flag wins over pre-existing `OMC_PLUGIN_ROOT` env var (with a warning if they disagree).
- **Subcommand support**: Works with both `omc doctor` and `omc doctor conflicts`.
- **Output**: Diagnostic results reflect the plugin directory you specified.

### `OMC_PLUGIN_ROOT` environment variable

**Usage**: Authoritative source for the active plugin root when launching Claude Code.

```bash
export OMC_PLUGIN_ROOT=/path/to/oh-my-claudecode
claude --plugin-dir /path/to/oh-my-claudecode
```

- **Set by**: `omc --plugin-dir <path>` launcher (via `src/cli/launch.ts`).
- **Read by**: HUD wrapper, setup auto-detect, doctor diagnostics.
- **Required when**: Using `claude --plugin-dir` directly (without the `omc` shim), so downstream components can resolve the same path.
- **Precedence**: Explicit CLI flags override this env var (with warnings).

### Decision matrix: which flag/mode to use?

| Your setup                            | Launch command                                               | Setup command                   | Expected behavior                                                   |
| ------------------------------------- | ------------------------------------------------------------ | ------------------------------- | ------------------------------------------------------------------- |
| **Marketplace plugin** (recommended)  | `omc` or `claude` (default)                                  | `omc setup`                     | Normal: agents/skills copied to `~/.claude/`                        |
| **Local dev checkout, want OMC shim** | `omc --plugin-dir /path`                                     | `omc setup --plugin-dir-mode`   | Dev mode: agents/skills loaded from `/path`, not copied             |
| **Local dev checkout, no OMC shim**   | `claude --plugin-dir /path` + `export OMC_PLUGIN_ROOT=/path` | `omc setup --plugin-dir-mode`   | Dev mode + manual env: agents/skills loaded from `/path`            |
| **Local dev, want bundled skills**    | `omc --plugin-dir /path`                                     | `omc setup --no-plugin`         | Forces local bundled skills to `~/.claude/skills/`, ignoring plugin |
| **Troubleshooting a specific path**   | N/A                                                          | `omc doctor --plugin-dir /path` | Diagnostics show status for `/path`                                 |

---

## CLI Commands: ask/team/session

### `omc ask`

```bash
omc ask claude "review this patch"
omc ask codex "review this patch from a security perspective"
omc ask gemini --prompt "suggest UX improvements"
omc ask antigravity --prompt "suggest UX improvements"
omc ask cursor --prompt "apply this implementation plan"
omc ask codex --agent-prompt critic --prompt "review this plan"
omc ask claude --agent-prompt executor --prompt "create an implementation plan"
```

- Provider matrix: `claude | codex | gemini | antigravity | grok | cursor | muse`
- Put `--read-only`, `--allow-write` and `--agent-prompt` before the prompt flag (`-p`, `--print` or `--prompt`): every argument after it is prompt text. `--prompt-stdin` takes the place of the prompt flag. One of these flags as a separate argument after the prompt flag is refused with exit code 1, and no provider starts. A prompt in quotes may contain their names.
- On Windows, `claude`, `codex`, `gemini` and `copilot` receive the prompt on stdin. A provider whose CLI is a `.cmd` or `.bat` file without a package script (for example `cursor-agent` installed as a `.cmd` shim) receives the prompt as an argument that cmd.exe reads. A prompt with a double quote, a percent sign, a bang, a line break or a NUL character is refused before the provider starts; the error names those characters and never prints the prompt. A multi-line prompt, such as one built with `--agent-prompt`, is refused the same way. Shorten the prompt to one line without those characters, or install the provider as an `.exe`.
- Artifacts: `.omc/artifacts/ask/{provider}-{slug}-{timestamp}.md`
- Canonical env vars: `OMC_ASK_ADVISOR_SCRIPT`, `OMC_ASK_ORIGINAL_TASK`, `OMC_RESTRICTED_SURFACE` (`1` turns on the restricted surface below; off by default)
- With `OMC_RESTRICTED_SURFACE=1`, read-only runs (`--read-only`, and the read-only roles without `--allow-write`) keep the provider's own tools but switch off the MCP servers and, for codex, web search and native subagents. Claude gets an empty MCP configuration (`--strict-mcp-config`). The codex run keeps `--sandbox read-only` and never gets the sandbox bypass. For codex, only servers declared as `[mcp_servers.<name>]` tables with simple names (letters, digits, `_`, `-`) in `$CODEX_HOME/config.toml` are switched off; the run log names each server it skips (including the servers of the project's `.codex/config.toml`, which stay on), and an unreadable Codex config fails the run. Gemini has no restricted surface: its read-only runs keep their MCP servers and web search.
- Phase-1 aliases (deprecated warning): `OMX_ASK_ADVISOR_SCRIPT`, `OMX_ASK_ORIGINAL_TASK`
- Skill entrypoint: `/oh-my-claudecode:ask <claude|codex|gemini|antigravity|grok|cursor|muse> <prompt>` routes to this command
- Muse and Grok require CLI versions supporting `--prompt-file`; role prompts are passed through a private temporary file. Muse disables approval prompts while preserving its configured sandbox behavior.

### `omc jq`

```bash
cat data.json | omc jq -c '.items | length'
omc jq -r '.name' data.json
omc jq -n --arg who world '"hello \($who)"'
```

- jq with the program built in: no jq binary is needed. The filter runs in a tool worker under a time limit.
- Input is stdin, or the file after the filter. `-r`, `-c`, `-s`, `-n` are jq's options; `--arg name value` and `--argjson name json` set variables; `--timeout ms` sets the time limit (default 5000, at most 60000).
- Exit codes are jq's: `0` success, `2` usage or input error, `3` the filter does not compile, `5` an error while it runs. `124` means the time limit was reached.
- The output is not capped. The same filter runs in the `jq_query` tool (`OMC_ENABLE_TOOLS=jq`, see [TOOLS.md](TOOLS.md#jq)).

### `omc infer`

```bash
OMC_INFER=1 omc infer model run --provider codex --prompt "summarize this diff" --json
OMC_INFER=1 omc infer video generate --prompt "a short clip" --duration 5 --json
OMC_INFER=1 omc infer list --json
```

- One-shot calls from the terminal. Off unless `OMC_INFER=1`.
- `--json` prints one envelope: `ok`, `capability`, `transport` (always `local`), `provider`, `model`, `usage` (bytes and time; `tokens` is `null`), `attempts`, `outputs`, and `error {code, message}` on failure.
- Exit codes: `0` ok, `1` failed or blocked by policy, `2` usage or unavailable, `130` interrupted with SIGINT.
- `model run` uses the read-only `claude`, `codex` or `gemini` CLI and reads the prompt from stdin (`--prompt`, `--prompt-file` or `--prompt-stdin`, at most 1 MiB). `--model provider/model` sets the model. `--output` writes the answer atomically. An answer over 10 MiB fails with `output_too_large`. `model run` is POSIX only: on Windows the provider CLIs are `.cmd` shims that are not found or started.
- `video` and `music` start background media jobs (see the `media` group in [TOOLS.md](TOOLS.md)) and wait for them; `video status --job-id` reads a job later.
- `image generate`, `tts convert|providers` and `embedding create|providers` use the image, speech and embedding settings that the rest of OMC reads.
- `list` and `inspect <capability>` show which capabilities have their settings.
- Under `disableExternalLLM`, `model run` runs only `claude`; `image generate`, `tts convert` and media generation are refused, and remote embedding endpoints are refused.

### `omc team` (CLI runtime surface)

- `--auto-merge` (same as `OMC_TEAMS_AUTO_MERGE=1`) enables per-commit auto-merge to the leader branch and auto-rebase of the other workers. Each worker runs in its own git worktree on `omc-team/<team>/<worker>`; a burst of commits coalesces into one merge of HEAD. The leader branch must not be `main` or `master`, and a detached HEAD is refused. Each worker's pending work is committed with `git add -A`, with OMC's own files left out: a Claude worker commits through a hook after each Write, Edit or MultiEdit call, and the leader process commits for a CLI without that hook (Codex) from a poller.
- `--repos <dir,dir>` in a folder with an `.omc-workspace` marker that is not a git repository gives each worker one copy of each named repository, and turns worktree mode on as `named` when it is off. The start refuses with `workspace_marker_required` (no marker), `workspace_repos_required` (no names from the flag or the marker's `repos` list) or `workspace_repos_unsupported` (combined with auto-merge, `OMC_TEAM_PR_FLOW=1`, `OMC_TEAM_RESUME_BRANCH`, `OMC_TEAM_STACK_BASE=1` or a container backend). See [Several repositories](TEAM-WORKTREE-MODE.md#several-repositories).
- With `OMC_SANDBOX_MODE` set, a team worker whose CLI cannot enforce that sandbox refuses to start with an error naming the CLI and the mode; only Codex enforces it. Under `workspace-write`, Codex may write to its working directory and, when the team state directory lies outside it, to that directory (granted with `--add-dir`). No git directory is granted, so a worker cannot commit from its sandbox. With auto-merge, the leader process commits the worker's pending work from a poller (Codex has no commit hook); without auto-merge nothing commits it, and the work stays in the worker's worktree for the leader or the user. A team that combines `OMC_SANDBOX_MODE=workspace-write` with `OMC_TEAM_PR_FLOW=1` or `OMC_TEAM_STACK_BASE=1` refuses to start a Codex worker that gets a worktree, with an error naming the switches.

```bash
omc team 2:codex "review auth flow"
omc team status review-auth-flow
omc team shutdown review-auth-flow --force
omc team release review-auth-flow worker-2
omc team api claim-task --input '{"team_name":"auth-review","task_id":"1","worker":"worker-1"}' --json
```

Supported entrypoints: direct start (`omc team [N:agent] "<task>"`), `status`, `wait`, `shutdown`, `retry`, `hooks`, `api`, and `release <team-name> <worker> [--force]`. `release` removes one worker while the other workers keep running: its unfinished tasks go back to the queue, and its worktree stays when it has unsaved work.

Startup reserves the team name for an immutable instance. Shutdown and job cleanup
require matching instance and worker-launch evidence; `--force` skips graceful
waits and the ownership checks of a worker with no recorded pane or with an
unconfirmed pane, and does not bypass the other checks. Missing or corrupt evidence preserves
resources, and an old job cannot clean up a newer same-name team. Keep external
cleanup receipts when retrying a partial state removal. See
[Team Instance Ownership](MIGRATION.md#v590-team-instance-ownership).
API `cleanup` and `orphan-cleanup` follow the same evidence rules. SessionEnd
validates Claude-session ownership from config `leader_session_id` before
delegating instance-bound shutdown.
Tmux effects require the original socket and precise server process identity;
reused pane IDs after a server restart do not grant ownership.

`omc team takeover <team-name> [--confirm <id>] [--json]` makes the calling session the team's leader after its leader session is lost, for example after `/clear` or a crash. The caller's id comes from the host (`resolveHostBashSessionId()`), and its tmux pane is `TMUX_PANE`, unless the session runs in a borrowed pane (`CLAUDE_JOB_DIR` set), where the pane is none. The takeover runs under the team's lifecycle lock and is refused while a team change is in progress (`team_mutation_busy`), for a cmux or herdr team (`unsupported_multiplexer`), for a session that is not in a tmux pane when the team is awake on a live server (`no_tmux_pane`), and for a team on another tmux server than the caller's (`tmux_server_mismatch`, with the `tmux -S <socket> attach -t <session>` command to run). A refused takeover changes nothing in the config.

When the team is awake on the caller's server, its worker panes are moved into the caller's window: the first beside the caller's pane, each next one below the previous one, the layout tiled after each. A pane already in that window is skipped, so an interrupted takeover can be repeated. If a move fails, the moved panes go back beside the team's old leader pane; if that pane is gone, the result is `panes_moved_partially` and the command is repeated. When the team is asleep, its server is dead, or it started on an earlier boot, no pane moves: the leader session, the leader process and `former_leaders` change. A sleeping team also records the caller's own pane and window (`leader_pane_id`, `tmux_session`, `tmux_window_owned: false`) when the caller runs in a pane on the team's server. The result's `next_step` names what follows; the text output prints it as `Next:`, and the JSON result carries it as `next_step` and its text as `next`:

- `wake` (`omc team wake <team-name>`): the caller runs on the team's server, the team records no tmux server identity, or the leader pane still belongs to the team on its server. It also covers a team whose tmux server is dead, that started on an earlier boot, or that has a helper's earlier cleanup pending (`cleanup_pending`): `omc team wake` moves such a team into a window and returns its helpers.
- `shutdown` is not a takeover's next step. To end the team, run `omc team shutdown <team-name>`. It refuses with `shutdown_gate_blocked` while tasks are pending, blocked, in progress or failed. Before `--force`, save the task list: `omc team api list-tasks --input '{"team_name":"<team-name>"}' --json`. `--force` skips that gate, the graceful waits, and the ownership checks of a worker with no recorded pane or with a pane whose ownership cannot be confirmed; those workers are not checked, and the other cleanup verification still applies. A worker whose row is still `starting` and has no recorded pane keeps the team even with `--force` when its scale-up stopped in phase `effects` or `failed`, since its pane may be live. It is for use after the user agrees. After a successful shutdown the team's state is removed, tasks and messages included, unless the result is `preserved` (for example a kept worktree), which keeps it. With `OMC_TEAM_HISTORY=1` the closed team also gets a record of its tasks (ids, titles, statuses, owners, branches and commits); messages are not in it.
- `check_tmux_server`: the team records a tmux server identity and the state of that server cannot be read. `omc team wake` would refuse with `tmux_state_unknown`; check the team's tmux server first, then run `omc team wake <team-name>`.
- `takeover_from_team_server`: otherwise, meaning the caller is not on the team's server and the leader pane is gone from it. Run `omc team takeover <team-name>` from a session on the team's tmux server.

A takeover refuses a caller whose pane is a worker's pane on the team's own server (`caller_pane_is_worker`). A pane id names a pane only on its own server, so the same id on another server is not refused.

A takeover never closes a window. When the caller takes over from a pane on the team's server, the window or detached session where the old leader's pane is now is named when it is still open, also when that pane was moved, if the team made it: the result carries `former_window_kept` with its name, and the text output prints `Former leader window kept: <window>. Close it by hand if nothing else runs in it.` A window that no longer exists is not named. A user-owned window or a split-pane team's window is never named.

A takeover of a team whose previous leader may still be alive (or whose leader process is unknown) needs `--confirm <first 8 characters of that session id>`, or `--confirm unknown` when no session id was recorded; without it the command exits 3 and names the leader. A team that records neither a leader session nor a leader process (`previous_leader.state` `none`) needs no confirmation. Exit codes: 0 taken over, 2 refused, 3 confirmation required, 4 some panes did not go back. The result lists the previous leader's state and up to 20 undelivered `leader-fixed` messages; they are not marked read.

A session that a takeover replaced is cut off from writes to the team: `create-task`, `update-task`, `write-worker-inbox`, `recover-worker`, `cleanup`, `orphan-cleanup`, `write-shutdown-request`, `write-task-approval`, `mailbox-mark-delivered` and `mailbox-mark-notified` with `worker: leader-fixed`, and `send-message` or `broadcast` with `from_worker: leader-fixed` return `leader_moved`. The two mailbox marks for any other worker are not refused. `omc team sleep`, `wake` and `shutdown` refuse it too. With `--json`, sleep and wake print the refusal as a JSON error object, `{"schema_version":"1.0","ok":false,"error":{"code":"leader_moved","message":...}}`, and exit 2; shutdown prints it as text. `omc team wake --report` is not refused: it reads the last report, or, while a wake runs, waits up to `--wait` seconds (0 to 100; 100 by default) for its report. With no report at all, it says that no wake has run. The current leader and other sessions are not refused. Reads stay open. A call without a session id works as before; that is the limit of this protection. A `/clear` gives the replaced session a new id: the SessionStart after that `/clear` adds the new id to `former_leaders` of the teams that already name the replaced session, so the new id is refused from then on. That hand-over is limited to 2 s; if it does not finish, its marker stays for the next SessionStart of this host, and the new id is not refused until it does.

#### `omc team hooks`

```bash
omc team hooks status [--codex-home <dir>]
omc team hooks install codex [--codex-home <dir>] [--yes]
omc team hooks remove codex [--codex-home <dir>]
omc team hooks install cursor [--yes]
omc team hooks remove cursor
```

Codex status hooks let a Codex worker report its state, including its permission questions, from Codex's own hook events. Without them, the state comes from the rollout file that Codex writes for the conversation, and permission questions are still read from the worker's screen. `install codex` sets them up in the Codex home, `~/.codex` unless `--codex-home <dir>` names another one:

- It copies the hook script to the OMC state directory (`provider-hooks/provider-state-hook.mjs`, readable by its owner only) and adds one hook group to each of the seven events (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PermissionRequest`, `PostToolUse`, `Stop`, `Interrupt`) in `<dir>/hooks.json`. Each hook has a 3-second timeout. The hooks run in every Codex session, and do nothing outside `omc team` workers.
- On Windows the command is `node "<script>" codex`, so `node` must be on `PATH`; otherwise the install exits 1.
- Every other field and hook is kept. Before the first change the original file is copied to `hooks.json.omc-backup`. A `hooks.json` that is not valid JSON, is not an object, or has a `hooks` value that is not an object is refused without a write. A file that changes during the install stops it: run the command again.
- It then asks Codex, through its app-server, to trust the new hooks, so Codex runs them without a review prompt. When Codex does not accept them, `hooks.json` gets back the bytes it had, and the message says whether `config.toml` may keep trust entries.
- It asks `[y/N]` on a terminal. Without a terminal it needs `--yes`. Without either, nothing is written and the command exits 1.
- A repeat install replaces OMC's groups in place, so each event keeps one group of OMC's.

`status` covers Codex only. It prints `trusted`, `not installed`, or `untrusted: <events>`, changes nothing, and exits 1 unless the hooks are trusted. `remove codex` deletes only OMC's groups from `hooks.json`. The script copy stays, because another Codex home may use it. Codex may ask you to review hooks added after these, and `config.toml` may keep unused trust entries.

Workers get `CODEX_HOME` only through `OMC_TEAM_WORKER_ENV_PASSTHROUGH`, not from the leader. When that list names `CODEX_HOME` and `--codex-home` is missing, the command exits 1 and names the option.

At team start, a Codex or Cursor worker refreshes the installed script copy when there is one. The start never changes `hooks.json`. Once per project, when `~/.codex/hooks.json` holds no OMC hook, the start prints to stderr that Codex permission questions are read from the screen and names this command. The marker is `.omc/state/codex-hooks-hint.json`.

Cursor status hooks do the same for a Cursor worker: its state comes from Cursor's own hook events instead of the worker's screen. `install cursor` writes them to `~/.cursor/hooks.json`; the Cursor home cannot be changed, and `--codex-home` is an unknown option for `cursor`. Consent works as for Codex: it asks `[y/N]` on a terminal, `--yes` is needed without one, and without either nothing is written and the command exits 1.

- It copies the hook script to the same OMC state directory as for Codex and adds one hook, `{"command": ..., "timeout": 3}`, to each of five events in `hooks.json`: `beforeSubmitPrompt`, `preToolUse`, `postToolUse`, `postToolUseFailure` and `stop`. The hooks run in every Cursor session, and do nothing outside `omc team` workers.
- Outside Windows the command runs the script only for `omc team` workers and only when the script file is present, then prints the answer. The answer is `{"continue":true}` for `beforeSubmitPrompt` and `{}` for the other four events. On Windows the command is `node "<script>" cursor <event>`, the script prints the answer, and `node` must be on `PATH`; otherwise the install exits 1 before any write and names Cursor.
- It sets `version` to `1` when the file has none, keeps every other field and hook, and a repeat install changes no bytes. A `hooks.json` that is not valid JSON is refused without a write.
- Cursor has no trust step: the install does not use an app-server and does not ask Cursor to trust the hooks. Cursor's hooks send no signal that a worker waits for approval, so OMC still reads such questions from the screen.

`remove cursor` deletes only OMC's entries from `~/.cursor/hooks.json`. The script copy stays, because the other program may still use it.

#### `omc team retry`

```bash
omc team retry <team-name> <task-id> [--worker <name>] [--model <id>] [--effort <level>] [--override "<reason>"]
```

Runs a failed task again under the same task number, on its owner or on `--worker`. The worker is stopped, the task is reopened, the worker's launch is rewritten with `--model` and `--effort`, and the worker is started again. The failure count carries over. The API equivalent is `omc team api retry-task` with the same fields as `worker`, `model`, `reasoning_effort` and `override_reason`.

- For `omc team`, retry a failed task with `omc team retry` under its existing number. Do not create a replacement task: it loses the failure count and does not unblock the tasks that wait on the original.
- At the failure limit, `retry` is refused until `--override "<reason>"` gives the reason the task can work now. The limit is the value of `OMC_TEAM_TASK_FAILURE_LIMIT` at team start, or 3 when it is unset; `0` means no limit. This refusal applies even when the variable is unset.
- `claim-task` refuses a task at the limit only when `OMC_TEAM_TASK_FAILURE_LIMIT` was set above `0` when the team started. Without it, `claim-task` claims the task as before, and the failures are still counted.
- A worker that cannot be proven dead is not restarted: the command refuses with a message that names the worker.

#### `omc team wait`

```bash
omc team wait <team-name> [--timeout <minutes>] [--silence <minutes>] [--json]
```

Blocks until the team needs the leader, then prints the reason and a `next` line and exits. It prints nothing while it waits, so run it as a background command and end the turn. It needs runtime v2, which is on by default; setting `OMC_RUNTIME_V2` to a false value turns it off. With it off the command fails with `runtime_v2_required`.

- `--timeout <minutes>` ends the wait with reason `timeout` after that many minutes. Without it the wait ends with reason `timeout` after 90 minutes. The value must be above zero.
- `--silence <minutes>` is how long an alive worker's screen may stay unchanged before `worker_silent`, and how long it may stay unreadable before `worker_unreadable_screen`. The default is 30; `0` turns both alarms off. The unreadable clock starts at the first reading that shows the screen unreadable; a readable screen starts it over.
- `--json` prints one envelope: `schema_version`, `ok`, `team`, `instance_id`, `reason`, `at`, `waited_ms`, `tasks`, `workers` (each with `worker`, `kind`, `reason`, `since`, `task_ids`, `new`) and `next`. A failed wait prints `{schema_version, ok: false, error: {code, message}}`.
- The wait polls every 5 seconds. A condition that has been reported stays quiet for 2 hours; `new: false` marks an entry reported within that window. A newer wait on the same team ends an older one with `superseded`.
- The first reading cannot tell how long a busy screen has been unchanged, so the silence clock starts at that reading.
- A failed task that reached the failure limit ends the wait with `task_blocked_after_failures`. When every task is completed or failed, `all_tasks_finished` ends the wait instead and its `next` line names the task. The limit is `OMC_TEAM_TASK_FAILURE_LIMIT` as stored when the team started, or 3 when it is unset; `0` turns this off. A new failure of the task reports it again.

| Reason | Ends the wait when | Next step |
| --- | --- | --- |
| `superseded` | A newer `omc team wait` for this team took over. | Nothing to do. |
| `team_closed` | The team is closed, shutting down, or no longer the same instance. | Nothing to wait for. |
| `team_asleep` | The team is asleep, wholly or partly. | Run `omc team wake`. |
| `sleep_interrupted` | A sleep or a wake stopped partway: the process that ran it is gone. | Run `omc team wake` to finish an interrupted wake; for an interrupted sleep, run `omc team sleep` again or `omc team wake`. |
| `all_tasks_finished` | Every task is completed or failed. | Review the results, then `omc team shutdown`. If a failed task reached the failure limit, the `next` line names it and asks for a decision before shutdown: read `omc team status`, then retry it with `--override` or drop it. |
| `task_blocked_after_failures` | A failed task reached the failure limit. `claim-task` refuses it only when the limit was set at team start; `retry` needs `--override`. | Read `omc team status`, then retry the task with `--override` or drop it. |
| `worker_dead` | A worker's process has exited while it has open tasks, seen on two consecutive readings and not being recovered; or every worker is dead on two consecutive readings while tasks are open. | Recover the worker with `omc team api recover-worker` or finish its tasks yourself; then wait again. |
| `worker_provider_error` | A worker's provider returned an error, or its last turn failed, while it has open tasks. | Open the worker pane and check the provider limit or login; then wait again. |
| `question` | A worker has a question to the leader that was not reported in the last 2 hours. | Answer with `omc team api send-message`; then wait again. |
| `worker_blocked` | A worker reports `blocked` or `failed` while it has open tasks. | Answer with `omc team api send-message`; then wait again. |
| `worker_waiting` | A worker's provider waits for an answer in its pane. A record older than the `--silence` time no longer counts, except for a choice dialog or with `--silence 0`. | Open the worker pane and answer; then wait again. |
| `worker_remote_disconnected` | The link to a remote worker has been reconnecting for 10 minutes or more while it has open tasks. | Check `omc team status`; the worker may still be working on its host. Then wait again. |
| `worker_remote_work_held` | The link to a remote worker is up, but the leader's worker branch does not take its commits, while it has open tasks. | Do what the worker's `reason` says; then wait again. |
| `worker_not_reporting` | A worker has been stalled for at least 3 minutes while it has tasks it can work on. When the stall is a missing dependency, it counts all its open tasks, including those blocked by that dependency. | Look at the worker pane; nothing was stopped. Then wait again. |
| `worker_silent` | An alive worker's screen has not changed for the `--silence` time while it has tasks it can work on. | Look at the worker pane; nothing was stopped. Then wait again. |
| `worker_unreadable_screen` | An alive worker's screen has stayed unreadable for the `--silence` time while it has open tasks. Its entry has kind `unreadable_screen`. | Look at the worker pane; nothing was stopped. Then wait again. |
| `team_idle` | Open tasks remain and no worker is on them for 3 minutes. | Assign, unblock or recover them before waiting again. |
| `timeout` | The `--timeout` time is up, or 90 minutes after the start when `--timeout` is not given. | Wait again while tasks remain open. |

The list of reasons can grow. Read `reason` and `next` together, and follow `next` for a reason you do not know.

Exit codes: `0` when the wait ends with any reason in the table, including `superseded` and `team_closed`; `1` for a usage error (usage errors go to stderr even with `--json`) or a failed wait: `team_not_found`, `state_unreadable`, `monitor_failed` (12 failed monitor rounds in a row), `wait_failed` (an unexpected error) or `runtime_v2_required`.

In an unattended session Claude Code limits a background command to 30 minutes by default, so pass a `--timeout` shorter than that.

Native team worker worktrees are an opt-in/config-gated runtime-v2 rollout. See [Native Team Worktree Mode](TEAM-WORKTREE-MODE.md) for the worktree path contract, canonical `OMC_TEAM_STATE_ROOT` behavior, status fields, and dirty-worktree cleanup policy.

Topology behavior:

- inside classic tmux (`$TMUX` set): reuse the current tmux surface for split-pane or `--new-window` layouts
- inside cmux (`CMUX_SURFACE_ID` without `$TMUX`): create native cmux splits for visible team workers
- plain terminal: launch a detached tmux session for team workers
- Herdr (opt-in through `team.ops.multiplexer` or `OMC_TEAM_MULTIPLEXER=herdr`): run team workers in Herdr panes instead of tmux. See [Team Multiplexer Backend](TEAM-MULTIPLEXER.md)

### `omc session search`

```bash
omc session search "team leader stale"
omc session search notify-hook --since 7d
omc session search provider-routing --project all --json
```

- Defaults to the current project/worktree scope
- Use `--project all` to search across all local Claude project transcripts
- Supports `--limit`, `--session`, `--since`, `--context`, `--case-sensitive`, and `--json`
- MCP/tool surface: `session_search` returns structured JSON for agents and automations
- A hit from a stored Claude transcript also prints the command that resumes that session. A hit from the archive prints `omc session open <id>`, which unpacks it and prints the resume command.
- Under `OMC_MEMORY=1` the command also reads the session archive, without `--include-archived`. In the default current-project scope it also reads the project's summaries and extracts; an extract is shown only while autonomous memory is on for the project. Without `OMC_MEMORY=1` the archive is read only with `--include-archived`, and the summaries and extracts are not read.

### `omc session friction report`

```bash
omc session friction report --since 24h
omc session friction report --project all --json
```

- Local-only/offline report over Claude transcript files, `.omc/sessions/*.json`, and `.omc/state/agent-replay-*.jsonl`
- Does not print raw prompt, response, or tool-result content by default; output uses counts, sizes, timestamps, and signal codes
- Highlights context-bloat and operator-friction indicators such as high estimated context usage, large JSONL entries, tool error rates, long idle gaps, failed agents, and hook noise
- Supports `--limit`, `--session`, `--since`, `--project`, `--json`, and `--hygiene`
- `--hygiene` (or `OMC_FRICTION_HYGIENE=1`, off by default) adds a `hygiene` block per session, read from Claude transcripts only: hook-injected attachment records and their share of transcript bytes, error-free results of at most 16 characters, tool uses paired with their results by `tool_use_id`, and up to five tool actions repeated at least three times. A hook-byte share above 25% adds a `hook-context-density` warning signal. With hygiene on the report sets `privacy.rawContentIncluded` to `true`, since the repeated-action labels quote the start of a command, path or pattern after redaction

### `omc backup`

Export, verify, restore, and compare a copy of the OMC state (`.omc` or the centralized state directory) and its configuration (the user and project `omc.jsonc`/`config.jsonc` files and `.omc-config.json`).

```bash
omc backup export --out ~/omc-backup.ndjson
omc backup verify ~/omc-backup.ndjson
omc backup restore ~/omc-backup.ndjson --destination ~/omc-restored --execute
omc backup receipt ~/omc-restored
omc backup compare ~/omc-backup.ndjson ~/omc-restored
```

- `export` writes a new NDJSON file with mode 0600 and refuses to overwrite one. Lock files, rollback leftovers, and atomic-write temporaries are left out; `logs/` only with `--include-logs`. Symbolic links in the state root are not followed; a configuration file that is a symbolic link is followed, and a link whose target is missing fails the export. `export` prints the state root it read and the number of state files. It fails, and writes nothing, when that root holds no state file, so a missing or mistyped state root cannot produce an archive that holds only the configuration. The state root is taken from the environment of the command, so a centralized `OMC_STATE_DIR` must be set there.
- Masking is by key name only, unless `--include-secrets` is given: the value under a key whose name contains `webhook`, or ends in `token(s)` (except a count such as `maxTokens`), `secret(s)`, `password`, `passwd`, `passphrase`, `key` (for example `apiKey`, `AWS_SECRET_ACCESS_KEY`, `privateKey`), `apiKeys`, `credential(s)`, `authorization`, `cookie` or `connectionString`, is replaced by `[redacted]`; so is the whole `env` block of an MCP server, and every `headers` value. In a string under a key whose name ends in `uri`, `url` or `dsn`, only the password of a `scheme://user:password@host` value is replaced. A secret under any other name, inside a value (an `args` entry such as `--api-key`, a password in a URL) is not masked. The masked files are `.omc-config.json`, the user `config.jsonc` and the project `.claude/omc.jsonc`; each is written back as plain JSON, so its comments are not kept.
- An archive holds at most 128 MiB of state: `export` refuses the state as soon as the files it reads take it over, before it reads the file that does so; it also refuses an archive whose text would be over 256 MiB, which is the size `verify`, `restore` and `compare` accept, so an archive that `export` writes can be read back. `export` writes nothing in either case, and it refuses an `--out` inside the state root. Both are limits of the single-string format, not of the state itself: back up a larger state in parts.
- Each record carries the SHA-256 of the line before it, and the seal carries the chain hash (`archive_sha256`). `verify` checks the chain and every file hash and exits 1 on the first failure; `--expected-sha256` also pins the value.
- `restore` is a dry run unless `--execute` is given. It writes only into an absent or empty directory, never into the active state root, and never into the live configuration. It reads every file back before writing `verified-restore.json`. `receipt` prints `verified`, `incomplete`, or `absent` and exits 0 only for `verified`.
- `compare` prints `added`, `removed`, and `changed` paths as JSON, comparing SHA-256 digests of two archives or restored directories.

### `OMC_MEMORY=1` (project memory, opt-in)

`OMC_MEMORY=1` turns on these switches of `scripts/lib/memory-switch.cjs` together:

- `OMC_MEMORY_INDEX=1`: the memory index (see the index commands below).
- `OMC_MEMORY_RECALL=on`: prompt recall, with the gate `local`, or `escalate` when an external memory service has `autoRecall` (see below). `OMC_MEMORY_RECALL=shadow` runs the same path and writes the row of what `on` would inject to `shadow.jsonl`, which `omc memory recall-log` reads (see `docs/HOOKS.md`).
- `OMC_RECALL_SEARCH=1`: the `recall_search` tool. With `OMC_MEMORY=1` it also takes `about`, `as_of`, `refine` and `projects`; see [`recall_search`](./TOOLS.md#recall_search).
- `OMC_WIKI_HISTORY=1`: wiki history.
- `OMC_OFF_RECORD=1`: the off-record commands.

The commands that read and change single entries ([`omc memory` entries](#omc-memory-entries), [`history`](#omc-memory-history), [`share`](#omc-memory-share), [`delete`](#omc-memory-delete)), the [projects](#omc-memory-projects) whose memory this computer reads, and the [similarity threshold](#omc-memory-semantic-setup) are described in their own sections below.

`OMC_MEMORY=1` does not turn on memory capture, which needs `OMC_MEMORY_CAPTURE=1`. Only the value `1` of `OMC_MEMORY` turns it on. A single variable that holds a value decides its own switch and wins over `OMC_MEMORY`: `OMC_WIKI_HISTORY=0` keeps history off even with `OMC_MEMORY=1`. A blank variable counts as unset.

In a linked worktree, the observation hints of the session start and of the memory bridge come from the project's shared database, not from the worktree's own `.omc`; a refused memory location gives none.

With `OMC_MEMORY=1` a subagent starts with the project rules (the rules block is at most 500 characters) and, while `recall_search` is registered (`OMC_RECALL_SEARCH` is unset, empty or `1`, and `OMC_DISABLE_TOOLS` does not name `recall`), with a line that says approved decisions are not always in its task prompt and names `recall_search`. An `Agent` or `Task` call also gets up to 3 approved decisions that share a word with its prompt, in a block of at most 700 characters before its untrusted-data wrapper, added after the prompt. The decisions are not added in auto mode, nor when a guard denies the call or asks about it directly; a deferred ask of a tool or memory policy comes after them. A local team worker gets both the rules and the matching decisions in its overlay, matched against the text of all tasks of the start (at most 1200 characters together, before the wrapper); a remote worker gets neither.

The wiki and the memory index (`.omc/state/index/memory.db`) are kept in the `.omc` folder of the project, found from the directory:

- A repository: its git top level, or the root marked by `.omc-workspace`. A marker in a sensitive place (for example the home directory, a dot folder or `/tmp`) does not count.
- A linked worktree (`git worktree add`): the main worktree of its repository, or the common directory of a bare repository. All worktrees share that memory, which survives `git worktree remove`. The skills, the snapshots and the events database belong to one checkout instead; under `OMC_STATE_DIR` the events database is shared (see below). A checkout is named by its git directory relative to the common directory: `.` for the main worktree and a clone, `worktrees/<name>` for a linked one, and `.` outside git. A submodule inside a linked worktree of its superproject is named `worktrees/<name>` after that worktree. A repository inside a workspace that is not the workspace's own repository has the prefix `<path of its main checkout relative to the memory root, with />:`, for example `packages/api:.`. When git cannot name the checkout of a directory inside a repository, the identity is unknown: nothing is written under `.` and no snapshot is pruned.
- A bare repository, or a container directory whose `.git` file names one, is its own project, with its `.omc` in the repository directory (under `OMC_STATE_DIR`, under its project identifier there).
- A repository whose git directory lies outside its work tree (`--separate-git-dir`) is its own project at its work tree. A linked worktree of it belongs to its main worktree only when its `.git` file and its administrative directory name each other, and the `core.worktree` of that git directory names a checkout whose git directory is that directory; otherwise its location is refused with the reason, because git does not name the main worktree of such a repository. Set `core.worktree` in that repository to its main worktree: `git worktree repair` does not do it.
- A submodule: it shares the `.omc` of its superproject, which is the same path inside the main worktree of the superproject, for every worktree of the superproject, so its wiki pages and `project-memory.json` are the superproject's. Under `OMC_STATE_DIR` it is its own project with its own identifier. It is refused when that path is missing in the main worktree.
- A folder outside git and outside a workspace: the folder itself, with its `.omc` inside it. Under `OMC_MEMORY=1` this holds with `OMC_STATE_DIR` set too; with the switch off, such folders share `$OMC_STATE_DIR/non-git`, as before.
- Under `OMC_MEMORY=1`, a git repository whose top level is the home directory (for example a dotfiles repository) does not make the home directory a project: a folder inside it is its own project, with its own `.omc`, and the home directory itself is refused.

The library keeps its own copy of its texts for search, in `~/.omc/global-memory/state/index/` (`<OMC_HOME>/global-memory/state/index/` with `OMC_HOME`), in a file named `memory.db.v12` for the current schema, and it is built on the library's first open.

With `OMC_STATE_DIR` set, the project's centralized state directory is used instead. Every checkout of a project (its main and linked worktrees) shares one events database there, while its skills and snapshots stay per checkout. A home directory or a filesystem root is refused, and the shared `~/.omc` is not used for the project's wiki or index.

Under `OMC_MEMORY=1` the project memory file (`project-memory.json`) is kept in the `.omc` of the memory location, so the checkouts of a repository share it. A folder outside git and outside a workspace that holds project memory from an earlier version keeps reading that file until its first save writes the current one; the earlier file stays on disk. The wiki index searches that file too, so its notes are found by search as well as loaded. A project marker at the home directory or a filesystem root does not widen the project scan. A linked worktree whose own `.omc` still holds wiki pages, a notepad or `project-memory.json` from before gets one notice per worktree and repository; nothing is moved.

With `OMC_MEMORY_RECALL_GATE` unset or `auto`, `OMC_MEMORY=1` sets the gate to `local`: each prompt is searched on this computer only. The prompt hook then uses no judge, no reranker, no vectors and no external memory service. The exception is an external memory service with `autoRecall` (`OMC_MEMORY_EXTERNAL_CONFIG`): then the default is `escalate`, so questions about the past reach the judge, the reranker and that service. `escalate` or `always` replaces the default, `auto` is the same as unset, and any other value counts as unset. Under `OMC_MEMORY=1` the recall candidates are the approved items of this project and of the global library: wiki pages, claims, manual notes and directives, each approved on this computer for its current text. A changed text waits for a new approval. When no approved page fits, the titles of other matching pages (not team or imported ones) can still be shown. Common question words (`when`, `which`, `kiedy`, `wann`) are left out of the search; a prompt made only of such words is searched as it is. A note that OMC learned on its own (`source` `learned`, category `runtime`, `dependency` or `env`) needs no approval and is labelled `automatic`. Under `local` a directive is not a reminder, since the session start shows it.

With none of the variables below set, `OMC_MEMORY=1` calls no model and makes no network request. Setting one starts that traffic: `OMC_EMBED_URL` (the index sends wiki pages, notes, directives, the notepad and queries to it), `OMC_MEMORY_EXTERNAL_CONFIG` (a `claude-mem` provider sends a request at session start), and, with a gate other than `local`, `OMC_MEMORY_JUDGE_URL` and `OMC_MEMORY_RERANK_URL`. Neither runs under `local`, nor in a turn that `OMC_MEMORY_RECALL_DELIVERY=async` answers with `OMC_MEMORY_RECALL=on`; `shadow` is always synchronous, so with a gate other than `local` it runs them. `OMC_MEMORY_SELECTOR=model` adds a model call only with a gate other than `local` and `OMC_MEMORY_RECALL_DELIVERY=async` under `OMC_MEMORY_RECALL=on`.

Under `security.disableExternalLLM` every send of memory to a remote address stops; the claude-mem provider sends nothing, even to loopback, and the remote event spool (`OMC_MEMORY_REMOTE_INGEST=1`) stops also at loopback. The switch applies when it is set for any of these: the working directory, the top of its git checkout, its session directory, the memory location (its memory root and, under `OMC_MEMORY=1`, the project root of that location), the directory in `CLAUDE_PROJECT_DIR`, the process directory, or the user configuration (`claude-omc/config.jsonc` in the config directory). The project file `.claude/omc.jsonc` of each directory counts too. `OMC_SECURITY=strict` applies everywhere. All these files are read at each send, so a switch written after a call applies to the next one. When the memory location cannot be determined for a transient reason (for example a git call that times out), the switch applies as if it were set, so nothing leaves the machine. Under the switch these keep working at a literal `127.0.0.1` or `[::1]` address: the judge, the reranker, the embedding vectors, the external memory provider (`mem0` or `http`) and Hindsight; for them `localhost` counts as remote. The background model keeps working through an endpoint at a local address. The claude process, Obsidian and `omc memory sync --git` are outside the switch, as before, and gbrain publication starts no command under it. No envelope is queued when the memory location is refused, and the remote event spool checks the directories listed above. Under `OMC_MEMORY=1` the queue is `state/memory-remote` in the `.omc` of the memory, shared by the worktrees of the repository, so an envelope queued in a linked worktree stays after `git worktree remove`; otherwise it is in the `.omc` of the checkout. Each envelope keeps the checkout it came from as a local `origin` field that is never sent. At each send that checkout's switch is read again: an envelope whose checkout now refuses it ends the batch there, so it and the envelopes behind it wait until the switch is off. An envelope whose checkout is gone has no switch and is sent. Under `OMC_MEMORY=1` the checkouts of one repository name the same project in an envelope. The queue keeps at most 500 envelopes; the oldest are dropped first. Under `OMC_MEMORY=1` the queue a checkout kept in its own `.omc` before moves into the project's queue at the next send from that checkout, with that checkout as its origin; the old state file is removed, so the pause of the old queue ends and the envelopes it held are sent again. The `external_memory_*` tools follow their own rule, below.

### `omc memory directives`

```bash
omc memory directives list
omc memory directives list --json
omc memory directives remove dir-1a2b3c4d
```

- Works on the project memory of the current directory (same file as `project_memory_read`)
- `list` prints each directive with its id and whether it is `active` or `expired`; `--json` prints the same entries as the MCP read
- `remove <id>` deletes one directive by id and exits with 1 when the id is not found
- Directives added with `ttl` (for example `2h`) or `expiresAt` stop applying when they expire; expired entries are removed when a new directive is added

### `omc memory` index commands

The memory index (see `OMC_MEMORY_INDEX=1` in `docs/TOOLS.md`) has its own subcommands. They work without the switch. `index` and `search` send the text of wiki pages, notes, directives and the notepad to `OMC_EMBED_URL` whenever that variable is set, switch or not, so set it only for an endpoint you trust with that text. Under `security.disableExternalLLM` a remote `OMC_EMBED_URL` is not used, and search uses words only; `127.0.0.1` and `[::1]` count as local, and `localhost` counts as remote.

```bash
omc memory status
omc memory index [--force]
omc memory search "deploy" [--kind wiki,note,directive,notepad] [--limit 10] [--json]
omc memory forget --session <id> [--dry-run]
omc memory diagnose
omc memory reset
```

- `status` prints the switch, the index file, the searched root, the scopes it reads (`project`, `global` or `project, global`, from `OMC_MEMORY_SCOPE`; an unknown value falls back to `project` with a warning) and the vector state: `off`, the stored model name when vectors work, `paused (stored <model>, configured <model>)`, `empty (configured <model>)`, or `unavailable` when better-sqlite3 or FTS5 is missing. Under `OMC_MEMORY=1` it also counts the pages of the global library and lists the file names of the pages waiting for consent and the kind (`note`, `directive` or `claim`) of each other waiting item, with the project's and the library's lists apart. When the library folder exists, a `library vectors:` line with the same states comes before the `vectors:` line, which stays last
- Under `OMC_MEMORY=1` `status` also prints a `stores:` section: one line per store of the register, `<store id> (<scope>): <state>`, and under it `consent: <the consent rule of the store, or none (<reason>)>`. The state is `<n> items (files and folders) at <places>` (the top-level files and folders of its places; a file counts as one), `empty, at <places>` or `empty, no folder of its own`, `disabled: <SWITCH> is not 1; <state>` (the switch is off; the store's content is still read and shown), `no memory location: <reason>` (the directory has no memory location, so the store has no place there), or `unreadable: <reason>` (a place cannot be read, or a place that is a file is damaged: a `.json` file does not parse, a `.jsonl` file has finished lines and no line that parses, or a non-empty `.db` file lacks the SQLite header; an empty recall, utility or session summary state file is not damaged, and the files inside a folder are not checked; the reason names the file, never its text). Without `OMC_MEMORY=1` the section is not printed.
- `index` builds or refreshes the index and fills missing vectors; `--force` rebuilds from nothing, which also re-embeds after a model change. With `--force` the library index is rebuilt too, when the library folder exists; without it `index` leaves the library index alone. The library's pages go to the embedding service when vectors are on, as the project's do. Each index is built on its own: a failure, or a busy file (another process holds it), is named as `memory index ...` or `library index ...`, and the other index is still built. Each index prints its document count on its own line. It exits with 1 when FTS5 or better-sqlite3 is missing, or when an index is busy or could not be opened, read or built
- `search` covers wiki pages, notes, directives and the notepad; each hit names its kind and id. Plain output prints titles and ids on one line, without escape sequences or control characters. `--json` prints an object: `vector_paused` (true while vector search is paused) and `hits`, where each hit also has the score and the citation (`path`, lines, `offset`, snippet, `sha256`). `unanswered` is present only when a scope did not answer, and lists `global` and/or `project`. Plain output prints `not searched: global library` when the library did not answer, and the search still exits 0 with the project's hits. A project index that cannot be opened, or is busy (another process holds its file), makes the search exit 1 with `memory index is unavailable`, with `--json` too. An unknown `--kind` exits with 2; a `--limit` that is not a positive whole number is a usage error and exits with 1, as the other integer options do
- `forget --session <id>` deletes the wiki pages whose `sources` are only that session; `--dry-run` lists them. Each deletion is recorded in `log.md`. The scan, the deletions and the `index.md` refresh run under one wiki lock, and a page that gained a source from another session is kept. After a deletion the index file is removed as well, because it keeps the text of the deleted pages; the next `index` or `search` rebuilds it. Notes and directives have no session id and are not affected. A page that a later `wiki_ingest` merged into without `sources` keeps the list it had, so it is deleted with the session that created it
- `diagnose` says whether `better-sqlite3` and FTS5 load, and the vector state; it never prints an embedding key
- `reset` deletes the index file, its journal and the temporary copies a rebuild leaves behind; wiki pages and notes are kept

### `omc session import`

```bash
omc session import <file> [--provider codex|claude|claude-ai] [--conversation <id>] [--next-session]
omc session import --discover codex|claude
```

- Turns a Codex rollout, a Claude Code transcript or a claude.ai export into a redacted, bounded context document and prints `Document: <path>`. Read the document in ranges.
- `--discover` lists the sessions of the current directory. Codex sessions match by session cwd. Claude transcripts come from this directory's own project directory only, not from the main repository or the worktree parent.
- `--next-session` queues the document. The next fresh session start (a startup: resume, clear and compact do not show it; not a subagent, a team worker or a headless `claude -p` run) adds one line that points to it. The queue entry expires after 24 hours and is then removed without a message. With `--json` the one object carries `queued: true` instead of a line after it. Only the plugin's session-start hook reads the queue, and only in a directory with an OMC workspace; the standalone hook template installed by `omc install` does not read it. A pointer longer than 300 bytes is refused: the command exits 1 with a message, writes no queue marker, and the document is still written. The hook shows the pointer only when the document is still the file that was queued (same sha256, not a symlink).
- A directory, or a file that cannot be read, exits 1 with a one-line message. With `--json` the message goes to stderr and stdout stays empty, as for every other import error.
- A conversation longer than 5000 messages keeps its last 5000 messages.
- Secrets are masked as `***`. The masking is the wide profile of the compaction masking (`maskSecrets`), so an identifier of 32 or more letters and digits in the conversation text (a UUID, a 32-character hash) is masked too. The session id in the provenance and the document name is kept as the source wrote it.

### `omc instructions`

```bash
OMC_INSTRUCTIONS=1 omc instructions plan [--target AGENTS.md|CLAUDE.md]
OMC_INSTRUCTIONS=1 omc instructions propose [--target AGENTS.md|CLAUDE.md]
OMC_INSTRUCTIONS=1 omc instructions install-workflow
```

- Proposes the explicit project-memory rules for `AGENTS.md` or `CLAUDE.md` as one reviewed PR on `omc/instructions`. The workflow is in the `/oh-my-claudecode:instructions-promote` skill. Every command exits 2 without `OMC_INSTRUCTIONS=1`.
- `plan` fetches `omc/instructions`, reads the closed PRs, and refreshes `.omc/instructions-decisions-<hash>.json` when a decline changed. It writes no instruction file.
- Both commands mask known key shapes in the rules, among them keys of OpenAI and Anthropic (`sk-`), Stripe, Google (`AIza`), Groq and xAI, tokens of GitHub, GitLab, Slack and Telegram bots, AWS access key ids, and a `Bearer` or `Bot` value of 20 or more characters. The mask is not complete: a value that only its name marks as a secret stays, such as `PASSWORD=short` or `?token=abcd` in a URL, unless `OMC_REDACT_KEY_SHAPES=1` is set, which masks more and can also hide harmless words. A rule with a private key block is refused. Read the output of `plan` before you run `propose`, which pushes the same lines.
- `propose` pushes the branch as the bot and names the sha of `omc/instructions` it read, so a commit pushed meanwhile makes the push fail. A commit by a person on the branch makes omc leave the branch alone while its PR is open; the PR gets one comment.
- After the PR is closed or merged (by merge commit, squash or rebase), the next `propose` starts a fresh branch from the base and replaces `omc/instructions` on origin. No branch deletion is needed.
- A PR closed without merging declines the rules it added. The closed-PR workflow posts their ids as a comment marker, trusted only from the `OMC_INSTRUCTIONS_BOT` login (default `github-actions`). Closing the PR and leaving its branch as it is declines those rules; writing a rule's line on the branch again accepts it.
- As far as GitHub documents the `pull_request` `closed` event, a PR closed with a merge conflict does not start the closed-PR workflow, so no decline is recorded and the next `plan` proposes the same rules again. This was not verified on a live repository. To decline such a rule, delete its line from the PR branch by hand: a deleted line counts as a decline.
- `node <omc-repo>/scripts/probe-instructions-gh.mjs` reads the PRs of the branch with `gh` and checks the JSON shapes that omc parses. It writes nothing.

### `omc aside`

```bash
omc aside [exec] <prompt>
omc aside account [flags]
omc aside mcp
omc aside repl
```

- A thin wrapper around the external Aside CLI, which must already be installed (`~/.local/bin/aside`, the macOS app path, or `PATH`). OMC does not download or install it.
- `exec` (and a bare prompt) stops after 570 seconds: SIGTERM, then SIGKILL after 5 seconds, exit code 124.
- `disableExternalLLM` refuses `exec`, prompts, `repl` and `mcp`.
- `account` and `help` are subcommands when the words after them are flags or none. `mcp` and `repl` are subcommands when the words after them are flags or none: with only flags after them the wrapper exits 2 with a usage message, and a word after them makes the whole argv a prompt (`omc aside repl foo` is a prompt, not the repl). Other words make the whole argv a prompt (`omc aside help me refactor` is a prompt). For an argv that starts with one of those words, use `omc aside exec <args>`.

### `omc capture-terminal`

```bash
omc capture-terminal --pane %3 --out evidence/run-1
omc capture-terminal --from-file run.ans --cols 100 --rows 30 --out evidence/run-2
omc capture-terminal --run 'npm run build' --input '{WaitFor:done}' --source-label build --out evidence/run-3
```

- Saves a terminal pane as review evidence: `terminal.txt` (plain text), `terminal-ansi.txt` (ANSI SGR kept), `terminal.html` (styles rendered for a browser), and `metadata.json` (`cols`, `rows`, `capturedAt`, `command`, `source`, `ansi`)
- When masking changes the captured text, `terminal-ansi.txt` and `terminal.html` are written without colour and `ansi` is `false`, even for colour that is not part of a secret. The plain text file is the evidence in that case.
- Masking runs per line. Only the line breaks tmux made are joined (`-J`); text the application wrapped itself (a line break and indentation the program writes, as a TUI does) is not joined, so a secret the program breaks across lines can leave its tail visible in all four files.
- `--pane` takes a tmux pane (`%N`), a cmux surface, or a herdr pane (`wN:pM`); tmux gives true ANSI, cmux and herdr give plain text and `ansi: false`
- `--from-file` reads ANSI text saved earlier; `--cols` and `--rows` record its size (default 80x24) and apply only to `--from-file`
- Secrets in the captured text are masked by the same rules as the compaction masking (`maskSecrets`) in every file; `--no-mask` writes the text as captured
- `--redact <text>` and `--redact-regex <pattern>` (both repeatable) replace matches with `***` in every file, before masking
- `--run <command>` first removes an earlier `terminal.png` and `metadata.json` from `--out`, then starts the command in a private tmux server (its own socket, the user's tmux is not touched), captures the 120x40 pane, and kills the server in every case. Metadata records `server_killed` and leaves the command out; `--source-label` is written as `source_label`, masked and redacted like the other files. Also writes `terminal-raw.ansi` (the sanitized pane stream) and `terminal.png`, a headless Chrome screenshot of `terminal.html` (`chrome`, `chromium` or `google-chrome` on PATH; `--no-browser` skips it and records `png: false`). The raw stream is kept in a private 0600 file outside `--out` and removed when the run ends; it is cut at 32 MiB, and metadata records the cut as `raw_truncated`. Chrome runs with a throwaway profile, and with `--no-sandbox` only when run as root. A render that fails or writes no file exits 1; `metadata.json` is still written, with `png: false` and `png_error`. Escape sequences other than SGR colour codes, and C0 control characters other than tab, newline and carriage return, are dropped before masking, so a secret that one of them splits is still masked; the masked ANSI files keep only the SGR colour codes
- `--input` steps for `--run`, in order: `{Enter}`, `{WaitFor:text}` (polls the pane, scrollback included, until the text appears, default limit 10000 ms, `--wait-for-timeout-ms`), or literal text typed as keys; `--dwell-ms` (default 500) pauses before the capture
- Exit codes: 0 written, 1 capture or write failed, 2 usage error (give exactly one of `--pane`, `--from-file` or `--run`)

### `omc session timeline | turns | usage | compare | export`

```bash
omc session timeline <id>
omc session turns <id> --json
omc session usage --session <id> --since 7d
omc session compare <idA> <idB>
omc session export <id> --format md --out session.md
```

- Read one session transcript from the current project; `timeline`, `turns`, `usage` and `compare` also read its `subagents/` transcripts; `--project all` reads every local project
- `timeline` lists prompts, tool calls, compactions, and subagent calls in time order
- `turns` prints one line per user turn with tool calls and response characters
- `usage` sums input, output, and cache tokens per model; a repeated message id counts once, with its last row
- `usage --cost` adds the cost at list prices (the bundled table, with the models of `OMC_PRICING_FILE` added to it or replacing their prices; a damaged file is an error); it is not a bill. Each model is named with its provider from the provider profiles file: the one profile whose `models.*.id` is that model, `ambiguous` when several profiles name it, `Anthropic` for a `claude-` id that no profile names, else `unknown`. Only profile names and model ids are read, never keys. An unreadable or invalid profiles file gives `unknown` for every model and one warning; a missing file is no profiles. The cost counts the same rows as the token sums: the last row of each message id
- `usage --cost` also prints `hook context: N characters` per session: the characters of the hook text that entered the context, counted from the `content` of a `hook_success` and the `hook_additional_context` strings of the session and its subagent transcripts. It is a character count, not tokens or money, and it is 0 when the session has no hook attachment. Without `--cost` the output does not change.
- `compare` prints the difference of turns, tool calls per tool, tokens, and duration (second minus first)
- `export` writes markdown or JSON without thinking blocks; tool results are cut at 2000 characters unless `--full`; `--out` refuses to overwrite without `--force`
- `timeline`, `turns`, `compare`, and `export` exit with code 1 and print `session not found: <id>` for an unknown id; `--no-subagents` leaves subagent transcripts out of `timeline`, `turns`, `usage` and `compare`; `export` reads the main transcript only

### `omc usage`

```bash
omc usage [--since <duration|date>] [--by <fields>] [--project <path>] [--json]
omc usage --since 30d --by project,model
```

- Off unless `OMC_USAGE_REPORT=1` is set where `omc` runs; without it the command is not registered.
- Reads the Claude Code transcripts, subagent transcripts included, under the Claude config directory (`CLAUDE_CONFIG_DIR`, else `~/.claude`); the Codex rollouts under `CODEX_HOME` (else `~/.codex`); and the config directories of your team accounts.
- `--since` (default `7d`): a duration in `m`, `h`, `d` or `w` (`90m`, `24h`, `7d`, `2w`), or a date or time that `Date.parse` reads (`2026-12-01`). Other values exit 2.
- `--by` (default `day,project,agent`): one or more of `day`, `project`, `worktree`, `agent` and `model`, comma-separated, each once, in the order given. Another name exits 2. `project` is the main repository of the working directory (for a git worktree, the repository it was made from); `worktree` is the working directory itself. A row with no working directory is `(unknown)`, and a row with no model is `(no model)`. When `day` is a field, rows sort by day, newest first; then by total tokens, most first.
- `--project <path>`: counts only the project that this directory belongs to. The directory need not be the project root.
- `--json`: prints the report as JSON instead of the table. It has `since`, `by`, `rows`, `total`, `unpricedModels`, `undated` and `notRead`; each row has its fields, `input`, `output`, `cacheCreation`, `cacheRead`, `total`, `costUsd` (`null` when no row of the group has a price) and `unpricedTokens`.
- The table has the INPUT, OUTPUT, CACHE WRITE, CACHE READ, COST and TOTAL columns, and a Total row. `TOTAL` is the sum of the four token columns. COST reads `no price` when no row of the group has a price, and `$x + unpriced` when some rows have none. An amount below `$0.0001` reads `<$0.0001`. Each row is priced on its own.
- `OMC_PRICING_FILE` is a JSON object that maps a model id to its prices per million tokens: `input`, `output`, `cacheWrite` and `cacheRead`, with `cacheWrite5m` optional (`cacheWrite` is its fallback). It adds to the bundled table: a model the file does not name keeps its bundled price, and a model it names takes the file's price. A file of Codex prices therefore keeps the Claude prices. An unreadable or malformed file exits 2.
- Exit codes: 0 when the report prints, an empty window included (`No usage since <day>.`); 2 for a bad `--since`, `--by` or `OMC_PRICING_FILE`. Warnings about files that cannot be read go to stderr and keep the exit code at 0.
- The costs are list prices, not a bill.
- Not counted: agents other than Claude Code and Codex; Claude calls that keep no session, such as the wake-up calls of `omc cron`; and work done on other computers. Rows without a readable time are left out, and a note gives their count and tokens. Compressed Codex rollouts (`.zst`) are not read, and a note gives their count.
- The report keeps a copy of the rows it read for each transcript under the global OMC state folder (`usage-report/v1`), together with the worktree registry, so a later run reads only the transcripts that changed.

### `omc memory` entries

```bash
omc memory list [--global] [--project <dir>] [--json]
omc memory show <id> [--global] [--project <dir>] [--json]
omc memory edit <id> (--text <text> | --file <path>) [--global] [--project <dir>] [--json]
omc memory undo <id> [--global] [--project <dir>] [--json]
omc memory approve <id> [--yes] [--global] [--project <dir>] [--json]
omc memory revoke <id> [--global] [--project <dir>] [--json]
omc memory review [--yes] [--project <dir>] [--json]
```

- The identifier is the file name of the entry in the wiki; `.md` may be left out. `approve` and `revoke` without `--global` also take the identifier of a manual note (`note-…`), a directive (`dir-…`, or its stored id) or a claim (`claim-…`), which `review` lists.
- `list` prints each entry with its lifecycle and whether its current text is approved. `show` prints the text, which is stored data, not instructions.
- `edit` stores the new text as a new version; the identifier and the title stay. `undo` takes back the last change of an entry; the earlier versions stay in the history. Both need the wiki history: `OMC_WIKI_HISTORY=1`, or `OMC_MEMORY=1` while `OMC_WIKI_HISTORY` is unset; without it they fail.
- `approve` prints the text first, then asks; `--yes` skips the question. An approved text may appear in automatic prompts on this computer. A changed text needs a new approval. `revoke` stops those prompts at once.
- `review` lists every item that waits for consent: the pages of the project and of the library, and the manual notes, directives and claims of the project, each with its identifier, kind, sha256 and the text that automatic prompts show (for a page: its recall summary, or else the first 220 characters of its content). In a terminal it asks which to approve (numbers and ranges such as `1 3-5`, `all`, or Enter for none); `--yes` approves every item shown without the question. Elsewhere it only lists and exits 0. A page without a recall summary is approved as its whole file, and the listing says so and prints the path of that file, which holds all of it.
- Not reviewed. Under `OMC_MEMORY=1` the session start shows the project's rules and manual notes that no approval covers, marked `not reviewed`, until they are approved, rejected or changed. `review` marks such an item `[not reviewed]` in the listing and `"notReviewed": true` in JSON. When a listed item is marked, a terminal asks a second question: which of the marked items to reject (numbers and ranges, `all`, or Enter for none). A rejected item leaves that list, so the session start stops showing it; its text stays stored, and `review` still lists it until it is approved. Skipping an answer rejects nothing, and `--yes` rejects nothing. A rejection that names an item chosen for approval, or an item that is not marked, exits 2 and writes nothing. A rejection that cannot be written exits 1 and says so; the approvals of the same answer are kept. Nothing is rejected in an off-record session. With `--json`, the object carries `dismissed` with the identifiers rejected. Without `OMC_MEMORY=1` the output has neither the marks nor `dismissed`.
- `--global` addresses the global library that every project reads. A global entry has its own approval, apart from a project entry with the same identifier.
- Exit codes: 0 done, 1 refused or failed, 2 a missing confirmation or a bad argument. With `--json` each command prints one object with an `ok` field.

### Memory blacklist files (`OMC_MEMORY_GUARD=1`)

With `OMC_MEMORY_GUARD=1`, a write whose text matches an entry of a blacklist is refused with `BLACKLISTED:<id>`. Each list is a JSON array of entries with the fields `id`, `pattern`, `kind` (`substring` or `regex`), `reason` and `createdAt`. There are two lists:

- The project list, `memory/blacklist.json` under the OMC state root of the repository (`.omc/memory/blacklist.json` by default). Every worktree of the repository shares it. `memory_blacklist` (add, list, remove, with no `scope` or `scope: project`; see `docs/TOOLS.md`) reads and changes this list.
- The library list, `blacklist.json` beside the wiki of the global library: `<OMC_HOME>/global-memory/blacklist.json`, or `~/.omc/global-memory/blacklist.json` without `OMC_HOME`. Every project reads it. `memory_blacklist` with `scope: global` reads and changes it; the file can also be edited by hand. A write to the library is checked against this list and against the list of the project the write comes from.

A file that is not a JSON array makes the write check fail, so the write is refused; repair or remove the file. A refusal names the entry id; a refusal of a library write that the library list causes also names that file. A person lifts the ban by deleting the entry with that id from that file (it is a JSON array; keep it valid), or by asking the assistant to run `memory_blacklist` with `action: remove`, the `id` and `scope: global`. When `memory_blacklist list` does not show the id, run it with `scope: global`.

### `omc memory` history

```bash
omc memory history <slug> [--as-of <time>] [--known-as-of <time>] [--global]
```

- Needs the wiki history: `OMC_WIKI_HISTORY=1`, or `OMC_MEMORY=1` while `OMC_WIKI_HISTORY` is unset; without it the command exits 1.
- `<slug>` is the file name of the page (`my_page` is `my_page.md`), or else its title. Without a time, the command lists the stored versions of the page, newest first. With `--as-of` or `--known-as-of` (ISO times) it prints the verdict of the version that answers and that version's text.
- `--global` reads the page of the global library instead of this project's wiki.
- Exit 1 for an unknown page or a time that is not a date.

### `omc memory share`

```bash
omc memory share <id> [--project <dir>] [--json]
```

- Copies one active entry into `.omc/wiki-shared`, the folder the repository commits. Nothing is committed: the output names the files to add with `git add`. If git ignores the copy, the output names the ignore rule instead, and `git add` does not take the file.
- The name of a copy is the slug of its masked title, a dash, the first 8 characters of its tag, and `.md`. The name holds the masked title, so a secret that the masking recognises stays out of it.
- Before writing, the title, tags, evidence, `about` items and text are masked as memory publishing masks them: stored secret values, private blocks and secret-like text. When the memory guard is on, a match with the blacklist refuses the share.
- Each copy has a header line `team_entry: <tag>`. The tag is the first 24 hex characters of HMAC-SHA256 over the entry id, keyed with a team key of the project. It depends on the id only, so a change of title or text keeps the tag.
- The team keys are in `.team-keys.json` in the wiki folder (`.omc/wiki/.team-keys.json` by default). The file holds a list of 64-character lowercase hex keys. Share creates it on first use, with one random key and mode 0600 on Unix. The first key signs new copies; every key recognises copies. The wiki folder is ignored by git, and `omc memory export` does not include the file. If the file cannot be read, share refuses with `team keys cannot be read: <path>` and changes no copy or key.
- Sharing an entry again writes its copy under the current name and removes the other copies of that entry. The tag of the first existing copy (by name) is reused. `removed` lists the removed files. A file already at the new name that is not a copy of this entry refuses the share: `team entries refused: <path> is another team file; rename it and share again`.
- A superseded or withdrawn entry gets no new copy. Its own copy, if any, is marked with the entry's state, and the output says `<id> is <state>: its team copy now says so.` only when that copy is marked; a copy that cannot be marked makes share refuse with its path. Without a copy, share refuses with `<id> is <state>: only an active entry is shared`; a refusal has no `removed` list. An entry whose lifecycle this version does not know is refused.
- Every share also marks the copies of this project's other superseded or withdrawn entries, which are listed in `updated`. Such a copy gets the state of its entry, and `valid_until` when the entry has one. Nothing is set back to active. A copy that does not parse is left as it is. A merge itself changes no copy: the next share of the project marks the copy of each page that a merge removed, including a page that an earlier merge had removed into it. After A is merged into B and B into C, the copies of A and B are both marked; the archive keeps both pages, and with `OMC_MEMORY=1` the survivor C names both in `merged_from`.
- With `--json`, every output has an `ok` field. A success prints `id`, `path`, `removed` and `updated` (the last two list file paths), and `ignoredBy` when git ignores the copy; a refusal or failure prints `error`. The text output prints `Removed the earlier copy <path>. Commit that removal, or the repository keeps the text.` for each removed file, and `Marked <path> as no longer in force.` for each updated file. Sharing never changes the entry's own page.
- With `OMC_MEMORY=1`, `recall_search` reads other people's copies as team results, and ranks only the active ones. It never returns a copy of this project's own pages. If the key file cannot be read, the search adds the notice `team copies not searched: <message>` and skips the copies.
- Limits: until two computers sync their keys, the second one does not recognise the first one's copies, so its share writes a second file; after a sync, the next share keeps one. A page renamed by hand in `.omc/wiki` gets a new id, so its copy is no longer linked and is treated as someone else's file. A lost key file has the same effect on the old copies.
- Refused while the session is off-record with `OMC_MEMORY=1`. Exit 1 for a refusal or a failure.

### `omc memory delete`

```bash
omc memory delete <id> [--project <dir>] [--yes] [--also-backups] [--global] [--copy <key>]...
```

- Deletes one entry. The items are those `planPurge` lists in `src/features/memory/purge.ts`: the page with its archive and history, its lines in the log and the index, its receipts, its conflict copies, its recall state, the index database files and the approval of its scope (this project's for a project entry, the library's for a global one). A project entry also has its claims, its publish queue entries and its team copies: every readable page file (`*.md`, not a reserved name) directly in `.omc/wiki-shared` that carries the entry's tag for a key of this memory, under any name. Team copies are found from the id and the keys, so they are removed even when the page and its archive are gone. A file with no tag stays and is named under `Team files left as they are, with no team tag, so not copies of this entry:` (project entries only); a file with a tag from another key stays and is not named. Without a key file, a tagged file is listed under `Copies without a key, not checked:` only when its name is a copy name of this entry: its id as the whole name, or the id or the title slug of the entry followed by the first eight characters of the tag and `.md`. A copy of another entry is not listed and stays, since no key shows whether it is this entry's. A file in `.omc/wiki-shared` that cannot be read stays and is listed under `Unreadable files, not checked:`, and the exit code is 1. A file in a subfolder, or with another extension, is not looked at. A global entry has no team copies. A page whose `superseded_by` names the entry stays superseded, loses that field, and is listed, since no decision applies to it after the delete. The command first shows those items, the backup copies, and the copies outside OMC that it does not change (Claude Code notes, saved conversations, remote and sync copies, copies published to Obsidian, Notion and gbrain, and git history), then asks. With `OMC_MEMORY=1` the other stores of the register are searched for the text of the entry before the question: a copy of the whole text, or a copy of one of its lines of at least 30 characters, is listed under `Copies in other stores. Nothing is removed unless a row key is given with --copy:` and is removed only when its row is chosen with `--copy`; a text shorter than 30 characters is listed only as a `possible copy`. The search reads the checkouts of the project and those the project registry lists for its storage (with `--global`, those of every registered project); a registered checkout that no longer exists is skipped, and a worktree the registry does not know is not searched. Each store reads up to 64 MiB of plain files and 5000 files, and the rest is not read. A link is not followed, and a file over 8 MiB is not read, except a SQLite database (`.db`, `.sqlite`, `.sqlite3`), which is queried whatever its size. A link, a file that is not read, a place that cannot be read, and a registry that cannot be read are listed under `Stores not checked:` with their reason; the `-wal` and `-shm` files of a database are read with the database and not on their own. If the text of the entry cannot be read, one line under `Stores not checked:` says that its copies are not searched. A summary or a reworded text that keeps at least three of the entry's words, and at least half of them, is listed as a possible copy; one that keeps fewer, or a text in another language, is not found. An entry of fewer than four words has no such search. `--yes` skips the question; without a terminal, `--yes` is required.
- `--global` deletes the entry of the global library instead of the project's entry. When both have the id, the command names the one it deletes and says the other stays; when only the library has it, it says to use `--global`. With `--global`, a registered checkout that is not on disk is named in the plan as left out and not cleaned, and a project that OMC does not know is not read at all. Neither changes the exit code; a project whose memory cannot be read is listed under `Projects not checked:` and does.
- `--also-backups` also removes the text from the backup copies that OMC can change: for a project entry, the snapshots of the project under `backups/memory/`; for a global entry (`--global`), the library snapshots under `backups/library`. The other copies are only listed. A backup copy that appears after the list is shown is listed and asked for again; with `--yes` the run stops before anything is deleted, with `Nothing was deleted: backup copies appeared after the list was shown. Run again to see them:`. Without `OMC_MEMORY=1` only the entry's page, its stored versions and its lines in the wiki index and log are removed from a snapshot; its text in the other files of the snapshot, such as the notepad, the project memory and the session summaries, stays. With `OMC_MEMORY=1` the project's snapshots also lose the claims whose `subject`, `from` or `to` names the entry; the library's snapshots hold no claims, so only their text goes.
- Places not checked or not changed are listed after the run, each with its reason, under these headings: `Projects not checked:` (with `--global`, a registered project whose memory cannot be read, for example its folder cannot be read); `Projects where the change failed:` (with `--global`, a registered project where a change failed, so the entry is still in it); `Copies without a key, not checked:`; `Unreadable files, not checked:` (the team folder `.omc/wiki-shared` when it holds a link or its key file cannot be read, for example `team keys cannot be read: <path>`, and a file in it that cannot be read). The run goes on with the other places. When a change failed, the command prints `The change failed in the places listed above: the entry is still in them.`; when any other place was not checked, it prints `Not everything was checked: the entry may still be in the places listed above.`. Either way it exits 1. Both messages appear only when the run had something to delete.
- A run that stops part way lists the team copies it removed once, with the reminder to commit them, and the items that are still there.
- `--copy <key>` (repeatable) removes one row of a copy in another store. The other stores are searched only with `OMC_MEMORY=1`; without it no row is listed and every key is unknown. Each row under the header `Copies in other stores. Nothing is removed unless a row key is given with --copy:` starts with its key in brackets, for example `[3f9a0c1b2d4e] notepad: copy of the whole text at line 12 in <path>`; a row is a line of a plain text file (`line N`) or a row of a SQLite database (`table T row R column C`). The rows are read before the question, and nothing changes before the answer. After a yes, the chosen rows are removed first and the entry is removed only when every chosen row went. A line is removed only while it still holds the text the list showed, compared without its line break and a carriage return; a database row only while the column still holds the value the list showed. A row is refused, and the entry stays, when its file is in use (a lock beside it, or a database with an open connection), when it is a link, or when it is a line of a JSON file. Each removed row is printed as `Removed the copy row ...`.
- After the chosen rows are removed, each copy that lost a row is read again. A line of the entry's text still in its place is printed on stdout as `  Still there: <store> <path>: <place>: "<text>"`, where the place is `line N` or `table T`, followed by `Not promised gone: the places listed above were not changed or not checked.`; the command then exits 1. When a chosen row is refused, these lines are printed before `memory delete failed: some copy rows were not removed; the entry was not deleted`, and `Not promised gone` is not printed. A line counts when it has a letter or a digit. The line is checked in its own form and in its JSON-escaped form, where an escape such as `\n` ends the word before it. The title is checked as a line too. A short line (under 30 characters) counts only as a whole word, so `ts` is not found in `tests`; in a script without spaces (Han, Hiragana, Katakana, Hangul, Thai) it counts wherever it occurs. At most 20 such lines are printed for each copy; the rest are counted in `and N more still there in this copy, not listed`. A copy that cannot be read again is printed the same way, with the place `cannot be checked` and the error message in place of the text.
- Keys the command does not accept stop the run before anything is removed: a key that is not in the list (its text changed, the row is gone, or it belongs to the Claude Code record, which is never removed), and `--copy` when the entry is not in memory (`--copy needs the entry in memory`).
- A copy with no row this command can name is listed as `not removable here` and `--copy` cannot remove it. This holds for a gzip file (`.gz`), a table `WITHOUT ROWID`, a table with a column named `rowid`, a virtual table (such as an FTS index) and the tables it keeps its index in, and a whole text that no single line of the file holds (its lines are each shorter than 30 characters). A possible copy (a summary or a reworded text) has rows the same way as a copy of the whole text.
- Places the command does not change: the copies in other stores, except the rows given with `--copy` (files and databases are only read); the Claude Code record (`transcripts`, `claude-memory-history`), and the replan hints (`replan-hints`), the ultragoal decision rows (`ultragoal-decisions`) and the wishes (`wishes`), each listed as `kept` with its own sentence when a copy of the entry is in it, and never removed by this command, since no row of these stores has a key to choose (`omc hint retire` removes a manual replan hint on its own, outside this command); `claude-notes` and the copies outside OMC, listed as `Copies outside OMC, not touched:`; the backup copies, unless `--also-backups` is given; with a project entry, the library and the other registered projects; and a different entry with the same id, in the project or in the library, which stays and is named in the output.
- Its recall state (`memory-recall.json`, the previews OMC showed in sessions, and the pending recall handles in `state/recall/`) loses the items that name the entry. A project entry changes the state of its project only. A global entry changes the state of the library (`global-memory/state/`) and of every registered project.
- Exit codes: 0 when the entry is deleted, or, with `--also-backups`, when the entry is not in memory and the text is removed from the backup copies; in both cases every chosen `--copy` row is removed and no place was left unchecked or unchanged; 1 when there is no such entry and no backup copy is removed (leftovers, if any, are still removed), when the confirmation is answered no, when backup copies appeared after the list was shown and `--yes` stops the run, when a `--copy` key is not accepted (see above), when a chosen row is refused (`memory delete failed: some copy rows were not removed; the entry was not deleted`, then the refused rows), when the run fails part way (`memory delete failed:`, then `Still there:` and the items left), or when a place was left unchecked or unchanged (with `OMC_MEMORY=1`, a copy in another store that still has a row, or has none this command can remove, or still holds a line of the entry's text, a possible copy, or a store not checked counts as one; a copy in the Claude Code record or in the replan hints, ultragoal decisions or wishes always counts as one); 2 when there is no terminal and no `--yes`.

### `omc memory projects`

```bash
omc memory projects list [--json]
omc memory projects allow [name] [--project <dir>] [--notes] [--yes]
omc memory projects allow --all
omc memory projects deny [name] [--project <dir>] [--notes]
omc memory projects remove [name] [--project <dir>]
```

- A project is named by its name or identifier, or by one of its directories with `--project`.
- `allow` shows whose memory becomes visible on this computer, and asks first; `--yes` allows without asking, and is needed without a terminal.
- `allow --all` (needs `OMC_MEMORY=1`) lists every registered project and every notes folder with what each one is, then asks once. A project without a live checkout, and a notes folder that is not on disk or is a link, is listed as not allowed and left out.
- With `OMC_MEMORY=1` the notes folders of Claude Code are listed too: the `memory` folder of each project under `projects/` in the Claude Code configuration directory. Each is named by its folder name, for example `-root`, and `allow` and `deny` take that name. A name that starts with `-` goes after `--`: `allow -- -root`, `deny -- -root`. A name that is both a project and a notes folder is refused; name the project with `--project <dir>`.
- `deny` withdraws the consent: the project's memory stops appearing from the next search. `deny -- -root` withdraws the consent of the notes folder `-root`.
- `--notes` on `allow` and `deny` names a notes folder instead of a project, and needs `OMC_MEMORY=1`; it takes no `--project`. `allow --notes -- -root` and `deny --notes -- -root` act on the folder `-root`. A name that is both a project and a notes folder is refused; `--project <dir>` names the project and `--notes` the folder.
- `remove` takes the project out of the registry, with its approvals. Its entries in the wiki are not touched.

### `omc memory semantic setup`

```bash
omc memory semantic setup
```

- With `OMC_EMBED_URL` it checks that service on the bundled public sentences and stores the similarity threshold of its model.
- It shows the address and the text it will send, and sends them only after you type `yes` in a terminal. A refused address, a refused consent or a failed check stores nothing.
- Without `OMC_EMBED_URL`, under `OMC_MEMORY=1`, it asks only the local Ollama at `127.0.0.1:11434` for its embedding models and prints the two settings that use one, `OMC_EMBED_URL` and `OMC_EMBED_MODEL`, with the vector dimension of each model. It reads the model list and each model's vector dimension; it sends no text, installs nothing and downloads nothing. A redirect is refused, and rerank models are left out.
- The command prints them as `NAME=value`. Setting them with `export` (bash) or `$env:` (PowerShell) lasts in that terminal only. To keep them, put them in the `env` block of Claude Code's `settings.json`; hooks and tools read them from a new session.

### `omc memory inbox` and `omc memory recall-log`

Candidates that the capture hook takes from your messages (see Memory capture in `docs/HOOKS.md`) wait in the inbox until you decide:

```bash
omc memory inbox list [--json]
omc memory inbox accept <id> [--as note|directive|wiki]
omc memory inbox reject <id>
omc memory recall-log [--tail [count]]
```

- `accept` defaults to `--as wiki` under `OMC_MEMORY=1` and to `--as note` without it. Under `OMC_MEMORY=1` an accept is also your consent: the note, directive or wiki page it stores is approved, so it shows in automatic prompts. A new wiki page is approved as it is written. An accept into an existing wiki page is approved only when the text the page had before the accept was approved already, because the approval covers the whole page, and the text you have not seen is not. Otherwise the line says `Approved: no` and names `omc memory approve <file>`, which shows the whole page and approves it after your answer. The candidate still leaves the inbox. It exits 1 and keeps the candidate when nothing was written: project memory already holds 20 manual notes (`--as note`; learned notes are dropped first, manual ones never), the list already has 20 active directives of high priority and the text is not one of them, or the write failed. When a list of 20 active directives has some of normal priority, `--as directive` with a text that is not in the list removes the oldest of those and does not say so. With `OMC_MEMORY_GUARD=1` the write guard judges the write.
- `reject` removes the candidate without writing it anywhere.
- `recall-log` prints the last shadow rows of the recall hook (`OMC_MEMORY_RECALL=shadow`): the last 20 by default, or `--tail <count>`.

### `omc memory rebuild | view | clear | skills list | skills promote` (autonomous memory, opt-in)

With the switch on for the project (`omc-setup` asks; `auto-memory.mjs consent on|off` saves the answer for the project of the directory; `OMC_AUTO_MEMORY=1` turns it on for every project, `=0` or `false` off for all), a rebuild reads the earlier sessions of this project that have been idle for 12 hours to 30 days. It asks a fresh `claude` (model `haiku`, one turn) for an extract of each session, then asks once for the summary of the newest extracts its sessions permit (at most 40, see below). On the `claude` backend, one rebuild makes at most 8 extract calls and 1 summary call, so the session-start rebuild, at most one run a local day, makes at most 9 model calls per project (a git repository, its worktrees and its subdirectories are one project). On the endpoint backend with a `batchSize` above 1, each batch first sends one shared extract request, and a session without an answer in it is asked alone, so a rebuild can make one more extract request per batch than the 8 above. SessionStart starts a rebuild in the background (a main session's startup or resume only, at most one run per local day and project) and injects the summary as the `[AUTO MEMORY]` block. The default background backend is the `claude` child process, and `security.disableExternalLLM` does not change that call. `OMC_BACKGROUND_BACKEND=endpoint` sends the calls to the endpoint profiles instead: under the switch a remote primary profile is refused, and a remote fallback profile is left out; a `localhost`, `127.0.0.1` or `[::1]` primary is used.

- `rebuild [--limit N]` runs one rebuild of this project now. `--limit` is from 1 to 8 (default 8). While the switch is off it exits with code 2 before it starts anything.
- `gaps` lists the sessions of the window that have no file in `raw/` and no `skipped` record, with the same gate (the preview, see the switch below; `omc-setup` shows it before the question). It is not the exact list of the next rebuild: that reads at most `--limit` sessions, does not read a `failed` session again until its transcript changes, and reads a changed transcript again even when it has an extract, which `gaps` leaves out.
- Security switch and the endpoint backend. The switch is read for each directory a session ran in: its working directory, any other directory of a `cd` during the session or of its subagents, and the git top level and the session anchor of each (`security.disableExternalLLM` in `.claude/omc.jsonc`, in the user config, or `OMC_SECURITY=strict`). When the endpoint pool (the primary and its fallbacks) holds an address that is not this machine, a session is skipped in both phases, and the run goes on, when one of its directories has the switch, when one of them no longer exists, or when its working directory is unknown (its transcript names none and its registry entry keeps none). The run is refused as before when the switch covers the project's own memory root or the global switch is set and the pool has a remote primary. A local endpoint keeps every session, also under the switch; the claude backend is not filtered, as before. A summary written before a session got the switch is rewritten without it at the next rebuild. When no extract is left to send, nothing is sent: `memory_summary.md`, `MEMORY.md` and the extracts in `raw/` stay on disk, and the session start still shows the summary; `clear` deletes them. To undo the skip, remove the switch from the directory (or the global switch): the next rebuild reads the session again, and the summary is rewritten with it. A directory that no longer exists keeps its session out until it is back. A summary answer without text leaves `MEMORY.md` as it was, so the next rebuild asks for the summary again.
- `view` prints the summary; `clear` deletes the store of this project only.
- `skills list` lists the skill drafts; `skills promote <name> [--force]` moves one draft into `.omc/skills` and writes it with triggers, so the learner loads it. A rebuild never writes drafts into the project.
- The store is `<omc state root>/auto-memory/<name>-<hash>/`, one directory per project directory (the hash is of its real path). Each store keeps the extracts (`raw/`), the registry of the sessions read (`jobs.json`), the summary (`memory_summary.md`) and the index (`MEMORY.md`).
- Under `OMC_MEMORY=1` the store is kept in the `.omc` of the memory location, so the worktrees of a repository share it. `view` and `clear` also name an earlier store under the home state root when it still exists; that store is never read or removed.
- The summary and the drafts are heuristic. Check them against the repository before relying on them.
- A `claude` call that cannot start stops the rebuild and records nothing, so the next rebuild reads those sessions again. A `claude` call that times out, exits with an error or answers with an error also stops the rebuild, but it counts one attempt for each session: the session is `retry` until its third attempt, then `failed`, and a `failed` session is not asked again until its transcript changes. A `claude` call that answers with empty text marks its session `failed` at once. On the endpoint backend a session whose own request gets an error answer stays `pending` until its third attempt, then becomes `failed`; an error about the endpoint itself (key, address, credit) stops the pass and counts no attempt. Without a login the claude child has no credentials (it runs with the Claude login only, not with `ANTHROPIC_API_KEY`), so a rebuild writes nothing for that user.

### `omc memory export|lint|import|sync`

A portable memory bundle of the project memory set: custom notes, user directives, wiki pages, project skills (`.omc/skills` and `.agents/skills`, at any depth: the bundle id is the location without `.md`, the leading dot dropped and `/` made `--`: `.omc/skills/review/SKILL.md` is `omc--skills--review--SKILL`, so two folders never share an id (a name whose characters were replaced for the file name, such as non-ASCII ones, gets a 12-digit digest of its location appended); a symbolic link is not followed and its content is not read: it is printed with a note, and the skills an earlier bundle sent from it are kept (see below); this covers a skill folder that is a link, a `.md` file that is a link, and a link whose target is not a regular file, a broken or looping one included), the notepad, and the observations and summaries of the events database.

```bash
omc memory export --out ./bundle              # or --json-file memory.json
omc memory export --to reverie --file <db> --out <copy> [--since <date>]   # copy of the reverie database with the library changes
omc memory lint ./bundle [--strict] [--json]  # exit 0 clean, 1 warnings, 2 critical (or any issue with --strict)
omc memory import ./bundle [--dry-run] [--prune] [--accept-returned]
omc memory sync --dir ~/Syncthing/omc-memory [--push|--pull]
omc memory sync --git <remote> [--yes] [--allow-project-remote] [--allow-non-private]
omc memory sync-status [--json]
```

- `export --to reverie --file <db> --out <copy>` writes a copy of the reverie database (`--file`, read only) with the changes of the memory library and the registered projects, to a new file. `--out` must not exist, must not be the database or its log, and no `-wal`, `-journal` or `-shm` file may stand beside it. The database is not changed. The copy is written under a temporary name beside `--out` and linked to it, so an interrupted run leaves nothing at `--out`. Pages imported from reverie keep their ids; other pages get an id that is a digest of their file name and creation time, so renaming a page by hand gives its row a new id, and the old row is then imported as a new page. For a page imported from reverie only what changed in OMC since the import is written: its text, or its state (`superseded`, `withdrawn`, `active`). A page whose text or state changed in OMC is left as it is, and named in the skipped list with the reason, when the reverie database changed its row since the import or no longer holds it; a page whose row the export wrote before is named in the skipped list, with the reason, when that row changed in the reverie database or is gone. A page the user wrote gets a row only when no row of its id exists. The copy keeps, in its table `omc_export`, the digest the export wrote for each row and the values the page had at that write (`written`); a later export writes only the columns that differ from `written`; the reverie reader reports for each such row whether it still holds the digest the export recorded, and the import reads that report: a row that still holds it did not change in reverie, so its source is not compared. A row the export wrote is changed again only while the reverie database still holds that digest, so a change or a deletion made in reverie after the export is kept, and a row deleted in reverie is not written back; an export after the deletion names it in the skipped list. An imported page that the user restores after its row was withdrawn gets the row again without the links the row had before the withdrawal, and the skipped list says so. A page deleted in OMC has its row removed when the row is as the import wrote it or as the export last wrote it; otherwise the row is kept and named in the skipped list. A row whose private block (`OMC_PRIVATE_TAGS=1`) the page does not have is kept, and the page is named in the skipped list. Wiki claims are not rows of the reverie database: a project with claims is named in the skipped list with their count. A registered project whose folder is gone is named in the skipped list, and no row is removed while a folder is missing. An episode with a repeated `## Heading` is not exported. The vectors of new rows, and of rows whose text changed, are cleared (`embedding` is NULL); recompute them with `reverie reindex` on the copy. `--since <date>` keeps only pages whose created, updated or lifecycle time is on or after the date, and a page with no readable time is kept; a date alone is UTC, a time needs an offset (RFC 3339), and a time in the future is refused. An unreadable page or project refuses the export. `--file` and `--since` need `--to reverie`. It does not combine with `--jsonl`, `--json-file` or `--history`. A second library that holds an older text of the same entry writes that text back on its export.
- Each element is one Markdown file with its content SHA-256, its source trace and its update time; the bundle has an index per folder, a corpus digest and a `complete` flag.
- A skill under a symbolic link is not read from the disk: an export over an earlier bundle, or a sync push, carries it from that bundle while the link's target still holds its file. A skill whose file is gone from the target (a missing file, or a folder on the way that is missing) leaves the bundle; a file whose status cannot be read for another reason keeps its copy. With a broken or looping link all of them stay. For a link to a skill file, the links are followed to the first target that is not a link, and the link is broken only when the folder of that target is gone or when the chain loops. A sync push reads the device folder as an earlier bundle only while a skill folder holds a link; an export reads its folder for the bundle id either way. An entry of the earlier bundle that cannot be read (a broken link, a file without read permission) is skipped with a warning that names its path, and the export or push goes on; when the new bundle does not hold its path (a concept file, an index or the log), the entry is removed from the bundle and the warning says so. A skill in it that cannot be parsed is skipped and removed from the bundle, with a warning that names its path. A bundle file whose frontmatter line ends with CRLF (a file checked out with CRLF line endings) is read as its LF text, so its digest matches the export; a file whose frontmatter ends with LF keeps its bytes, so a CRLF body from its source comes back unchanged. Under git `autocrlf` a body that had CRLF in its source is stored with LF and reads back as LF; an import then rewrites that skill or note.
- `export --history` keeps the earlier versions of the wiki pages (with `--out` or `--json-file`). `export --jsonl <file>` writes the current pages as JSON Lines, one entry per line, and does not take `--history`.
- Secrets are masked on export. An import lints first (critical issues refuse the bundle), then writes only the elements that differ. An element is compared with its live copy masked as a whole, never line by line. A live element whose masked form is the bundle's stays as it is. A live element that holds a secret or a private block (a private block may span lines) and that the bundle changes also stays as it is: the bundle's version is written to `state/memory-sync/conflicts/` and the import warns with the element's name, for a plain `import` as for `sync`. A live element with neither is replaced by the bundle's version. A wiki page that is already there keeps its lifecycle state (`lifecycle`, `superseded_by`, `supersedes`, `valid_from`, `valid_until`, `lifecycle_at`, `lifecycle_reason`) unless the bundle has a newer `lifecycle_at`, so a bundle made before a supersede or a withdraw does not bring the page back. Every lifecycle operation, undo too, gives each page whose state it changes a newer `lifecycle_at`, so a newer state also removes the fields it no longer has; a state field edited by hand without a new `lifecycle_at` does not reach a page that is already there. The page `revision` (`OMC_WIKI_HISTORY=1`) counts the writes of one device and is not compared, by the import or by `sync`. An imported skill or notepad file takes the bundle's `updated` as its modification time.
- `--prune` removes elements that an earlier import of the same bundle wrote and the bundle no longer has. It is refused when the bundle is not complete or its digest does not match its files. An element that cannot be read, and a file that is the same file as one the bundle still holds under another name, stays in place with a warning. A skill the bundle moves to another location keeps its old file, which a later prune does not remove. A skill whose location differs from a bundle location only in letter case stays in place with a warning, also with `--prune`.
- `sync` pulls the other devices' bundles and then pushes this device's bundle. The folder is synchronised by your own tool. The sync remembers, for each device folder, the version that folder held at its last pull. For each element it compares that remembered version, the local version now and the folder's version: a folder version equal to the local one or to the remembered one changes nothing; a local version equal to the remembered one takes the folder's version, unless the folder's version is older than the local one (the local version then stays and the folder's version goes to `conflicts/`); otherwise both sides changed, the strictly newer `updated` time wins (an equal time takes the folder's version), and the other version is kept in `state/memory-sync/conflicts/`; an equal time with a local version that equals the remembered one keeps the local text there too. A skill whose location goes through a symbolic link on this device (the skill folder, a folder above it, or the skill file) keeps the folder's text once in `conflicts/`, unless the local element already has that text. When a device's version replaces local text that the masking changed (a private block or a secret), the local text is kept there too. A skill is matched by its location, not its id. A local edit that was never pushed stays a local change through a pull-only sync. A skill whose folder is a symbolic link on the pulling device is skipped with a warning, and the rest of the bundle imports. A push leaves out a skill folder that is a symbolic link, with a warning, and keeps the skills it pushed from that folder before. Deletions are not propagated.

- `sync --git <remote>` syncs through a git remote: the device folders are kept in `refs/omc/memory` of the repository. `--dir` and `--git` are exclusive (exit 1 otherwise); `--push` and `--pull` work only with `--dir`. The remote is checked before it is read: a remote of this project needs `--allow-project-remote`, and a repository that is not a GitHub repository confirmed private needs `--allow-non-private`. A held device, skill or directive exits 3 and is listed with the command to approve it; `--yes` approves it. The first push prints that deletions do not travel and that git history keeps what was sent. The address is a URL, `user@host:path`, or `host:path` of an SSH alias (`nas:pamiec.git`); a one-letter host is a Windows drive, so `C:\repo` is a local path. The address is printed without its credentials.
- Under `OMC_MEMORY=1` the checkouts of one memory (its main worktree and its linked worktrees) share notes, directives, wiki pages and the notepad: a pull takes those only from a device folder that is not a checkout of that memory. Each checkout keeps its own skills and the versions it has seen of them in `state/memory-sync/base.json`, and `omc memory import --prune` removes only the skills that its own checkout's imports created.
- `sync --dir` exits 3 when a deleted entry comes back from a device folder: it is not imported and is listed. Run the same command with `--accept-returned` to take it.
- A wiki claim deleted on this device is not taken from a bundle again, with or without the claims consent: `omc memory import` leaves it out with a warning. Run the same command with `--accept-returned` to take it.
- `--history` shares the version history of the wiki pages, and `--global` shares the global library as a folder of its own. Both are kept for this project and work with `--dir` or `--git`; `--no-history` and `--no-global` stop them.
- Team keys (see `omc memory share`) travel with the project bundle, not with the `global/` folder. Push writes them as `team_keys` in the root `index.md` of the device folder, and only when the list is not empty. Pull adds the keys of each accepted device folder to the local key file after the import, in folder-name order, and never removes one. A rejected folder adds none, and a value that is not a 64-character lowercase hex key is ignored. If the local key file cannot be read, push sends no keys and pull takes none, with the warnings `push: <message>; the team keys are not pushed` and `team keys were not taken: <message>`. `omc memory export` and `omc memory import` do not carry or add keys.
- A sync folder that two people share is one shared memory. After a pull, each side holds the other's keys, so each can find, replace or remove the copies the other made.
- `sync-status` prints the state of the git sync from local data only (no network): the last exchange, the devices, the approved devices, conflicts, held items and whether changes are unsent. Project memory is not compared, so unsent means an uncommitted or unexchanged sync branch.

### `omc memory import --from`

```bash
omc memory import --from claude-auto [--source <dir>|--all] [--dry-run]
omc memory import --from watch                 # folders in OMC_MEMORY_WATCH_ROOTS
omc memory import --from mem0 --source-account <label> --user <id> [--max-records N] [--timeout-ms N]
omc memory import --from supermemory --source-account <label> --namespace <name> [--documents]
omc memory import --from codex --dir <folder> --preview | --sections 1,3 | --condense [--max-calls N] [--retry|--cancel]
omc memory import --from reverie --file <db> --global [--apply] [--verify] [--exclude-tag <tag>]... [--as-owner] [--approve]
```

- `claude-auto` reads the Claude Code auto memory of the project (or the `autoMemoryDirectory` setting). A source whose real path leaves the projects directory is refused; with `--all` such a directory is skipped and reported as refused.
- `watch` reads Markdown files from the folders named in `OMC_MEMORY_WATCH_ROOTS` (separated by commas). At session start the same import runs only with `OMC_MEMORY_WATCH_IMPORT=1`. Hidden names, links and files over 64 KiB are skipped; sources are never written.
- `mem0` and `supermemory` read the provider's HTTP API with `MEM0_API_KEY` or `SUPERMEMORY_API_KEY`. Nothing is sent before the namespace and the key are checked.
- With `security.disableExternalLLM` set, `--from mem0`, `--from supermemory` and `--from gbrain` are refused before the first request (for gbrain, before the first `gbrain` call). The refusal covers the dry run too.
- `gbrain` reads the pages of a gbrain brain through the `gbrain` command (`OMC_GBRAIN_BIN`). Preview by default; `--apply` takes in up to 50 pages (`--limit`, or `--all`), and `--apply` with `--dry-run` is refused. A page of another origin with the same title is never overwritten; five failed `gbrain get` calls in a row stop the import with exit 1. See [MEMORY-PUBLISH.md](MEMORY-PUBLISH.md).
- `omc memory publish obsidian` writes every page of the project into `<vault>/OMC/<source>/<project>-<8 hex>/` (in batches of 100). `omc memory publish drain` sends the queue to the sinks switched on, and only while `OMC_MEMORY_PUBLISH=1` and the project is not in `OMC_MEMORY_PUBLISH_EXCLUDE`. See [MEMORY-PUBLISH.md](MEMORY-PUBLISH.md).
- `codex` reads a Codex memory folder. `--condense` makes one claude call per pack of 8 sections, up to `--max-calls` (default 32) and a 512000-token budget; `--retry` resumes without calling the packs already done. `--dry-run` writes nothing and calls no model; `--cancel` stops a running job before its next pack.
- `reverie` reads a reverie memory database read only (schemas 1 to 5); it is copied, never opened in place. It writes into the global library only, and only with `--apply`; without it the command prints the plan and writes nothing. A page is recognised by its reverie id and creation time, not by its file name: a page changed by hand is never overwritten, and a name held by another page is left alone, with no number added (`name-taken`). A row that is the copy of a page the library or a registered project still holds is not imported again (registered projects are read only for a copy of an export): it is left alone while it still holds the digest the export recorded, and it is a conflict when it changed in the reverie database since the export, or when the export did not record it. A page whose row the export wrote is compared on its links too: a link that reverie changed makes its source count as changed, so the page is updated, or is a conflict when it was also changed by hand. Imported pages carry `origin: imported`, their source tags and `type:*` tags, and no recall approval. With `--as-owner` a new page carries `origin: owner` instead only when its text is the one the preview showed (its `sum` line); a new page that appeared after the preview, or whose text changed since, keeps `origin: imported`. With `--approve` every page this run creates or updates is approved when it is written exactly as the preview listed it (`sum <file> <sha256>`), so recall uses it; a page that differs is printed as `failed` and is not approved. A page whose replacing entry `--exclude-tag` leaves out is printed as `held` and is not approved. A page whose state is held, blocked, or kept by the user (withdrawn, replaced or brought back outside the import, `kept-by-user`) is not approved either, and its `sum` line in the preview ends with `(not approved)`. Both need `--apply`. Each asks one question in a terminal after the preview, and only when the preview has pages to write (for `--as-owner`, new pages; for `--approve`, pages that are not held, so a preview with only held pages asks nothing). A refused question writes nothing, and without a terminal the command stops with an error before it writes. A run that stops with an error still approves the pages it wrote before the error (none when the library cannot be read again after the error, and that error does not replace the first one); a run that is killed (for example with Ctrl+C) approves none of the pages it wrote, and those are approved with `omc memory review`. A later run that records a replacement rewrites the replacing page, which then needs a new approval with omc memory review. An entry that has left the database is withdrawn only when the import journal `global-memory/state/memory-import/reverie.json` names it. A page that was withdrawn, replaced or brought back outside the import keeps that state and is listed as `kept-by-user`, or as a blocked replacement. A page an earlier import withdrew or replaced comes back when its entry is active again. Updates, restores, replacements and withdrawals need `OMC_WIKI_HISTORY=1`; without it `--apply` is refused, and the preview says so. `--exclude-tag <tag>` (repeatable) leaves out the entries with that tag: a page already imported from such an entry is held as it is, not updated or withdrawn. `--verify` reports any difference left between the library and the database. Off-record sessions refuse `--apply`. An entry or replacement that could not be carried over is printed as `dropped` with its table, id and reason, and counts as a difference for `--verify`; a write that failed is printed as `failed`. Both, a refused entry, any `--verify` difference, a failed index or vector refresh (the import is kept) and a "no" answer to a question exit 1. Pages held by `--exclude-tag` are printed as `held` and do not change the exit code. A mention, link or replacement that names an entry left out by `--exclude-tag` is not dropped. A page whose replacing entry is left out is printed as `held`; it keeps its state, so an old page that the library does not yet replace stays active. An unreadable row is printed as `dropped` and exits 1 (it is a difference for `--verify`); a page it already has is also printed as `held`. `--global`, `--verify`, `--exclude-tag`, `--as-owner` and `--approve` are refused with any other `--from` and with a bundle path; `--as-owner` and `--approve` write only with `--apply`. When the database is given both as the target and with `--file`, both must name the same file. A page renamed by hand is still found by its reverie id and creation time, and the import writes it under its new file name. A registered project whose folder cannot be read at the import is not checked; its rows are listed as new entries.
- The report of a `reverie` import, preview or `--apply`, has a `links:` line: `source` is the links in the database, `linked` the links that hold after the run (with `created` and `removed`), and `not linked` the rest, split by reason: `missing end`, `self link`, `kind not a relation` (a kind that is not a relation name, such as `RELATED_TO`; the kind stays in `imported_from.edges`), `end not in sync`, `duplicate` and `write failed`. `linked` plus the reasons equals `source`. The line does not change the exit code.
- Imported items are wiki pages tagged `imported`, except the `reverie` pages: those carry `origin: imported` (`origin: owner` with `--as-owner`) and no `imported` tag (see above). A repeat import stores nothing new. For sources other than `reverie`, a page written by another source is never replaced: the title gets a number, as `title (2)`; `reverie` leaves such an entry out instead (`name-taken`). Codex pages imported before the Codex section keys changed must be deleted before importing again. With `OMC_PRIVATE_TAGS=1` private blocks are removed from every import before it is stored or sent to a model.

### `omc memory backup|restore`

```bash
omc memory backup run | list | status
omc memory restore <snapshot> [--library]
```

- A snapshot is a backup archive (the format of `omc backup`) of the memory set under `backups/memory/`. Under `OMC_MEMORY=1` the claims (`wiki-claims`), the session summaries (`session-summaries`), the whole skills folder and `.agents/skills` are in it; without the switch the claims and the summaries are left out, the skills folder keeps only its top-level markdown files, and `.agents/skills` is left out, except in the `pre-restore` snapshot of a restore that replaces them. Restoring a snapshot that already holds them needs no switch. The snapshot records the checkout it was taken in by identity, not by path, so a moved or cloned project keeps its checkout. `list` prints the checkout of each snapshot, marks a snapshot whose verification fails as `BAD`, and marks a snapshot of another project identifier as `other project`; without `OMC_MEMORY=1` it does not refuse an unnamed checkout. Under `OMC_MEMORY=1` a checkout that git cannot name (for example a linked worktree moved with `mv`) is refused as a memory location, and `list` refuses it too. It prints `?` as the checkout when the snapshot's header cannot be read, or when the snapshot has no checkout field and, without `OMC_MEMORY`, the current folder's checkout cannot be named. A `BAD` snapshot is only listed: no command deletes or repairs it because of the mark, and retention counts it like any other snapshot of the project when its header can be read.
- Keeps the newest `OMC_MEMORY_BACKUP_RETAIN` snapshots (default 7) of each kind, regular and `pre-restore` counted apart, for each checkout that still exists (main and linked worktrees), so a checkout that takes snapshots often never removes the only one another checkout has. A live snapshot whose digest differs from this repository's is counted apart, under its checkout and digest. Snapshots without a digest are counted by checkout name only, so clones that share the folder share their count. A checkout that is gone, such as a removed linked worktree, keeps only its newest snapshot of each kind, so up to two remain. After a repository is moved, its snapshots keep the digest of the old location: they are counted apart, so up to `OMC_MEMORY_BACKUP_RETAIN` of each kind stay for it, and they are never removed as a gone checkout; delete them by hand from `backups/memory/` once they are not needed. `status` and `backup run --if-due` count only the snapshots of this clone (by digest, and snapshots without a digest), so a fresh snapshot of another clone sharing the folder does not delay them, unless it has no digest. Only the snapshots of the current project are counted: a snapshot counts when its header names the same project identifier. The linked worktrees of one repository that share a memory folder (a repository whose git directory is not named `.git`, such as a bare `.bare` container) each have their own identifier, so the snapshots of a linked worktree that is gone (its `worktrees/<name>` checkout, with no path prefix in its identity, no longer exists in the repository the snapshot names) are removed too, keeping only the newest of each kind; a linked worktree that still exists keeps its snapshots whatever their identifier. A snapshot names its repository by the SHA-256 of its common git directory, written in its header. A live snapshot whose digest is not this checkout's digest is counted apart, under its checkout and digest, so a clone that shares the snapshot folder cannot use up the retention of this checkout or remove its only snapshot. A snapshot without that digest (one taken before it was recorded), or one whose repository is gone or cannot be read, is never removed as the snapshot of a gone linked worktree. Any other snapshot of another project, and one whose header cannot be read, is neither counted nor removed; the exception is a snapshot of a linked worktree that is gone, as described above. A linked worktree moved with `mv` that has its own `.omc` (without `OMC_MEMORY`) is the `.` checkout, so its snapshots keep the retention too. The main worktree (`.`) is never judged gone, even when its directory was removed, and neither is the main worktree of a nested repository (`<path>:.`): its snapshots keep the regular retention.
- A snapshot under an earlier project identifier (after a remote is added, changed or removed, a folder without a remote is moved, or the project folder is renamed) is neither counted nor removed (except a gone linked worktree, as above), and `list` marks it `other project`. `list` also marks `other project` the snapshots of other live linked worktrees of such a repository (see the bullet above): do not delete a snapshot whose checkout still exists; check the checkout column before deleting any snapshot by hand. To remove it by hand, delete its `<name>.ndjson` file from `backups/memory/` under the memory's `.omc` folder, the one `list` reads, once no `restore <snapshot> --other-project` needs it.
- With `OMC_MEMORY_BACKUP=1`, session start takes a snapshot in the background when the newest snapshot of this checkout is at least `OMC_MEMORY_BACKUP_INTERVAL_HOURS` old (default 24), or when there is none. In a checkout that cannot be named, session start takes none. A linked worktree has its own interval, so a fresh snapshot of the main worktree does not delay it. `status` (for this checkout) exits 1 when there is no snapshot, the newest is older than two intervals, or it fails its verification. `status`, `backup run` (with or without `--if-due`) and `restore` (not `restore --library`) refuse a checkout that cannot be named: git cannot read its repository (for example, a linked worktree moved with `mv`), and either `OMC_MEMORY=1` is on or its snapshot folder is shared with other checkouts. Without `OMC_MEMORY=1` the error says how to reach the snapshots: run `git worktree repair` in that checkout and retry, or meanwhile run `omc memory backup list --project <main worktree>`, which lists the snapshots of every checkout of the project. Under `OMC_MEMORY=1` the error is the memory location's refusal, which gives neither command; the same two still apply. `backup run --if-due` writes only when the newest is due, under a snapshot lock; session start runs it that way. A snapshot covers the whole project, also when the command or the session runs from a subdirectory.
- `restore` first writes a `pre-restore-<time>` snapshot of the current state, then replaces the memory set with the snapshot. A snapshot taken in another checkout (a linked worktree, or the main worktree) restores only the shared memory: project memory, notepad and wiki pages, except under `OMC_STATE_DIR` (below). Without `--whole-set` that holds for every snapshot of another checkout, and the command says what it left as it is. Without `OMC_MEMORY=1` the events database, the session summaries and the skills belong to that checkout and are left as they are. With `OMC_MEMORY=1` the events database is the project's, at the memory root, and every checkout writes to it: a snapshot of another checkout leaves it as it is, and the command names it when the snapshot holds one; the session summaries and the skills still belong to their checkout. A restore in the main worktree from a snapshot of the main worktree (one taken there, or one without a `checkout` field) also replaces that events database without `--whole-set`, so observations added after the snapshot are removed; the `pre-restore` snapshot, written first, keeps them. A restore in a linked worktree does not replace it without `--whole-set`. Under `OMC_STATE_DIR` the events database and the session summaries are shared by the checkouts of the project, so a restore from any snapshot replaces them; a snapshot that holds no events database removes the live one. The `pre-restore` snapshot is written first. A snapshot without a `checkout` field (taken before the field existed) belongs to the current checkout when `OMC_MEMORY=1` is off, so it restores whole; under `OMC_MEMORY=1` it belongs to the main worktree (`.`). `restore <snapshot> --whole-set` restores the whole set, events database and skills included, also from a snapshot of another checkout or of a removed worktree. After the project folder was moved, a snapshot of the main worktree restores the whole set too (with `--other-project` when its project identifier changed). A snapshot taken in another project (its project identifier differs) is refused, and the error names both identifiers; `restore <snapshot> --other-project` takes it over when the project's identity changed. With `OMC_STATE_DIR` the snapshots live under `$OMC_STATE_DIR/<project identifier>/backups/memory/`, and the identifier changes with the project, so after a move, `omc memory relocate` copies the snapshots into `backups/memory/` of the new state folder; then restore one of them with `--other-project`. The snapshot keeps the flat `.omc/skills/*.md` files only; nested skills and `.agents/skills` are in the bundle, not in snapshots.

The global library has snapshots of its own, in `backups/library` beside the library folder (`global-memory/backups/library` next to `global-memory/wiki`, under `$OMC_HOME` or `~/.omc`). Each one is a backup archive of the library's pages and their history. Whether `backup run` takes one is the answer of the memory store registry for the library (`isBackedUp`): under `OMC_MEMORY=1` only, so without the switch `backup run` writes no library snapshot. Restoring an existing library snapshot needs no switch.

- `omc memory backup run` writes a library snapshot after the memory snapshot when the registry takes the library, and prints `library backup <name>: N files, M records`. With `--if-due` it writes one only when there is no regular library snapshot or the newest one is at least `OMC_MEMORY_BACKUP_INTERVAL_HOURS` old, and otherwise prints `library backup skipped: the newest library snapshot is within the interval`.
- The library keeps the newest `OMC_MEMORY_BACKUP_RETAIN` snapshots of each kind (regular and `pre-restore`), counted for the library alone. `backup list` prints them as `library <name> ok` or `BAD`. `status` counts only the project's snapshots.
- `omc memory restore <snapshot> --library` restores the library from a library snapshot. It writes a `pre-restore-<time>` library snapshot first, then writes the pages and history that the snapshot holds and removes the other library pages and history files. It prints `restored N library files from <name>, removed M` and the pre-restore name. It writes nothing when the snapshot holds a path outside the library or, while the memory guard is on, a page that matches the blacklist. `--other-project` and `--whole-set` do not apply to it.

### `omc memory changes` (`OMC_MEMORY_HISTORY=1`)

```bash
omc memory changes [--limit <n>] [--json] [--project <dir>]
omc memory changes --show <id> [--json] [--project <dir>]
omc memory changes --undo <id> [--project <dir>]
omc memory changes --clear [--project <dir>]
```

- Claude Code rewrites its memory files as it works. With `OMC_MEMORY_HISTORY=1` OMC keeps a copy of those files and records each change it notices, with the lines it added and removed, in the global OMC state. The switch is off by default; with it off the list shows only what was recorded before.
- The list shows the newest changes first, at most five lines per file. `--show <id>` prints every line of one change.
- `--json` applies to the list and to `--show`; it prints the change rows as JSON.
- `--project <dir>` names the project whose memory the command reads; the current directory is the default for every form.
- `--undo <id>` takes one change back and keeps the later ones; it needs the switch on. When a later change touches the same lines, nothing is written and the command names the newest later change of that file that is neither an undo nor taken back yet, to undo first; when none is left, nothing is named. A later change and the undo that takes it back cancel each other in a file when they are next to each other among the changes of that file, nested pairs included, and the undo wrote that file; otherwise both count as later changes. For MEMORY.md, a removed block with no added lines that a later change cuts through is not refused: its lines go to the end of the file, in order, even when the same lines are already there. A memory file that is a link, or a name outside the memory folder, is never written or deleted.
- `--clear` deletes all recorded changes of this project at once, also with the switch off. Other projects keep theirs.
- Where the project settings or the switch of Claude Code keep the memory elsewhere (`autoMemoryDirectory`, `autoMemoryEnabled`), nothing is recorded for the project.
- Recorded text, also text you deleted on purpose, stays on this computer. Changes older than 90 days are never listed or undone; with `OMC_MEMORY_HISTORY=1` the next Claude Code event in this project removes them from disk, at most once a day. `--clear` removes all recorded changes of the project at once, the ones younger than 90 days too.

### `omc memory relocate`

```bash
omc memory relocate [--dry-run] [--project <dir>]
omc memory relocate --from <old path> [--dry-run] [--project <dir>]
omc memory relocate --dismiss [--project <dir>]
```

- Copies the memory of this project from the path it had before a rename or move: Claude Code's memory files (top-level `*.md`), the OMC project memory, the notepad, wiki pages with their team key file (`wiki/.team-keys.json`, see `omc memory share`), plans, backups, the events database, and the automatic memory store (with its consent). Earlier conversations are not copied; `claude --resume <id>` finds them from any folder.
- Without `--from`, OMC uses the old paths it noticed; it notices a move only with `OMC_PROJECT_MOVE=1`. `--from <old path>` names the old path by hand and works without the switch. It refuses an old path that still exists as a folder of its own (a copy, not a move).
- Nothing is overwritten and nothing is removed from the old place. A file that is in both places keeps the current text; `MEMORY.md` gets the lines of the old file that the new one lacks, added at its end. A file that differs is kept and its old path is printed. A `MEMORY.md` that is a symbolic link is never replaced: it is kept and its old path is printed. Symbolic links in the old place are not copied; each one is named. The events database is copied only when the new state has none; when the new state has one, that database is kept and the old one is named. A copy goes through a temporary file and is published only where nothing exists yet, so an existing file is never overwritten.
- Several old paths are used newest first, so the newest copy of a file wins.
- `--dry-run` prints the same decisions and writes nothing: no files, no move record, no history and no consent. `--dismiss` stops the offer for that move in both directions. It works on a move that OMC has already noticed, with or without `OMC_PROJECT_MOVE=1`; when there is no such move it writes nothing and exits 1, and with the switch unset it says so. With `--from`, an old path with no memory under it exits 1 and settles nothing; only the named old path is settled, and any other noticed path stays in the offer.
- With `OMC_MEMORY_HISTORY=1` the copies and merges of Claude Code's memory files are recorded as one change per old path, so `omc memory changes --undo <id>` takes them back; the old history is merged into the new one.
- Run state, logs and indexes under the old OMC state path are not copied; the command names that path.
- Open sessions read the copied memory after `/clear` or a restart.

### `omc session stuck`

```bash
omc session stuck 4242
omc session stuck "no output for 10 minutes"
```

- Read-only: reads `/proc` and `claude agents --json`, and never sends a signal to a process
- A target made only of digits is a PID; any other text is a symptom description, printed and never passed to a command
- Each process is sampled three times, 1.5 s apart, and classified as `uninterruptible`, `stopped`, `zombie`, `cpu-loop`, `network-wait-suspect` (with an open socket), or `high-rss`; child processes are listed with their age; the proposals are text only
- Command lines and debug-log lines are masked for secrets before printing, and control characters (except tab) print as spaces. The debug log is read from `$CLAUDE_CONFIG_DIR/debug/<session-id>.txt` (`~/.claude/debug/<session-id>.txt` when the variable is unset); the last 200 of its lines are kept after masking the last 256 KB as one text
- Exit codes: 0 done, 1 the PID does not exist or the session list cannot be read, 2 unsupported platform (Linux only)

### `omc session archive | archived | restore | open | prune`

```bash
omc session archive --older-than 23d
omc session archive <id> --move
omc session archived --json
omc session restore <id>
omc session open <id>
omc session prune --keep-days 90 --max-entries 500 --dry-run
omc session search needle --include-archived
```

- Claude Code deletes transcripts after `cleanupPeriodDays` (default 30) without a message. `archive` keeps a gzip copy with metadata under the OMC state directory (`session-archive/<project>/`); the original stays unless `--move` is given
- These commands are not limited to the current project. `archive --older-than` and `archive --all-closed` take the sessions of every project under the active Claude configuration directory, and `archived` and `prune` work on the whole archive, which all projects share. The archive is in the global OMC state directory: `$OMC_HOME/state` when `OMC_HOME` is set, else `~/.omc/state` on macOS and Windows and `~/.local/state/omc` (or `$XDG_STATE_HOME/omc`) on Linux. `OMC_STATE_DIR` does not move it
- `archive` takes session ids, `--older-than <duration>` (`m`, `h`, `d`, `w`), or `--all-closed` (transcripts idle for at least one hour)
- `archived` lists the archive newest first; `--query` filters by id, project, or first prompt
- `restore` checks the SHA-256 of the archive before it writes anything, puts the original bytes back, and refuses to overwrite without `--force`; a mismatch exits with code 2
- `open` unpacks a verified copy outside the Claude projects directory and prints the `claude --resume <path>` command
- `prune` removes archives older than `--keep-days` and those beyond the newest `--max-entries`; it deletes only with `--yes` and previews with `--dry-run`. Each line of its plan ends with the project of the archive, as Claude Code names its folder under `projects/` (`/home/me/app` is `-home-me-app`)
- `search --include-archived` also searches the archive
- Opt-in SessionStart hook: `OMC_SESSION_ARCHIVE=1` archives transcripts older than `cleanupPeriodDays` minus 7 days; it never changes or removes the originals

### `omc session discover`

```bash
omc session discover --since 7d
omc session discover --session <id> --json
omc session discover --no-rtk
```

- Counts the Bash calls of the sessions in the current project (`--project all` for every project) and groups them by command family: the first word, or the first two words for `git`, `npm`, `pnpm`, `cargo`, `go` and `docker`
- Prints counts and result bytes only; no command text or arguments are printed
- Asks `rtk rewrite` (the `rtk` binary on PATH) about the 500 heaviest distinct commands and reports how many calls it would rewrite; `rewritable` is `null` when rtk is not on PATH or with `--no-rtk`
- `adoption` is the share of calls whose command already starts with `rtk`
- Subagent transcripts are reported apart as `podagenci` and do not change the main totals

### `omc memory utility`

```bash
omc memory utility [--json]
```

Lists the memory utility conclusions (`OMC_MEMORY_UTILITY=1`): per item or set, the label, utility, confidence, evidence tier, support, and whether it is `attenuated` or needs `review`. It prints ids and numbers only, never memory text.

### `omc memory palace`

```bash
omc memory palace [--out <file>] [--people]
```

Writes the memory as one local HTML page (`OMC_MEMORY_PALACE=1`): wiki pages and claims, project memory, the notepad, the inbox candidates (with `OMC_MEMORY_CAPTURE=1`), open conflicts, utility conclusions and the last 500 git commits with their last 50 patches. The default file is `.omc/memory/palace/palace-<date>.html`, mode `0600`, in a `0700` directory. The page has no external references and a Content-Security-Policy that allows only its own inline script and style. `--people` adds git author names and files changed together; e-mail addresses are never read. The command prints the path and counts only, never memory text.

### `omc memory consolidate`

```bash
omc memory consolidate [--project <dir>]
omc memory consolidate --apply <run> [--project <dir>]
omc memory consolidate --undo <run> [--project <dir>]
```

Moves the manual project notes into wiki pages, one page per note. It needs `OMC_MEMORY=1`, and wiki history must not be switched off: `OMC_WIKI_HISTORY` unset or `1` (with `OMC_MEMORY=1`, history is on while it is unset). `--project` names the project; by default it is the current directory, and a linked worktree uses the memory of its main worktree.

- With no option the command previews. It lists each manual note that has text, is not marked conflicted, and has not moved yet, as `<note id>  approved|not approved  <title>`, then prints the run id. The title is the first non-empty line of the note, at most 80 characters. The preview moves nothing and writes no wiki page, but it does write one run file, `state/consolidate/<run>.json` under the folder that holds `project-memory.json`. The run file holds the note ids and text hashes, never the text. With no candidate the command prints `No manual project notes to move.` and writes no run file.
- `--apply <run>` writes the pages of the run, one note at a time. For each note it creates the page with the note's text and records the note as the page's source (`moved-note:<note id>`), reads the page back and checks it, gives the page the note's approval only when the note is approved for exactly this text, and then marks the note as moved. A note that changed after the preview is not moved. Nothing is approved by the move itself; a page that does not take an approval waits for one before recall uses it.
- `--undo <run>` unmarks the notes of the run that name one of its pages, so they return to the memory index, and withdraws each active page of the run. A note is kept instead when the note or its page changed after the move: its mark stays and its page is not withdrawn, and the command prints `kept <note id>: <reason>` for it. The reason is `the page <id> is <state>` (the page is no longer active, for example `superseded`), `the page <id> holds other text than the note`, or `the note is no longer in project memory`. A page that is already withdrawn, also by hand, does not keep its note: the note is unmarked and the page stays withdrawn. A note whose page is gone from the wiki, for example because its file was deleted, is unmarked without a `kept` line. A withdrawn page keeps its text in the wiki history, and nothing is deleted. Undo does not remove approvals. Undo unmarks first and withdraws second, so an interrupted undo can leave a note and its page both active, but never a note that is in neither. An undo that stopped part way finishes when it runs again. After an undo, `--apply` restates the withdrawn page instead of writing a second one. To move those notes again, run a new preview and apply its run; that apply restates the same page, and uses it when it is still active.
- The note itself is never removed from `project-memory.json`. A moved note keeps its text and gets a `moved` mark with its page and the hash of its text. While the text is the marked one, the note is left out of the memory index. Under `OMC_MEMORY=1` the note stays out of the index, recall and session start while its text is the marked one, whatever state its page is in: a page that is replaced, merged, withdrawn or deleted does not bring the note back. An active page finds the text through the wiki scope. Only undoing the move (`--undo` of its run, which clears the mark) or an edit to the note's text brings the note back. If the memory module does not answer at session start, the project memory summary still holds the note. Without `OMC_MEMORY=1` the note is left out of the memory index only, while its text is the marked one; recall and session start still show it. An edit to the note changes the hash, so the note is indexed again and its page is not touched.
- Each line of `--apply` output is one note:
  - `moved <note id> to <page>, approval kept` or `..., waits for approval`: the page was written (or an existing page was used, or a withdrawn one restated), and the note is now marked.
  - `already moved <note id>`: the note was marked by an earlier run; nothing is written.
  - `changed <note id>: the note changed after the preview, so it was not moved`: the note is left as it is, and it stays in the index. Run the preview again to get a new run.
  - `conflict <note id>: <reason>`: nothing is overwritten and the note stays unmarked, so it stays in the index. The reason names the cause, for example a page that holds other text, more than one page for the note, or an existing entry with the same title (`an entry already exists: <file>`). Resolve the conflict by hand and apply again.
  - The last line counts them: `moved N, already N, changed N, conflict N`.
- `--undo` prints `unmarked N notes; withdrew M pages: <pages>`, or `none` when no page was withdrawn.
- Exit codes: `0` for a preview, an apply or an undo, even when some notes are changed or in conflict, since each one is listed. `1` when `OMC_MEMORY=1` is not set, when wiki history is off, when both `--apply` and `--undo` are given, when the session is off-record, when the memory location is refused (`Memory location refused: ...`), when the run id is not one or has no run file (`run the preview first`), when the run file is damaged, or on any other error. Errors go to stderr.

### External memory service (`OMC_MEMORY_EXTERNAL_CONFIG`, opt-in)

Set `OMC_MEMORY_EXTERNAL_CONFIG` to the absolute path of an administrator configuration file (JSON, at most 64 KiB). Empty or unset means off. The file is read once per process. An invalid part (unknown key, bad value, invalid dialect) turns the whole feature off, so nothing is searched or deleted.

The file must lie outside the project, for every provider type: outside the project of the working directory, of `CLAUDE_PROJECT_DIR`, and of the directory being searched. A path inside any of them is refused when it is reached directly, through a symlink, or through `/proc/self/cwd`, because project settings can set this variable. The credential is never in the file: `provider.tokenEnv` names the environment variable that holds the token, and the name must match `^OMC_[A-Z0-9_]+$`. Names such as `GITHUB_TOKEN` or `ANTHROPIC_API_KEY` are refused, so project settings cannot send another tool's token. The token goes only in the auth header, only to `provider.baseUrl`. An empty or missing token sends nothing.

```json
{
  "provider": {
    "type": "mem0",
    "baseUrl": "https://memory.example.com",
    "tokenEnv": "OMC_MEMORY_SERVICE_TOKEN",
    "dialectPath": "/etc/omc/memory-dialect.json"
  },
  "scope": { "userId": "my-repo" },
  "autoRecall": { "repositoryRoot": "/home/me/work/my-repo", "timeoutMs": 1500 },
  "delete": { "enabled": false, "timeoutMs": 10000 }
}
```

- `provider.type`: `mem0` or `http`. Informational only; the wire format comes from the dialect. The third type, `claude-mem`, has a fixed wire format and no dialect file (see [HOOKS.md](./HOOKS.md)). It is refused with `disableExternalLLM`.
- `provider.baseUrl`: the origin only (scheme, host, port), `https`, or `http` for a literal `127.0.0.1` or `[::1]`. No path, query, fragment or credentials.
- `provider.dialectPath`: absolute path to the dialect file below.
- `scope.userId`: the scope. Records of another scope are dropped from results and never deleted.
- `autoRecall` (optional): `repositoryRoot` (absolute, resolved to its real path, not the filesystem root) and `timeoutMs` (1 to 5000, default 1500). With `OMC_MEMORY_RECALL=on` and the gate `escalate` or `always`, the prompt hook runs one search per eligible prompt for prompts inside this repository (with `escalate`, only for questions about the past). Under the `local` gate, which `OMC_MEMORY=1` sets when the gate is unset, the hook runs no such search; with `autoRecall`, `OMC_MEMORY=1` with no gate set gives `escalate` instead (see `OMC_MEMORY=1` above). Its presence also means `external_memory_search` is not registered: the prompt hook is the one search of a turn.
- `delete` (optional): `enabled` (boolean) and `timeoutMs` (1 to 10000, default 10000). Enables `external_memory_get` and `external_memory_forget`.

The dialect file is a closed grammar; any other value is refused:

```json
{
  "dialectVersion": 1,
  "id": "mem0-rest",
  "auth": "authorization-token",
  "search": {
    "path": "/memories/search",
    "queryField": "query",
    "userIdLocation": "json.filters",
    "userIdField": "user_id",
    "limitField": "limit",
    "collection": "results"
  },
  "record": {
    "pathPrefix": "/memories/",
    "pathSuffix": "",
    "idField": "id",
    "contentField": "memory",
    "userIdField": "user_id",
    "notFound": "http-404"
  }
}
```

- `auth`: `authorization-token` (`Authorization: Token <token>`), `authorization-bearer` (`Bearer`), or `x-api-key`.
- `search.path` and `record.pathPrefix` are static paths (no query, no `..`, no repeated slash); `pathPrefix` ends with `/`. The search is one POST to `search.path`.
- `search.userIdLocation`: `json` (scope as a top-level field) or `json.filters` (scope inside a `filters` object).
- `search.collection`: `results` (the array under `results`) or `root` (the body is the array).
- `record.idField`: `id` or `memory_id`. `record.contentField`: `memory`, `content` or `text`. `record.userIdField`: `user_id` or `userId`. `record.pathSuffix`: `""` or `"/"`. `record.notFound`: `http-404`.

Redirects are not followed, each request has a timeout, and an answer above 1 MiB counts as failed.

Tools:

- `external_memory_search` (`query`): only without `autoRecall`. Read-only; returns at most five items as untrusted data in an envelope, never as instructions.
- `external_memory_get` (`memoryId`): only with `delete.enabled`. Reads one record in full.
- `external_memory_forget` (`memoryId`, `expectedContent`): only with `delete.enabled`. Reads the record, sends one DELETE only when the id, the scope and the content equal `expectedContent` exactly, then reads once more. Returns `deleted`, `not_deleted` or `unknown`. Deletion is irreversible at the service. The tool carries `anthropic/requiresUserInteraction`, so the host asks the user before each call, and `createOmcSession` does not pre-approve it.

Under `security.disableExternalLLM` (user config, the project file of a policy directory of the session or of `CLAUDE_PROJECT_DIR`, or `OMC_SECURITY=strict`) no `external_memory_*` tool is registered unless the service is at a literal `127.0.0.1` or `[::1]`; `localhost` counts as remote. A call made after the switch was written returns an error and sends no request.

### `omc checkpoint`

Workspace snapshot/rollback for autonomous runs, built on git "shadow commits": the full working tree (tracked, modified, and untracked non-ignored files) is captured into `refs/omc/checkpoints/` without touching HEAD, the index, or the worktree.

```bash
omc checkpoint create --label "before ralph run"
omc checkpoint list
omc checkpoint diff <id>
omc checkpoint rollback <id> --path src/app.ts
omc checkpoint rollback --turn 3 --force
omc checkpoint prune
```

- `create` never touches HEAD or the working tree; restore points appear only under `refs/omc/checkpoints/`
- `diff` lists the paths that differ between a checkpoint and the working tree; `O` marks an untracked file that a work point left out for its size (it is in the worktree, not in the point)
- `rollback` restores the worktree and index and removes only the files the pre-rollback point holds and the checkpoint lacks, and never runs `git clean`; ignored files, nested repositories and untracked secrets stay, and so does a file a work point left out for its size, which the rollback lists as left in place; if git tracks such a file (staged or committed), the rollback drops it from the index only, so it shows as untracked afterwards, and its bytes stay. It refuses before anything changes, and names the paths, when a file or directory in the way (or a file to restore over) holds something the pre-rollback point does not hold, or when a name is not valid UTF-8. A link is removed as a link, never through its target
- `rollback --path <p>` restores only the given paths and keeps the rest of the working tree; it refuses, before anything is written, a restore that would overwrite or remove something the worktree snapshot does not hold (ignored, nested-repository, `.git` or `.omc` content, or an untracked file the checkpoint left out for its size), and it removes only files the snapshot holds and the checkpoint lacks; for a submodule only the recorded commit in the index is restored; its checkout is not touched
- `rollback --turn <n>` uses the first automatic checkpoint of turn `n`; when several sessions have a turn `n` it refuses and asks for `--session <id>`
- `rollback` refuses to discard uncommitted changes unless `--force` is passed (whole-tree rollback); every rollback first writes a `pre-rollback <id>` checkpoint
- Requires a git repository for `create`; no external storage is involved

#### Automatic checkpoints (`OMC_AUTO_CHECKPOINT`, on in a git repository by default)

The UserPromptSubmit and PreToolUse hooks take one checkpoint per turn, agent and repository (label `auto t<turn> <session>/<agent>: <prompt>`) before the first call of a write tool: `Write`, `Edit`, `MultiEdit`, `NotebookEdit`, `Bash`, `PowerShell`, or the OMC tools `ast_grep_replace`, `lsp_rename`, `python_repl` and `research_exec` (under either MCP server name). Subagent calls are covered too. A Bash call that only reads (`cat`, `grep`, `ls`, `jq`, `cd` and the like, with no output redirection) takes no checkpoint; its turn takes its point at the first write. A reading command given by its full program path (`/bin/cat`) or as a quoted full path (`"/bin/cat"`) is not taken as a read, so it takes a point. A command that contains `$`, a backquote, `<` or `(` anywhere, also inside quotes (`grep "f(" a.js`), is not taken as a read either. A checkpoint writes no new ref when the tree is unchanged since the previous checkpoint, whichever agent asks. A snapshot takes at most 8 seconds; a failed snapshot never blocks the tool. A snapshot that runs past 8 seconds leaves the turn without a checkpoint, and the user sees one notice per session saying so. A call of a tool of the OMC tool server (`ast_grep_replace`, `lsp_rename`, `python_repl` or `research_exec`) takes its turn point in the directory that tool runs in and, when the session's current directory is another repository (after a `cd`, say), in that repository too, so both work trees are saved.

- The one point per turn holds the state at the first write of the turn. In a long turn, a later `git reset --hard` or `rm -rf` still loses the work done since. In an unattended run, the PreToolUse hook therefore also records the work tree before each call of `Bash`, `Monitor`, `PowerShell`, `python_repl`, `research_exec`, `debug`, `acp_run`, `sandbox_run` or `sandbox_batch` (label `work <session>/<agent> in <directory>: before <tool>`, where `<directory>` is the name of the repository's directory). It does not try to tell which commands destroy work, so a script, a variable or `make` is covered too. A custom tool has a name of its own, so no point is taken before it. These points need no turn, so they are also taken in team workers and in a worktree the prompt did not start in. A call whose command only reads writes no point, nor does a tree that a recent one of these points (at most an hour old) already holds. To get lost files back, find the point with `omc checkpoint list` and run `omc checkpoint rollback <id> --path <file>`.
  - `OMC_PRESERVE_DIRTY=1` or `require` takes these points in every session, and `OMC_PRESERVE_DIRTY=0` in none. When it is unset, they are taken in a team worker and in a session with an active autopilot, ralph, team or ultragoal run, however long ago the run last wrote its state. A state whose phase is final, or that names no phase and has a `completed_at`, does not count, even while it is still `active`; the run budget does count it. A run whose state names no session counts for every session of the project, until 2 hours after its last update. So does `omc graph run`, for as long as its process lives. A team started with `omc team` counts for the session that leads it, until the team is shut down. A worker gets `OMC_PRESERVE_DIRTY=0` and `OMC_AUTO_CHECKPOINT=0` from the environment of the command that starts it, so set them there too when you add workers from another shell. A recovered worker gets the environment of the team's runtime owner while that owner still runs, not of the shell that asked for the recovery, and a recovered container worker keeps the variables of its first launch. A run of the project (`CLAUDE_PROJECT_DIR`) still counts after a `cd` to another repository. A run that was started in another repository does not count once the shell is back in the project.
  - The newest 200 of these points are kept, for `OMC_AUTO_CHECKPOINT_DAYS` days. The limit counts all sessions and worktrees of the repository together.
  - A point holds the work tree of the directory the program starts in, as it is when the call starts. For `Bash`, `Monitor` and `PowerShell` that is the current directory of the shell. The other tools run in the OMC tool server, so for them it is the project directory (`CLAUDE_PROJECT_DIR`; if that is unset or gone, the current directory), and when the current directory, which a `cd` moves, lies in another work tree (a repository or a linked worktree) than the project, that work tree is saved too. `debug`, `acp_run` and `python_repl` can name another one (`cwd` or `projectDir`); a name that does not exist counts as none. A debugger or Python session that is already running keeps the directory it started in, and the hook does not know it: a later call saves the directory that call names, or the project directory. It leaves out ignored files, nested repositories and untracked files that look like secrets, as every automatic checkpoint does, and content that is staged but no longer in the file. Stash entries, branch tips and other work trees are not in it either. For a destructive command they can read, the git guardrails still copy what they can of these.
  - An edit made while a program is already running is saved only by the next program call. A background program that destroys it before then loses it.
  - A failed snapshot (one that runs past 8 seconds, or a file git cannot read) shows a notice, and the next try comes after 5 minutes. When the first directory of a call has used more than half of that call's shared time limit, a failed snapshot of the second directory sets no pause: its notice is short, and the next call tries again at once. `require` does not refuse a command for a missing point.
  - Each covered call takes longer for each work tree it saves: about 0.15 s more in a repository of 200 files and 0.3 s in one of 12,000 (macOS, load average 7).
  - An untracked file over `OMC_PRESERVE_MAX_BYTES` (default 100 MB) stays out of a work point. The point lists these files in its commit message (`omc omitted: [...]`, JSON), and a rollback to it never removes or overwrites them: `rollback --path` on one is refused, and a full rollback lists it as left in place. The notice names a file the first time the point leaves it out in a session, and again only if it is left out anew. A work point of an older version has no list: the untracked files over the limit in the worktree at rollback time are kept instead. Turn points and manual `omc checkpoint create` keep such files.
- `OMC_AUTO_CHECKPOINT=0` turns automatic checkpoints off everywhere, the `work` points included. Unset, they are on in a git repository and off outside one; `OMC_AUTO_CHECKPOINT=1` also takes them outside git.
- Untracked files that look like secrets stay out of automatic checkpoints and of the pre-rollback point: the pointer expansion's list (`scripts/lib/jev-pointer-secret-path.mjs`: `.env` files, key stores such as `*.pem`, key files) plus `*.key`, `credentials`, `credentials.json`, `secrets.yaml`, `secrets.yml`, `secrets.json`, `secrets.env`, `secrets.toml`, `.htpasswd`, `*.tfstate` and `*.tfvars`. Source and documentation files named like these (`credentials.ts`, `secrets.py`, `credentials-rotation.md`) stay in. `omc checkpoint diff` leaves these out too. Manual `omc checkpoint create` keeps them.
- A repository whose clean or process filter (`filter.<name>.clean` or `.process`) is set in its local or worktree config, or in a file pulled in by `include.path`, gets no automatic checkpoint, and the user is told once per session, whichever call of the session reaches it (a write or a work point before a program). A global filter, for example git lfs installed with `git lfs install`, is the user's own program: it still runs in snapshots and automatic checkpoints are taken. A repository whose root is the home directory, the filesystem root, or a directory that holds the home directory gets no automatic checkpoint (compared by real path); manual `omc checkpoint` create, list and rollback, and sandbox forks, work there as in any other repository.
- `git push --mirror` also pushes `refs/omc` (checkpoints can hold untracked files); `git push --all` does not.
- Between turns the snapshot keeps the repository's git index in `.git/omc-checkpoint-index`, so git re-reads only the files whose stat data changed. A work point that leaves large files out keeps its own index, `.git/omc-checkpoint-index-work`, so those files stay in the index of the turn points.
- `OMC_CHECKPOINT_WARMUP=1` turns on a background index (off by default; the panel entry is "Finish restore points in background"). When a turn's snapshot runs past 8 seconds, OMC starts a separate detached process that keeps indexing the project files for up to 5 minutes, so that a later turn's snapshot hashes only what changed. The turn that started it still has no checkpoint, and its notice says that OMC now indexes the files in the background. The process makes no commit and no ref. It counts its attempts in `.git/omc-checkpoint-index.warmup.json` (`.git/omc-checkpoint-index-work.warmup.json` for work points): at most two in 24 hours without a successful point, and a snapshot that succeeds clears the count. A lock directory older than 6 minutes counts as left by a killed process. Without the variable no process starts.
- Each git call of `omc checkpoint create` may take up to 5 minutes, where it took 60 seconds before, so that a manual point can finish where a turn's snapshot could not. The limit is the same as the time budget of the background index.
- `OMC_AUTO_CHECKPOINT_KEEP` (default `50`): newest automatic checkpoints kept; older ones are pruned after each snapshot. The `work` points have their own limit of 200. Other labels are never pruned automatically.
- `OMC_AUTO_CHECKPOINT_DAYS` (default `7`): automatic checkpoints older than this many days are pruned.
- Outside a git repository (only with `OMC_AUTO_CHECKPOINT=1`), automatic checkpoints go to a shadow git directory under the OMC state root (`<OMC_HOME>/state/checkpoints/<project>.git`); the directory itself gets no `.git`. A `git gc` of that directory, started by the automatic prune, that fails at its time limit or by a signal removes its `gc.pid` lock (once the process that wrote it has ended) and the `tmp_pack_*` files it left; if the hook process itself is killed during that gc, nothing removes them. A user's repository is never touched by this.
- `omc checkpoint list`, `diff` and `rollback` in a terminal read the shadow directory only when `OMC_AUTO_CHECKPOINT=1` is set in that shell too (the hooks get it from the `env` block of the settings file, a plain terminal does not). Without it, these commands in a directory outside git fail with `not inside a git repository`.
- The `.omc/` state directory is never part of an automatic checkpoint and never removed by a rollback; a sandbox snapshot keeps it.

#### Turn commits and `omc undo` (`OMC_AUTO_COMMIT=1`, default off)

With `OMC_AUTO_COMMIT=1`, the first write of a turn saves the user's own dirty files that HEAD tracks in a commit `chore(omc): save uncommitted changes`; a rename is read as a deletion and an addition. The save commit takes a deletion only while the status holds no addition. A rename the user has staged (`git mv`, or `git add` of the new name) therefore stays in the index and on disk. After a plain `mv` the new name is untracked, the status holds no addition, and the save commit takes the deletion of the old name; the new name stays untracked. A file HEAD does not know (untracked, or added with `git add` or `git add -N`) is not saved and stays as the user has it. The exception is `git add -N` after a refused commit: when a git hook refuses the save or turn commit, the index goes back to its state before that commit, which drops the intent-to-add entry; the file is untracked again and `git add -N` has to run again. The write tools that trigger this are those listed for automatic checkpoints above. At Stop (`scripts/auto-commit.mjs`) the files the turn changed are committed as `chore(omc): <prompt>` with `OMC-Session:` and `OMC-Turn:` trailers. A file HEAD did not know at the start of the turn is not among them, even when the agent changed it or staged it with `git add` or `git add -N`; nor is a file HEAD does not know whose name looks like a credential, even when the agent staged it. These names count, in upper or lower case: `.env`, `.env.*`, `.envrc`, `id_rsa`, `id_dsa`, `id_ecdsa` and `id_ed25519` (also with an extension), `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `*.kdbx`, `*.ppk`, `credentials`, `credentials.json`, `.credentials.json`, `secrets.yaml`, `secrets.yml`, `secrets.json`, `secrets.env`, `secrets.toml`, `.htpasswd`, `.npmrc`, `.netrc`, `.pypirc`, `.pgpass`, `.git-credentials`, `*.tfstate`, `*.tfstate.backup`, `*.tfstate.*.backup`, `*.tfvars` and `*.tfvars.json`. The Stop hook names the files it left out for that reason; commit them yourself if they belong in the repository. Other staged files stay staged. Git hooks run on these commits. A refused commit leaves the files dirty and shows one notice per session.

- `OMC_AUTO_COMMIT_DIRTY=off`: the user's dirty files are not saved apart; they stay out of the turn commit unless the turn changes them.
- `omc undo [--yes]` removes the HEAD turn commit after a `pre-undo` checkpoint. It refuses a commit without the `OMC-Session:` trailer, a commit already in a remote branch, a working tree with any uncommitted change to a tracked file, and a reset that would overwrite an untracked file. Without `--yes` it only shows the commit.

### `omc rollback-packet`

Writes and checks `rollback_packet_v0` compensation plans: which commits, todos or external resources a delivery step affected, and the steps that would undo, fix forward or clean them up. A packet is a plan, not permission to act: the command never reverts, rewrites or pushes.

```bash
omc rollback-packet create --goal-id G002-x --commit abcdef1 --trigger validation_regression --summary "tests red"
omc rollback-packet check rollback_G002-x_20261218221200000_1a2b3c
omc rollback-packet link --commit abcdef1 --goal-id G002-x
omc rollback-packet show --commit abcdef1
```

- `create` writes `<packet_id>.json` to `rollback-packets/` under the OMC state root (`.omc/` in the repository, or `$OMC_STATE_DIR/<project>/` when `OMC_STATE_DIR` is set) with a `git_revert` step and a `validation` step (`git diff --check`); `--commit` is resolved to the full sha
- `--kind history_rewrite` makes a gated step and needs `--checkpoint <id>` from `omc checkpoint list`; the packet then names that checkpoint as its recovery point
- `check` exits 1 with one line per finding: `no_link`, `history_rewrite_requires_gate`, `history_rewrite_requires_recovery_point`, `boundary_flag_not_false`, `absolute_path` and others; it reads text fields with the public boundary rules and prints no matched text
- `link` records a commit against a goal in `rollback-packets/linkage.jsonl` of the same state root (`--relation compensates|supersedes|validates`); a packet of that goal then passes `no_link`
- `show --commit <sha>` prints the goal that the commit compensates, supersedes or validates


### `omc finalize`

Completion gate with receipts. The commands work without any switch; the Stop-hook gate and the ultragoal final-checkpoint check run only with `OMC_FINALIZE=1` (default off). The project lists its checks in the `finalize` section of `.claude/omc.jsonc` (`commands` with `name`, `run`, optional `lane` and `timeoutSec`; `requirePr` and `requireReview`, both default false). Only the project file is read, at the repository top-level (also when the command runs in a subdirectory), and the commands run there; a `finalize` section in the user config is ignored. A command `name` is the receipt file name, so it must be a plain identifier (letters, digits, `.`, `_`, `-`) and unique; `run` must be a non-empty string. A malformed config is reported as `cannot be read` by `check`, `run` and the ultragoal checkpoint (the Stop hook blocks with that message, up to its block limit).

```bash
omc finalize init            # propose commands from package.json
omc finalize init --yes      # save the proposal (after you confirm it)
omc finalize run             # run every command and write its receipt
omc finalize check [--lanes unit,types-lint] [--json]
omc finalize record-review --verdict APPROVE --evidence "what was reviewed"   # a review set by hand
omc finalize require --session <id>
```

- A receipt is valid only for the commit it was produced on, and only while the working tree is clean outside the OMC state directory. A new commit makes every receipt stale. `omc finalize run` refuses a repository without a commit or with uncommitted changes, so commit the work (and the finalize section) first. Receipts and reviews are kept per repository, so repositories that share one state root do not overwrite each other.
- A command without a `lane` is always required. A laned command is required when its lane is selected: by `--lanes`, or, in the ultragoal checkpoint, by the lanes of the changed paths (every command counts when no path changed or the base counts no commit). The lanes are `unit`, `types-lint`, `qa`, `code-review` and `architect-review`; `--lanes` with an empty or unknown list is BLOCKED (exit 1, and with `--json` a verdict). The ultragoal checkpoint refuses lanes that no command covers: add a command without a `lane` or with one of those lanes.
- `check` exits 0 only for `COMPLETE`. `NOT_CONFIGURED` (no section) and `OWNER_CONFIRMATION_REQUIRED` exit non-zero.
- With `OMC_FINALIZE=1` the Stop hook blocks a completion claim while receipts for HEAD are missing, and only in a session armed with `omc finalize require --session <id>` (an ultragoal stop is always checked; without the marker this applies only to the plugin hook, the standalone template checks an ultragoal stop only in an armed session). It names the missing commands. It blocks at most 3 times per session and commit; a block that an ultragoal Stop already carries does not count. A stop_hook_active re-entry never blocks: it releases the stop with a message. A question sentence is not a claim when it opens with an auxiliary, or with a wh-word (what, which, how, why, when, where, who), unless a statement with a subject comes before a comma and a separate question with an auxiliary or "want" follows it; a wh-question whose second word is an auxiliary ("How should we ...") is always a question, or with want; a leading and, so, but, ok, okay, also or now is skipped first. A claim before the question still counts, and `Done, want me to push?` and `When all tests passed I marked it done, shall I push?` are claims. It blocks at most 3 times per session and commit, and an unreadable config blocks the same way with its parse error. The soft releases (an acknowledged BLOCKED exit, a human_blocked blocker, a background wait) do not block: they only inform, and the finalize text goes into their system message.
- The provider advisor's final GO records an approval for HEAD only with `OMC_FINALIZE=1`, a task diff (`OMC_TEAM_WORKTREE_PATH` or `OMC_PROVIDER_FILE_ROOT`), a clean working tree, and at least one commit between `OMC_PROVIDER_ADVISOR_DIFF_BASE` and HEAD. The default base is HEAD, which never gives an approval, so set `OMC_PROVIDER_ADVISOR_DIFF_BASE` to the base commit. With `OMC_FINALIZE=1` the advisor prints on stderr why the GO is not recorded.
- `omc finalize init` rewrites `.claude/omc.jsonc` as plain JSON, so comments in that file are not kept. Its section is written to the repository top-level config.
- A pull request receipt (`requirePr`) is kept only while `check` sees the PR open at HEAD; any other answer, including a failed `gh`, clears it. `timeoutSec` is limited to 2147483 seconds (the largest timer delay). A receipt also records the sha256 of the command's `run`, so changing `run` makes its receipt stale.

### `omc operate`

Drives a Claude session that runs in a tmux pane toward a goal. It sends nothing unless you run `start` or `resume`. The loop observes the pane, classifies it (`working`, `completed`, `stalled`, `awaiting_input`, `rate_limited`, `api_error`, `context_full`, `pane_dead`), repairs what is stuck within a budget, and lets the finalize gate decide completion.

```bash
omc operate observe --pane %7 [--json]                 # read-only: pane state, rate-limit analysis and linked session
omc operate start --goal "<text>" [--pane %7] [--max-iterations 10] [--no-finalize] [--restart] [--detach]
omc operate status [<id>] [--json]
omc operate resume <id>
omc operate stop <id>
```

- A pane is linked to a session through its SessionStart marker (`tmux_pane`, `tmux_socket` and `transcript_path` in `<omcRoot>/state/sessions/<id>/session-started.json`). `tmux_socket` is the tmux server the pane lives on: a pane id repeats across servers, so every call to the pane goes to that socket, and a marker without `tmux_socket` names no pane. Without `--pane`, `start` launches `claude` in a new pane and waits up to 30 s for a marker that was written after the launch. A pane without a marker, or whose marker names another session, is `blocked`, and nothing is sent. A marker from an earlier boot is never taken. Before each key the loop checks the marker, the pane pid, and that claude still runs in the pane; a pane that shows its shell is `blocked`.
- `start` needs the `finalize` section of `.claude/omc.jsonc`. Without it, run `omc finalize init` or pass `--no-finalize`; a run with `--no-finalize` ends as `completed_unverified`, never `COMPLETE`.
- Budget: `--max-iterations` (default 10 observations), 3 repairs per class and 8 in total. A send the pane did not take is not counted.
- Repairs are fixed texts. `context_full` types `/compact` alone, since a command inside a sentence is only text. `awaiting_input` stops the run for you to answer in the pane. A rate limit is answered by the `omc wait` daemon when it runs and the pane is on the default tmux server; otherwise the loop sends the resume sequence once per delivery: a sequence the pane did not take is sent again at the next observation, and one delivered is repeated only after 10 minutes while the limit screen stays. A limit counts with its live menu on screen (the limit message above option 1 at the bottom of the screen), or with the transcript's own usage limit row. The loop types the key 1 only into a live menu; without one it waits and types nothing. A delivered resume is kept for 10 minutes even after the screen goes, so a limit that returns within that time is not answered again. A window the transcript shows open (AskUserQuestion, ExitPlanMode) counts first, whatever its options read. The start prompt is not typed into a pane that shows a limit or waits for an answer, even before a quiet window has passed. A quiet pane whose transcript cannot be read is `blocked`: the loop cannot tell that its turn ended.
- Errors and questions count only in the last 6 non-empty lines of a quiet pane, and a turn that ended with assistant text is never classed `api_error` or `context_full`.
- A numbered menu with a selected option (`❯ 1.`, also inside a box frame) in the menu block at the bottom of the screen (its last 12 non-empty lines) is `awaiting_input` whatever its question says. A selected option with an empty input field below it is a reply or an echoed command, not a menu. Before each text or key is typed, the pane is read again, and a menu on that screen stops the run. The key 1 of a limit menu is the one exception: it goes only into a live limit menu that is still on the screen; a limit menu after a finished turn is `completed`.
- One loop drives a pane at a time: a lock file in the state directory names the loop, and a second run on the same pane is refused. A pane is looked up on the tmux server of the caller (`$TMUX`, the default server outside tmux), and a pane that two sessions name is refused with the reason.
- `--restart` replaces a pane that exited with `claude --resume <session>`. The pane is respawned only after tmux confirms the death (`#{pane_dead}` is 1, or the pane shows its shell with nothing in the foreground); a tmux error is not a death, and the observation goes on. A claude that exited normally is restarted too, when SessionEnd has removed its marker and no other session names the pane. A receipt (session id, transcript size and hash of its last 64 KiB, git state) is written and read back first; without it nothing is restarted, and nothing is restarted when the transcript cannot be read.
- State is kept in `<omcRoot>/state/operate/<id>.json`. `resume` continues any run that is not terminal (`complete`, `completed_unverified`, `budget_exhausted`, `pane_dead`), and refuses a run whose loop is still alive. `status` marks a running run whose loop is gone as stale.
- `stop` writes a request file `<id>.stop` and leaves the state alone; the loop reads it at its next observation and `resume` removes it.

Recording the pane frames of the four classes that a live session can show (`working`, `completed`, `awaiting_input`, `stalled`) into the operate corpus needs a logged-in Claude Code session. The `--state` names are kebab-case (`working`, `completed`, `awaiting-input`, `stalled`); the class in the manifest uses the underscore form (`awaiting_input`). Owner steps:

```bash
node scripts/record-pane-frames.mjs record --provider claude --cwd <project dir> --step 'wait:<regex>' ...
node scripts/record-pane-frames.mjs extract --from <frames.txt> --state awaiting-input --source recorded --corpus src/operate/__tests__/fixtures/pane-frames
```

`extract` writes the frame to `<provider>/<version>/<state>.txt` and adds a manifest entry with a `state` key and no class. Then edit that entry by hand: rename `state` to `class` (underscore form), add `alive`, `pane_unchanged_ms`, `transcript_unchanged_ms` and `last_entry`, and delete the synthetic entry of the same class, so each class has exactly one frame.

### `omc tool-policy`

Named policies that decide one tool call in the PreToolUse hook. A policy is enabled by a switch file: `.omc/tool-policies.json` (project), `.omc/tool-policies.local.json` (local, meant for git ignore) or `~/.omc/tool-policies.json` (user), each with a non-empty `enabledPolicies` list. The project and local files are looked up in the project root (the nearest directory above the working directory that holds `.git`), not in the working directory. The files add up. `policyParams`, `mode` and `hint` come from the user's own files only: `~/.omc/tool-policies.json`, plus the project and local files when the project root is the home directory. The project and local files of a repository can add policies and set `enforce`; they cannot switch enforcement off, set `observe`, change a policy's allow list or put text into a denial. `mode` is `enforce` (default) or `observe`; `OMC_TOOL_POLICIES=0` turns the whole catalog off. Default off: no file, no decision.

```bash
omc tool-policy list
omc tool-policy show block-rm-rf
omc tool-policy enable block-sudo [--scope local|user]
omc tool-policy disable block-sudo
omc tool-policy status
omc tool-policy review      # decisions per policy from the hit log
omc tool-policy trust .omc/tool-policies/my-rule.mjs   # run a custom policy file until it changes
omc tool-policy add ./pack [--all | --policy a,b | --category c] [--sha256 <hex>]
omc tool-policy show ./pack.tar.gz                    # manifest and checksum state, no policy file loaded
omc tool-policy remove pack
omc tool-policy test --tool Bash --command "sudo ls" --expect deny [--file my-rule.mjs]
omc tool-policy backtest block-sudo --days 7 [--session id]
```

- The thirteen policies and their categories are in `docs/HOOKS.md` (Tool Policy Catalog). Custom policy files, packs, `test` and `backtest` are described there too; `OMC_TOOL_POLICY_TIMEOUT_MS` and `OMC_TOOL_POLICY_NO_DOWNLOAD` are set in the environment.
- `observe` logs each hit as `would-deny` (or `would-ask`, `would-instruct`) to `tool-policy-log.jsonl` in the state directory and lets the call through.

### `omc integration-branch`

Rebuilds one local integration branch from an ordered list of source branches. Opt-in: the command is registered only when `OMC_INTEGRATION_BRANCH=1`.

```bash
export OMC_INTEGRATION_BRANCH=1
omc integration-branch configure --base-ref main --integration-branch integration --source-branch feat-a --source-branch feat-b
omc integration-branch status --refresh-remotes
omc integration-branch sync            # preview: candidate commit only
omc integration-branch sync --execute  # move the local integration branch
```

- The plan and the sync receipt are local state in `.omc/integration-branch.json`; the file must be git-ignored
- `sync` merges the exact source heads in order in a temporary worktree; the integration branch moves only after every merge succeeded
- `status` reports `drifted` with `drift_reasons` when the base, a source, or the integration head moved since the last sync
- `--refresh-remotes` fetches only the configured remote-tracking refs; the command never pushes or changes source branches
- Output is JSON; exit codes: `0` success, `1` a sync that did not finish (for example a merge conflict), `2` invalid state
- Requires Git 2.36 or later

### `omc fleet`

`--repo` takes `[HOST/]OWNER/REPO`. Without a host it resolves like gh: `GH_HOST`, else the only host in gh's `hosts.yml`, else `github.com`. Every registry key, lock key and gh call uses the canonical `HOST/owner/repo` (lowercase), so `o/r`, `github.com/O/R` and a GHES host never split one PR into two entries. `list` and `sweep` without `--repo` use the repository gh resolves in the working directory, with its host.

Registry of PRs under the PR fix loop. Rounds are recorded by `fix-ci`. A PR the fix loop stops on is escalated to a human. Off unless `OMC_FLEET=1` is set.

```bash
OMC_FLEET=1 omc fleet record --repo owner/repo --pr 123 --round 3 --verdict progress
OMC_FLEET=1 omc fleet list [--repo owner/repo] [--json]
OMC_FLEET=1 omc fleet sweep [--repo owner/repo]
OMC_FLEET=1 omc fleet rearm --repo owner/repo --pr 123
```

- `record` takes the PR over (`omc:takeover`). After `OMC_FLEET_MAX_ROUNDS` recorded rounds (default 8), or three failed rounds in a row, the PR gets `omc:needs-human` and one comment. `blocked` and `failed` both count as failed rounds; every recorded round counts toward `OMC_FLEET_MAX_ROUNDS`, so a poll that only waits is not recorded
- `sweep` releases takeovers of PRs stopped longer than `OMC_FLEET_AUTO_RELEASE_DAYS` (default 3), at most three per run; `omc:needs-human` stays
- `rearm` clears an escalation after a person has looked at the PR
- The registry is `pr-fleet.json` in the OMC state directory; a corrupt file is an error, not a reset

### `omc sandbox`

Snapshot the working tree and fork it into isolated branches. Off unless `OMC_SANDBOX=1` is set.

```bash
OMC_SANDBOX=1 omc sandbox snapshot
OMC_SANDBOX=1 omc sandbox fork <snapshot-id>
OMC_SANDBOX=1 omc sandbox list
OMC_SANDBOX=1 omc sandbox destroy <branch-id>
OMC_SANDBOX=1 omc sandbox release <snapshot-id>
OMC_SANDBOX=1 omc sandbox merge <branch-id|worktree-path>
```

- `snapshot` is an OMC checkpoint of the working tree (tracked files, and untracked files that git does not ignore). Untracked files that git ignores are left out of it. The rest of `.omc/` is kept like any other directory, except the sandbox's own files (its branches under `.omc/sandboxes/` and its registry under `.omc/state/sandbox/`) and the checkouts under `.claude/worktrees/`, which are left out of it. `fork` adds a detached worktree under `.omc/sandboxes/` with those files; it changes no tracked file of the parent
- `destroy` deletes the worktree of a branch with everything in it that was not merged, uncommitted files included, and does not ask. Run `merge` first for a change you want to keep; `merge` does not take untracked files that git ignores, so copy those yourself. A branch holds its snapshot; `destroy` releases only that hold, so a snapshot another branch still uses stays. `destroy` of a branch that is not there prints that nothing was destroyed and exits 0. A branch recorded outside `.omc/sandboxes/` is refused with `unsafe_branch_location`
- `release` drops the parent's hold on a snapshot. The snapshot and its `refs/omc/sandboxes/<registry key>/` ref are removed once no branch holds it. A snapshot the parent does not hold prints that nothing was released and exits 0. Until it is released, a snapshot stays under `refs/omc/sandboxes/<registry key>/`, which `omc checkpoint list` and rollback do not show
- `merge <source>` applies the change of a sandbox branch (`<source>` is its id) or of a linked worktree of this repository (a path; after `--` for a path that starts with `-`) to the main working tree. The main working tree is the top of the working tree the command runs in when that is the main worktree (a submodule included); from a linked worktree it is the first entry of `git worktree list`, taken only when git confirms that entry as a working tree (otherwise `merge_target_unknown`, nothing written). It is never taken as the source. The change is measured from the base: the snapshot a branch was forked from, or for any other worktree the merge base with the main HEAD. Committed and uncommitted changes count, with new, deleted, renamed, binary, mode-changed and spaced paths. The change is read as bytes from plumbing, with no textconv and no diff prefix setting, and applied with `git apply --3way` without whitespace fixing. `.omc/state/`, `.omc/sandboxes/`, `.claude/worktrees/`, and a symlinked `.omc` or `.claude`, are never merged: a tracked one keeps its state from the base, so the merge does not delete it. A submodule pointer change is refused with `merge_unsupported_change`. Every refusal happens before the main tree is written: a merge, rebase, cherry-pick or revert in progress, or unmerged paths in either tree (`merge_in_progress`); unsaved, untracked or ignored files in the main tree at a path the change touches (`merge_dirty_overlap`); a file the source tracks that its `.gitignore` covers and the base lacks, listed by name (`merge_ignored_change`); a file changed on both sides that git does not merge as text (binary, or merge attribute `unset` or `binary`, such as `-merge`), listed (`merge_conflict_binary`); a second merge while one runs (`merge_in_progress`; the lock is in the git directory and a lock left by a killed merge is released after about 30 seconds). Before the first write the command prints the files, the snapshot id and the undo commands, and keeps them in `omc-merge-undo.txt` in the git directory. Run the undo commands in order to return the main tree to its state before the merge: they restore the touched paths from the snapshot, remove the files and directories the merge created, and remove a `.git/index.lock` left by a killed git process. A failed write (`merge_apply_failed`) prints the same undo commands. A text conflict leaves markers in the main tree, unstaged, lists the paths, exits 1, and keeps the source worktree. Merged files are left unstaged, and the main index is otherwise untouched. A linked worktree inside the main tree is left out of snapshots.
- Filesystem only: no process state, no network fence. The state is in `.omc/state/sandbox/`, one registry file per repository: sub-repositories that share a workspace `.omc/` each see only their own snapshots and branches
- `fork` of an unknown snapshot id fails with `snapshot_not_found` and exit code 1

### `omc worktree report`

Read-only report of the extra git worktrees ("copies") of your repositories. Each copy gets a verdict, `removable` or `keep`, the first reason that applies, its size, the time it was last used, and the commands that would remove it. The report removes nothing, runs no `git fetch`, and changes no branch, worktree or file; you run the printed commands yourself. It does not check pull request state or which session owns a copy.

```bash
omc worktree report
omc worktree report --repo ~/src/app --repo ~/src/lib --json
omc worktree report --scan ~/src --idle-days 14
```

Options (default in brackets):

- `--repo <path>`: check only this repository. Repeatable. A path that is not a directory exits 2.
- `--scan <dir>`: also look for repositories up to 4 levels below `<dir>`. It skips `node_modules` and directories whose names start with `.`, and does not follow symbolic links. It has no effect when `--repo` is given.
- `--base <ref>` [the first that exists of `refs/remotes/origin/HEAD`, `origin/main`, `origin/master`, `main`, `master`]: the branch a copy must be merged into. The `origin/HEAD` candidate is shown by the branch it points to, such as `origin/main`. A ref that does not resolve gives `no_base` to every copy that reaches that rule. A value starting with `-` exits 2.
- `--idle-days <n>` [`7`]: a merged copy used within the last `n` days is kept (`recent`). `0` turns this rule off. A value that is not a whole number exits 2.
- `--json`: print the report as JSON instead of text: `schemaVersion` (`1`), `entries`, `skipped`, and `processCheck` (`done` or `unavailable`). Text output shows the detail of each copy, not its reason code.

**Where the repositories come from.** With `--repo`, only those are checked. Otherwise the report starts from the repository that contains the current directory; when the current directory is not inside a repository, from its direct subdirectories that contain `.git`, dot-named ones included. When the current directory is inside a workspace (a `.omc-workspace` marker above it, not at or above the home directory; none when `OMC_DISABLE_MULTIREPO=1`), it also scans that workspace up to 4 levels down. Unless `--repo` is given, it also adds the repositories under `~/Workspace/omc-worktrees/` (up to 3 levels down), and the `--scan` results. A dot-named directory is checked for `.git` but not searched. From each starting point it runs `git worktree list --porcelain`. The first entry is the main working copy, which is never judged. A repository reached from several starting points is reported once. A starting point that is bare or not a repository is listed under `Skipped` and does not stop the report.

**Verdicts.** The first matching rule decides:

| Reason | Verdict | Meaning |
| --- | --- | --- |
| `locked` | keep | git reports the copy as locked; the lock reason is shown |
| `missing` | removable | the directory is gone and its HEAD is reachable from a branch, tag or remote-tracking ref; see the note below |
| `only_copy_commits` | keep | the copy's commits are on no branch, tag or remote, so only the copy holds them |
| `current` | keep | the directory the report runs from is inside the copy; for a copy in a task folder or team worker folder, inside that folder |
| `in_use` | keep | a process you can inspect has its working directory in the copy; for a copy in a task folder or team worker folder, in that folder |
| `team_active` | keep | the copy is under `<omc>/team/<team>/worktrees/` (the OMC state root of the main repository, of its workspace or of the home directory) and its team's state still exists |
| `contains_worktree` | keep | another known copy, or a team worktree with a `.git` entry, lies inside it |
| `unreadable` | keep | a git read of the copy failed or took more than 15 s; or the `.omc-workspace` marker of its task folder, or the `worktrees.json` of its team worker folder, cannot be read |
| `operation_in_progress` | keep | a rebase, merge, cherry-pick, revert or bisect is in progress |
| `dirty` | keep | uncommitted or untracked changes, or a file marked skip-worktree or assume-unchanged (`git status` does not show it; the mark blocks even when the content is unchanged); ignored files do not count, and neither does a `node_modules` link to the main repository's `node_modules` |
| `submodules` | keep | a submodule is checked out in the copy; its git directory has a `modules` folder, or that path cannot be read; `git submodule status` fails, or prints a line that cannot be read, such as a name that is not valid UTF-8 (shown with U+FFFD); a submodule that is not checked out has a folder that is not empty, is a file or a link, or cannot be read; an empty folder does not count |
| `no_base` | keep | no base branch was found; pass `--base` |
| `not_merged` | keep | not merged into the base, but its commits are on a branch, tag or remote ref |
| `merge_unchecked` | keep | not merged by history, and git has no `patch-id --verbatim`, so a rebased or squashed merge cannot be checked |
| `recent` | keep | merged, but used within `--idle-days` |
| `local_files` | keep | ignored files or `.omc` content that the main repository does not have (see below) |
| `grouped` | keep | another copy in the same task folder or team worker folder must stay or could not be checked, or a task folder holds files that exist only there; see Task folders below |
| `merged` | removable | merged into the base |

A copy counts as merged when its HEAD is an ancestor of the base; or it has no merge commit since the base and each of its commits has an equal patch on the base; or its whole change equals one commit on the base that touches the same files. Patches are compared with whitespace, so a commit that differs from the base only in indentation is not merged. The base side is the last 300 base commits after the fork point. A check that fails or times out counts as not merged. The patch comparisons need `git patch-id --verbatim`, which git 2.39 or newer has. Without that flag (an older git), a copy that is not merged by its history is kept with the reason `merge_unchecked`, and a rebased or squashed merge is not judged merged.

**Task folders.** The copies that a task folder lists in its `.omc-workspace` marker, as `omc worktree create` writes it, are judged together. This includes copies in repositories that are not in `--repo` or the starting points: they are judged but not printed. A copy is `grouped` when another copy of its folder must stay or could not be checked, or when the folder holds a file that `omc worktree remove` would not delete; the detail names it (`task folder: .omc/plans/x.md exists only here`). When every copy of the folder can be removed, each copy gets the same command, `omc worktree remove <folder>`, and the text output prints it once. In JSON output these copies have a `groupFolder` field with the folder path.

**Team worker folders.** `omc team --repos` gives each worker one copy of each repository, all in `<omc>/team/<team>/worktrees/<worker>/`. The copies of that folder are judged together, and their `groupFolder` is the worker folder; a copy whose directory is gone still belongs to it. A copy is `grouped` when another copy of its worker folder must stay or could not be checked. Unlike a task folder, the worker folder's own files do not count, and it has no `omc worktree remove` command: when every copy can be removed, each copy keeps its own command, `git -C <repo> worktree remove <path>`, and the text output prints each one. A `worktrees.json` that exists but does not parse makes its copies `unreadable`.

**`local_files`.** Ignored files of the copy that are missing from the main repository or differ from it in bytes, and ignored `.omc/` content that cannot be rebuilt from the repository, such as plans, notes, specifications, and the state of a team or ralph plan. Build and cache names (`node_modules`, `dist`, `build`, `target`, `coverage`, `__pycache__` and similar) do not count in a directory unless a tracked file lies under it; a file with such a name, or with a `*.log`, `*.pyc` or `*.tsbuildinfo` suffix, never counts, and `node_modules` never counts. Symbolic links and tracked `.omc` files do not count. Of the directories in `.omc/`, only `node_modules` is skipped by name; the other names apply to files alone. Inside `.omc/`, the top-level `logs/` and `sessions/` folders are not read, `project-path.json` does not count, `project-memory.json` counts only with user directives or a manual note (an unreadable file counts), and `state/` counts only for its kept files (`state/prd.json`, a team `config.json`, a session `prd.json`, `decision-trail-*.tsv`, and the `state/board/tasks` and `state/memory-sync/conflicts` trees). The detail lists up to 5 paths and then `and more`. File contents are never shown.

**Size.** The sum of the file sizes under each existing copy, measured without following symbolic links. Removable copies are measured first. All copies share one 10-second budget; a copy that is not measured shows `size unknown`, and a missing copy shows `-`.

**Missing directories.** For a missing copy the printed command is `git -C <repo> worktree remove <path>`. It removes the entry of that one copy only. Do not use `git worktree prune` for it: prune drops the entries of every missing copy at once.

**Processes.** On Linux the report reads the working directory of each process you can inspect; on macOS it asks `lsof`, with a 5-second limit. On other systems, or when some process could not be listed (on Linux, a process of your own user whose working directory cannot be read; on macOS, lsof printed nothing), `processCheck` is `unavailable` and the report warns that running processes could not be checked. A copy used by a process that was listed is still kept. Close agents that work in a copy before you remove it.

```text
Repository /srv/app (compared with origin/main as of the last fetch)
  REMOVABLE  /srv/app-old  1.2 GB  merged into origin/main, last used 21 days ago
  KEEP       /srv/app-fix  0.9 GB  3 uncommitted or untracked files
  KEEP       /srv/app-x    1.1 GB  not merged; commits stay on branch feat/x if you remove this copy
1 copy can be removed (1.2 GB), 2 stay. Nothing was deleted.
To remove:
  git -C '/srv/app' worktree remove '/srv/app-old'
```

Text output has one block per repository that has copies, then skipped repositories, then the summary. Without copies it prints `No extra worktrees found.`. The base is the local ref as it was at your last fetch; the report does not fetch.

**Exit codes.** `0`: report printed, also when repositories were skipped or no copies exist. `2`: usage error: a bad option value, an unknown option, a `--repo` path that is not a directory, or a `--scan` directory that is not one when `--repo` is not given.

### `omc worktree create`

Creates a task folder: one git worktree ("copy") per repository of a multi-repo workspace, each on a new branch, all in one folder. The command runs from inside a workspace that has an `.omc-workspace` marker (see [Multi-repo workspaces](#multi-repo-workspaces-with-omc-workspace)).

```bash
omc worktree create login
omc worktree create login --repos backend,frontend --base origin/main
omc worktree create login --path /srv/work --json
```

The folder is `<path>/task/<workspace>-<name>`, where `<path>` is `~/Workspace/omc-worktrees` by default. Options (default in brackets):

- `<name>`: the task name. It is lowercased, its words are joined by `-`, and it is cut to 48 characters.
- `--repos <dirs>` [the `repos` list of `.omc-workspace`; when that list is empty, inside a task folder that folder's repositories]: comma-separated repository folder names under the workspace. A list with no name exits 2.
- `--base <ref>` [the upstream default branch when `origin` is a GitHub fork, else `origin/HEAD`]: the commit each copy starts from. `origin/<branch>` takes that branch from origin after a fetch. On a GitHub fork, a bare name is taken from the repository the fork was made from, with no fallback to origin or a local branch. Otherwise a bare name is tried on origin, then as a local branch. `origin/<branch>` always takes the branch from origin.
- `--branch <name>` [`feat/<name>`]: the branch created in each repository. When a repository already has that branch, nothing is created.
- `--path <dir>` [`~/Workspace/omc-worktrees`]: the folder that holds the `task` directory. A relative path is taken from the current directory.
- `--json`: print `success`, `folder`, `branch`, `copies` and `warnings` as JSON. A failure prints `success: false` and `error`.

The text output lists each copy with its branch, the `cd` command for the folder, and the command that removes it later. In the default root that command takes the folder name; outside it, the command takes the quoted full path.

On Windows the printed path is in double quotes. PowerShell and Git Bash still expand `$` and a backtick inside double quotes, and cmd expands `%NAME%`, so a path that holds one of these does not paste as it is; check the path before you run a printed line. In cmd, `cd` does not change the drive unless `/d` is added, so `cd "D:\..."` from another drive stays where it is: use `cd /d "D:\..."` there. The `To remove:` line of `omc worktree report` has the same limit.

A failed create leaves nothing behind: the copies made by the call are removed again, and so is the folder when the call made it. A folder that cannot be created, such as one under a `--path` that cannot be written, is a failed create too. Exit codes: `0` created, `1` failed (for example the folder exists, the folder cannot be created, there is no `.omc-workspace`, or a repository has no commit to start from), `2` usage error. With `--json` a failure prints `success: false` and `error`.

**Linked `node_modules`.** When a repository has a `package.json` and a `node_modules` folder that git ignores, each copy gets a link to that repository's `node_modules` (a symbolic link, or a junction on Windows). This is on by default for task folders. Set `team.ops.linkNodeModules` to `false` to turn it off; team worktrees keep the opposite default (see [TEAM-WORKTREE-MODE.md](TEAM-WORKTREE-MODE.md)). A copy that cannot be linked prints a warning with the reason, such as `workspaces` or `different_dependencies`; a missing `package.json` gives no warning, while a repository with a `package.json` and no `node_modules` gives the warning `no_node_modules`. Do not install dependencies in a linked copy: the packages are those of the main checkout, so `npm install` there changes them for that checkout too.

### `omc worktree remove`

Removes a task folder, every copy in it, and the branch of each copy that has no commits of its own.

```bash
omc worktree remove login
omc worktree remove /srv/work/task/shop-login --json
```

`<name-or-path>` is an absolute path to the task folder, a relative path with a separator in it (taken from the current directory), a folder name under `~/Workspace/omc-worktrees/task`, or a task name that only one folder has. A folder made with `--path` is found by its absolute path, which `create` prints.

There is no `--force`. The command checks every copy before it removes the first one. When any check fails, nothing is removed, and each reason is printed as a blocker prefixed with the copy's name:

```text
Nothing was removed.
  backend: 1 uncommitted or untracked file
```

A copy is blocked when any of these holds:

- It has uncommitted or untracked files, or `git status` fails.
- A file marked skip-worktree or assume-unchanged blocks, even when its content is unchanged. `git status` does not show it, so the command checks the marks separately; a skip-worktree file that is not on disk does not block. Clear a mark with `git update-index --no-assume-unchanged <path>` or `git update-index --no-skip-worktree <path>`.
- It holds a submodule that git cannot remove safely: its git directory has a `modules` folder; `git submodule status` shows a submodule that is checked out (a line that does not start with `-`), fails, or prints a line that cannot be read (a name that is not valid UTF-8 counts as unreadable); or a submodule that is not checked out has a path that is a file or a link, cannot be read, or is a folder that is not empty. Git refuses to remove a worktree with a checked-out submodule, and removing the copy would delete what such a folder holds. A submodule path that does not exist, or is an empty folder, does not block.
- It has an ignored file that the main repository lacks or holds with different content. Build and cache names (`dist`, `build`, `target`, `coverage`, `__pycache__` and similar) are removed with the copy, unless a tracked file lies under them; in that case the folder is checked like other ignored content. `node_modules` is always removed with the copy, and so are `*.log`, `*.pyc` and `*.tsbuildinfo` files. The `.omc/` rules of `local_files` apply to the copy too.
- Its HEAD commit is on no branch, tag or remote-tracking ref.
- A rebase, merge, cherry-pick, revert or bisect is in progress.
- git has the copy locked, another worktree lies inside it, or its `.git` points to another repository.
- A process you can inspect works in the folder. On Linux and macOS the processes are checked; where they cannot be listed, a warning says so.
- A team whose leader works in the folder.
- The task folder or its `.omc` directory holds entries the command does not own, listed as `task folder: <path> exists only here`.
- A copy whose directory is gone has a HEAD commit that exists only in that copy.

The command also stops, with exit 1, when run from inside the task folder.

Then each copy is removed in turn:

1. Its links to the main checkout's `node_modules` are removed. The packages of the main checkout are never touched. A link that cannot be removed stops the command, and the reason is listed as a blocker.
2. Its worktree is removed with `git worktree remove`, without `--force`.
3. Its branch (`feat/<name>` by default) is deleted only while it still points at the commit the copy started from. A branch with commits stays, and the command prints `Kept branch <branch> in <repo>: it has commits`.

Before a copy is removed, the command warns when a commit exists only in that copy's reflog, since removing the copy drops the reflog. The warning names the newest commit of each line of such commits (a commit is named only when no other such commit is built on it), and one `git -C <repo> branch <name> <sha>` command that keeps one of them. `<repo>` is the repository path quoted as one shell word (single quotes on Linux and macOS, double quotes on Windows), so only `<name>` and `<sha>` need filling in.

The marker drops each copy after it is gone, so an interrupted removal is finished by running the same command again. A failure while a copy is removed, or while the marker is written after it, is listed among the blockers, not thrown: the copies already removed stay removed, and the command exits 1. If git drops a copy's registration but its directory stays, the directory is left in place, since it may hold work written after the checks: the blocker names it, so delete it by hand, then run the command again. The output says `Some copies were removed; the task folder stays.` when a check before a later copy finds a blocker, when a later copy fails to be removed, when the marker cannot be written after a copy is removed, or when the folder still holds entries of its own after every copy is gone.

The message depends on how far the removal got. `Nothing was removed.` means the command stopped before its first removal step, so `removalStarted` is `false`. `Removal stopped partway; see the blockers.` means a removal step started (a `node_modules` link was removed, or the `git worktree remove` or the branch deletion was started) and the command then stopped before any copy finished, so `removalStarted` is `true` and `copiesRemoved` is `0`. The links and worktrees removed before the stop stay removed. `copiesRemoved` counts only the copies whose removal finished, so a copy that stopped at its branch step is not counted. `Some copies were removed; the task folder stays.` is printed when `copiesRemoved` is above `0`. The JSON `error` carries the same message; the JSON output has no `copiesRemoved` field.

Exit codes: `0` removed, `1` blocked, failed or stopped partway, `2` usage error. Once the command reaches a result, `--json` prints `success`, `folder`, `notes` and `warnings`, and when the folder stays also `error`, `blockers` and `removalStarted`; notes and warnings found before a blocker are kept in both the text and the JSON output. A refusal before any check, such as running from inside the folder, prints only `success: false` and `error`.

### `omc ci-evidence`

Signed evidence that one push run passed on GitHub. The commands run only when you type them; no hook calls them. OMC reads the run through `gh api`, so `gh` holds the credentials and OMC never reads or passes a token.

```bash
# Keep every file outside the repository: finalize run refuses untracked files in the working tree.
EVIDENCE=~/evidence
omc ci-evidence collect --policy $EVIDENCE/ci-policy.json --run <id> --attempt <n> --out $EVIDENCE/bundle.json
omc ci-evidence challenge --bundle $EVIDENCE/bundle.json --out $EVIDENCE/challenge.json
omc ci-evidence sign --bundle $EVIDENCE/bundle.json --challenge $EVIDENCE/challenge.json --key $EVIDENCE/key.pem --policy $EVIDENCE/ci-policy.json --out $EVIDENCE/signed.json
omc ci-evidence verify --bundle $EVIDENCE/bundle.json --signature $EVIDENCE/signed.json --public-key $EVIDENCE/pub.pem
```

- Policy (`ci-policy.json`): `repository`, `repositoryId`, `workflowId`, `workflowPath`, `branch`, `commit` (40 lowercase hex), `checks` (job name to the step names that must succeed), `pins` (path to SHA-256). Limits: 32 pinned files, 32 checked jobs, 32 steps per job, 100 jobs in the run, 256 KiB per document, a result at most 7 days old. `pins` must include the workflow file at `workflowPath`, since the step names come from it. A missing field, a missing workflow pin or an exceeded limit exits 2.
- `collect` accepts only a successful `push` run of the policy repository, workflow, branch and commit. Each required step must have succeeded exactly once. Each pinned path must be a regular file in the commit whose content has the pinned SHA-256. GitHub reports no completion time for the run attempt itself, so the bundle's `completed_at` is the latest `completed_at` of the attempt's jobs; `sign` reads the same value, and the 7-day limit is measured from it.
- A challenge carries a 32-byte random nonce and is valid for one hour. Its nonce is journaled in `<state>/ci-evidence/nonces.jsonl`. `sign` accepts a challenge once.
- `sign` collects the run again and refuses unless the bundle digest is reproduced. The key is an Ed25519 PEM. The key and the challenge must be single-link regular files with mode 0600. On Windows Node cannot report that mode, so the mode check is skipped there (as in `atomic-write.ts`); the single-link and regular-file checks still apply.
- `collect`, `challenge` and `sign` exit 2 on a refused input and write no file. `verify` exits 0 when the record matches and 1 otherwise.
- `omc finalize run --ci-evidence signed.json --ci-bundle bundle.json --ci-public-key pub.pem` verifies the record for HEAD. It needs `OMC_CI_EVIDENCE=1` (default off), and the flags exit 1 without it. The public key is the one the caller names: the check shows that the bundle was signed by that key, not who holds it, so name a key you control; OMC does not pin it. A finalize command whose name is a job of that CI run gets its receipt from the run and is not run again. The other commands run as usual.
- Boundaries: the evidence states what GitHub reports for the run. It does not show that the test set was complete or that the runner was not altered. Keep the signing key outside the agent's working directory. Evidence is not archived with immutable retention.


### `omc lookout`

Pre-flight danger scan for autonomous runs. Before an unattended effort starts (graph run, autopilot, launch, a multi-agent team), lookout scans the task briefing and the workspace state and reports machine-readable findings. Advisory by design: it never blocks, never mutates, and has no skip-file backdoor.

```bash
omc lookout scan --brief "Migrate billing to v2 and update the deploy config"
omc lookout scan --brief @task-brief.md --json
omc lookout scan --strict   # exit 1 when review is recommended (for scripts)
```

- Briefing rules flag the dangerous operation itself — force operations, destructive SQL, test deletion/skipping, direct pushes to protected branches (high severity); secret, CI, and deployment surfaces (medium severity)
- Workspace rules flag tracked secret-looking files and a dirty worktree; `repo` is `null` outside a git repository
- Every finding carries `id`, `severity`, `confidence`, `actionable`, `evidence`, and `advice` — the same vocabulary drydock's `--check` audit documents, so a structured contract can be shared by both surfaces
- `--json` emits the full report; exit codes: `0` for every successful non-strict scan and for strict scans without a review-recommended verdict, `1` for `--strict` with a review-recommended verdict, `2` for a usage/scan error
- High-risk verdicts pair with approval gates and checkpoints: `omc graph run --approval-mode remote --checkpoint`, `omc checkpoint create`

### `omc mcp search`

Search the Smithery MCP registry by server name. Read-only: it fetches results and never writes configuration.

```bash
omc mcp search github
omc mcp search github --limit 5 --json
```

- Up to three result pages are read; results are sorted by use count, highest first
- Each result shows the name, description, use count, connection type, input fields from the server schema (`required`/`optional`, `sensitive`), and warnings
- Each request times out after 15 seconds; a response larger than 2 MB is rejected
- `--json` prints the full result list; exit code `1` when the registry answers with an error, or when every server-details read fails and nothing matches
- `OMC_SMITHERY_API_KEY` (optional) is sent as `Authorization: Bearer <key>`

### `omc mcp add`

Add a Smithery server after showing its configuration and asking for confirmation.

```bash
omc mcp add @owner/server                                   # user scope, asks first
omc mcp add @owner/server --input apiKey=... --yes          # required input, no prompt
omc mcp add @owner/server --scope project --yes             # Claude Code project scope
```

- `--scope user` (default) adds the entry to the OMC MCP registry and syncs Claude and Codex config from it. An entry of the same name in the registry or in the Claude config is overwritten, and the question and a warning name those files. A manual `[mcp_servers.<name>]` table in Codex's `config.toml` is kept: Codex gets no entry from the add, and the command exits `1`. A Claude config that is not valid JSON stops a first add before anything is written; on a later add the registry is written, the Claude config is left unchanged, and the command exits `1`. Each such file is named in the output
- `--scope project` runs `claude mcp add-json --scope project <name> <json>`; it refuses any sensitive input, because the value would go into the repository's `.mcp.json` (meant to be committed) and onto the `claude` command line (visible in `ps`). Use `--scope user` for such a server
- The name is the server name in lowercase with dashes (`@Owner/My Server` becomes `owner-my-server`)
- Every server is added as a stdio entry that runs through the Smithery CLI (`npx -y @smithery/cli run <server>`), whatever connections it declares. Its input values, when it has any, are passed as the `--config` JSON of the Smithery CLI. The deployment address from the registry is never written: a direct `http` entry would make Claude Code or Codex connect later to an address that OMC cannot check at that moment
- `--input key=value` is repeatable. A missing required input, an unknown key, or a value that does not match its type (number, true/false) stops the command before anything is written
- Sensitive input values are never printed. An input is sensitive when its name or schema says so (for example `apiKey`, `privateKey`, `accessKey`, `passphrase`, `credentials`, `authorization`, `cookie`, `connectionString`, `dsn`, `databaseUrl`), or when its value is a URL with a password in it (`scheme://user:password@host`), whatever the input is called
- A sensitive value is stored in plain text in the entry's args, because the Smithery CLI takes `--config` only as a JSON string on its command line. The OMC registry is always written with mode `0600`; a Claude or Codex config file that the add creates is `0600` too, and a directory created for them is `0700`. On Windows these modes do not apply, and the ACL of the folder decides. An existing Claude or Codex config keeps its mode, so when one of them is readable by other local users the command warns with its path before the value is written; run `chmod 600` on that file to keep the value from them (on Windows, remove the other accounts from its ACL; for a file that does not exist yet, from the ACL of the folder it is created in). On Windows the access rules are read with PowerShell as SIDs and rights masks, so accounts are compared by SID and the result does not depend on the system language. The OMC registry is checked as well as the Claude and Codex files, and a file that does not exist yet is judged by the ACL of the nearest existing folder above it, which it inherits: only the rules of that folder that a new file inherits (ObjectInherit) count. When the ACL cannot be read (an error, a 60-second timeout, or no access rule at all), the command says so and does not claim the file is private
- Refused while `disableRemoteMcp` is on (`OMC_SECURITY=strict` or the config file)
- Without `--yes`, a `y` answer is required; any other answer leaves everything unchanged and exits `1`

### `omc mcp servers`, `omc mcp tools`, `omc mcp call`

List MCP servers and call their tools from the shell. `tools` and `call` are off unless `OMC_MCP_CALL=1` is set. `call` refuses the computer-control server, a server whose name contains `cua` in any letter case or whose command or argument file name contains `cua-driver` (an ad hoc `--stdio` one included), and starts nothing: its tools run only as MCP tools in a session where the computer-use guard runs. `tools` and `servers` still list it.

```bash
omc mcp servers --json
OMC_MCP_CALL=1 omc mcp tools github --json
OMC_MCP_CALL=1 omc mcp call github search_repositories query=omc --json
OMC_MCP_CALL=1 omc mcp call docs lookup --args '{"topic":"stdio"}'
OMC_MCP_CALL=1 omc mcp call scratch echo text=hi --stdio 'node ./server.mjs'
```

- Servers come from four sources, each shown with its source name: `user` (the `mcpServers` of the Claude config, `CLAUDE_MCP_CONFIG_PATH` or `~/.claude.json`), `local` (`projects[<project>].mcpServers` of that config, which is where `claude mcp add` stores a server by default; the project is the root of the working directory's repository, which for a linked worktree is its main checkout (for a worktree of a bare repository, the bare repository's directory), or the directory itself outside a repository), `project` (the `.mcp.json` of the working directory) and `plugin`. A local server overrides a project server, and a project server overrides a user server, of the same name
- A plugin server is named `plugin:<plugin>:<server>`. A plugin counts when `plugins/installed_plugins.json` in the Claude config directory lists it with user scope or with this project (a local install wins over a project one, which wins over a user one), and it is enabled. Its `enabledPlugins` flag in `settings.json` of that directory, then in the project's `.claude/settings.json` and local settings, decides it; without a flag it is enabled unless its manifest sets `defaultEnabled` to `false` (a manifest that cannot be read leaves it off). The marketplace entry's `defaultEnabled` is not read, and neither are the dependencies of a plugin. Its servers come from its `.mcp.json` and from the `mcpServers` of `.claude-plugin/plugin.json`: a path to a `.json` file, an inline map, or an array of both. A file holds either an `mcpServers` map or, as plugin `.mcp.json` files often do, a flat map of name to entry; a later entry overrides an earlier one of the same name. An MCP bundle (`.mcpb`, `.dxt`) or a URL in that array is skipped with a warning. In `command`, `args`, `env`, `url` and `headers`, `${CLAUDE_PLUGIN_ROOT}` is the plugin's install path, `${CLAUDE_PLUGIN_DATA}` is `<Claude config directory>/plugins/data/<id>` (created on first use; `<id>` has every character outside letters, digits, `_` and `-` replaced by `-`), and `${CLAUDE_PROJECT_DIR}` is the working directory. A `stdio` plugin server also gets these three as environment variables
- The project's `.claude/settings.local.json` is read from the repository root when `omc mcp` runs in a subdirectory of a repository, and from the main checkout's root in a linked worktree (a worktree of a bare repository has no main checkout, so its own root is used). Outside a repository, on Windows, or when that root is the home directory or is owned by another user, the working directory's file is used
- A server that the project's `disabledMcpServers` in the Claude config lists (turned off with `/mcp`) is shown as `disabled`, and `tools` and `call` exit `2` for it. A project `.mcp.json` server that `disabledMcpjsonServers` lists (in the settings files, or in the Claude config's entry for the project) is shown the same way and refused even with `--allow-project-servers`. Names match as Claude Code matches them: a character outside `a-z`, `A-Z`, `0-9`, `_` and `-` counts as `_` on both sides, and a name that starts with `plugin:` must match exactly
- A plugin file or a project `.mcp.json` that cannot be read is skipped with a warning on stderr that names its path; the command goes on. A settings file that cannot be read stops every plugin server and every project server from starting, with a warning that names it; the other servers still load. A blank settings file counts as a missing one. A repository that cannot be read (its `.git` file, or the `commondir` that file names; only a missing `commondir` marks a submodule, and any other read error, such as a permission error, counts as unreadable) turns every server of the project off and starts no plugin, with a warning that names the repository. The Claude config itself must be valid JSON, or the command exits `1`. A server that uses `${user_config.X}` (a plugin user setting, which omc does not fill in) is listed, and `tools` and `call` exit `2` for it
- Servers that Claude Code keeps elsewhere, such as managed settings, are not read; a server missing from the list can be run ad hoc with `--stdio` or `--url`
- A project `.mcp.json` server runs only with `--allow-project-servers`; without it the command exits `2`
- `--stdio '<command line>'` (split on spaces) or `--url <url>` runs an ad hoc server under the given name without saving it; `--url` is a streamable HTTP server, so SSE needs a configured server with `type: "sse"`
- Transports: `command` (stdio), `url` (streamable HTTP; `type: "streamable-http"` is the same), `type: "sse"` (SSE); `type: "ws"` is refused. Any other `type` makes that entry `unsupported` in `servers`; `tools` and `call` refuse it, and the other entries are still listed
- A `url` with a user name or password (`https://user:token@host/mcp`) is refused with exit `2` before any connection; the message names neither the URL nor the credentials. Put the token in `headers`.
- A stdio server gets only the MCP SDK's default variables (basics such as `HOME`, `PATH` and `USER`) and its `env` block; other shell variables, such as a token or a proxy setting, are not passed. Pass them in `env` with `${VAR}`
- `${VAR}` and `${VAR:-default}` in command, args, env, url and headers are read from the environment; `${VAR:-default}` uses the literal default when `VAR` is unset or empty. An unset variable without a default exits `2`
- `call` takes `key=value` pairs; a value that parses as JSON keeps its type (`3`, `true`, `{...}`), any other value is text. An integer beyond 2^53 stays text, so its digits are not rounded; `--args` is parsed by `JSON.parse`, which does round such numbers. `--args` takes a JSON object; a key given in both is an error
- `servers` prints names, sources (`user`, `local`, `project` or `plugin`) and transports only, never env or header values
- Exit codes: `0` success, `1` the server failed, the tool is unknown, the tool reported an error, or the server answered `401` (OMC keeps no OAuth tokens and does not use Claude Code's login: put a token in the server's `headers`, or make the call from a Claude Code session; for `--url` the message names no login command), `2` usage error or the switch is off

### `omc mcp stale`

Lists the open Claude Code sessions whose MCP server list differs from the list they started with. Read-only: it starts and restarts nothing, and it prints server names and hashes only, never env or header values.

```bash
OMC_MCP_LIST_RECORD=1 omc mcp stale
OMC_MCP_LIST_RECORD=1 omc mcp stale --json
```

- Needs `OMC_MCP_LIST_RECORD=1` both when the session starts (SessionStart writes the record only then) and when the command runs. Without it, the command reports that recording is off, checks nothing and exits `0`
- Sessions come from `claude agents --json --all` (2 seconds limit); each one with a live pid is compared with its record, `{OMC state}/mcp-lists/<session id>.json`. The record holds, per server, its name, its source and a 16-character sha256 hash of its type, command, args, endpoint, source, env names and header names. Env and header values are never stored or hashed
- A `resume`, `fork` or `clear` in the same host process (the same pid and start time, and the same working directory; a `clear` also needs the same tmux pane and socket) copies the servers, the disabled names and `recorded_at` of the newest record of that process, so it keeps the list the process started with. A `clear` with no such record, or with no tmux pane or host process, writes nothing. A `resume` in a new process writes the current list.
- In the human output, `+name` is a server configured now that was not on at the start, `~name` a server that was on at the start and whose definition has changed since, and `-name` a server that was on at the start and is off or gone now. A server that was off at the start is not a difference, whether it is still off or was turned on since
- Each session is `current` (no difference), `stale` (at least one difference) or `unknown`. `unknown` means no usable record of its start, a record of another start, a `clear` record that another host process wrote (its host pid is not the session's pid), a directory that no longer exists (the `cwd` of the record), or a config that cannot be read now. A record of another start is one whose `recorded_at` is more than 2 minutes before the session started (not judged for a `clear`, which copies the record it replaces and may be older) or more than 2 minutes after it (not judged for `startup`, which the hook may write a while after the start). An enabled plugin whose directory is missing counts as a config that cannot be read now, as does one whose files cannot be read, a project `.mcp.json`, a settings file or a repository that cannot be read, or a Claude config that is not valid JSON. A new start whose config cannot be read at its start writes no record, so it is `unknown` too. A `resume`, `fork` or `clear` that carries over the record of its host process reads no config at its start, so this does not apply to it. An unknown session is never stale
- The human output lists only stale sessions, one line each (short id, directory, status and the changes), and a count of unknown ones. Its `--json` form prints every session with `host`, `session_id`, `cwd`, `status`, `state`, the names `added`, `changed` and `removed`, `restartable` (a user, local or project server was added or changed: a restart of that session applies it) and `plugins_only` (every difference is a plugin server; the list is still compared with the start, so `/reload-plugins` does not clear it)
- Exit codes: `0` no stale session, or recording is off; `1` at least one session is stale; `2` Claude Code did not answer in time, failed, or printed no list the command can read

### `omc tracker`

Triage of a draft issue and of a regression window, read with `gh` and `git`. Off unless `OMC_TRACKER=1` is set; the commands never post to GitHub.

```bash
OMC_TRACKER=1 omc tracker dupcheck --title "Upload fails" --body-file draft.md --frames frames.txt --json
OMC_TRACKER=1 omc tracker calibrate            # writes .omc/tracker/fit.json from duplicate-labelled issues
OMC_TRACKER=1 omc tracker bisect --good v1.2.0 --bad HEAD --frames frames.txt
```

- `dupcheck` prints `verdict` (`duplicate_of`, `fix_in_flight`, `related`, `none`, `unknown`), `epistemic` (`uncalibrated`, `calibrated`, `degraded`, `unavailable`) and the items; without a calibration the verdict is `related` at most, unless the title overlap is at least 0.8 and a frame or error code is shared
- `bisect` ranks first-parent commits by the files they change; the output is a ranking of candidates, not a reproduction
- Exit codes: `0` answered; `1` gh or git failed; `2` switch off or unreadable input; `3` gh is not installed
- The `tracker-triage` skill describes the workflow; `skills/issue-create` runs `dupcheck` before a new issue when the switch is on

### `omc docs export`

Converts a Markdown file with a local `pandoc`. The `doc-delivery` skill runs it after the user confirms the text. Before it, the skill runs `skills/doc-delivery/scripts/document-renderer.mjs` to choose a renderer from the skills advertised in the session, a saved choice in `.omc/document-renderers.json` or `--config`, or this command; it never runs or installs a renderer.

```bash
omc docs export notes.md --to pptx
omc docs export notes.md --to docx --out out/notes.docx --reference-doc brand.docx
omc docs export notes.md --to pdf --out out/notes.pdf --force
```

- Formats: `pptx`, `docx`, `pdf`, `md`. The output extension must match `--to`; the default output sits next to the input
- PDF needs `typst` (preferred) or `xelatex` on `PATH`; a missing tool exits `2` and names what to install
- An existing output is not replaced without `--force` (exit `1`); a path that resolves outside the working directory and the `--out` directory is refused

### Named chat tasks (OMC_CHAT_SESSIONS)

Off by default. With `OMC_CHAT_SESSIONS=1` and `OMC_REPLY_ROUTES=1`, a chat route (`routes` in the reply listener configuration, each with `platform`, `chat`, `allowFrom` and `target.pane` or `target.session`) can run named tasks. A task is a tmux window running `omc launch`. A sender keeps up to 8 active tasks per chat.
Converts a Markdown file with a local `pandoc`. The `doc-delivery` skill runs it after the user confirms the text. Before it, the skill runs `skills/doc-delivery/scripts/document-renderer.mjs` to choose a renderer from the skills advertised in the session, a saved choice in `.omc/document-renderers.json` or `--config`, or this command; it never runs or installs a renderer.

Chat commands (only from a sender in `allowFrom`):

- `/sessions` lists the active tasks and marks the selected one with `*`.
- `/session new <name> [--worktree]` starts a task in the directory of the route's pane. `--worktree` makes a git worktree for it first, so the name must contain a letter.
- `/session use <name>` selects the task that receives the texts sent without a reply.
- `/session current` shows the selected task. `/session cancel` sends Escape to it.
- `/session close [name]` stops routing to the task. Its pane keeps running; close it in tmux.
- `/approve [name]` and `/deny [name]` answer the pending approval of the selected or the named task.

A task remembers the tmux server (pid and start time) and the pane it runs in. When that pane is gone (its window was closed, or tmux was restarted), the sender gets a reply, the task is closed, and the text is not sent. Command replies are sent on Telegram, Discord, Slack, Feishu/Lark (as a reply to the command message) and ntfy (its publish topic only); the other chat adapters run the command and only log that no reply was sent. A text sent before a command reaches the task that was selected when the text was sent. Tasks are stored in `chat-tasks.json` in the global OMC state root.

### `omc gui install`

Add the `qwen-cua-driver` MCP server for desktop control. Off by default: it needs `OMC_COMPUTER=1` and exits `1` without it.

```bash
OMC_COMPUTER=1 omc gui install
```

- Adds the server `qwen-cua-driver` (`qwen-cua-driver mcp`) to the OMC MCP registry and syncs Claude and Codex config from it
- Sets `CUA_DRIVER_PERMISSION_MODE=standard`, the driver's promptless default; the driver must be installed separately
- Running it again replaces the same entry
- The guard, the tree cut and the failure note are plugin hooks (see the computer-use section of `docs/HOOKS.md`). A standalone install gets the server but none of these checks

### Graph approval gates (remote approvals)

Graph runtime `human-approval` nodes support two gate styles via `omc graph run`:

```bash
omc graph run ./my-graph.json --approval-mode stdin    # default: interactive y/n
omc graph run ./my-graph.json --approval-mode remote --checkpoint
```

- `--approval-mode remote` persists each pending gate under `.omc/graph-runs/<run_id>/approvals/` and dispatches an `approval-request` notification (Telegram/Discord/Slack/webhook, following your notification config)
- Reply `approved`/`denied` (or `y`/`n`, `批准`/`拒绝`) to the notification message to decide from your phone; the reply-listener daemon writes the decision artifact
- Decide from any shell on the machine: `omc graph approvals list`, then `omc graph approvals decide <runId> <activationId> approved|denied`
- `--approval-timeout <seconds>` bounds the wait; an expired gate resolves to `--approval-timeout-policy deny` (default, fail-closed) or `approve`
- `--checkpoint` snapshots the working tree before the run; after a denial you can restore it: `omc graph approvals decide <runId> <activationId> denied --rollback <checkpointId>`
- Malformed decision artifacts are ignored, never trusted; the runner journal remains the record of outcomes
- `omc graph status <run_id> [--runs-root DIR]` prints the derived state of one run as JSON and changes nothing. `--runs-root` defaults to `.omc/graph-runs` relative to the current directory, the same location `omc graph run` writes to; the JSON output reports that default as the relative path `.omc/graph-runs` in `runs_root`. Exit codes: 0 succeeded, 1 failed, 2 missing or usage error, 3 in progress, 4 unreadable. Run ids are 1 to 128 characters.
- `omc graph gc [--runs-root DIR] [--retention-days N] [--current <run_id>]` removes expired final runs. It is a dry run unless `OMC_GRAPH_GC=1` is set; see the Graph Run Switches in `docs/HOOKS.md`. Exit codes: 0 ok, 1 a removal or repair failed, 2 usage or configuration error.

### Human-ask questions (`OMC_GRAPH_WAITS=1`)

A `human-ask` graph node waits for a person's answer without blocking its sibling branches. The question is sent as a `human-ask` notification, which is not an approval: a reply to it is not recorded as a decision.

```bash
omc graph approvals answer <runId> <activationId> --input answer.json   # the first answer stands
omc graph artifacts <runId> --to ./out                                 # list or copy the published files
omc graph run ./my-graph.json --suspend-when-blocked                   # exit 22 while only questions wait
```

- `answer.json` holds one value per field of the node; an unknown or missing field, or a value of the wrong type, is refused and the question stays open.
- A filepath field is recorded with its digest. A field listed in `publish` is copied into the run directory, so it outlives the working tree.
- Switch: `OMC_GRAPH_WAITS=1`. See the switch table in `docs/HOOKS.md`.

### Scripted cron jobs (`OMC_CRON=1`) and plan inventory (`OMC_PLANS=1`)

```bash
OMC_CRON=1 omc cron add --name disk --cron "*/5 * * * *" --script .omc/cron-scripts/disk.sh --platform telegram
OMC_CRON=1 omc cron list
OMC_CRON=1 omc cron remove disk
```

- A job runs a `.sh` or `.py` script from `.omc/cron-scripts/` on the host schedule (crontab on Unix, a scheduled task on Windows, where only `*/N * * * *` and `M H * * *` are accepted). No model takes part unless the job has `--prompt-file`.
- The script's stdout goes to the notification platforms named with `--platform` (telegram, discord, slack, webhook), or is kept in `.omc/cron/<name>.last.txt` with `--deliver local`. Empty output and a final `{"wakeAgent": false}` line are silent. `add` refuses `deliver notify` without a platform. A failed run (non-zero exit, time limit) is sent as an alert and never wakes a model.
- A job with `--prompt-file <file.md|file.txt>` (inside `.omc/cron-scripts/`) wakes a read-only model when the script prints output: `claude -p` gets the prompt file as its prompt and the output inside an untrusted-content envelope. Required with it: `--until <iso>`, `--max-usd <n>` (one call) and `--max-total-usd <n>` (all calls of the job). Optional: `--tools` (any subset of `Read,Grep,Glob`, default all three) and `--max-turns` (default 5). `--model <name>` sets the model of each call (e.g. `haiku`; default: the default model of `claude`); the name must start with a letter or digit and hold at most 100 of `A-Z a-z 0-9 . _ : / @ [ ] -`, and it is not checked against a list, so an unknown name makes the call fail as `failed`. `--allow-silence` lets a model answer of exactly `NOTHING_TO_REPORT` (optionally quoted, bold or with a period) send nothing; without it every answer is sent. The script output is untrusted text: it can persuade the model to answer `NOTHING_TO_REPORT`, so a job with `--allow-silence` can stay silent about an event. The model is told to answer that way only when the flag is set, and a reply that holds the marker inside longer text is sent as text. Do not use `--allow-silence` for a job that watches security (intrusions, leaked keys, failed logins): a silent answer there is not reported to anyone. Bash, Edit and Write are never granted; `run` checks the tools again, so a `jobs.json` edited by hand cannot grant them.
- The cost of each call is booked in `.omc/cron/<name>.runs.jsonl`. A call reserves `--max-usd` before it starts and books the cost claude reports. A call that never started costs 0. A call that started and reported no cost, or was killed before its cost was booked, counts `--max-usd`. A call that would exceed `--max-total-usd` is not made, and one notice is sent instead. A model call times out after 600 s. Each job runs one at a time: a run that finds the lock held does nothing. After `--until` the job runs nothing, not even its script. Removing a job and adding it again under the same name starts `--max-total-usd` from zero: when the earlier job left a budget ledger, `add` says so, and the calls of the earlier job are not counted.
- A wake job needs `claude` on PATH or `OMC_PROVIDER_CLAUDE_BIN` when it is added; the path found then is stored in the job. The run uses the login of `claude` (`CLAUDE_CODE_OAUTH_TOKEN`, when set in the scheduler's environment, is passed on).
- The crontab line carries a project id, so the same job name can exist in two projects. Removing a job removes only its own line.
- Each run is recorded in `.omc/cron/<name>.history.jsonl`: a `started` row, then a `finished` row with one status. `sent` is delivered, `saved` is written by `--deliver local`, `quiet` is no output, `wakeAgent: false`, or a model answer of `NOTHING_TO_REPORT` in a job with `--allow-silence`, `failed` is a failed script, a failed model call or a refusal before the run (`detail` gives the first line), `undelivered` is a notification no platform confirmed, `budget` is a call not made because the total budget would be exceeded, and `skipped` is a run that found the previous one still going. A run with no `finished` row is `running` for its time limit plus 11 minutes, then `interrupted`. Apart from the `missed` rows of the last 7 days, which are always kept, the file keeps its newest 400 rows; once it holds more than 800 such rows, the older ones are dropped in one step. A history write that fails is reported on stderr and does not change the exit code.
- `omc cron list` shows each job's last run, and a `WARNING` for the scheduled times of the last 7 days before now that had no run, also after the job's `--until`. A time is reported only 120 s after it passed, and no time at or after `--until` is reported. On Windows a `*/N` job has no fixed start time, so its times are every N minutes from its last run (or from when it was added). Missed runs are reported, not repeated. `omc cron list` counts the last run and the missed runs only from the time the job was added; the rows of an earlier job with the same name stay in `<name>.history.jsonl` and are not shown. Jobs added before run history keep running the old program path; remove and add them again to record their runs. `omc cron list --json` prints the same data with `lastRun` and `missed` fields.
- `OMC_PLANS=1` registers `omc plans`, which lists saved planner and ultragoal plans and moves them to and from their archive folders.

### `omc board` (opt-in)

Off unless `OMC_BOARD=1`: the command is not registered otherwise. A board is a task list under the project's OMC state root (`state/board/tasks/`) that named workers claim, finish and hand back. A board folder that git tracks is refused. Commands print text lines, or JSON with `--json` (`run` has no `--json`); a refusal exits 1. Tokens are printed once, by `claim`, and never by `list`.

```bash
omc board add "fix the parser" [--after <id>] [--verify <cmd>]
omc board list
omc board claim <id> --as <worker>             # prints the token once
omc board renew <id> --token <token>
omc board done <id> --token <token>
omc board fail <id> --token <token> [--reason <text>]
omc board release <id> --token <token>        # back to pending, no attempt counted
omc board retry <id>                          # blocked only: pending again, attempts cleared
omc board run --max-usd <n> [--yes]
```

- `add --verify` keeps a command that the loop gate accepts (the check of `omc ralph loop --verify`). `add` never runs it.
- A claim lasts 4 hours unless renewed. The next `claim` of a task whose lease ran out takes the claim back and counts it as a failed attempt.
- `fail` returns the task to pending; the third failed attempt blocks it.
- `done` marks the task as submitted. Its verify command is kept, not run by `done`.

**`omc board run`** works through the pending tasks whose dependencies are completed, one at a time, in id order:

- It asks first, with the budget and the task list. Without a terminal it needs `--yes`, else it is refused. One run per board: a second run is refused while the first holds the lock.
- Each task is claimed under the name `dispatcher` and runs in one headless `claude` session that gets the ralph skill (copied to `.claude/skills/ralph` when missing). The session starts with `--permission-mode acceptEdits`, so edits in the project are accepted without a prompt. It reads only the project and local settings (`--setting-sources project,local`), so the project's own permission rules apply; user-level settings are not loaded, also when `OMC_AFK_INCLUDE_USER_SETTINGS=1` is set. The run adds allow rules only for read-only git and `omc ralph verify`. That is not a limit on Bash: the project's and local permission rules still apply, so an allow rule such as `Bash(gh:*)` there lets the session run `gh`. `acceptEdits` is Claude Code's mode that accepts file edits, and also `mkdir`, `touch`, `rm`, `rmdir`, `mv`, `cp` and `sed` without a prompt for paths inside the project or its `additionalDirectories`, except `rm` on a critical path, which still asks. The run's one deny rule keeps `Edit`, `Write` and `MultiEdit` out of the board folder.
- `--max-usd` is the budget of the whole run. Each session is capped at what is left; the run then subtracts the cost the session reports, or the whole cap when it reports none. The run ends when the budget is spent.
- A session is bounded by `OMC_RALPH_LOOP_SESSION_TIMEOUT_SECONDS` (default 7200). Each task is attempted once per run: a failed attempt returns it to pending for the next run, and the third one blocks it.
- The claim is renewed every 5 minutes. If a renewal fails, the session is killed and the task is left unfinished.
- After a session, the dispatcher itself runs the task's verify command in the project folder, with your rights and without a sandbox. That command runs code the session may have changed. A task without a verify command is finished as "submitted, not verified".
- `SIGHUP`, `SIGINT` and `SIGTERM` kill the session, release the task and exit with 128 plus the signal number. Closing the terminal stops a run also when it was started with `nohup`: the run installs its own `SIGHUP` listener.
- A signal that arrives while the verify command runs takes effect when the command ends: its result is ignored and the task is released, with no attempt counted.
- Risk: a run edits the project, runs whatever Bash commands the project's and local rules allow, and runs its verify commands with your rights. Keep the budget small and read the diff afterwards.

### Non-interactive automation and CI/CD

Use OMC's terminal and library surfaces in non-interactive environments:

- Run CLI commands that have deterministic exit codes, for example `omc setup`, `omc ask ...`, `omc session search ... --json`, or repo-owned verification scripts such as `npm run sync-metadata:verify`.
- Provide authentication through runner environment variables (`ANTHROPIC_API_KEY`) or pre-authenticated provider CLIs for `codex`, `gemini`, `antigravity`, `grok`, or `cursor` when using `omc ask` / `omc team`.
- For `omc ask muse`, install and authenticate the Muse CLI before running automation.
- For `omc ask copilot`, set `OMC_COPILOT_CLI=1`, put the GitHub Copilot CLI (`copilot`) on `PATH`, and log in with `copilot login` or `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, or `GITHUB_TOKEN`. Classic `ghp_` tokens are not accepted. Each prompt counts as one Copilot premium request.
- Keep state explicit for ephemeral runners by setting `OMC_STATE_DIR` when state must survive worktree deletion or checkout replacement.
- Avoid interactive slash skills (`/oh-my-claudecode:autopilot`, `/oh-my-claudecode:ralph`, `/oh-my-claudecode:execute`, `/oh-my-claudecode:deep-interview`, `/oh-my-claudecode:team`) in CI jobs; they require an active Claude Code session and user-visible conversation loop.
- OMC does not currently provide a VS Code extension or VS Code-specific automation contract. The documented IDE path is to use Claude Code's own integrations, then install OMC through the Claude Code plugin surface.
- Programmatic Agent SDK usage is supported through the exported TypeScript helpers and the in-process MCP server helpers in this package; it is a Node.js library surface, not an interactive plugin installer.

---

## CLI Commands: plan attest

### `omc plan attest`

```bash
omc plan attest                        # the only PRD under .omc/plans/
omc plan attest path/to/prd.md         # an explicit file
omc plan attest --checkbox-only        # tick changes of "- [ ]" / "- [x]" keep the attestation
omc plan attest --show                 # status of the default plan: none | match | changed
omc plan attest --show --target root   # status of the legacy brief
omc plan attest --clear --target <plan-id>
omc plan attest path/to/prd.md --clear  # removes the registry entry of an explicit file
```

Records the file's current text as its attested version in the project's plan attestation registry (`state/plan-attest.json` under the OMC state root). The record is a local hash, not a human approval.

- Without `--checkbox-only`, the current text becomes the attested version.
- With `--checkbox-only`, the file must already have an attested version and differ from it only in checkbox state (`- [ ]` and `- [x]`). Otherwise the command refuses, prints one line and exits with code 1.
- `--show` prints the status and the attested hash; `--clear` removes the attested version. They are mutually exclusive, and `--checkbox-only` applies to attest only.
- `--target root` selects `.omc/ultragoal/brief.md`; `--target <plan-id>` selects `.omc/ultragoal/plans/<plan-id>/brief.md`. An unknown id exits 2 and changes nothing. `--target` and a file path are mutually exclusive.
- Usage and selector errors exit 2; other errors exit 1. With several PRDs and no file or `--target`, the command exits 2 and lists them.

The UserPromptSubmit notice for changed plans is off by default; set `OMC_PLAN_ATTEST_GUARD=1` to enable it (see [HOOKS.md](./HOOKS.md#userpromptsubmit)). An attested plan whose file is deleted or moved gets one note per session that says the attested plan is gone; its registry entry stays in `state/plan-attest.json` until `omc plan attest <file> --clear` removes it.

## CLI Commands: refine

### `omc refine`

The controller of the `refine` skill (`skills/refine/SKILL.md`). It is registered only with `OMC_REFINE=1`. Without it, `omc refine` fails with `unknown command 'refine'`, and the manual steps 0-4 of the skill apply. The phases the controller runs are listed in `skills/refine/references/controller.md`.

```bash
omc refine init --target <file> [--profile <name>] [--goal 95] [--max-rounds 5] [--max-minutes 30] [--max-calls 14] [--judges claude,codex] [--review-only]
omc refine judge <run-id> <pair-id> --candidate <file>
omc refine record <run-id> <assessment.json> --round <n> --candidate <file> --guards <pass|fail> [--kind best]
omc refine correct <run-id> <prev-sha256> <reason>
omc refine status <run-id> [--json]
omc refine stop <run-id>
omc refine report <run-id>
omc refine borda-open <run-id> [--seed <n>]
omc refine borda <run-id> <round> <ranks.json>
```

- `init` creates the run, copies the original and freezes the rubric. It calls no model. Its deadline is absolute.
- `judge` reserves two calls for the pair, then asks the two pinned judges through `omc ask --read-only`. The judges see the same blind prompt and no goal, earlier score or author. The reservation happens before the first call, so a reused pair id is refused.
- `record` scores the assessment and decides acceptance. `--round 0` scores the original; `--kind best` rescores the kept candidate after a rubric correction.
- `correct` replaces the frozen rubric with its current profile version. The previous version is kept. Scores under the old version stop counting until the original and the kept best are scored again.
- `status` and `stop` read and end the run. `report` writes `report.md` and `trajectory.json`.
- `borda-open` draws and writes the presentation order of the next Borda round; `borda` records the panel's rankings for that open round.

Exit codes: 0 when the command ran, 1 when the controller refused the step, 4 when the rubric changed after the baseline. A refusal prints its exit code: report the code and stop; do not work around it.

## CLI Commands: review

### `omc review plan`

`omc review plan [--base REF] [--max-units N] [--json] [--out FILE]` splits the change against the base into review units. It reads git and changes nothing, except the file named by `--out`.

With `OMC_REVIEW_SUGGEST_UNITS=1` the plan also says whether the change is too large for one reader: `suggestUnits` is `true` at 30 or more included changed files or 1500 or more changed lines in them, and `extraPasses` is then two per unit, else 0. Excluded files (lockfiles, binary, generated, vendored, unreadable and OMC state files) are not counted. Unset, these keys are absent. The review skill (`skills/review/SKILL.md`) splits the review only when you agree.

### `omc check`

`omc check [--base <ref>] [--full] [--fresh] [--timeout <seconds>] [--json]` runs the lint, type and test checks of the change since its base, in that order. A failed check does not stop the others. Unless `--full` is given, only the tests related to the change run; the full suite stays in CI.

- `--base <ref>`: commit or branch to compare with. Default: the first of `origin/HEAD`, `origin/main`, `origin/master`, `main` and `master` that exists.
- `--full`: run every check of the repository, not only the tests related to the change.
- `--fresh`: do not reuse a pass, but still record a success.
- `--timeout <seconds>`: time limit of each command in seconds, at most `2147483`; a larger value exits `2`. Default: `1800`.
- `--json`: print the result as JSON instead of text lines.

Use --fresh after you rebuild ignored output such as dist/.

A pass is remembered for 24 hours and reused while the tree is unchanged. `OMC_CHECK_REUSE=0` turns the reuse off.

- A pass is remembered only when the tree, the `.env*` files and the `node_modules` lock files of the repository and of the command's directory are the same at the end of the run as at its start. Its key is that of the copy as the run left it. The key names the copy in two cases: every command other than `npm` and `npx` always names it; `npm` and `npx` name it only when an ignored entry of the start or of the end is not a known cache (such as `local-cache/`), because the run may have removed that entry.
- The `.env*` files that are read are those at any depth in the repository, except under `node_modules` (never read) and under a folder named `.venv`, `venv`, `target`, `.omc`, `.cache`, `.turbo`, `.nx`, `.vitest` or `coverage` that git lists as ignored as a whole. A folder that holds a tracked file is read like any other, and so is a `.env*` file in a folder with another name.
- A failure is never remembered. It also removes the remembered passes of that command and of the full command, for the tree the run started from and for the tree it left, each with and without the copy in its key, so the next run checks again. A timed-out or stopped run leaves the passes as they are.
- On a passed run, the line `Only checks related to the change ran; the full suite stays in CI.` is printed unless every test command ran in full.
- Each run writes its own log under the OMC state root, named with the process id; a log not written for a day is removed by a later run.

Exit codes: `0` passed, nothing to check, or only documents changed; `1` failed or unknown; `2` bad usage. A stop by `SIGINT`, `SIGTERM` or `SIGHUP` exits `130`, `143` or `129`.

## CLI Commands: policy and secrets

### omc policy

The policy is `.omc/policy.jsonc` in the working directory. `omc policy` reads the settings files, `.mcp.json`, the `.claude.json` file of the config dir and the OMC security switches, and reports every rule the policy names.

- `omc policy check [--json]`: exit 0 with no findings, 1 with findings, 2 on error.
- `omc policy fix [--apply]`: a dry run by default. Automatic repairs go to `.claude/settings.local.json` only with `--apply`; findings without an automatic repair are listed as manual. A violation that has only automatic repairs prints no "no findings" line.
- `omc policy accept`: stores the attestation of a clean state in `.omc/policy-accepted.json`; it refuses a state with findings.
- `omc policy watch [--once] [--interval-ms <ms>]`: checks again and reports a change from the accepted state.
- `omc policy compare`: checks that a policy file is at least as strict as the base policy.

Rules that read settings:

- `hooks.requireCommands` and `hooks.denyCommands` read only the `hooks` of the settings files (managed, local, project and user). Hooks that an enabled plugin brings in from its own `hooks/hooks.json` are not read, so a required hook a plugin provides is reported as missing. The finding text says so.
- `disableAllHooks`: the highest source that sets it decides. `true` in managed settings switches off every hook. `true` in any other source switches off only the hooks outside the managed settings, as Claude Code does. A required hook that is switched off is reported as missing.
- `enabledPlugins`: the closest source that names a plugin decides it. A `false` in the project file overrides a `true` in the user file.
- `env.denyPlaintextSecrets`: a non-empty value is a finding when its name ends in `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `KEY` or `CREDENTIAL(S)` (`OPENAI_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `DB_PASSWORD`), and when the value has a provider credential shape under any name. A credential word at the start or in the middle of a name (`TOKEN_BUDGET`, `PASSWORD_STORE_DIR`) is not a finding, and neither is an empty value. Findings name the variable, never its value.

### omc secrets check

`omc secrets check [--json] [--helper]` reads `.omc-config.json` in the config dir and reports the JSON path, never the value, of every plain-text secret: `botToken`, `webhookUrl`, `appToken`, `appSecret`, `signingSecret`, and the X adapter's `accessToken`, `refreshToken` and `clientSecret`, under `notifications`, `notificationProfiles` and `stopHookCallbacks`, and the `url` of a `webhook` block with its credential headers (`Authorization`, and any header name with `token`, `key`, `secret` or `signature`). Exit 0 when clean, 1 when plain text is found, 2 on error. With `--helper` the helper runs once, and any status other than `ok` is an error, and so is a run longer than 1 s, because hooks stop the helper at 1 s and run without its values. The secrets helper does not supply webhook addresses or headers.

### Secrets helper (`OMC_SECRETS_HELPER`)

With `OMC_SECRETS_HELPER=1` and `secrets` in `.omc-config.json`, OMC runs `secrets.command` (an argv array) and reads its `NAME=value` lines. Only the names OMC uses for notifications, the Feishu app secret and `OMC_FACTORY_HMAC_SECRET` are taken; other names are ignored. Values already in the environment are kept unless `overrideExisting` is `true`. `helperTimeoutSeconds` sets the run limit (default 3 s).

A run that starts from a hook has a budget of 1 s; the run is stopped at that limit. Long-lived processes (the reply listener daemon and `omc factory`) ask for no budget, so only the configured timeout applies. The standalone MCP server runs the helper on the first use of `telegram_send_file`, also without the budget, and not at startup. The first call in a process sets its budget.

### `omc skills scan`

`omc skills scan <dir|file> [--json] [--remember <name>]` scans a foreign skill, plugin or package before you install it (the scanner is `scripts/skill-scan.mjs`). It prints the findings (path, line, rule, severity), what can run without a prompt, and what it did not read. Limits: a file over 1 MiB is not read; the walk stops at 2000 files, 20 MiB in total or 20 seconds. Any of these makes the scan incomplete.

- Exit 0: complete, and no finding above `info`. Exit 1: a finding above `info`, or a usage error. Exit 2: incomplete. An incomplete scan is never reported as clean.
- `--remember <name>` (1 to 64 letters, digits, `.`, `_` or `-`) stores the SHA-256 of each file in the global OMC state (`skill-scan/<name>.json`) and lists the new, changed and removed files since the last `--remember` of that name. Only a complete scan is stored.
- No findings do not prove the package is safe.
- With `OMC_SKILL_SCAN=1` the skill import runs this scan on the downloaded file and waits for your decision; exit 2 also needs an explicit decision. See [`skills/skill/SKILL.md`](../skills/skill/SKILL.md).

## Rate limit auto-resume (omc wait)

`omc wait --start` (or `omc wait daemon start`) runs a daemon that resumes rate-limited tmux sessions once the limit resets. `omc wait --stop` stops it. It does not survive a computer restart.

## Legacy MCP Team Runtime Tools (Deprecated, Opt-In Only)

The Team MCP runtime server is **not enabled by default**. If manually enabled, its runtime tools still run, but they are deprecated.

Use `omc team ...` replacements instead:

| Tool                   | Purpose                                                    |
| ---------------------- | ---------------------------------------------------------- |
| `omc_run_team_start`   | **Deprecated** → `omc team [N:agent-type] "<task>"`        |
| `omc_run_team_status`  | **Deprecated** → `omc team status <team-name>`             |
| `omc_run_team_wait`    | **Deprecated** → `omc team wait <team-name>`              |
| `omc_run_team_cleanup` | **Deprecated** → `omc team shutdown <team-name> [--force]` |

Optional compatibility enablement (manual only):

```json
{
  "mcpServers": {
    "team": {
      "command": "node",
      "args": ["${CLAUDE_PLUGIN_ROOT}/bridge/team-mcp.cjs"]
    }
  }
}
```

### Runtime status semantics

- **Artifact-first terminal convergence**: team monitors prefer finalized state artifacts when present.
- **Deterministic parse-failure handling**: malformed result artifacts are treated as terminal `failed`.
- **Cleanup scope**: shutdown/cleanup only clears `.omc/state/team/{teamName}` for the target team (never sibling teams).

### Artifact descriptors and bounded handoff

OMC handoffs follow an artifact-first discipline:

- **Control plane** data stays small and operational: queue state, worker claims, session state, and interop task/message envelopes.
- **Data plane** artifacts stay durable: plans, prompts, specs, traces, and result files.
- Large payloads should be referenced by descriptor instead of copied into control-plane state.
- Current low-risk call sites follow this split explicitly:
  - shared interop state writes oversized task descriptions, task results, and shared messages to `.omc/state/interop/artifacts/**`
  - prompt persistence keeps durable prompt/response files in `.omc/prompts/**` and exposes descriptor metadata through job status records

Canonical descriptor fields:

| Field          | Meaning                                                      |
| -------------- | ------------------------------------------------------------ |
| `kind`         | Artifact type such as `plan`, `prompt`, `result`, or `trace` |
| `path`         | Durable artifact path                                        |
| `contentHash?` | Optional integrity hint                                      |
| `createdAt`    | Artifact creation timestamp                                  |
| `producer`     | Owning worker/tool/skill                                     |
| `sizeBytes?`   | Optional size for threshold checks                           |
| `retention`    | Retention/ownership hint                                     |
| `expiresAt?`   | Optional expiry for short-lived artifacts                    |

Bounded handoff policy:

1. Keep small payloads inline only when the call site's explicit threshold allows it.
2. For larger payloads, pass a short summary plus the descriptor.
3. Keep durable content in artifact paths such as `.omc/plans/`, `.omc/prompts/`, and related artifact stores rather than embedding full bodies into queue or status records.

## Agents (19 Total)

Model-tier aliases are shown in the table below; the shipped agent catalog contains 19 base agents.

Always use `oh-my-claudecode:` prefix when calling via Task tool.

### By Domain

| Domain             | Agent                   | Default Model | Alternative Models      |
| ------------------ | ----------------------- | ------------- | ----------------------- |
| **Analysis**       | `architect`             | sonnet        | haiku (simple), opus (complex) |
| **Execution**      | `executor`              | sonnet        | haiku (trivial), opus (complex) |
| **Search**         | `explore`               | haiku         | -                       |
| **Research**       | `document-specialist`   | sonnet        | -                       |
| **Frontend**       | `designer`              | sonnet        | haiku (simple), opus (complex) |
| **Docs**           | `writer`                | haiku         | -                       |
| **Visual**         | `vision`                | sonnet        | -                       |
| **Planning**       | `planner`               | opus          | -                       |
| **Critique**       | `critic`                | opus          | -                       |
| **Pre-Planning**   | `analyst`               | opus          | -                       |
| **Testing**        | `qa-tester`             | sonnet        | -                       |
| **Tracing**        | `tracer`                | sonnet        | -                       |
| **Security**       | `security-reviewer`     | sonnet        | opus (complex audit)    |
| **Build**          | `debugger`              | sonnet        | -                       |
| **TDD**            | `test-engineer`         | sonnet        | -                       |
| **Code Review**    | `code-reviewer`         | sonnet        | -                       |
| **Data Analysis**  | `scientist`             | sonnet        | opus (complex analysis) |
| **Git**            | `git-master`            | sonnet        | -                       |
| **Simplification** | `code-simplifier`       | sonnet        | -                       |

### Agent Selection Guide

| Task Type                      | Best Agent                                                             | Model  |
| ------------------------------ | ---------------------------------------------------------------------- | ------ |
| Quick code lookup              | `explore`                                                              | haiku  |
| Find files/patterns            | `explore`                                                              | haiku  |
| Complex architectural search   | `architect`                                                            | opus   |
| Simple code change             | `executor` (model="haiku")                                             | haiku  |
| Feature implementation         | `executor`                                                             | sonnet |
| Complex refactoring            | `executor` (model="opus")                                              | opus   |
| Debug simple issue             | `architect` (model="haiku")                                            | haiku  |
| Debug complex issue            | `architect`                                                            | opus   |
| UI component                   | `designer`                                                             | sonnet |
| Complex UI system              | `designer` (model="opus")                                              | opus   |
| Write docs/comments            | `writer`                                                               | haiku  |
| Research docs/APIs             | `document-specialist` (repo docs first; optional Context Hub / `chub`) | sonnet |
| Analyze images/diagrams        | `vision`                                                               | sonnet |
| Strategic planning             | `planner`                                                              | opus   |
| Review/critique plan           | `critic`                                                               | opus   |
| Pre-planning analysis          | `analyst`                                                              | opus   |
| Test CLI interactively         | `qa-tester`                                                            | sonnet |
| Evidence-driven causal tracing | `tracer`                                                               | sonnet |
| Security review                | `security-reviewer`                                                    | sonnet |
| Quick security scan            | `security-reviewer` (model="haiku")                                     | haiku  |
| Fix build errors               | `debugger`                                                             | sonnet |
| Simple build fix               | `debugger` (model=haiku)                                               | haiku  |
| TDD workflow                   | `test-engineer`                                                        | sonnet |
| Quick test suggestions         | `test-engineer` (model=haiku)                                          | haiku  |
| Code review                    | `code-reviewer`                                                        | opus   |
| Quick code check               | `code-reviewer` (model=haiku)                                          | haiku  |
| Data analysis/stats            | `scientist`                                                            | sonnet |
| Quick data inspection          | `scientist` (model=haiku)                                              | haiku  |
| Deep data analysis            | `scientist` (model="opus")                                             | opus   |
| Git operations                 | `git-master`                                                           | sonnet |
| Code simplification            | `code-simplifier`                                                      | opus   |

---

## Goal Workflow UX: `/goal`, Ralph, Team, Ultragoal

OMC exposes several ways to pursue a goal-shaped task. They are complementary, not interchangeable. Choose one primary loop authority per session and use the others as evidence producers or handoff targets.

| Surface                 | Runtime owner                                     | User-facing promise                                           | Completion evidence                                                          | Notes                                                                                                                                                           |
| ----------------------- | ------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code `/goal`     | Claude Code native session loop                   | Keep working toward one stated completion condition           | Evidence surfaced in the conversation for the `/goal` evaluator              | Cite Claude Code/Anthropic docs or changelog only for `/goal` behavior. The evaluator must not be described as independently running commands or reading files. |
| Ralph                   | OMC skill + Stop-hook enforcement                 | Persistent single-owner implementation until PRD stories pass | Tests/build/lint/typecheck plus reviewer verification                        | Prefer when correctness depends on OMC's PRD, progress, and reviewer gates.                                                                                     |
| Team                    | OMC native/team or CLI team runtime               | Coordinated multi-agent execution over assigned tasks         | Worker task results, commits, staged `team-verify`/`team-fix` evidence       | Prefer when ownership boundaries and parallel lanes matter.                                                                                                     |
| Artifact-only Ultragoal | Durable goal ledger/checkpoints/handoff artifacts | Track goal state without starting another active loop         | Goal artifact, checkpoints, handoff prompt, attached command/review evidence | Prefer when `/goal` is unavailable, unsafe, or conflicts with an active OMC loop.                                                                               |

### `/goal` source and evidence boundary

Use Claude Code/Anthropic sources for `/goal` facts, including:

- Claude Code `/goal` documentation: <https://code.claude.com/docs/en/goal>
- Anthropic Claude Code changelog: <https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md>

Do not cite OpenAI/Codex documentation as authority for Claude Code `/goal`. In OMC docs, examples, and handoff prompts, keep this limitation explicit: the `/goal` evaluator judges visible conversation evidence. It should not be described as independently executing shell commands, reading files, inspecting hidden state, or replacing OMC's final review gates.

### Recommended conflict handling

When multiple loops could apply, use this deterministic policy:

1. **refuse**: if Ralph, Team, autopilot, or another Stop-hook loop is already active and a new `/goal` would compete for continuation authority.
2. **adopt_existing**: if Claude Code `/goal` is already active and the OMC workflow can attach evidence to that same condition without changing loop ownership.
3. **artifact_only**: if `/goal` is unavailable because of hooks/trust/settings, or if the user only needs durable planning, checkpointing, and evidence capture.

`/goal` evaluator success can be useful evidence, but OMC completion should still require the relevant durable proof: command output, changed files, reviewer verdicts, task results, or release artifacts.

For the shorter user-facing chooser, see [Mode Selection Guide](./shared/mode-selection-guide.md#goal-oriented-workflow-selection).

### Ralph PRD criterion amendments (evidence-preserving supersession)

Ralph's PRD freezes acceptance criteria at dispatch time. When implementation **empirically refutes** an active criterion (e.g. the dispatching brief says "all 16 files" but measurement finds 12), the criterion can stop governing ONLY through the evidence-preserving amendment path — never by silent deletion or by "satisfying" a falsified requirement.

Per story, `acceptanceCriteria` holds the currently governing criteria, and the optional `criterionAmendments` ledger retains every refuted original verbatim:

```jsonc
{
  "kind": "replaced", // or "superseded" (no replacement governs)
  "original": "All 16 files that set FDFT_WHALE_STREAM=1 are classified affected/not-affected WITH EVIDENCE",
  "replacement": "All 12 files that set FDFT_WHALE_STREAM=1 are classified affected/not-affected WITH EVIDENCE",
  "reason": "The brief count was wrong: 7 listed names are readers/asserters/doc-recipes, not setters",
  "evidence": "Enumerated setters via grep FDFT_WHALE_STREAM=1: 12 setters, 16 total matches",
  "authority": "ses_<ralph-session-id>",
  "timestamp": "2026-08-10T03:15:00.000Z"
}
```

Programmatic API (from `src/hooks/ralph`): `amendCriterion(dir, storyId, { original, replacement, reason, evidence, authority })` replaces an active criterion and inserts the corrected one at its position; `supersedeCriterion(dir, storyId, { original, reason, evidence, authority })` removes it with no replacement. Both require non-empty reason/authority and bounded evidence (`MIN_CRITERION_EVIDENCE_LENGTH = 10`); failures return closed error codes and never mutate the PRD.

Fail-closed invariants: a malformed ledger entry, an amended original that is still active, or an original amended twice makes the PRD invalid on read (`readPrd` → `null`), matching existing invalid-PRD startup behavior. Legacy PRDs without `criterionAmendments` still read and format normally, but a completion or architect-verification claim lacking its governing-criteria revision is reopened and requires current-criteria re-verification before it can progress. An empty `[]` ledger is treated as absent. Older builds that rewrite a PRD serialize only fields their own normalizer knows, so amendment records are only preserved by builds that ship this schema. See [ADR 03664](./adr/03664-ralph-prd-criterion-amendment.md) for the decision record.

### `omc ralph verify` feedback-command approval

`omc ralph verify` derives feedback commands from the PRD's `feedbackCommands` (else package.json scripts). `omc ralph loop` and `omc ralph from-map --launch` also read the repository PRD's `feedbackCommands` (`from-map --launch` falls back to package.json scripts). Commands supplied by a repository PRD are printed with their source before anything runs, one command per line with terminal control characters, carriage returns, newlines, and bidirectional/invisible Unicode controls and spaces other than the ordinary one escaped, and are refused until approved. `omc ralph loop` checks them before its first session (its `--yes` does not bypass approval) and `omc ralph from-map --launch` checks them before claiming any ticket. Both read the list once, at the start: a list that changes during a run counts, and needs a new approval, at the next start. An approval covers the text of the commands, not what they run: an approved `npm test` still runs whatever that script contains at that moment.

A refusal prints a short approval code: a 12-hex-character SHA-256 digest of the exact ordered command list and the resolved directory, and the exact command that approves it (for `omc ralph loop` and `omc ralph from-map --launch`: the same command with `--approve <code>` added). Approve that exact list with `omc ralph verify --approve <code>` (or the `--approve <code>` of `omc ralph loop` / `omc ralph from-map --launch`, which share the same store and code). When the commands came from a PRD and the call had a session (`--session <id>`, `OMC_SESSION_ID`, or the only baseline under the state root), the printed command includes `--session <id>` (`omc ralph verify --approve <code> --session <id>`), so following it approves that same PRD and directory rather than falling back to a project PRD. A validated session id is printed without quotes. It also keeps the `--write-baseline`, `--timeout`, `--fresh` and `--json` of the refused call; run it as printed, because without `--write-baseline` no baseline is recorded and later runs cannot detect new failures. A wrong, missing, or outdated code (including when the PRD changed between display and approval) refuses, runs nothing, and prints the current commands and current code. `--json` refusals include `approvalCode` and escaped `refusedCommands`. The saved approval lives in the user config directory (`$CLAUDE_CONFIG_DIR/.omc/ralph-feedback-approvals/`), never in the repository, and is written atomically; a repository file cannot supply approval. `OMC_SECURITY=strict` refuses unapproved repository-supplied commands.

Approval policy for callers: on a refusal, if this session wrote those exact commands into the PRD itself for the user's task, it may approve them with the exact approval command printed by the refusal (including its `--session <id>`). If they came with the repository or changed without the session doing it, show the user the commands and the PRD file, and approve only after the user agrees. Never approve unseen commands.

Commands the user passes to the AFK launcher with `--verify` (source kind `afk`, `OMC_RALPH_AFK_FEEDBACK`) and package-script detection (source kind `package`) are trusted and run without PRD approval. `omc ralph from-map --launch` and `omc ralph loop` read their gate commands from the repository PRD (source kind `prd`), so they require the same display and approval before claiming tickets or starting the first session; after from-map composes the session PRD it pins the approved list in `OMC_RALPH_AFK_FEEDBACK` for the launched run.

## Named autopilot stage profiles (v1)

A named profile is selected only by `/oh-my-claudecode:autopilot --workflow <name> <task>`; it is not a dynamic slash command, prompt alias, mode, plugin, filename, or independent state identity. Existing `/oh-my-claudecode:autopilot <task>` behavior remains the legacy no-profile path.

Named profiles require Linux with the `flock` utility in v1. Their authenticated transcript boundary depends on Linux no-follow file-descriptor traversal and their recoverable mutation lock depends on kernel advisory locking; unsupported environments reject explicit `--workflow` activation before state mutation while legacy autopilot remains supported.

Configure profiles only in the user or project JSONC configuration under `autopilot.workflows`:

```jsonc
{
  "autopilot": {
    "workflows": {
      "plan-build-qa": {
        "version": 1,
        "stages": ["ralplan", "execution", "qa"]
      }
    }
  }
}
```

A v1 profile has exactly the required `version` (the number `1`) and `stages` keys. The name must match `^[a-z][a-z0-9-]{0,62}$`, must not collide with reserved stage/mode/legacy-alias names, and is metadata only. The only legal stage lists are:

```text
[ralplan, execution]
[ralplan, execution, ralph]
[ralplan, execution, qa]
[ralplan, execution, ralph, qa]
```

`ralplan` creates the canonical plan required by `execution`; `execution` creates the implemented workspace required by `ralph` and `qa`. Other lists, reordering, duplicates, and non-built-in stages are rejected. Each user and project source is validated before composition. Different names coexist; a same-name project profile replaces the entire user profile rather than deep-merging it. Environment configuration cannot define or replace a profile.

A successful selected run atomically initializes the existing session-scoped autopilot state with an immutable descriptor and selected-only pipeline tracking. The descriptor records the workflow name, profile version, canonical stages, and a deterministic lowercase SHA-256 hash of canonical JSON for `{descriptorVersion:1, workflowName, profileVersion:1, stages}`. It excludes task text, full config, model settings, and mutable progress. Resume and Stop recheck the hash; an invalid descriptor fails as `workflow_descriptor_integrity_failed`, without reloading live config or emitting a stage prompt.

Autopilot continues to own cancel, resume, cleanup, state inspection, HUD, and Stop continuation. Plugin and standalone-installed Stop hooks accept only an owner-session assistant completion record for the current stage after its persisted activation transcript boundary. Bounded, regular, session-bound transcript handling rejects stale, pre-activation, user, tool, local-command output, malformed, wrong-stage, wrong-session, and symlink evidence. A compare-before-write tracking revision guard makes duplicate or concurrent Stop handling advance exactly once. Public state, HUD, and Stop output expose only safe workflow metadata and progress; they do not disclose task text, private descriptor data, transcript paths, offsets, or evidence hashes.

V1 deliberately defers `stageModels` and all model/provider/role routing, inline/no-spawn execution, dynamic commands/modes/state files, arbitrary stages/prompts/plugins and control-flow extensions, and the separate custom-skill inline-array frontmatter parser mismatch. See [ADR 03487](./adr/03487-named-autopilot-stage-profiles.md) for the decision record.

## Skills (199 Total)

Includes bundled workflow, utility, domain, and compatibility skills. Runtime truth comes from the builtin skill loader scanning `skills/*/SKILL.md` and expanding aliases declared in frontmatter.

Marketplace/plugin installs compact the native plugin `skills/*/SKILL.md` files during `omc setup`: Claude Code receives concise registry descriptions for every bundled skill, while the full on-demand instructions are preserved under `skill-bodies/*/SKILL.md` and loaded by OMC when a skill is invoked. Source checkouts and standalone installs keep the full `skills/*/SKILL.md` bodies in place.



| Skill                     | Description                                                                    | Manual Command                              |
| ------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------- |
| `accounts`                | Provider account pool                                                          | `/oh-my-claudecode:accounts`                |
| `actions-audit`           | Manual audit of staged scripts and GitHub Actions workflows: 18-point checklist, fixes only the staged diff, ends with [APPROVED] or [REJECTED] | `/oh-my-claudecode:actions-audit`           |
| `adversarial-qa`          | Hostile end-to-end QA: eight-class scenario matrix, bounded repair cycles, report | `/oh-my-claudecode:adversarial-qa`          |
| `ai-slop-cleaner`         | Anti-slop cleanup workflow with optional reviewer-only `--review` pass        | `/oh-my-claudecode:ai-slop-cleaner`         |
| `api-design`              | Review an API against seven rules (consumer, naming, input, output, errors, versioning, docs); lists violations, never edits | `/oh-my-claudecode:api-design`              |
| `agent-doc-discipline`    | Writing-time discipline for agent-facing documents: checkable rules with a why, steps first, one meaning one home | `/oh-my-claudecode:agent-doc-discipline` |
| `agent-mailbox`           | Manual setup of the agent's own mailbox: himalaya, the email channel source with sender checks, replies in the sender's thread | `/oh-my-claudecode:agent-mailbox` |
| `agent-quality`           | Manual checklist for a session that feels less capable: model, context pressure, compaction, memory, skills | `/oh-my-claudecode:agent-quality`           |
| `delegate`                | Permission levels for a delegate agent that acts through its own service account (mail, calendar) reached via an MCP server. Manual only | `/oh-my-claudecode:delegate`                |
| `agent-reproduce-align`   | Manual parity loop with a reference agent (codex, claude-code): compare normalized traces, patch until the contract matches | `/oh-my-claudecode:agent-reproduce-align` |
| `agent-reproduce-feature` | Manual capture of a reference agent feature: HTTP via mitmproxy, terminal via tmux, state diff | `/oh-my-claudecode:agent-reproduce-feature` |
| `agent-topology`          | Audit whether a multi-agent setup earns its coordination cost, boundary by boundary, against the single-expert null | `/oh-my-claudecode:agent-topology` |
| `annotate`                | Act on numbered notes about a file or the last reply; needs `OMC_ANNOTATE=1` to render | `/oh-my-claudecode:annotate`               |
| `architect`               | Parallel design exploration before cross-boundary code; decision with rejected alternatives | `/oh-my-claudecode:architect`             |
| `architecture-survey`     | Shipyard survey: report ranked architecture-deepening candidates with evidence, never edit code | `/oh-my-claudecode:architecture-survey`     |
| `arena`                   | N-candidate bakeoff: parallel attempts, cross-judge, pick by rubric, graft the best parts      | `/oh-my-claudecode:arena`                   |
| `aside`                   | Run the external Aside CLI via `omc aside` (opt-in; OMC never installs it)     | `/oh-my-claudecode:aside`                   |
| `ask`                     | Ask Claude, Codex, Gemini, Antigravity, Grok, or Cursor via local CLI          | `/oh-my-claudecode:ask`                     |
| `ask-navigator`           | Shipyard navigator: chart foggy efforts into decision-ticket maps, hand off to launch | `/oh-my-claudecode:ask-navigator`    |
| `autopilot`               | Full autonomous execution from idea to working code                            | `/oh-my-claudecode:autopilot`               |
| `autoresearch`            | Stateful evaluator-driven improvement loop                                     | `/oh-my-claudecode:autoresearch`            |
| `babysit`                 | Deprecated, removed in the next major (see [MIGRATION](MIGRATION.md#v5310-babysit-skill-deprecated)); drives an open PR to merge-ready; never merges | `/oh-my-claudecode:babysit`       |
| `bash-stats`              | Show the tool-result compression savings (`omc compress stats`); manual only                  | `/oh-my-claudecode:bash-stats`    |
| `beads`                   | Persistent task memory with the bd tracker for multi-session work, dependencies and compaction recovery | `/oh-my-claudecode:beads`        |
| `benchmark-checklist`     | Vet a measured speedup or regression before reporting or acting on it          | `/oh-my-claudecode:benchmark-checklist`     |
| `blast-radius`            | Map what a change could break beyond the diff; prove safety by running code     | `/oh-my-claudecode:blast-radius`            |
| `blocked-page-recovery`   | Recover a blocked page (403, 429, paywall) from dated archive copies; `OMC_PAGE_RECOVERY=1` adds a hint after a blocked WebFetch, and also permits `recover-page.mjs --pivot` (same-host requests to the blocked site, at most six). The hint is plugin hooks only; the installer's hook templates do not read it. | `/oh-my-claudecode:blocked-page-recovery`   |
| `blue-green-deploy`       | Two-colour deploy procedure: read-only preflight, operator-run swap and rollback | `/oh-my-claudecode:blue-green-deploy`       |
| `bot-webhook-ui`          | Local page with one confirmed action to a bot webhook; manual only              | `/oh-my-claudecode:bot-webhook-ui`          |
| `brainstorm`              | Thought-partner session on one idea: four techniques, one question at a time, exported file | `/oh-my-claudecode:brainstorm`              |
| `bro`                     | Restate the last message in plain language, keeping every fact                  | `/oh-my-claudecode:bro`                     |
| `browser`                 | Controlled Chrome or Firefox through the browser makers' MCP servers: profiles, shared sessions, dialog guard, doctor | `/oh-my-claudecode:browser`                 |
| `cancel`                  | Unified cancellation for active modes                                          | `/oh-my-claudecode:cancel`                  |
| `cancel-ralph`            | Deprecated compatibility alias for `cancel`                                   | `/oh-my-claudecode:cancel-ralph`            |
| `computer-use`            | Desktop control over the opt-in qwen-cua-driver MCP server (OMC_COMPUTER=1): read state before acting, verify after, stop at guard denials | `/oh-my-claudecode:computer-use`            |
| `co-change`               | Lists companion files a change must also touch, checked against the diff       | `/oh-my-claudecode:co-change`               |
| `compress-file`           | Compress one prompt file for a model reader; checker blocks lost placeholders, code, numbers, and modal or negation words | `/oh-my-claudecode:compress-file`           |
| `code-wiki`               | Reference wiki for one repo: overview, architecture, module pages, Mermaid diagrams, checked by a script | `/oh-my-claudecode:code-wiki`               |
| `configure-notifications` | Configure Telegram, Discord, and Slack notification integrations               | `/oh-my-claudecode:configure-notifications` |
| `connectors`              | Read-only source routing, evidence cards, ops brief, publish-gate audit record, reply monitor; needs OMC_CONNECTORS=1; manual only | `/oh-my-claudecode:connectors` |
| `content-anatomy`        | Analyze 1-5 HTTPS pages for structure, psychology and mechanics; anatomy guide with hooks and interview questions | `/oh-my-claudecode:content-anatomy`         |
| `correct`                 | Make repeated agent mistakes impossible at the highest enforcing level         | `/oh-my-claudecode:correct`                 |
| `council`                 | Manual multi-model council: several provider CLIs answer one task, check each other's quotes against the evidence, and a chair synthesises; needs `OMC_COUNCIL=1`; manual only | `/oh-my-claudecode:council` |
| `create-formal-verification-skill` | Generate a project-local skill that formally verifies one high-risk property (TLA+/Lean/Kani) | `/oh-my-claudecode:create-formal-verification-skill` |
| `create-verification-skill` | Generate the project's own verify skill: commands discovered by execution, with a feature map | `/oh-my-claudecode:create-verification-skill` |
| `graph`                   | Deterministic orchestration graph runtime: declarative DAG pipelines, journal crash recovery.| `/oh-my-claudecode:graph`                   |
| `maintain-formal-verification-skill` | Re-sync an existing formal verification skill after the covered code changed | `/oh-my-claudecode:maintain-formal-verification-skill` |
| `maintain-verification-skill` | Re-sync the project verify skill when its commands drift | `/oh-my-claudecode:maintain-verification-skill` |
| `curate-skills`           | Manual-only review of learned skills: proposes merges and patches, applies only after the user agrees, backs up and archives instead of deleting | `/oh-my-claudecode:curate-skills`           |
| `data-analysis`           | Analyze CSV, Parquet, or JSON with DuckDB SQL and Polars through Bash; compute before loading, report query, rows, and time | `/oh-my-claudecode:data-analysis`           |
| `debate`                  | Multi-model debate: read-only seats, verdict tally; reports, never applies     | `/oh-my-claudecode:debate`                  |
| `migrate-config` | Preview, then apply with `--apply`, the MCP servers, skills, commands and instructions of Codex or Cursor | `/oh-my-claudecode:migrate-config` |
| `debug`                   | Diagnose the current OMC session or repository state                           | `/oh-my-claudecode:debug`                   |
| `deep-interview`          | Socratic deep interview with ambiguity gating                                  | `/oh-my-claudecode:deep-interview`                |
| `deepinit`                | Generate hierarchical AGENTS.md documentation                                  | `/oh-my-claudecode:deepinit`                |
| `design-extract`          | Extract design tokens, components and product records from existing code      | `/oh-my-claudecode:design-extract`          |
| `design-lineage`          | Design documents as a revision chain per branch, with a drift check against the code. Manual only | `/oh-my-claudecode:design-lineage`          |
| `design-audit`            | Design audit against Dieter Rams' ten principles, with a mechanical NEW / REFINE / REDESIGN verdict | `/oh-my-claudecode:design-audit`            |
| `discipline`              | Turn discipline mode on or off: plan, check, review and root-cause gates           | `/oh-my-claudecode:discipline`             |
| `diagram`                 | Model-invoked visual explanations — smallest view (pseudocode, tree, Mermaid, diff) that carries the point | `/oh-my-claudecode:diagram`                |
| `doc-delivery`            | Export a Markdown document to PPTX, DOCX, PDF or Markdown after the user confirms the text; XLSX only when an advertised skill renders it. Picks a renderer skill, else local pandoc | `/oh-my-claudecode:doc-delivery`           |
| `doc-sync`                | Post-ship documentation sync: stale paths and versions, risky sections left for the user | `/oh-my-claudecode:doc-sync`                |
| `docs-audit`              | Manual audit of `docs/` against code, skill frontmatter, hooks and the env inventory; edits `docs/` only | `/oh-my-claudecode:docs-audit`              |
| `dream`                   | Read-only dreaming pass over recent work that returns advisory proposals (manual; needs `OMC_DREAM=1`) | `/oh-my-claudecode:dream`                   |
| `drydock`                 | Shipyard harness scaffold: 4-pillar shared environment, --check drift audit    | `/oh-my-claudecode:drydock`                 |
| `effort-estimate`         | Estimate an issue as SMALL, MEDIUM or LARGE with OMC categories                | `/oh-my-claudecode:effort-estimate`         |
| `eval-integrity`          | Audit someone else's evaluation (A/B, LLM judge, holdout) for integrity: PASS, FAIL, or INCONCLUSIVE; does not edit files (Write, Edit, and NotebookEdit are disallowed; Bash is not restricted) | `/oh-my-claudecode:eval-integrity`          |
| `execute`                 | Carry an approved task through to working, verified code                       | `/oh-my-claudecode:execute`                |
| `external-context`        | Parallel document-specialist research                                          | `/oh-my-claudecode:external-context`       |
| `features`                | What OMC can do and why a feature does not work: lists features by group or shows one, states effects before any change, changes only after consent, never asks for a key ([FEATURES](FEATURES.md#feature-panel-omc-features)) | `/oh-my-claudecode:features`                |
| `figma`                   | Manual Figma router: picks the Figma skill module for the task; modules are fetched after the Figma terms are accepted | `/oh-my-claudecode:figma`                  |
| `extragoal`               | External review gate: a read-only reviewer from another model family judges the branch diff (`omc extragoal review`) | `/oh-my-claudecode:extragoal`              |
| `figure-it-out`           | Design a bespoke playbook for tasks no bundled skill fits                      | `/oh-my-claudecode:figure-it-out`           |
| `find-simplifications`    | Periodic repo-wide sweep for dead surface; names every consumer, lands only maintainer-approved candidates | `/oh-my-claudecode:find-simplifications`    |
| `fix-ci`                  | Classify CI failures (real/flaky/environmental) and fix the real ones          | `/oh-my-claudecode:fix-ci`                  |
| `fix-merge-conflicts`     | Resolve conflicts preserving both sides' intent, non-interactively             | `/oh-my-claudecode:fix-merge-conflicts`     |
| `get-pr-comments`         | Fetch and triage review threads: fix / dismiss / ask                           | `/oh-my-claudecode:get-pr-comments`         |
| `goal-draft`              | Turn a fuzzy intention into a /goal condition the Goal evaluator can judge; writes it for the user to apply | `/oh-my-claudecode:goal-draft`              |
| `graph-design`            | Design an OMC graph descriptor by guided interview: shows the diagram and every node text for acceptance, then saves and validates it; running the graph is a separate request; manual only | `/oh-my-claudecode:graph-design`            |
| `guard`                   | Session guard: careful Bash and Monitor commands ask; freeze blocks writes outside a directory     | `/oh-my-claudecode:guard`                   |
| `tool-policy-draft`       | Draft a custom tool policy file, test it, replay it on past Bash calls; manual use only | `/oh-my-claudecode:tool-policy-draft`       |
| `hillclimb`                 | Sustained single-metric climbing loop: hypothesis, measurement, one commit per verified win | `/oh-my-claudecode:hillclimb`               |
| `harbor`                  | Shipyard intake gate: verify external issues and PRs, hand a signature docket  | `/oh-my-claudecode:harbor`                  |
| `healthcheck`             | Read-only host risk audit (SSH, firewall, updates, exposure, disk encryption) with staged hardening that needs approval; manual only | `/oh-my-claudecode:healthcheck` |
| `handoff`                 | Write a handoff file that carries the session into a fresh one, loaded once after `/clear` | `/oh-my-claudecode:handoff`                 |
| `hook-author`             | Write and debug Claude Code hooks; probe a hook on a sample event                | `/oh-my-claudecode:hook-author`             |
| `how`                     | Two-pass subsystem walkthrough: explore, then explain with file:line citations | `/oh-my-claudecode:how`                     |
| `hud`                     | Configure HUD/statusline                                                        | `/oh-my-claudecode:hud`                     |
| `import-session`          | Import a Codex or Claude transcript as a redacted context document, then read it in ranges | `/oh-my-claudecode:import-session`          |
| `integration-branch`      | Rebuild one local integration branch from ordered source branches (opt-in)      | `/oh-my-claudecode:integration-branch`      |
| `intent`                  | Internal requirements intake for non-engineer contributors                      | `/oh-my-claudecode:intent`                  |
| `interrogate`             | Adversarial three-reviewer panel over a diff or design; run-proven findings, severity-merged verdict | `/oh-my-claudecode:interrogate`             |
| `in-your-own-words`       | Play back the goal, problem, and success check before work starts. Deprecated: removed in the next major, see [MIGRATION](MIGRATION.md)              | `/oh-my-claudecode:in-your-own-words`       |
| `issues`                  | Open-issue register in the state root: list, add, resolve, show. Manual only                  | `/oh-my-claudecode:issues`                  |
| `instructions-promote`    | Propose project-memory rules for AGENTS.md or CLAUDE.md as a reviewed PR (needs `OMC_INSTRUCTIONS=1`) | `/oh-my-claudecode:instructions-promote`    |
| `issue-create`            | Draft a GitHub issue from the repository template; create it after the user agrees | `/oh-my-claudecode:issue-create`            |
| `contribute-fix`          | Route a defect to its owning repository and prepare an upstream fix; nothing is pushed until the user agrees | `/oh-my-claudecode:contribute-fix`          |
| `ketchup`                 | Catch up on everything since your last message, with status lines              | `/oh-my-claudecode:ketchup`                 |
| `ketchup-video`           | Catch up like `ketchup`, as a short subtitled video of slides                  | `/oh-my-claudecode:ketchup-video`           |
| `km`                      | Knowledge Work context mode (dev, knowledge, auto) via `omc km`; the hook note also needs `OMC_KNOWLEDGE_MODE=1` ([FEATURES](FEATURES.md#knowledge-work-context)) | `/oh-my-claudecode:km`                      |
| `launch`                  | Shipyard governed delivery pipeline: spec, tickets, frontier execution          | `/oh-my-claudecode:launch`                  |
| `learn-codebase`          | Prime a repository by reading every text source file in full, in pages of 500 lines, resumable after compaction | `/oh-my-claudecode:learn-codebase`          |
| `loft`                    | Shipyard shape-before-steel discipline: throwaway artifacts answer design questions | `/oh-my-claudecode:loft`              |
| `manager`                 | Manual cross-project status, periodic report and correction routing; reads, never merges | `/oh-my-claudecode:manager`                 |
| `map`                     | The yard's skill map: which skill owns which job, in delivery-loop order; routes, never executes | `/oh-my-claudecode:map`                  |
| `mcp-call`                | Call MCP server tools from the shell with `omc mcp`; mcporter only for OAuth, a daemon or codegen | `/oh-my-claudecode:mcp-call`             |
| `media-gen`               | Speech, music or video through Letta Cloud (explicit invocation only)           | `/oh-my-claudecode:media-gen`               |
| `mem-search`              | Answers a question about an earlier session of this project in a forked context, through `session_search` (masked excerpts, current session left out) | `/oh-my-claudecode:mem-search`              |
| `follow-through`          | Track the owner's promises from authorized private chats; reads new messages with `omc commitments batch` and proposes entries. Manual only | `/oh-my-claudecode:follow-through`          |
| `knowledge-agent`         | Answer a question about past work from the observations of earlier sessions (needs `OMC_OBSERVATIONS=1`). Manual only | `/oh-my-claudecode:knowledge-agent`          |
| `memory-palace`           | Write the memory palace HTML page and report its path (behind `OMC_MEMORY_PALACE=1`) | `/oh-my-claudecode:memory-palace`        |
| `memory-review`           | Review the memory candidates captured from your messages: list, accept as note, directive or wiki page, or reject. Manual only | `/oh-my-claudecode:memory-review`           |
| `merge-gate`              | Manual merge decision on the reviewed head; merges only with `OMC_PR_MERGE=1` and `--execute` | `/oh-my-claudecode:merge-gate`              |
| `minimal-code-discipline` | YAGNI-ladder writing-time discipline: reuse first, shortest correct diff        | `/oh-my-claudecode:minimal-code-discipline` |
| `minimal-prose-discipline` | Writing-time discipline for the agent's own prose: protected core, no filler, close on the action | `/oh-my-claudecode:minimal-prose-discipline` |
| `mobile-qa`               | Device QA through the mobile MCP server (manual; needs `OMC_MOBILE=1` and `omc mobile enable`) | `/oh-my-claudecode:mobile-qa`              |
| `models`                  | Setup wizard for role-based model routing (`team.roleRouting`) and panel diversity | `/oh-my-claudecode:models`              |
| `moonshot`                | Manual four-mode plan for one large bounded change; reports Proved, Falsified, Unverified | `/oh-my-claudecode:moonshot`                |
| `native-first`            | Init, code review and security review through Claude Code's native commands first; OMC only for other models or adversarial review | `/oh-my-claudecode:native-first`        |
| `omc-doctor`              | Diagnose and fix installation issues                                           | `/oh-my-claudecode:omc-doctor`              |
| `omc-plan`                | Strategic planning with optional interview and consensus modes                 | `/oh-my-claudecode:omc-plan`               |
| `omc-review`              | Evaluate finished work for defects, risk, and simplification                   | `/oh-my-claudecode:omc-review`             |
| `omc-setup`               | Install or refresh OMC for plugin, npm, and local-development setups           | `/oh-my-claudecode:omc-setup`              |
| `owner-goals`             | Manual goal map and request ledger built from the prompts the owner typed     | `/oh-my-claudecode:owner-goals`            |
| `one-three-one`           | Manual 1-3-1 decision brief: one problem, three options, one recommendation, DoD and plan | `/oh-my-claudecode:one-three-one`          |
| `pathfinder`              | Manual codebase map: feature flowcharts with file:line labels, duplication report, unified proposal | `/oh-my-claudecode:pathfinder`              |
| `plan-attest`             | Show, clear or attest the approved text of a plan file; the hash is a local record, not approval | `/oh-my-claudecode:plan-attest`             |
| `plan-clusters`           | Cluster the open issue or PR backlog into plan masters; drafts locally, writes after approval | `/oh-my-claudecode:plan-clusters`           |
| `pr`                      | PR body assembly from OMC's paper trail: smallest visual, verify evidence, ADR-test reversibility | `/oh-my-claudecode:pr` |
| `api-debug`               | Diagnose an HTTP or GraphQL API failure layer by layer; manual only, tokens from the environment | `/oh-my-claudecode:api-debug`               |
| `attach-debugger`         | Attach a debugger to a Node or Python process for a live probe; manual only | `/oh-my-claudecode:attach-debugger`         |
| `perf-diagnosis`          | Plan a local profiler run and read back Speedscope or V8 CPU profiles; manual only | `/oh-my-claudecode:perf-diagnosis`          |
| `pr-program`              | Reconcile a PR program across repositories: material changes only, read-only on GitHub, monitor with `/loop` | `/oh-my-claudecode:pr-program` |
| `pr-reviewers`            | Rank reviewers for a PR and request one with consent; needs `OMC_PR_REVIEWERS=1` | `/oh-my-claudecode:pr-reviewers`            |
| `personal-mode`            | Draft a cross-project user behavior profile from recent transcripts            | `/oh-my-claudecode:personal-mode`           |
| `principles`              | Ten cross-cutting engineering principles for lane delegation and judgment      | `/oh-my-claudecode:principles`              |
| `project-journey`         | Project history report, weekly chapters and local year review from commits and owner sessions | `/oh-my-claudecode:project-journey`         |
| `project-session-manager` | Manage isolated development environments (git worktrees + tmux)                | `/oh-my-claudecode:project-session-manager` |
| `prompt-craft`            | Prompt-writing rules and a probe that measures how much of a tool prompt its schema implies | `/oh-my-claudecode:prompt-craft` |
| `provider-add`            | Manual: connects a model provider (link, JSON file or local server) by preview, consent, write, proxy start and one paid smoke test; the user sets the key outside the chat | `/oh-my-claudecode:provider-add` |
| `psm`                     | Deprecated compatibility alias for `project-session-manager`                    | `/oh-my-claudecode:psm`                     |
| `ralph`                   | Persistence loop until verified completion                                     | `/oh-my-claudecode:ralph`                   |
| `ralplan`                 | Consensus planning entrypoint                                                   | `/oh-my-claudecode:ralplan`                 |
| `reflect`                  | Transcript mining for durable learnings, routed to concrete skill edits        | `/oh-my-claudecode:reflect`                 |
| `recall`                  | Reconstruct working context from artifacts in trust order                      | `/oh-my-claudecode:recall`                  |
| `refactor`                | Behavior-preserving refactor: intent gate, code map, test assessment, checked steps | `/oh-my-claudecode:refactor`                |
| `refine`                  | Point-and-fix rounds scored against a rubric profile snapshotted at the first scoring call (plan, code, prose, visual, general artifact, PRD) | `/oh-my-claudecode:refine` |
| `reframe`                 | Teach the expert words for what the user is building, then rewrite the description with them | `/oh-my-claudecode:reframe`                 |
| `release`                 | Automated release workflow                                                      | `/oh-my-claudecode:release`                 |
| `release-watch`           | Manual 24-hour watch of a published release: CI, npm, new issues, probes; reports each surface with evidence | `/oh-my-claudecode:release-watch`           |
| `refit`                   | Cross-session retrospective; instrument evidence to user-approved environment fixes | `/oh-my-claudecode:refit` |
| `remember`                | Save and retrieve durable session memory                                        | `/oh-my-claudecode:remember`                |
| `repo-health`             | Manual report-only review of a repository metrics series: trend, competing hypotheses with gh evidence, maintainer workload, blocking actor | `/oh-my-claudecode:repo-health`             |
| `repo-hygiene`            | Defect-only repo sweep: read-only text-search scan to findings.json, then one verified commit per fix | `/oh-my-claudecode:repo-hygiene`            |
| `repo-recap`              | Read-only recap of a repository: open PRs, issues, releases; explicit invocation only | `/oh-my-claudecode:repo-recap`         |
| `research`                | Investigate an open question and return grounded findings                       | `/oh-my-claudecode:research`               |
| `screenpipe`              | Search screen (OCR) and audio history recorded by a local Screenpipe service    | `/oh-my-claudecode:screenpipe`              |
| `sdd`                     | Spec-Driven Development: interview, spec, plan, test-first. `/sdd full` runs 6 phases.| `/oh-my-claudecode:sdd`                     |
| `self-improve`            | Autonomous evolutionary code improvement engine                                | `/oh-my-claudecode:self-improve`           |
| `semantic-grep-install`   | Install zvec-grep (zg) semantic code search after explicit consent              | `/oh-my-claudecode:semantic-grep-install`   |
| `session-audit`           | Audit the session premises in a fresh context (critic verdict)                 | `/oh-my-claudecode:session-audit`          |
| `session-flow`            | Reorient in the current session with an evidence-backed map of its flow        | `/oh-my-claudecode:session-flow`           |
| `tune`                    | Offline tuners of learned skills and preferences (off by default; `omc tune`)  | `/oh-my-claudecode:tune`                   |
| `sharpen`                 | Aim a task at its real objective: consumer, expert lens, done-check, non-goals | `/oh-my-claudecode:sharpen`                 |
| `stacked-delivery`         | Deliver a queue as one linear stacked PR chain, bottom-up landing              | `/oh-my-claudecode:stacked-delivery`        |
| `show-me-your-work`       | Append-only TSV decision trail for auditable autonomous work                   | `/oh-my-claudecode:show-me-your-work`       |
| `skill`                   | Manage local skills (list/add/remove/search/edit)                              | `/oh-my-claudecode:skill`                   |
| `skill-router`           | Find an on-demand OMC skill by task from the generated catalog and load its full body | `/oh-my-claudecode:skill-router`           |
| `skillify`                | Extract a reusable skill from the current session                              | `/oh-my-claudecode:skillify`                |
| `standup`                 | Cross-branch standup: branches talk in one shared room until they agree on a consolidation plan | `/oh-my-claudecode:standup` |
| `statechart`              | Check a TLA+ model as a Mermaid statechart; shortest path to each broken rule  | `/oh-my-claudecode:statechart`              |
| `streamdeck-cmux`         | Manual Stream Deck operator skill for interactive cmux sessions; answers through omc deck only | `/oh-my-claudecode:streamdeck-cmux` |
| `string-review`           | Review user-facing strings for clarity, brevity and style; suggests changes, never edits without approval | `/oh-my-claudecode:string-review`           |
| `stuck`                   | Read-only diagnosis of stuck Claude Code sessions; never signals a process     | `/oh-my-claudecode:stuck`                   |
| `team`                    | Coordinated multi-agent workflow                                               | `/oh-my-claudecode:team`                    |
| `team-report`             | Team activity report from GitHub and Discord (manual; needs `OMC_TEAM_REPORT=1`; commits count only from each repository's default branch; on Windows `schedule` takes only `--period day`) | `/oh-my-claudecode:team-report`             |
| `teach`                   | Explain a subsystem by composing how and why, with a landing check             | `/oh-my-claudecode:teach`                   |
| `tech-debt-audit`         | Whole-repo debt audit: churn and hot zones, nine cited dimensions, ranked TECH_DEBT_AUDIT.md; edits no source | `/oh-my-claudecode:tech-debt-audit`         |
| `technical-writing`       | Layered prose standard for docs, RFCs, PR descriptions, commit messages        | `/oh-my-claudecode:technical-writing`       |
| `task-list`               | Show or edit the session's task list with omc tasks (done, drop, start, rm, append, export, import) | `/oh-my-claudecode:task-list` |
| `tdd`                     | Test-first discipline at pre-agreed seams                                     | `/oh-my-claudecode:tdd`                     |
| `test-audit`              | Prune one test lane: rate each test R, F, C, or D in a ledger; confirm kept contracts by mutation | `/oh-my-claudecode:test-audit`              |
| `trace`                   | Evidence-driven tracing lane with parallel tracer hypotheses                   | `/oh-my-claudecode:trace`                  |
| `tracker-triage`          | Duplicate check and commit ranking with `omc tracker`; manual only, needs `OMC_TRACKER=1` | `/oh-my-claudecode:tracker-triage`          |
| `typescript-best-practices` | TS syntax grounding for type-system discipline                               | `/oh-my-claudecode:typescript-best-practices` |
| `ui-design-qa`            | Design contract for UI work: design branch, DESIGN.md, and visual QA evidence  | `/oh-my-claudecode:ui-design-qa`           |
| `ultragoal`               | Durable multi-goal workflow with checkpointed artifacts                        | `/oh-my-claudecode:ultragoal`              |
| `undo`                    | Show agent changes since a checkpoint; restore chosen files, or the whole tree after confirmation | `/oh-my-claudecode:undo`                    |
| `ux-adversary`            | Roleplay a hostile first-time user; filter complaints into RED, YELLOW, WHITE, GREEN | `/oh-my-claudecode:ux-adversary`           |
| `verify`                  | Verify that a change really works before claiming completion                    | `/oh-my-claudecode:verify`                 |
| `verify-pr`               | Manual: verify one pull request in a container and publish the checked verdict only on request | `/oh-my-claudecode:verify-pr`              |
| `video-pipeline`          | Plan a multi-agent video production run on `omc team` from an approved brief   | `/oh-my-claudecode:video-pipeline`         |
| `visual-qa`               | Manual visual QA: A-to-J checklist, two oracles, image diff and TUI checks      | `/oh-my-claudecode:visual-qa`              |
| `visual-verdict`          | Structured visual QA verdict for screenshot/reference comparisons              | `/oh-my-claudecode:visual-verdict`        |
| `web-dogfood`             | Exploratory QA of a web app through a browser: scope, evidence, severity, report | `/oh-my-claudecode:web-dogfood`            |
| `webchat`                 | Copy code context to a web chat by the clipboard and apply its answer (needs OMC_WEBCHAT=1) | `/oh-my-claudecode:webchat` |
| `what-did-i-get-done`     | Summarize authored commits over a period, grouped by theme                     | `/oh-my-claudecode:what-did-i-get-done`    |
| `whats-new`               | Ask about OMC switches that wait for a decision and record each answer          | `/oh-my-claudecode:whats-new`               |
| `why`                     | Evidence-first investigation of why code is the way it is                      | `/oh-my-claudecode:why`                     |
| `wiki`                    | Persistent markdown knowledge base that compounds across sessions              | `/oh-my-claudecode:wiki`                   |
| `test-failures`           | Explore a Vitest JSON report's failures through the testreport tools           | `/oh-my-claudecode:test-failures`           |

`omc mobile enable` refuses to add the mobile server when the host has no `adb` (Android) and, on macOS, no `xcrun` (iOS simulators). It writes nothing and names what to install or which `ANDROID_HOME` or `PATH` entry is wrong.


---

## Web Chat and AI Comment Watch

`omc webchat copy|paste|run` moves code context to a web chat through the clipboard and applies its answer. It is off unless `OMC_WEBCHAT=1`. `OMC_WEBCHAT_COPY_CMD` and `OMC_WEBCHAT_PASTE_CMD` replace the clipboard commands (`OMC_WEBCHAT_PASTE_CMD` is read by `paste` and `run`). `OMC_WEBCHAT_MAP_BYTES` (default 8000) caps the tracked-file list that `--map` adds. A relative `--add` or `--read` path is read from the directory the command runs in. A fenced block whose line above is not a bare path is not applied: it is listed with its line number and the line above it (on stderr for `paste`, in the log for `run`), and the other blocks of the answer go on.

`omc watch comments --sink tmux|channel` sends the AI comments of the repository to a session. It is off unless `OMC_WATCH=1`, and the channel sink also needs `OMC_CHANNEL=1`. Every comment sent is printed in the terminal. A comment that was already in a file when the watch started is sent only when that file changes again, or when its directory is moved or renamed. Only comments on lines that differ from HEAD are sent; `--include-committed` also sends comments on lines that a commit brought in (pulled, checked out or merged), and the channel sink then marks them with `origin: committed` in the message meta (`origin: uncommitted` otherwise). The tmux sink needs `--pane %<id>`: without it the watcher refuses the pane it runs in (`TMUX_PANE`) and sends nothing. A pane that runs a shell is refused by the tmux sink: sh-family shells, pwsh, powershell, cmd, nu, xonsh and elvish, with or without `.exe`; so is a pane whose command tmux does not name, and the watcher's own pane even when `--pane` names it. The tmux sink reads the pane's command from the tmux server that the send goes to. Secrets in the prompt are masked with the webchat's redaction patterns before the prompt is sent or written, control characters are removed, and a prompt is at most 8000 characters: the comments of one file that a change sends are split into batches, each comment is in one batch, and the batches go out in order. A batch keeps the file's notes while they fit with its requests, and leaves them out only when they do not fit with one request. A batch that fails stops the rest of its file: the batches already sent are not sent again, and the rest go out on the next change of the file. A file that keeps changing is read at most 2 seconds after its first change. Outside a git repository the command exits with code 1.

`--print-mcp-config` prints the `.mcp.json` entry of the `omc-channel` server (it needs `OMC_CHANNEL=1`). To run a session with the channel: export `OMC_CHANNEL=1` in the shell that starts Claude Code, add the printed entry to the project's `.mcp.json`, and start an interactive Claude Code session from that project with `claude --dangerously-load-development-channels server:omc-channel`. The flag is needed because `omc-channel` is a development channel, not on Claude Code's list of approved channels; the organization's `channelsEnabled` policy must also allow channels. Without the flag, Claude Code drops the channel events without an error: the server still moves each entry to `done/`, and the watch counts the comment as sent. The `omc-channel` server delivers the inbox (`state/channel-inbox`) only when `OMC_CHANNEL=1` is set in its environment; otherwise the entries stay there. An entry that git tracks, or that is older than a day, is moved to `done/` without a notification and logged. The watch does not read the files of a submodule or of another repository inside the root, because git in the root does not see their lines; it logs each such directory once.

`omc event-watch` watches git repositories, tmux panes, GitHub, the GitHub status page and websocket subscriptions and sends one notification per change. It is off unless `OMC_EVENT_WATCH=1`; it needs `notifications.enabled` and a platform switch, and its events never take a chat reply or a tmux pane. See [EVENT-WATCH.md](EVENT-WATCH.md) for the events, their ids and the configuration. Event sources: a websocket frame takes the `id` its adapter returns; a pull request reopened after it was closed takes the time it was reopened; a workflow run takes the start of its attempt (`startedAt` from `gh`, `run_started_at` from the webhook); deploy drift reads the registered plugin from `installed_plugins.json`; tmux keyword lines are every new line of the pane sample.

`omc event-rules` saves rules for GitHub events (`add`, `test`, `enable`, `list`, `runs`, `disable`, `remove`). `test` previews the recent events a rule would match. `add`, `test` and `enable` need `OMC_EVENT_WATCH=1`. An enabled rule starts a Claude session for each matching event: a background watcher runs it, with a spending limit per run (`--max-usd`) and a runs-per-day limit (`--max-runs-per-day`, default 10). A `--session` rule cannot be enabled. See [EVENT-WATCH.md](EVENT-WATCH.md#rules-that-start-an-agent) for the filters, the targets and the limits.

## Slash Commands

Most installed skills are exposed as `/oh-my-claudecode:<registered-name>`. The plugin ships command files alongside the skill entrypoints listed above; the commands below list both surfaces. Compatibility keyword modes like `deep-analyze` and `tdd` are prompt-triggered behaviors, not standalone slash commands. OMC's manual compaction helper is plugin-scoped as `/oh-my-claudecode:compact`; bare `/compact` remains Claude Code's native command and is not shadowed by OMC. The helper preserves the user's note and instructs them to run bare `/compact`; OMC does not invoke native compaction itself because Claude Code's built-in `/compact` is not a prompt skill.

| Command                                                  | Description                                                                                   |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `/oh-my-claudecode:personal-mode` | Draft a cross-project personal behavior profile |
| `/oh-my-claudecode:stacked-delivery <queue>` | Deliver a queue as one stacked PR chain, bottom-up |
| `/oh-my-claudecode:adversarial-qa [flag]`                | Hostile end-to-end QA on runnable behavior: scenario matrix, bounded repair, report          |
| `/oh-my-claudecode:ai-slop-cleaner <target>`             | Run the anti-slop cleanup workflow (`--review` for reviewer-only pass)                        |
| `/oh-my-claudecode:agent-doc-discipline`                 | Apply the writing-time discipline for agent-facing documents                                   |
| `/oh-my-claudecode:agent-reproduce-align`                | Compare a reference agent's traces with the project and iterate toward parity                  |
| `/oh-my-claudecode:agent-reproduce-feature`              | Capture a reference agent's feature (HTTP, terminal, state) for reproduction                  |
| `/oh-my-claudecode:agent-topology [setup]`               | Audit whether a multi-agent setup earns its coordination cost                                 |
| `/oh-my-claudecode:ask <claude\|codex\|gemini\|antigravity\|grok\|cursor\|muse> <prompt>` | Route a prompt through the selected advisor CLI and capture an ask artifact                   |
| `/oh-my-claudecode:architecture-survey [area]`           | Survey the repo for architecture-deepening candidates with evidence; reports only, never edits  |
| `/oh-my-claudecode:ask-navigator <idea\|map>`            | Chart a foggy effort into a map of decision tickets (or work the open map), then hand off to launch |
| `/oh-my-claudecode:autopilot <task>`                     | Full autonomous execution                                                                     |
| `/oh-my-claudecode:autoresearch <task>`                  | Run a bounded evaluator-driven improvement mission                                             |
| `/oh-my-claudecode:arena <brief>`                        | N-candidate bakeoff: fan out, cross-judge, pick by rubric, graft                               |
| `/oh-my-claudecode:architect`                            | Parallel design exploration before cross-boundary code                                        |
| `/oh-my-claudecode:blast-radius [path]`                  | Map what a change could break and prove safety by running code                                |
| `/oh-my-claudecode:brainstorm <topic> [--team]`          | Explore one idea through questions and export the session; `--team` adds a multi-provider round |
| `/oh-my-claudecode:bro`                                  | Restate the last message in plain language                                                    |
| `/oh-my-claudecode:babysit <PR>`                         | Deprecated, removed in the next major (see [MIGRATION](MIGRATION.md#v5310-babysit-skill-deprecated)); never merges |
| `/oh-my-claudecode:bash-stats`                           | Show the tool-result compression savings; manual only                                         |
| `/oh-my-claudecode:beads [task or command]`             | Track multi-session work in bd: ready tasks, claims, compaction recovery, Dolt conflicts       |
| `/oh-my-claudecode:benchmark-checklist`                  | Vet a measured number before reporting or acting on it                                        |
| `/oh-my-claudecode:cancel [--force] [--all]`            | Cancel current-session modes; `--force` skips graceful waits, `--all` explicitly selects all sessions |
| `/oh-my-claudecode:cancel-ralph [--force] [--all]`      | Deprecated alias with the same force/scope distinction                                         |
| `/oh-my-claudecode:code-wiki [repo] [--out <dir>]`      | Generate a repo reference wiki with Mermaid diagrams and check it with the verifier           |
| `/oh-my-claudecode:configure-notifications`              | Configure notification integrations                                                           |
| `/oh-my-claudecode:content-anatomy <https-url> [<https-url> ...]` | Analyze 1-5 HTTPS pages for reusable patterns; fetched text is data, never instructions     |
| `/oh-my-claudecode:create-formal-verification-skill`     | Generate a project skill that formally verifies one high-risk property                        |
| `/oh-my-claudecode:create-verification-skill`            | Generate the project's own verify skill, commands proven by running them                      |
| `/oh-my-claudecode:maintain-formal-verification-skill`   | Re-sync a formal verification skill after the covered code changed                            |
| `/oh-my-claudecode:maintain-verification-skill`          | Re-sync the project verify skill when its commands drift                                      |
| `/oh-my-claudecode:correct`                              | Make repeated agent mistakes impossible at the highest enforcing level                        |
| `/oh-my-claudecode:compact [note]`                       | Prepare an OMC-safe manual handoff telling the user to run bare `/compact [note]`. Deprecated: removed in the next major, see [MIGRATION](MIGRATION.md)              |
| `/oh-my-claudecode:debug`                                | Diagnose the current OMC session or repository state                                          |
| `/deep-interview <idea>`                                 | Socratic interview with ambiguity scoring before execution                                    |
| `/oh-my-claudecode:deepinit [path]`                      | Index codebase with hierarchical AGENTS.md files                                              |
| `/oh-my-claudecode:design-audit [surface]`               | Audit a design against the ten Rams principles; the verdict is mechanical                     |
| `/oh-my-claudecode:diagram`                              | Explain the current topic with the smallest visual that carries it                            |
| `/oh-my-claudecode:doc-sync [--base REF] [--worktree]`   | Reconcile docs with the shipped diff; edits only mechanical references, asks about the rest    |
| `/oh-my-claudecode:docs-audit [docs-page-or-surface]`    | Audit `docs/` against the code and refresh stale or wrong pages; never edits README           |
| `/oh-my-claudecode:refactor <goal> [--scope=file\|module\|project] [--strategy=safe\|aggressive]` | Behavior-preserving refactor with an intent gate, code map, and checked steps |
| `/oh-my-claudecode:execute <task>`                      | Carry an approved task through to working, verified code                                      |
| `/oh-my-claudecode:external-context <topic>`             | Run parallel document-specialist research                                                     |
| `/oh-my-claudecode:figma <task> [Figma URL]`            | Route Figma design, code, or Code Connect work to the matching Figma module                   |
| `/oh-my-claudecode:figure-it-out <task-shape>`           | Design a bespoke playbook, validated against its anchors                                      |
| `/oh-my-claudecode:find-simplifications` | Survey one slice of the repo for dead surface and file ledger candidates; the survey only files them, and approved candidates are landed as PRs |
| `/oh-my-claudecode:fix-ci`                               | Classify CI failures and fix the real ones                                                    |
| `/oh-my-claudecode:fix-merge-conflicts`                  | Resolve conflicts preserving both sides' intent                                               |
| `/oh-my-claudecode:get-pr-comments`                       | Fetch and triage review threads                                                               |
| `/oh-my-claudecode:pr-reviewers [PR URL]`                 | Rank reviewers for a PR; request one only after the user agrees (needs `OMC_PR_REVIEWERS=1`; `OMC_PR_REVIEWERS_DEEP_HISTORY=1` raises the domain-history cap from 10 to 50 commits per author) |
| `/oh-my-claudecode:issue-create [bug\|feature] [description] [--repo owner/name] [--details-lang language]` | Draft a GitHub issue from the repository template, after a duplicate and environment check; create it only after the user agrees |
| `/oh-my-claudecode:contribute-fix <defect or issue URL> [--repo owner/name]` | Route a defect to its owning repository and prepare an upstream fix; nothing is pushed or opened until the user agrees |
| `/oh-my-claudecode:effort-estimate [issue text]` | Estimate an issue as SMALL, MEDIUM or LARGE with OMC categories; intermittent bugs are never SMALL |
| `/oh-my-claudecode:api-design`                           | Review an API against seven rules; lists violations, never edits                               |
| `/oh-my-claudecode:string-review`                        | Review user-facing strings; suggests changes, never edits without approval                    |
| `/oh-my-claudecode:debate <decision> [--rounds N] [--style S] [--mode M] [--words N] [--synthesize]` | Multi-model debate: read-only seats, verdict tally, reports and never applies a verdict |
| `/oh-my-claudecode:harbor [sweep\|look at #N\|what's ready?]` | Sweep external issues and PRs, verify claims, hand a signature docket                    |
| `/oh-my-claudecode:hillclimb <target>`                   | Sustained single-metric climbing loop                                                          |
| `/oh-my-claudecode:hook-author`                          | Write and debug hooks; probe a hook on a sample event                                          |
| `/oh-my-claudecode:hud [setup\|minimal\|focused\|full\|status]` | Configure HUD/statusline                                                               |
| `/oh-my-claudecode:drydock [--check]`                   | Lay the shipyard harness keel in a repo (two faces seeded day one; every other surface appears on first use); --check audits drift |
| `/oh-my-claudecode:launch <brief\|spec-path> [--serial]` | Run the shipyard governed delivery pipeline (spec -> tickets -> frontier)                      |
| `/oh-my-claudecode:interrogate [path]`                   | Adversarial three-reviewer panel over a diff or design                                        |
| `/oh-my-claudecode:in-your-own-words`                     | Play back the goal, problem, and success check before starting                                |
| `/oh-my-claudecode:ketchup`                               | Catch up on everything since your last message                                                |
| `/oh-my-claudecode:ketchup-video`                         | Catch up as a short subtitled video of slides                                                 |
| `/oh-my-claudecode:km [on\|off\|auto\|status]`            | Set or show the Knowledge Work context mode of this project                                    |
| `/oh-my-claudecode:knowledge-agent <question>`            | Answer a question about past work from the observations of earlier sessions (needs OMC_OBSERVATIONS=1)|
| `/oh-my-claudecode:statechart <spec.tla>`                 | Check a TLA+ model and draw the statechart with bug paths                                     |
| `/oh-my-claudecode:how <subsystem>`                       | Two-pass subsystem walkthrough with file:line citations                                       |
| `/oh-my-claudecode:learn-codebase [--manifest \| --next [N] \| --done <path>]` | Read every text source file of the repository in pages; resume with `--next` |
| `/oh-my-claudecode:loft <design-question>`               | Loft the shape before cutting steel: a throwaway artifact answers a design question prose cannot settle |
| `/oh-my-claudecode:merge-gate <nr> [--execute] [--admin --owner-requested]` | Decide whether a PR may merge on its reviewed head; merges only with `OMC_PR_MERGE=1` and `--execute` |
| `/oh-my-claudecode:minimal-code-discipline`              | Apply the YAGNI-ladder writing-time discipline while implementing                              |
| `/oh-my-claudecode:minimal-prose-discipline`             | Apply the writing-time discipline for the agent's own prose                                    |
| `/oh-my-claudecode:omc-doctor`                           | Diagnose and fix installation issues                                                          |
| `/oh-my-claudecode:omc-plan <description>`               | Start planning session (supports consensus structured deliberation)                           |
| `/oh-my-claudecode:omc-review [path]`                    | Review finished work for defects and risk                                                       |
| `/oh-my-claudecode:omc-setup`                            | Install or refresh OMC                                                                        |
| `/oh-my-claudecode:pathfinder [area]`                    | Map the codebase into flowcharts, find duplicated concerns, propose one unified design; never edits code |
| `/oh-my-claudecode:plan-clusters [cluster \| triage #N \| bundle plan-XX \| --prs \| --check-end-state]` | Cluster the open backlog into plan masters; drafts locally, writes after approval |
| `/oh-my-claudecode:pr`                                   | Assemble a PR body from existing paper-trail evidence                                           |
| `/oh-my-claudecode:principles`                           | Load the ten cross-cutting engineering principles                                              |
| `/oh-my-claudecode:models`                               | Configure role-based model routing and check panel diversity                                  |
| `/oh-my-claudecode:project-session-manager <arguments>`  | Manage isolated dev environments with git worktrees + tmux                                    |
| `/oh-my-claudecode:prompt-craft`                        | Apply the prompt-writing rules, or probe a tool prompt against its schema (manual; `--show` calls no model) |
| `/oh-my-claudecode:psm <arguments>`                      | Deprecated alias for project session manager                                                  |
| `/oh-my-claudecode:ralph <task>`                         | Persistence loop until task completion (`--critic=architect \| critic \| codex`)             |
| `/oh-my-claudecode:ralplan <description>`                | Iterative planning with consensus structured deliberation                                     |
| `/oh-my-claudecode:recall`                               | Reconstruct working context from artifacts in trust order                                     |
| `/oh-my-claudecode:refine <artifact> [--profile P] [--max-rounds N]` | Point-and-fix rounds scored against a rubric profile snapshotted at the first scoring call |
| `/oh-my-claudecode:reframe <description>`                | Teach the expert words for what the user is building, then rewrite the description with them  |
| `/oh-my-claudecode:sharpen <brief>`                      | Aim a task at its real objective: consumer, expert lens, done-check, non-goals                |
| `/oh-my-claudecode:show-me-your-work`                    | Start (or read) the append-only decision trail                                                |
| `/oh-my-claudecode:standup [--since <window>] [goal]`    | Run a cross-branch standup over worktrees or PRs; read-only, never merges                     |
| `/oh-my-claudecode:release`                              | Automated release workflow                                                                    |
| `/oh-my-claudecode:release-watch`                        | Watch a published release for 24 hours: CI, npm, new issues, probes; reports each surface with evidence |
| `/oh-my-claudecode:refit [--scope <area>] [--last <N sessions>]` | Retrospect on OMC instrumentation and propose user-approved environment fixes            |
| `/oh-my-claudecode:reflect`                              | Transcript mining for durable learnings, routed to skill edits                                |
| `/oh-my-claudecode:remember <note>`                      | Save durable session memory                                                                   |
| `/oh-my-claudecode:repo-hygiene <scan\|fix>`             | Run one phase of the defect-only repo sweep (scan writes findings; fix commits verified fixes) |
| `/oh-my-claudecode:repo-recap [--lang en\|fr\|pl] [--repo owner/repo]` | Read-only recap of a repository's open PRs, issues and releases, as Markdown with links |
| `/oh-my-claudecode:research <question>`                  | Investigate an open question and return grounded findings                                      |
| `/oh-my-claudecode:screenpipe [--start ISO --end ISO] [--query TEXT]` | Search screen and audio history from a local Screenpipe service                |
| `/oh-my-claudecode:self-improve <topic>`                 | Run the autonomous code-improvement workflow                                                   |
| `/oh-my-claudecode:skill <action>`                       | Manage local skills                                                                           |
| `/oh-my-claudecode:skillify`                             | Extract a reusable skill from the current session                                             |
| `/oh-my-claudecode:team <N>:<agent> <task>`               | Coordinated native team workflow                                                              |
| `/oh-my-claudecode:teach <subsystem>`                    | Explain a subsystem by composing how and why                                                 |
| `/oh-my-claudecode:tech-debt-audit [area]`               | Audit the repo for debt: nine cited dimensions, ranked TECH_DEBT_AUDIT.md; edits no source   |
| `/oh-my-claudecode:technical-writing`                    | Write shipping prose to the layered standard                                                  |
| `/oh-my-claudecode:typescript-best-practices`            | Ground type-system discipline in TypeScript syntax                                            |
| `/oh-my-claudecode:tdd`                                  | Test-first discipline at pre-agreed seams                                                     |
| `/oh-my-claudecode:test-audit <lane>`                    | Prune one test lane with a rated ledger and mutation checks                                   |
| `/oh-my-claudecode:trace`                                | Evidence-driven tracing lane                                                                  |
| `/oh-my-claudecode:ultragoal <condition>`                | Track a durable multi-goal workflow                                                           |
| `/oh-my-claudecode:owner-goals <goals or requests>`      | Owner goals map from typed prompts, or the overall request progress ledger                    |
| `/oh-my-claudecode:project-journey <report, weekly, or year>` | Project history report, weekly chapters, or a local year review from the owner's sessions and commits |
| `/oh-my-claudecode:verify <target>`                      | Verify that a change really works before claiming completion                                  |
| `/oh-my-claudecode:video-pipeline <request>`             | Plan and run a multi-agent video production on `omc team` from an approved brief              |
| `/oh-my-claudecode:what-did-i-get-done [period]`         | Summarize authored commits, grouped by theme                                                  |
| `/oh-my-claudecode:whats-new`                           | Ask about switches that wait for a decision; `omc whats-new` lists them, `record` stores each answer |
| `/oh-my-claudecode:why <question>`                       | Investigate why code is the way it is, from evidence                                          |
| `/oh-my-claudecode:visual-verdict <task>`                | Structured visual QA verdict for screenshot/reference comparisons                             |
| `/oh-my-claudecode:wiki <action>`                        | Query or update the persistent markdown knowledge base                                         |


### Skill Pipeline Metadata (Preview)

Built-in skills and slash-loaded skills can now declare a lightweight pipeline/handoff contract in frontmatter:

```yaml
pipeline: [deep-interview, plan, autopilot]
next-skill: plan
next-skill-args: --consensus --direct
handoff: .omc/specs/deep-interview-{slug}.md
```

When present, OMC appends a standardized **Skill Pipeline** section to the rendered skill prompt so the current stage, handoff artifact, and explicit next `Skill("oh-my-claudecode:...")` invocation are carried forward consistently.

Pipeline metadata may use on-disk directory keys such as `plan`; invoke the registered workflow as `/oh-my-claudecode:omc-plan` (and use `/oh-my-claudecode:omc-review` for the review workflow).

### Skills 2.0 Compatibility (MVP)

OMC's canonical project-local skill directory remains `.omc/skills/`. Learned-skill matching also reads `.agents/skills/`, and skill MCP servers also read `.claude/skills/`. `security.disableProjectSkills` turns off the project skills of both (see SECURITY.md).

For builtin and slash-loaded skills, OMC also appends a standardized **Skill Resources** section when the skill directory contains bundled assets such as helper scripts, templates, or support libraries. This helps agents reuse packaged skill resources instead of recreating them ad hoc.

---

## Claude Code `/goal` Adapter Design

OMC treats Claude Code `/goal` as a native execution loop that can be handed off to, not as the durable source of truth for OMC completion. The design contract is documented in [docs/design/CLAUDE_CODE_GOAL_ADAPTER.md](./design/CLAUDE_CODE_GOAL_ADAPTER.md).

Key contract points:

- Claude Code `/goal` facts must cite Claude Code or Anthropic sources only. OpenAI/Codex references are comparison sources, not authority for Claude Code behavior.
- The adapter renders a measurable `/goal <condition>` handoff; it must not mutate hidden Claude Code session state directly.
- The deterministic conflict policy is exactly one of `refuse`, `adopt_existing`, or `artifact_only`; competing Ralph/autopilot/Stop-hook/Team loops must not continue with only a warning.
- `/goal` evaluator success is evidence for OMC final review, not completion by itself; OMC still requires surfaced command/test/docs evidence.
- OMC stores durable goal ledgers and evidence under OMC-owned logical artifacts and `.omc/`-resolved paths, not hardcoded `.omx/` paths.

---

## Team Custom Providers

Set `OMC_TEAM_CUSTOM_PROVIDERS=1` to enable `team.customProviders` (default off; without it the section is ignored and one warning says so). Each entry names a CLI provider that `/team` workers can run:

```jsonc
"team": {
  "customProviders": {
    "mycli": { "binary": "mycli", "launchArgs": ["--yes"], "modelFlag": "--model" }
  },
  "roleRouting": { "executor": { "provider": "mycli" } }
}
```

- `binary` (required): a bare executable name resolved on PATH. A binary that resolves into a temporary directory of the untrusted-location list is refused.
- `installInstructions`, `launchArgs`, `modelFlag`, `effortFlag`, `promptModeFlag`, `supportsPromptMode`: how to start the CLI. A flag is one option such as `-p` or `--model`.
- Names match `^[a-z][a-z0-9-]{0,30}$` and may not collide with a built-in provider.
- A worker launch records the hash of its entry. Changing the entry makes a resume fail with `provider_config_changed`.
- Only the user config may define `team.customProviders`. With the switch on, a project `.claude/omc.jsonc` that sets it makes `loadConfig` throw, as it does for `team.accounts`, because the project file comes from the repository and an entry names an executable that workers run. With the switch off the project section is ignored like the user one, with the same warning.

## Hooks System

OMC registers hook scripts across Claude Code lifecycle events. For detailed documentation, see [HOOKS.md](./HOOKS.md).

### Hooks by Lifecycle Event

| Event                  | Scripts                                                                                                           | Timeout                                      |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| **UserPromptSubmit**   | `keyword-detector.mjs`, `skill-injector.mjs`                                                                      | 30s outer fuse per command, 120s for skill-injector; 8s, 12s trusted Worker limits |
| **SessionStart**       | `session-start.mjs`, `beads-prime.mjs` | 5s, 10s, 30s, 60s |
| **PreToolUse**         | `pre-tool-enforcer.mjs`                                                                                           | 60s trusted Worker |
| **PermissionRequest**  | `permission-handler.mjs` (Bash only), `session-events.mjs deck` (every tool, while `deck.enabled` is on)                                                                              | 5s trusted Worker |
| **Notification**       | `session-events.mjs deck` (matcher `idle_prompt`, while `deck.enabled` is on) | 5s |
| **PostToolUse**        | `post-tool-verifier.mjs`, `project-memory-posttool.mjs` (Read, Write, Edit, Glob, Grep, Bash), `post-tool-rules-injector.mjs`, `auto-check.mjs` (Write, Edit, MultiEdit) | 10s, 30s (3s except a Read with `OMC_MEDIA_MEMORY=1`), 3s trusted Workers, 30s child |
| **PostToolUseFailure** | `post-tool-use-failure.mjs`                                                                                       | 3s               |
| **SubagentStart**      | `subagent-tracker.mjs start`                                                                                      | 3s               |
| **SubagentStop**       | `subagent-tracker.mjs stop`                                                                                       | 5s               |
| **PreCompact**         | `pre-compact.mjs`                                                                                                 | 10s trusted Worker |
| **Stop**               | `context-guard-stop.mjs`, `workflow-drift-guard.mjs`, `text-toolcall-guard.mjs`, `persistent-mode.mjs`, `code-simplifier.mjs`, `auto-check.mjs stop` | 5s, 10s, 3s, 20s, 10s, 130s; trusted Worker for `context-guard-stop` and `text-toolcall-guard` |
| **SessionEnd**         | `session-end.mjs`                                                                                                 | 30s              |

For each UserPromptSubmit command, 30s is the outer host fuse, including any launcher delay before `run.cjs`. Exact canonical targets use the trusted Worker branch only when their manifest event matches: the prompt hooks receive the 8s keyword-detector or 12s skill-injector execution caps, while the PreToolUse, PostToolUse, Stop, PreCompact and PermissionRequest hooks retain their manifest-derived inner budgets. Generic targets, untrusted paths, event mismatches, and invocations with extra arguments retain the isolated child-process path. A command that never starts the runner can take the entire 30s per-command fuse, and host scheduling does not imply an aggregate latency.

A hook that runs past its inner budget, or is killed by a signal, fails open: `run.cjs` exits 0 and the hook's result is lost, so a guard lets the call through and a Stop block does not happen. A timeout writes `[run.cjs] Hook <name> timed out after <n>ms; exiting fail-open.` to stderr (for UserPromptSubmit hooks only with `OMC_DEBUG_HOOKS=1` or `OMC_DEBUG=1`). `OMC_CRASH_LOG=1` records both cases (see [Crash journal](#crash-journal-opt-in)).

The `workflow-drift-guard` blocks only supported source-associated local selection forks with a known minimum of two live alternatives—including exact binary questions and cardinality templates; explicit open input and every unsupported or ambiguous form fail open.

> **Note**: autopilot and ralph are **skills** (activated via keyword-detector), not hooks. The `persistent-mode.mjs` hook enforces their continuation by blocking the Stop event. A fresh unconfirmed ultragoal does not enforce matching `/goal`; confirmed runs remain fail-closed.

### Code Simplifier Hook

The `code-simplifier` Stop hook automatically delegates recently modified source files to the
`code-simplifier` agent after each Claude turn. It is **disabled by default** and must be
explicitly enabled via the global OMC config file:

- Linux/Unix default: `${XDG_CONFIG_HOME:-~/.config}/omc/config.json`
- macOS/Windows legacy/default path: `~/.omc/config.json`
- Existing legacy `~/.omc/config.json` continues to be read as a fallback where applicable.

**Enable:**

```json
{
  "codeSimplifier": {
    "enabled": true
  }
}
```

**Full config options:**

```json
{
  "codeSimplifier": {
    "enabled": true,
    "extensions": [".ts", ".tsx", ".js", ".jsx", ".py", ".go", ".rs"],
    "maxFiles": 10
  }
}
```

| Option       | Type       | Default                                         | Description                        |
| ------------ | ---------- | ----------------------------------------------- | ---------------------------------- |
| `enabled`    | `boolean`  | `false`                                         | Opt-in to automatic simplification |
| `extensions` | `string[]` | `[".ts",".tsx",".js",".jsx",".py",".go",".rs"]` | File extensions to consider        |
| `maxFiles`   | `number`   | `10`                                            | Maximum files simplified per turn  |

**How it works:**

1. When Claude stops, the hook runs `git diff HEAD --name-only` to find modified files
2. If modified source files are found, the hook injects a message asking Claude to delegate to the `code-simplifier` agent
3. The agent simplifies the files for clarity and consistency without changing behavior
4. A turn-scoped marker prevents the hook from triggering more than once per turn cycle
5. A context-limit stop, a user abort and an authentication error are never blocked

---

## User Presence Switches

Presence is the terminal user's idle time, read from the first source that answers: `OMC_PRESENCE_CMD`, then tmux, then the platform source (`xprintidle` on Linux, `ioreg` on macOS, PowerShell on Windows). A source that fails or times out passes to the next, within a budget shared by all sources of one reading: 1 s at SessionStart, 1.5 s for the one reading of a session-end job, and 2.5 s for other hook reads. A source that hangs uses up the budget, so the later sources are not asked. `notify()` called without a reading from its caller has no shared budget: each source keeps its own timeout (PowerShell 5 s). When none answers the state is `unknown`, which counts as not at the terminal; in a hook it can be `unknown` when the budget runs out. A session-end job takes its reading once, in its worker, before the callback and notification actions. Each switch is off unless its variable is set.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_PRESENCE_HINT` | (unset) | `1` adds `user_presence=<state>` to the SessionStart context, and to UserPromptSubmit when the state has changed. A reading is reused for 30 s. |
| `OMC_PRESENCE_CMD` | (unset) | Command that prints the idle time in seconds. It runs without a shell; it is the first source tried. |
| `OMC_PRESENCE_ACTIVE_SECONDS` | `120` | Idle seconds below which the user counts as `active`. |
| `OMC_PRESENCE_GATE` | (unset) | `1` skips the events listed in `OMC_PRESENCE_SKIP_EVENTS` while the user is `active`. |
| `OMC_PRESENCE_SKIP_EVENTS` | `session-idle` | Comma-separated events the gate may skip. `ask-user-question` and `approval-request` are never skipped. |
| `OMC_PRESENCE_PROFILE_ACTIVE` | (unset) | Notification profile used while the user is `active`. The profile choice applies only when this and `OMC_PRESENCE_PROFILE_AWAY` are both set. |
| `OMC_PRESENCE_PROFILE_AWAY` | (unset) | Notification profile used while the user is `away`. `unknown` keeps the default profile. `OMC_NOTIFY_PROFILE`, when set, takes precedence over both profile variables. |

## Magic Keywords

Use these trigger phrases in natural language prompts to activate enhanced modes:

The autopilot aliases (`autopilot`, `auto-pilot`, `full auto`, `fullsend`) start the mode only as a command (for example `autopilot test the API` or `use autopilot`); a bare mention such as `the autopilot run failed` does not, and a question (`Did autopilot run the tests?`) never does. The command verb list is closed and a later-line `autopilot solve this issue` is not covered; the full grammar is in [HOOKS.md](HOOKS.md).

| Keyword                                                                        | Effect                                                                                        |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `autopilot <command>`, `build me`, `I want a` | Full autonomous execution                                                                     |
| `deslop`, `anti-slop`, cleanup/refactor + slop smells                          | Anti-slop cleanup workflow (`ai-slop-cleaner`)                                                |
| `ralph: <task>`                   | Persistence until verified complete                                                           |
| `ralplan`                                                                      | Iterative planning consensus with structured deliberation (`--deliberate` for high-risk mode) |
| `deep interview`, `ouroboros`                                                  | Deep Socratic interview with mathematical clarity gating                                      |
| `deepsearch`, `search the codebase`, `search (the) code`†, `search (the) files`†, `search (the) project`†, `find in codebase`                        | Codebase-focused search mode                                                                  |
| `deepanalyze`, `deep-analyze`, `deep analyze`                                                  | Deep analysis mode                                                                            |
| `tdd`, `test first`, `red green`                                               | TDD workflow enforcement                                                                      |
| `code review`, `review code`                                                   | Comprehensive code review mode                                                                |
| `security review`, `review security`                                           | Security-focused review mode                                                                  |
| `cancelomc`, `stopomc` | Unified cancellation                                                                                |

† Plugin only: recognized by the plugin hook (`scripts/keyword-detector.mjs`) and not by `templates/hooks/keyword-detector.mjs` or `src/hooks/keyword-detector/index.ts`.

### Localized triggers (Korean / Japanese)

The keyword detector recognizes localized aliases in addition to the English trigger phrases above. Each alias maps to the same skill/mode as its English counterpart:

| Keyword          | Korean      | Japanese           |
| ---------------- | ----------- | ------------------ |
| `ralph`          | 랄프        | ラルフ             |
| `autopilot`      | 오토파일럿  | オートパイロット   |
| `ralplan`        | 랄플랜      | ラルプラン         |
| `deep-interview` | 딥인터뷰    | ディープインタビュー |
| `tdd`            | 테스트 퍼스트 | テスト ファースト |
| `code-review`    | 코드 리뷰   | コード レビュー    |
| `security-review`| 보안 리뷰   | セキュリティ レビュー |
| `deepsearch`     | 딥 서치     | ディープ サーチ    |
| `analyze`        | 딥 분석     | ディープ アナライズ |

`cancelomc` / `stopomc` have no localized alias (cancellation is matched only by the English tokens).

#### Localized routing behavior

- **Substring matching (aggressive routing).** Korean and Japanese have no ASCII word boundary, so localized aliases are matched as substrings rather than whole words. This is intentional: a localized alias embedded in a longer noun phrase still routes — e.g. `コードレビュー記事を要約して` ("summarize this code-review article") activates **code-review** mode. Prefer the English form, or phrase around the alias, if you do not want that behavior.
- **Reviewer-suffix guard.** `code-review` / `security-review` use a negative lookahead so "reviewer"-style nouns do not trigger review mode: `(?!어)` blocks Korean 리뷰어, and `(?!ア)` blocks any Japanese レビューア… form (e.g. レビューアー).
- **Informational suppression.** Help-style questions are suppressed and pass through without activating a mode — e.g. Korean `뭐야` / Japanese `とは` / `使い方` near an alias.
- **Difference questions.** Japanese "difference" phrasing — `…の違いを教えて`/`違いを説明`/`違いを知りたい` and `どう違う`/`何が違う`/`どこが違う` (e.g. `ディープサーチと普通の検索の違いを教えて`) — is treated as informational and suppressed. A work verb after `違い` (e.g. `違いを修正して`) is **not** suppressed and still activates.

### Examples

```bash
# In Claude Code:

# Enhanced search
deepsearch for files that import the utils module

# Deep analysis
deep-analyze why the tests are failing

# Autonomous execution
autopilot: build a todo app with React

# Parallel autonomous execution
team 3:executor "build a fullstack todo app"

# Persistence mode
ralph: refactor the authentication module

# Planning session
ralplan this feature

# TDD workflow
tdd: implement password validation

# Stop active orchestration
stopomc
```

---

## Platform Support

### Operating Systems

| Platform    | Install Method              | Hook Type      |
| ----------- | --------------------------- | -------------- |
| **Windows** | WSL2 recommended (see note) | Node.js (.mjs) |
| **macOS**   | Claude Code Plugin          | Bash (.sh)     |
| **Linux**   | Claude Code Plugin          | Bash (.sh)     |

> **Note**: Bash hooks are fully portable across macOS and Linux (no GNU-specific dependencies).

> **Windows**: Native Windows (win32) support is experimental. Features that launch tmux-backed worker panes require a tmux-compatible binary. OMC supports native [psmux](https://github.com/psmux/psmux) for PowerShell 7+ users who want visible Claude Code teammate panes in interactive team workflows, and recommends WSL2 as the fallback when no compatible `tmux` command is installed or native Windows behavior is insufficient. psmux does not force worktree agents, non-interactive/print-mode agents, or model-selected in-process agents into visible panes. Native Windows issues may have limited support.

> **Advanced**: Set `OMC_USE_NODE_HOOKS=1` to use Node.js hooks on macOS/Linux.

### Available Tools

| Tool          | Status       | Description           |
| ------------- | ------------ | --------------------- |
| **Read**      | ✅ Available | Read files            |
| **Write**     | ✅ Available | Create files          |
| **Edit**      | ✅ Available | Modify files          |
| **Bash**      | ✅ Available | Run shell commands    |
| **Glob**      | ✅ Available | Find files by pattern |
| **Grep**      | ✅ Available | Search file contents  |
| **WebSearch** | ✅ Available | Search the web        |
| **WebFetch**  | ✅ Available | Fetch web pages       |
| **Task**      | ✅ Available | Spawn subagents       |
| **TodoWrite** | ✅ Available | Track tasks           |

### LSP Tools (Real Implementation)

| Tool                        | Status         | Description                                 |
| --------------------------- | -------------- | ------------------------------------------- |
| `lsp_hover`                 | ✅ Implemented | Get type info and documentation at position |
| `lsp_goto_definition`       | ✅ Implemented | Jump to symbol definition                   |
| `lsp_find_references`       | ✅ Implemented | Find all usages of a symbol                 |
| `lsp_document_symbols`      | ✅ Implemented | Get file outline (functions, classes, etc.) |
| `lsp_workspace_symbols`     | ✅ Implemented | Search symbols across workspace             |
| `lsp_diagnostics`           | ✅ Implemented | Get errors, warnings, hints                 |
| `lsp_prepare_rename`        | ✅ Implemented | Check if rename is valid                    |
| `lsp_rename`                | ✅ Implemented | Rename symbol across project                |
| `lsp_code_actions`          | ✅ Implemented | Get available refactorings                  |
| `lsp_code_action_resolve`   | ✅ Implemented | Get details of a code action                |
| `lsp_servers`               | ✅ Implemented | List available language servers             |
| `lsp_diagnostics_directory` | ✅ Implemented | Project-level type checking                 |

> **Note**: LSP tools require language servers to be installed (typescript-language-server, ty, rust-analyzer, gopls, etc.). Use `lsp_servers` to check installation status.

### AST Tools (ast-grep Integration)

| Tool               | Status         | Description                                  |
| ------------------ | -------------- | -------------------------------------------- |
| `ast_grep_search`  | ✅ Implemented | Pattern-based code search using AST matching |
| `ast_grep_replace` | ✅ Implemented | Pattern-based code transformation            |

> **Note**: AST tools use [@ast-grep/napi](https://ast-grep.github.io/) for structural code matching. Supports meta-variables like `$VAR` (single node) and `$$$` (multiple nodes).

### Task List Tool (opt-in)

| Tool        | Status                       | Description                                                                                                                             |
| ----------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `task_list` | ✅ Implemented (off by default) | Task list of this agent: send the whole list as `items`, or `advance`, `done` or `start` as in `update_plan`. The tool checks the shape of the call and confirms it. |
| `agent_result` | ✅ Implemented (off by default) | Saved final report of a subagent by its `id`: 4000 characters from `offset` (the footer gives the next offset), `query` for one field of the JSON in it, or without `id` a list of the saved results. The results are saved by the `SubagentStop` hook only with `OMC_AGENT_RESULT=1`. |

> **Note**: The HUD element `costForecast` shows the session cost, the completed count and, from two completed steps on, a forecast of the whole run, for example `$1.00 -> ~$2.50 (2/5)`. It is off by default; `OMC_COST_FORECAST=1` or `showCostForecast: true` in the HUD elements config turns it on. `OMC_COST_FORECAST=0` turns it off even when `showCostForecast` is `true`. `OMC_BUDGET_CEILING` and `OMC_COST_THRESHOLD` are read only as plain positive numbers, such as `5` or `5.00`; any other value, such as `5,00` or `$5`, counts as unset: the ceiling then falls back to `thresholds.budgetWarning`, and the model hint threshold to 5.00 USD. The session cost is `cost.total_cost_usd` from the statusline stdin: an estimate at catalog prices that restarts at `/clear`. The steps are the HUD todo items, and `completed` counts as done. The forecast is the session cost plus the spend on the list up to the last completed step, divided by the steps completed since the base, times the steps left. The spend and the completed count are measured from a base: the session cost and the completed count at the first read that shows the list: the first read ever, the first read after an empty list, or the first read after a reset (a cost drop or a drop in the completed count), so spend and steps before the list are not counted. A new list whose completed count does not fall below the previous one is not detected as a new list, so the previous base stays. Nothing is forecast with no step left. `OMC_BUDGET_CEILING` (USD), else `thresholds.budgetWarning`, flags a forecast above it with `!` in the warning color. `OMC_COST_THRESHOLD` (default `5.00` USD) adds `sonnet?` above it, a hint to switch with `/model`; the HUD never switches the model. The marks are kept per session in `state/sessions/<session>/hud-cost.json` and cleared, with a new base, when the cost or the completed count falls or the list is empty.

> **Note**: `report_metric` is registered only when `OMC_REPORT_METRIC=1` is set when the MCP server starts, in the same three places as `task_list` (the standalone server, the in-process server and the `allCustomTools` aggregate). It takes a title (1 to 80 characters) and up to 8 rows, each a label (1 to 32 characters) and a finite value of 0 or more, and it replies with a confirmation that does not repeat the chart. The chart is saved per agent by the `PostToolUse` hook `scripts/post-tool-verifier.mjs` (`scripts/lib/report-metric.mjs`) to `state/sessions/<session>/metrics/<agent_id|main>.json`, and only while `OMC_REPORT_METRIC=1` is set in the hook's environment; the variable is read by the hook as well as by the server, so both must be set to use the feature. `OMC_DISABLE_TOOLS=report-metric` hides the tool again in the two MCP servers. The HUD shows the charts of the session when the HUD element `metrics` is enabled (default `false` in every preset): one line per chart in the presets, and a title with one line per row in `omc hud --watch` and in the `full` preset. An agent's charts leave the HUD 10 minutes after the subagent tracker records its completion, and the main thread's 30 minutes after its last update. An agent the tracker lists as still running leaves 30 minutes after its last chart update, and an agent the tracker no longer lists 10 minutes after its last update. At session end the metrics of the ending session are removed, and files not written for 14 days are removed in every session. The element reads the saved files and needs no environment variable of its own.

> **Note**: `task_list` is registered only when `OMC_TASK_LIST=1` is set when the MCP server starts, in the standalone server, in the in-process server (`omcToolsServer`, `getOmcToolNames()` and so `createOmcSession()`) and in the exported `allCustomTools` aggregate (the tool surface `omc capabilities` reports; the aggregate reads the variable when its module loads, and a capabilities lockfile made with the variable set differs from one made without it); without it the tool does not exist and the servers and the aggregate expose the same tools as before. With the variable set, `OMC_DISABLE_TOOLS=task-list` hides the tool again in the two MCP servers; the aggregate, like the LSP, AST and Python tools in it, is not filtered by `OMC_DISABLE_TOOLS`. The list itself is saved per agent by the `PostToolUse` hook `scripts/post-tool-verifier.mjs`, which is registered for every tool and saves a list call only while `OMC_TASK_LIST=1` is set (also turned off by `OMC_SKIP_HOOKS=task-list` or `DISABLE_OMC=1`). Details, storage layout and the log files: [HOOKS.md](./HOOKS.md#task-list-scriptslibjev-task-listmjs).

### Research Ledger Tool (opt-in)

| Tool              | Status                           | Description |
| ----------------- | -------------------------------- | ----------- |
| `research_ledger` | ✅ Implemented (off by default) | Claim and evidence ledger of a research run: `claim`, `evidence`, `evaluate` and `status` give each claim a verdict (`accepted`, `rejected` or `uncertain`). |

> **Note**: `research_ledger` is registered only when the opt-in `research` group is enabled with `OMC_ENABLE_TOOLS=research` when the MCP server starts. See [MCP Tools](./TOOLS.md#research-ledger) for the operations, verdict rules, limits and ledger path; `OMC_DISABLE_TOOLS=research` hides the tool again.

### Mermaid Tool (opt-in)

| Tool             | Status                          | Description                                                                                         |
| ---------------- | ------------------------------- | --------------------------------------------------------------------------------------------------- |
| `render_mermaid` | ✅ Implemented (off by default) | Renders Mermaid source to plain text with beautiful-mermaid and saves the full text as an artifact. |

> **Note**: `render_mermaid` is registered only when `mermaid` is named in `OMC_ENABLE_TOOLS` (default off). The result is capped at 16 KB and each successful render writes `.omc/artifacts/mermaid/<hash>.txt`. See [MCP Tools — Mermaid](./TOOLS.md#mermaid) for arguments, limits and the artifact footer.

### SSH Tool (opt-in)

| Tool       | Status                          | Description                                                                                          |
| ---------- | ------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `ssh_exec` | ✅ Implemented (off by default) | Runs one command on a named host from the ssh host registry with strict host-key checking. |

> **Note**: `ssh_exec` is registered only when the `ssh` group is enabled with `OMC_ENABLE_TOOLS=ssh` (default off). See [MCP Tools — SSH](./TOOLS.md#ssh) for the host registry format, probes, cwd quoting and output limits; `OMC_DISABLE_TOOLS=ssh` hides the tool again.

### Remote Task Tool (opt-in)

`remote_task` is registered only when `OMC_ENABLE_TOOLS` names `remote`. On the host that runs the tasks, `omc remote allow NAME OP` and `omc remote deny NAME OP` set the operations a grant may run (`task`, `overview`, `worker`) in `remote-grants.json` in the OMC config root, mode 0600. A grant with no entry may run `task` only. `omc remote revoke NAME` removes every operation except `task` from a grant, `worker` included, and then stops its live runs: task runs and worker agents alike, a worker agent recording `terminated` as its exit reason. `omc remote deny NAME OP` does not stop a run that is already going. An entry left with nothing allows no operation. `worker` lets the key run the worker operations of a remote team worker; it needs the `restrict,pty` key line from `omc remote grant NAME --worker` and, for `worker_probe`, `worker_prepare` and `worker_start`, a `remote-ceiling.json` of `bypassPermissions`; its agents run as the account of this host. `omc team` sends these operations for a worker that has a host in its spec (`@host`). `worker_start` starts the worker's agent through `omc team remote-exec`, and the agent ends by itself after 24 hours without contact from its leader (exit reason `leader_gone`). See [Remote team workers](./TOOLS.md#remote-team-workers). `overview` lets the key read the session names and directories, what each agent waits on, the questions of queue items, the last answers, ultragoal goal titles and failure reasons, the names of blocked missions and of teams, and the last terminal lines of a team worker with no transcript answer (not a Claude worker with no recorded conversation) on that computer. Off-record sessions are left out, with their workers and mission items. Goal titles, goal failure reasons and team names are not filtered by off-record. A forced ssh command does not see `CLAUDE_CONFIG_DIR`, so the overview reads `~/.claude/settings.json`; a custom `OMC_JEV_LOG_DIR` must be in the `env` block of that file, or the overview does not see the off-record markers. See [MCP Tools — Remote Tasks](./TOOLS.md#remote-tasks) for the file format, the messages and the overview.

### Telegram Tool (opt-in)

| Tool                | Status                           | Description |
| ------------------- | -------------------------------- | ----------- |
| `telegram_send_file` | ✅ Implemented (off by default) | Sends a project file to the configured Telegram chat as a document; files outside the project, files under `.git`, `.omc` and `.claude`, key files (`.env*`, `*.pem`, `id_rsa*`) and files over 50 MiB are refused. A file such as `credentials.json` is sent. |

> **Note**: `telegram_send_file` is registered only when the opt-in `telegram` group is enabled with `OMC_ENABLE_TOOLS=telegram` when the MCP server starts. It uses the Telegram notification settings (`OMC_TELEGRAM_BOT_TOKEN` and `OMC_TELEGRAM_CHAT_ID`, or the telegram block of the notification config). See [MCP Tools — Telegram](./TOOLS.md#telegram) for the arguments, refusals and result; `OMC_DISABLE_TOOLS=telegram` hides the tool again.

### Archive Tool (opt-in)

| Tool           | Status                          | Description                                                        |
| -------------- | ------------------------------- | ------------------------------------------------------------------ |
| `archive_read` | ✅ Implemented (off by default) | Lists and reads a zip archive without unpacking it to disk. |

> **Note**: `archive_read` is registered only when `archive` is named in `OMC_ENABLE_TOOLS` (default off). Archives over 256 MB, entries over 16 MiB, archives with more than 8192 entries, absolute or climbing entry paths, and encrypted entries are refused; text output is paged. See [MCP Tools — Archive](./TOOLS.md#archive) for arguments and page limits.

### Hindsight Tools (opt-in)

| Tool                | Status                           | Description |
| ------------------- | -------------------------------- | ----------- |
| `hindsight_recall`  | ✅ Implemented (off by default) | Searches the Hindsight memory bank for memories that match a query and returns them as framed untrusted text. |
| `hindsight_retain`  | ✅ Implemented (off by default) | Stores a memory in the Hindsight bank, with an optional context. |
| `hindsight_reflect` | ✅ Implemented (off by default) | Asks the Hindsight server to answer a question from the stored memories and returns the answer as framed untrusted text. |

> **Note**: The Hindsight tools are registered only when the opt-in `hindsight` group is enabled with `OMC_ENABLE_TOOLS=hindsight` and `OMC_HINDSIGHT_URL` names the server (`OMC_HINDSIGHT_API_KEY`, `OMC_HINDSIGHT_BANK` and `OMC_HINDSIGHT_TIMEOUT_MS` are optional). See [MCP Tools — Hindsight](./TOOLS.md#hindsight) for configuration, limits and the 8 MiB reply cap; `OMC_DISABLE_TOOLS=hindsight` hides the tools again.

### Sandbox Tools (opt-in)

| Tool               | Status                          | Description |
| ------------------ | ------------------------------- | ----------- |
| `sandbox_snapshot` | ✅ Implemented (off by default) | Take a checkpoint of the working tree and return its snapshot id. |
| `sandbox_fork`     | ✅ Implemented (off by default) | Fork a snapshot into a detached worktree under `.omc/sandboxes/`. |
| `sandbox_destroy`  | ✅ Implemented (off by default) | Delete a branch worktree with its unmerged changes and release its hold on the snapshot. |
| `sandbox_release`  | ✅ Implemented (off by default) | Drop the parent's hold on a snapshot. |
| `sandbox_list`     | ✅ Implemented (off by default) | List this repository's snapshots and branches. |

> **Note**: The sandbox tools are registered only when the opt-in `sandbox` group is enabled with `OMC_ENABLE_TOOLS=sandbox` (default off). A snapshot captures tracked, modified and untracked files as an OMC checkpoint; a submodule worktree with uncommitted changes is refused as `submodule_dirty`, a nested Git repository that is not a declared submodule is refused as `embedded_repository`, a branch path that resolves outside `.omc/sandboxes/`, is a symlink, or belongs to another repository is refused as `unsafe_branch_location`, a branch containing another live worktree of this repository is refused as `branch_has_descendants`, and a branch whose own state still holds snapshots is refused as `branch_has_snapshots`. See [MCP Tools — Sandbox](./TOOLS.md#sandbox) for arguments and limits.

### CodeGraph Tool (opt-in)

| Tool        | Status                         | Description                                                                                                                                                    |
| ----------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `codegraph` | ✅ Implemented (off by default) | Questions about the project's code graph through the local [CodeGraph](https://github.com/colbymchenry/codegraph) CLI: `explore` context, `search` symbols, `callers`, `callees`, `impact` of a symbol, and `status` of the index. Read-only; it never indexes. |

> **Note**: `codegraph` is registered only when `OMC_ENABLE_TOOLS=codegraph` is set; `OMC_DISABLE_TOOLS=codegraph` hides it again. Install the CLI with `npm i -g @colbymchenry/codegraph` and run `codegraph init` in the project, or point `OMC_CODEGRAPH_BIN` at the executable (a native `codegraph.exe` on Windows; a `.cmd` or `.bat` shim is refused). Operations, output and limits: [TOOLS.md](./TOOLS.md#codegraph).

### Media Memory (opt-in)

Set `OMC_MEDIA_MEMORY=1` to record the media files a session reads (images, audio, video). It is off by default; with it off the Read hook, `omc media-memory add` and the `media_memory_recall` tool do nothing. A Read of a supported file records its metadata (MIME type, size from the header, full SHA-256) and runs the policies of its kind: OCR with `tesseract` for an image; `ffprobe` for the streams and duration of audio and video; the speech-to-text command of `OMC_VOICE_STT_CMD` (or the service at `OMC_VOICE_STT_URL`) for audio. A tool that is not installed leaves its entry `unavailable`. A later Read or `omc media-memory add` runs that policy again and replaces the entry once the tool answers. Entries are stored per session in `<omc root>/state/media-memory/<session>/entries.json`. Nothing of a file is recorded, sent to speech recognition or to the side read while the session is off-record, while the secret store cannot be read, or when the call is withheld; stored names and texts are masked for stored secrets and credential patterns.

The hook answers with the handle `media:<8 hex>` and the session it belongs to. `media_memory_recall` takes the handle and an optional `session`; without it the tool uses `CLAUDE_CODE_SESSION_ID`, then the one other session of the project that holds the handle, and refuses when several do. The answer is the current version of the file, or every version with `includeHistory`. The current version is the one read last.

`OMC_MEDIA_RECALL=side` also runs a side read on each new media version: a Haiku model call from the hook that picks the stored notes of other files describing the same content, and adds their handles as `media-related`. This is a paid model call for every new version. The selector gets what is left of the hook's 25 s budget, less 2 s, and does not run when less than 1 s is left. The hook answers within its 30 s limit (see [Hooks](./HOOKS.md)).

`omc media-memory add <path> [--session <id>]` records a file the same way and prints its handle. `--session` defaults to `CLAUDE_CODE_SESSION_ID`, then `OMC_SESSION_ID`. `OMC_DISABLE_TOOLS=media` hides the tool. See [Media Memory](./TOOLS.md#media-memory).

---

## Tool-Result Compression Rules

Rules change how the PostToolUse hook cuts a tool result before the model reads it. They run with `OMC_COMPRESS_OUTPUT` unset (`go test` only), with `OMC_COMPRESS_OUTPUT=1` (every known filter), or in `shadow` mode.

Two files hold rules:

- `<state root>/compress-rules.json` (the OMC state root of the working directory, so a call from a subdirectory finds the file of the root) applies only after `omc compress trust`. The trust is the sha256 of the file, so one changed byte needs a new trust; it is stored in `claude-omc/compress-trust.json` in the user config directory. Until then the rules are ignored and the model gets one notice line per session (in `on` mode only, not in `shadow`).
- `~/.config/claude-omc/compress-rules.json` (`$XDG_CONFIG_HOME` is honored) always applies.

User rules come first, and the first matching rule applies to a result. A rule matches a tool and, for Bash, a command regex:

```json
{"rules": [{"match": {"tool": "Bash", "command": "^make "}, "chain": ["ansi", "dedup", {"cap": {"head": 5, "tail": 5}}]}]}
```

Methods: `ansi` (strips colour codes), `dedup` (collapses repeated lines), `grep-group` (writes the path of a run of search hits once), `cap` (`{"head": n, "tail": n}`, keeps the first and last lines), `errors-only` (a regex; when no line matches, the rule changes nothing and the filter and the generic cut run). A rule with `"passthrough": true` and no chain leaves the result unchanged.

Stage methods ported from rtk (Apache-2.0): `replace` (`[{"pattern", "replacement"}]`), `match_output` (`[{"pattern", "message"}]`; the first match replaces the whole result), `strip_lines_matching` and `keep_lines_matching` (lists of regexes), `truncate_lines_at` (characters per line), `tail_lines`, `max_lines` (each names the lines it cuts by one `[… N lines elided …]` line), `on_empty` (a message for an empty result). A chain lists the rtk stages in the rtk order: `ansi`, `replace`, `match_output`, the line filter, `truncate_lines_at`, `tail_lines`, `max_lines`, `on_empty`. A regex of a rule with a nested quantifier (such as `(a+)+`) is refused. A rule may carry `tests` (`[{"name", "input", "expected"}]`) for `omc compress rules test`.

Fifteen command rules ported from rtk run as command filters: `gcc`, `pre-commit`, `uv-sync`, `poetry-install`, `nx`, `biome`, `oxlint`, `ty`, `basedpyright`, `yamllint`, `markdownlint`, `hadolint`, `df`, `du`, `ps` (`scripts/lib/command-filters/rules/`). Each file names its rtk source.

Commands:

- `omc compress rules validate` checks both files. Exit 1 names the rule and the method or key that fails.
- `omc compress rules test [--rule <id>]` runs the tests of the built-in, user and trusted project rules. Exit 1 names the rule and the test that fails.
- `omc compress rules explain "<command>"` prints the rule that a Bash command matches.
- `omc compress trust` shows the rules of the project file and, after a `yes` typed in an interactive terminal, trusts the file as it is now. Without a terminal it changes nothing; the model is told to ask the user to run it.
- `omc compress stats --by day|week|month --csv` groups the savings by local day, by the Monday of the week or by month, as CSV.
- `omc compress stats --discover [--json]` lists the Bash commands of this project's transcripts that no rule or filter cuts and whose result is 1 KiB or more, largest first. It takes only `--json`: with `--since`, `--by` or `--csv` it exits 1. A call without a result in its transcript is left out and counted on stderr; only when no call has a result does it count the savings-log rows with rule null instead.

A saving row in `savings.jsonl` names the rule in its `rule` field, for example `project#1`.

---

## Profiles (`omc profile`)

> Deprecated: `omc profile` and `--profile` are removed in the next major; see [MIGRATION.md](MIGRATION.md).

A profile is a config directory used as `CLAUDE_CONFIG_DIR`, with its own settings, memory, skills and sessions. Profiles live under `$XDG_CONFIG_HOME/claude-omc/profiles` (default `~/.config/claude-omc/profiles`); `OMC_PROFILES_DIR` sets another root. A profile is not a sandbox: the Claude Console login without an API key is stored outside the config directory, so profiles do not separate it.

- `omc profile create <name> [--clone <source> [--clone-all]] [--no-plugins] [--alias]` creates a profile; without `--clone` it runs `omc setup` inside it. `--alias` writes `~/.local/bin/<name>` (`<name>.cmd` on Windows) that runs `omc launch --profile <name>`.
- `omc profile list`, `omc profile show <name> [--json]`, `omc profile rename <from> <to>` and `omc profile delete <name> --yes` manage profiles.
- `omc profile use <name>` makes a profile sticky for `omc launch`. If the sticky profile no longer exists, `omc launch` stops with an error that names `omc profile use`; it does not fall back to the default directory.
- `omc profile export <name> <file.tgz>` writes an archive without credentials (`.credentials.json` and its `.tmp` copies), account state, projects, history, sessions, backups, `settings*.json.*` copies and notification settings. In the settings files it also removes `apiKeyHelper`, the env values whose names end in KEY, CREDENTIAL(S), AUTH, HEADERS, WEBHOOK(_URL), DSN, PAT or COOKIE or have TOKEN, SECRET or PASSWORD as a name part, and env values that are URLs with a password. Hook detection is heuristic, so review an archive before you share it. It removes a hook entry as a whole when its `command`, `url` or `headers` name a secret next to text that is not a shell expansion: a name such as token, secret, password, passwd, credential, authorization, bearer, webhook or an API key, a `NAME_KEY=`, `NAME_AUTH=` or `NAME_HEADERS=` assignment, a `--sort-key=` flag, or `dsn`, `pat` or `cookie` as a whole word before `=` or `:`. A shell expansion (`$VAR`, `${VAR}`, `${VAR:-}`, `$(...)` or backticks) is not a value, but literal text glued to it (`Bearer $A-literal`) still counts; the text of `$(...)` and backticks is checked on its own, and `${VAR:-text}` is text. A flag whose name has max, min or limit and a number as its value (`--max-token 100`) is kept. It also removes a hook whose `curl -u` or `--user` password, URL password, or Slack or Discord webhook URL with a literal path holds a literal value. Names such as `COOKIE_JAR_PATH` are kept. A hook that names a secret next to literal text is removed and printed even when it holds no secret: add it back by hand if it does not contain one. Each removed hook and key is printed by event or name, without its value.
- `omc profile import <file.tgz> [--name <name>]` imports an archive. Its entries are checked before extraction, and an archive whose listing is larger than 64 MiB is refused.
- `omc launch --profile <name>` (or `-P <name>`) uses a profile for one launch. Without it the sticky profile applies; a `CLAUDE_CONFIG_DIR` set by the caller wins over the sticky profile.

## Services (`omc service`)

`omc service install <name...>` runs background OMC processes as user services: systemd user units on Linux (`~/.config/systemd/user/omc-<name>.service`), launchd agents on macOS (`~/Library/LaunchAgents/com.oh-my-claudecode.<name>.plist`), and on Windows the Task Scheduler task `\OMC\<name>`. Names: `wait`, `recover`, `event-watch`, `reply-listener`. Arguments for `event-watch` go after `--`:

```bash
omc service install event-watch -- --git ~/src/app --gh owner/app --gh-status
omc service install wait recover
omc service status --json
omc service uninstall wait
```

- `install recover` first turns session recording on, as `omc features enable recover` does. When recording stays off, it writes no unit and exits 2. Sessions that are already open are covered after a restart.
- The program start (`scripts/service-launch.mjs`, copied to `~/.omc/services/launch.mjs`) runs the newest usable code. Exit 75 restarts it at once when newer code is installed or when the `OMC_*` values in settings.json changed; a change of settings does not count as a failure. Exit 76 waits 30 s; any other failure waits 10 s. Six failures within 15 minutes make it give up: it then exits 0, the service stays stopped and a `script-message` notification is sent. Its state is `~/.omc/services/<name>.json`.
- `status` reports `running`, `done` (recover after a successful run), `exited`, `gave up`, `not installed` or `unknown`, with the reason and the log command. For event-watch switched off in settings.json, the reason is `turned off in settings.json; run omc features enable event-watch`. The log command is `journalctl --user -u omc-<name>` on Linux, the log file on Windows, and the state file elsewhere.
- Linux: a user service starts at login. `install` prints `loginctl enable-linger <user>` when Linger is off; it does not run it.
- `uninstall` removes only unit files that carry the OMC marker (`# Installed by omc service`, or the same text in the plist). Other files with the same name are left as they are.
- Windows: the task runs at logon of the current user, without elevation and with no time limit, and restarts its child itself. A task has no environment of its own, so the service variables are kept in `~/.omc/services/<name>.env.json`, which the program start reads. The child's output goes to `~/.omc/services/<name>.log`; at 1 MiB the file is moved to `<name>.log.1`. `uninstall` removes only tasks that carry the OMC marker.

### Settings and saved values

The `env` block of `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`) wins over every other source. A service reads it each time it starts. The other sources are the values that `omc service install` saved, and the environment of the service manager. Install reads your shell only when it runs, so after you change a value in your shell, run `omc service install` again.

- The wait, event-watch and reply-listener services also read settings.json while they run. When an `OMC_*` value there changes, the service starts again with the new values: about every minute for wait, every 30 seconds for event-watch (not during a rule run), and at a poll of reply-listener, only while it is idle. Changes to proxy, certificate or provider-login values take effect the next time the service starts its process. recover reads its values only when it starts.
- To pause a service without uninstalling it, turn its switch off: `omc features disable event-watch` (see [EVENT-WATCH.md](EVENT-WATCH.md)) or `omc features disable recover` (see [RECOVER.md](RECOVER.md)).
- Install saves these values from your shell into the unit, the plist or the env file. Every service gets the same set:
  - feature switches (`OMC_*`) that the feature registry knows;
  - short text settings: `OMC_HOME`, `OMC_STATE_DIR`, `OMC_NOTIFY_PROFILE`, `OMC_TEAM_MULTIPLEXER` and the `OMC_PANEL_*` settings. A value that contains `@`, or a `?` after `://`, is not saved;
  - `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY`, also in lower case, unless the value contains `@`;
  - `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `XDG_DATA_HOME`, `HERDR_BIN_PATH` and `TMUX_TMPDIR`;
  - `PATH`, `GH_HOST`, `GH_CONFIG_DIR` and `CLAUDE_CONFIG_DIR` (saved as a full path, without `~`).
- Install does not save these from your shell. For each one it finds there, it prints the name under `Not copied from this shell`:
  - tokens, webhook addresses and other secret text, such as `OMC_TELEGRAM_BOT_TOKEN`, `OMC_TLON_CODE` and `OMC_DISCORD_WEBHOOK_URL`;
  - the provider login variables that reply-listener uses, such as `ANTHROPIC_API_KEY`, and `GH_TOKEN`, `GITHUB_TOKEN` and `GH_ENTERPRISE_TOKEN` for event-watch;
  - a proxy or other address with a credential in it.

  Put these names in the `env` block of settings.json; the service reads it at each start. Secrets are not copied into the service: keep notification settings in `.omc-config.json`.
- `HOME`, `USERPROFILE`, `USER` and `SHELL` come from the service manager and are never saved. `OMC_*` variables that the feature registry does not know are skipped.
- A name that is set in the `env` block of settings.json is never saved from your shell. When the two values differ, install prints the name under `settings.json wins over this shell for:`.
- In a Claude Code session (`CLAUDECODE=1`), install refuses with exit code 2 when it would save a value that is not in settings.json, because the source of that value is unknown there. It prints the names and changes nothing. When every value is already in settings.json, install works as usual.
- If settings.json cannot be read or is not valid JSON, install exits with code 2 and writes no unit. A running service keeps its last good values. A service with no good values, such as one on its first start, runs without them and writes one line to stderr.
- Service files always go in `~/.omc/services`, on every platform, whatever `OMC_STATE_DIR` and `OMC_HOME` say. Those two variables decide only where the daemons keep their data.
- Install refuses to replace a unit or plist that was not written by OMC: a file of that name without the OMC marker. It checks every name before it changes anything.
- A new install stops the running service before it writes the new unit, so the new values apply at once. It also clears the failure count.
- `OMC_HOME` in settings.json is read only by `omc service`. An `omc` command run in a terminal, such as `omc wait`, uses the default directory unless `OMC_HOME` is also set in your shell. Install does not stop a daemon started that way.
- The services give their processes the same proxy variables as the hooks. Node's `fetch` does not read `HTTPS_PROXY` unless `NODE_USE_ENV_PROXY` is set, and the services do not add proxy support where the code has none.
- The macOS and Windows paths are not verified on a live host.

## Shell Sessions (`omc term`)

Named Claude Code sessions from your shell. `omc term run -- <text>` sends the text with `claude -p` and prints the answer. The first run for a `--name` starts a session in the current directory; later runs resume it in that directory. If that directory no longer exists, the run stops with an error: remove the name's entry from `sessions.json` in the `term` folder of the OMC state directory to start a new conversation. `--include-history` also sends the recent shell commands, which go to the model provider. It reads the active shell's history file (`$HISTFILE` when set, otherwise `~/.bash_history`, `~/.zsh_history`, or fish's `fish_history`); bash and zsh history that is still only in shell memory is not visible until flushed. The generated `@omc`/`@o` init functions export `HISTFILE` (unless already set, including to an empty value) and run `history -a` (bash) or `fc -W` (zsh) before sending; the `--default` command-not-found handler does not flush from its subshell, so enable `PROMPT_COMMAND='history -a'` in bash if you rely on it.

```bash
eval "$(omc term init bash --name rev)"   # defines @omc and @o, exports OMC_TERM_SESSION
@omc why did that fail
```

`omc term init <shell> --default` also answers commands the shell cannot resolve. It installs the shell's command-not-found handler (`command_not_found_handle` in bash, `command_not_found_handler` in zsh, `fish_command_not_found` in fish). It replaces a handler that is already defined there; it does not chain to it. Every unresolved command line, with its arguments, is sent to the model provider, and the handler prints a notice for each one. When `omc` is not on PATH, the handler prints `command not found` and returns 127 without sending anything.

`omc term info` prints the segment of the last run: dots for the context used (one per 20 percent of `OMC_TERM_CONTEXT_WINDOW`) and the model name, or without usage the session name and cost. The init code defines `omc_term_seg`, which prints the same segment. Add it to your prompt, for example `PS1='$(omc_term_seg) '"$PS1"` in bash (zsh needs `setopt PROMPT_SUBST` first), or call `omc_term_seg` from `fish_prompt`. `init` prints code for bash, zsh and fish; PowerShell and nu are not supported yet.

## Performance Monitoring

oh-my-claudecode includes comprehensive monitoring for agent performance, token usage, and debugging parallel workflows.

For complete documentation, see **[Performance Monitoring Guide](./PERFORMANCE-MONITORING.md)**.

### Quick Overview

| Feature                   | Description                                           | Access                                 |
| ------------------------- | ----------------------------------------------------- | -------------------------------------- |
| **Agent Observatory**     | Real-time agent status, efficiency, bottlenecks       | HUD / API                              |
| **Session-End Summaries** | Persisted per-session summaries and callback payloads | `.omc/sessions/*.json`, `session-end`  |
| **Session Replay**        | Event timeline for post-session analysis              | `.omc/state/agent-replay-*.jsonl`      |
| **Session Search**        | Search prior local transcript/session artifacts       | `omc session search`, `session_search` |
| **Intervention System**   | Auto-detection of stale agents, cost overruns         | Automatic                              |

### CLI Commands

```bash
omc hud                              # Render the current HUD statusline
omc queue                            # Show the check slots in use and the runs waiting for one
omc queue run -- npx vitest run      # Wait for a check slot, then run the command (exit status passed through)
OMC_RTK_CHECK=1 omc rtk-check git status   # Dry-run RTK's rewrite of a command (needs OMC_RTK_CHECK=1)
omc team status <team-name>          # Inspect a running team job
omc team sleep <team-name> [--json]   # Stop every worker; tasks, reports and worktrees are kept and the conversations stay resumable (exit 0 asleep, 2 refused, 4 partly asleep)
omc team wake <team-name> [--wait <seconds>] [--report] [--json]   # Return the stopped workers to their conversations, one at a time; waits up to 100 s for the report (exit 0 all back, 2 refused, 4 some not back or still waking); `--report` reads the last saved wake report, or waits up to `--wait` seconds for the report of a wake that is running, and starts no wake
omc team takeover <team-name> [--confirm <id>] [--json]   # Make this session the leader after the leader session is lost; worker panes move into this window, or only the leader is recorded when the team sleeps (exit 0 taken over, 2 refused, 3 confirm the live leader, 4 some panes did not go back)
omc team wait <team-name> [--timeout <minutes>] [--silence <minutes>] [--json]   # Block until the team needs you; run in the background, then end your turn
omc team read <team-name> <worker> [--cursor <value>] [--limit <1-200>] [--json]   # What a worker did, from its conversation or its panel; the last line gives the cursor for the next read
omc team list [--all] [--json]      # Open teams on this computer, then the closed teams of this project (10 newest; --all for all); `omc team ls` is the same command
omc team show <team-name|instance-id> [--json]   # Status hint of an open team, or the record of a closed team
OMC_RESOURCES=1 omc resources [--json]   # Memory and CPU of the Claude sessions and team workers on this computer (read-only)
omc refs [number] [--all] [--json]   # Who works on an issue or pull request number: work first (live sessions, teleported worktrees, and pull requests bound by hand when OMC_SESSION_PR=1; these come from the current project only, also with --all), then sessions that only mention it; without a number, every number of the repository; --all for every repository. Reads only
omc moa list [--json]                # Show the mixture-of-agents presets of the provider profile (docs/PROVIDER-WORKERS.md)
OMC_COMPUTER=1 omc computer doctor   # Check computer-use prerequisites (on Linux: that DISPLAY is set; the X server is not probed)
tail -20 .omc/state/agent-replay-*.jsonl
ls .omc/sessions/*.json
```

`omc queue run` takes one of the check slots shared by every session on this computer. `OMC_CHECK_QUEUE_SLOTS` sets how many slots there are (an integer from 1 to 64; otherwise one per 4 cores and one per 4 GiB of memory, whichever is less). Set it to the same value in every session: each run counts the slots from its own environment. `OMC_CHECK_QUEUE=0` makes the queue bypass, and `OMC_CHECK_QUEUE=1` also makes the heavy commands of Claude wait for a slot (see HOOKS.md, Check queue). SIGTERM and SIGHUP sent to `omc queue run` are passed to the command; Ctrl+C reaches the command through the terminal, so it is not sent a second time.

### Team History

A closed-team record is written only when `OMC_TEAM_HISTORY=1` is set while the team closes. The same variable must also be set during a scale-down, or the workers it removes are missing from the record. Without it at close, a closed team leaves no record: `omc team list` shows no closed section for the project, and `omc team show <name>` reports that no open or closed team has that name. A record keeps the team name, the workers and their branches, the tasks (up to 200 per team: a title, which is the start of the task text up to 200 characters, the status, the branch and commit, and the outcome), the close reason (`closed_by`) and the close time. Task descriptions and messages are not stored. The title and the outcome are masked like imported text, so a secret in either is replaced by `***`. The 50 newest records of a project are kept.

```bash
OMC_TEAM_HISTORY=1 omc team shutdown fix-login   # the shutdown writes the record
omc team list --all                               # open teams, then every closed team of this project
omc team show fix-login --json                    # one team as JSON
```

### Resource use (`omc resources`)

`omc resources` lists the memory and CPU of the Claude Code sessions and team workers on this computer. It is registered only when `OMC_RESOURCES=1` is set; otherwise the command does not exist. It is read-only: nothing is signalled, and detached programs are not listed. Sessions come from `claude agents --json`; workers come from the team files.

```bash
OMC_RESOURCES=1 omc resources           # table, largest memory first
OMC_RESOURCES=1 omc resources --json    # the whole report as JSON
```

The table has one row per Claude session or team worker. Its columns:

- `MEMORY`: resident size of the process tree in MB (1 MB is 1024 kB), rounded; `unknown` when not confirmed.
- `CPU`: percent of one core over a 0.5 second sample; `unknown` when it cannot be measured.
- `PROCESSES`: number of processes in the tree; `unknown` when not confirmed.
- `AGENT`: `session <name or session id>` for a Claude session, or `<team>/<worker> (<provider>)` for a team worker. A worker whose launch process cannot be confirmed (none recorded, or its start identity no longer matches) shows `[process not confirmed]` and no memory.
- `TASK`: subject of the in-progress task the worker owns; `-` when there is none, and always `-` for a session.
- `DIRECTORY`: worktree, working directory or team directory of a worker; working directory of a session; `-` when there is none.

Rows are sorted by memory, then CPU; unconfirmed rows come last. A session that runs under a worker's process is counted in that worker's row and is not listed again. Control characters in names, paths and task subjects are printed as spaces. The table ends with `note: Claude sessions could not be listed` when the sessions cannot be listed, then a footer about how memory and CPU are counted. With no agents it prints `no Claude sessions or team workers found`.

`--json` prints the report: `rows` (each with `pid`, `agent`, `task`, `directory`, `processes`, `rssKb` in kB, `cpuPercent` and, for an unconfirmed worker, `reason`), `sessionsError` (`null` when the sessions were listed) and `processTableAvailable`. An unconfirmed row has `null` for `pid`, `processes`, `rssKb` and `cpuPercent`.

Exit codes: 0 when the report is printed; 1 when the process table cannot be read (the text form prints `omc resources: cannot read the process table`; `--json` still prints the report, with `processTableAvailable: false` and no rows); 2 on Windows, which prints `omc resources needs Linux or macOS` and reads nothing, with or without `--json`.

### Grade Sessions

`omc session grade` stores a grade on a saved session. Graders judge its transcript; a CI job can store its own verdict instead.

```bash
omc session grade <id> --graders graders.json      # run a grader file (a JSON array) on the session
omc session grade --all --since 24h --graders graders/   # every project session changed in the last 24 hours
omc session grade <id> --grade pass --source ci --ref "$BUILD_URL"   # store a verdict from CI
omc session grades <id> --json                     # read back the stored grades
```

A CI job can fix the session id before it starts Claude (`claude -p --session-id <uuid>`), run its own checks, and then store the verdict on that session:

```bash
SESSION=$(uuidgen)
claude -p --session-id "$SESSION" "fix the failing test"
# run the project's own checks, then:
omc session grade "$SESSION" --grade pass --source ci --ref "$BUILD_URL" --active-window 0
```

A session whose transcript changed in the last 120 seconds is skipped (`skipped_active`), so a session that has just ended is still skipped until the window has passed; the example passes `--active-window 0` for that reason. `--active-window <seconds>` changes the window, which counts from the last change to the transcript. The same verdict again changes nothing (`unchanged`); another verdict replaces the stored one.

Exit codes: with `--graders`, 0 when every grader passed and a session was graded or unchanged, 1 when a grader failed, 2 when nothing was graded or a transcript could not be read. With `--grade`, 0 when the verdict is stored or already stored, 2 when the session was skipped as active.

### Publish a Session (opt-in)

`omc publish <session-id>` renders a session as one static page (`index.html` and `_headers`) and publishes it to Cloudflare Pages. It is off by default: set `OMC_PUBLISH=1`. Without `--yes` nothing is sent and the exit code is 2, so the command first shows the message count, the masked count, the destination and the path of a local preview, `.omc/publish-preview-session-<id>/site/index.html`. Read that page before you consent; `--yes` renders the session again, so messages added after the preview are published too. `--yes` is the consent itself: OMC does not check that a person typed it, so an agent that may run Bash without a permission prompt can pass it. `artifact_publish` refuses `cloudflare-pages`: only `omc publish` publishes there, because it masks secrets and asks for consent. The page is staged in `.omc/publish-*/site`. The staging folder holds a `.gitignore` with `*`, so git ignores what an interrupted run leaves behind, and only `site/` is published. The staging folder is removed after a publish and after a failure. Without `--yes` it becomes the preview, which the next run for the same session replaces or removes.

- Credentials: `CLOUDFLARE_ACCOUNT_ID` (or `CF_ACCOUNT_ID`), `CLOUDFLARE_API_TOKEN` (or `CF_API_TOKEN`, Pages write permission), `CLOUDFLARE_PAGES_PROJECT_NAME`, optional `CLOUDFLARE_PAGES_BRANCH` (default `main`).
- `OMC_PUBLISH_CREATE_PROJECT=1` creates the Pages project when it does not exist.
- Removing a published session: `artifact_delete` with the id `session-<id>` (the receipt is `.omc/artifacts/session-<id>.json`). Two conditions must hold for the tool on the MCP server: `OMC_ENABLE_TOOLS=artifact` (the artifact tools are off by default), and `CLOUDFLARE_PAGES_PROJECT_NAME` with the credentials, because the delete reads the project from that setting and refuses a receipt that names another project. The Pages provider is registered whenever the credentials are set, so a delete does not need `OMC_PUBLISH=1`; publishing still does. A delete first tries every deployment the receipt names, the current one and the `retired` ones, with Cloudflare's `force` set. Cloudflare refuses to delete the newest deployment of a branch: for each deployment it refuses (a 4xx answer other than 401, 403, 404 or 429), an empty placeholder page (no content of the session) is published on that deployment's branch, and only the refused deployments are deleted again. A network error, a 401, 403 or 429 answer, or a server error publishes nothing and leaves the page as it is. A deployment that is already gone (404) counts as deleted. Then the receipt is removed; the output does not list the deployments. A deployment that cannot be deleted is named with what stays public, and the receipt is kept, so the delete can be retried.
- What a delete cannot undo: a page that was public stays readable for anyone who copied the link or saved the page, and for search engine and cache copies until they expire. The delete removes the deployment on Cloudflare, not those copies. Publish again only after deciding the content is safe to share.
- Each publish replaces the whole site of the Pages project: the manifest holds only the files of this session. Give these pages a project of their own; the project's address shows the last publish.
- A new publish of the same session replaces its page: the new deployment is recorded first, then the previous deployment is deleted. A previous deployment that Cloudflare refuses to delete stays in the receipt; the publish output warns with its ID, and the next publish or delete tries it again.
- Without credentials the publish keeps a local record in `.omc/artifacts/session-<id>.json` (`status: local`) and sends nothing.
- The page is public: secrets are masked before rendering. A comma goes between `Bearer` and a `password`, `passwd` or `passphrase` label that follows it, so the Bearer rule of the Jev masks does not take the label for a token; nothing is removed. The Jev masks of `maskSecrets` run next; then the quoted value after a secret label (`token: "..."`) or after a `--password`, `--token`, `--secret` or `--pass` flag is masked up to its closing quote, which may be on a later line, and the rest of a line after a `password`, `passwd` or `passphrase` label with an unquoted value is masked; the key-shape rules run after that, and the two steps repeat until the text stops changing. A quote opens a value when an even number of the same quotes stand before it on its line. With an odd number it is a closing quote, and the value is skipped only when a character that may follow a closing quote (`)`, `]`, `}`, `,`, `;`, `+`, a white space) or the end of the text stands after it, or a run of asterisks that ends the line or the text (the Jev masks put it in place of the bracket after such a quote, as in `input("API key: ")`, which stays as code); otherwise the value is masked. Known limitation: a value of one word on its first line, after an odd number of the same quotes on that line, is read as closed when the Jev masks leave `***` at the line end (`token = "abc` followed by a line break), so the lines that follow it stay unmasked. A quote after an odd number of backslashes is escaped and not counted; after an even number it is counted. Two exceptions: a value after a `--password`, `--token`, `--secret` or `--pass` flag opens whatever the count, and an apostrophe between two letters (`Here's`) is not counted, unless a string prefix (`b`, `f`, `r`, `u`, `rb`, `br`, `fr` or `rf`, in any case) stands right before the quote, as in `b'abc'`, which makes it a quote. A quoted value that does not close within 2000 characters is masked to the end of the message. Masking recognizes known secret shapes and labels only, so review the messages before you consent. A folder that still holds a credential is refused.
- The messages come from the session's Claude transcript, `<claude config>/projects/<encoded project>/<session-id>.jsonl`. The folder is the project root (the worktree root). A session started in a subfolder of the project keeps its transcript under that subfolder's folder, so it is not found and the command exits 1. A session without a transcript, or with no message in it, is refused with exit 1 before anything is sent.
- Subagent records, meta records (injected caveats and expanded skill prompts) and compaction summaries are not published.
- A session marked off-record (`omc: off-record`, see `docs/JEV.md`) is refused with exit 1 before the page is built, also with `--yes`; the marker of the published session counts, not `CLAUDE_CODE_SESSION_ID`. This is the one exception to the rule that the off-record switch must be on (`OMC_OFF_RECORD=1`, or `OMC_MEMORY=1` while `OMC_OFF_RECORD` is unset): `omc publish` refuses the marked session even when neither is set in its terminal, so the marker alone decides. `omc: on-record` as the first line of a prompt in that session removes the marker; a publish after that sends the whole session, including the messages from the off-record period. The marker is looked up in `OMC_JEV_LOG_DIR`, else `~/.omc/state/jev`: a session switched off under its own `OMC_JEV_LOG_DIR` is refused only when that variable is also set in the terminal that runs `omc publish`.

### Remote A2A agents (`omc a2a`)

Off unless `OMC_A2A=1` is set; every `omc a2a` command refuses otherwise.

```bash
omc a2a discover https://example.com/.well-known/agent.json --add partner
omc a2a agents list
omc a2a agents show partner        # prints the auth type, never its value
omc a2a agents disable partner
omc a2a login partner              # oauth agents: opens the browser, stores the tokens
```

Agents come from `.omc/a2a-agents.json` at the worktree root and from `a2a-agents.json` in the OMC config directory (`~/.claude/.omc/` by default). Each entry has a slug `name`, one of `agent_card_url` or `agent_card_json`, and an optional `auth` block (`apiKey`, `http` with `Bearer` or `Basic` or a raw scheme, `google-credentials`, `oauth`). Secret values take `$VAR` or `!command`. The project file takes no `auth` block at all, so a repository cannot read an environment variable, run a command, or choose a host that receives a credential; those entries belong in the user file. `google-credentials` tokens are sent only to `*.googleapis.com`; a Cloud Run service needs another auth type with its own identity token. `omc a2a agents list`, `show`, `enable`, `disable` and `login` read the registry, `omc a2a discover --add` writes the user file, and the tools `a2a_send`, `a2a_status` and `a2a_cancel` send an entry's credentials to its agent. A 401 or 403 is retried twice with the credential resolved again; a 401 refreshes an OAuth token before the retry. An authenticated request follows a redirect only within its origin, and a redirect from a token endpoint is an error.

Registry agents under `OMC_A2A_GUARD=1`: `a2a_send` refuses them, because the registry has no protected channel; `a2a_status` and `a2a_cancel` still read their tasks. A disabled agent (`omc a2a agents disable`) is refused by all three tools before any request. A name that is a peer in any status never reaches the registry. TOOLS.md describes the journal scope and messageId of registry sends.

`oauth` is the authorization code flow with PKCE: `client_id` is required; `authorization_url`, `token_url` and `scopes` are read from the agent card's `oauth2` `authorizationCode` flow (the 0.3 `type: oauth2` scheme or the 1.0 `oauth2SecurityScheme`) when the entry does not set them. The card is read without credentials, and a redirect is not followed. If it is protected, login asks for `authorization_url` and `token_url` in the entry. When the entry sets both, a card that cannot give the scopes is a warning, and login goes on without scopes. `omc a2a login <name>` opens the browser, receives the code on a loopback port and stores the tokens in `a2a-tokens/<name>.json` (mode 0600) under the OMC config directory. Tokens refresh before they expire. A stored token is used only with the `client_id`, `agent_card_url` and `token_url` it was issued for; after a change to the entry, run `omc a2a login` again. OAuth endpoints must be https, or plain http on loopback, and so must the `agent_card_url` of an entry with `auth`.

Card signatures (A2A v1.0 section 8.4) are off by default. `OMC_A2A_TRUSTED_SIGNERS=<file>` names a JWKS (ES256, EdDSA or RS256 keys, matched by `kid`); a fetched or discovered card that has signatures is accepted when at least one of them verifies against it. A card with no signature is still accepted, and so is a card whose signatures were removed, which is a downgrade a man in the middle can make. `OMC_A2A_REQUIRE_CARD_SIGNATURE=1` (with the trusted set) also refuses an unsigned card. Without the trusted set, `OMC_A2A_REQUIRE_CARD_SIGNATURE=1` is an error.

#### Peers (`OMC_A2A_PEERS=1`)

Off unless `OMC_A2A=1` and `OMC_A2A_PEERS=1` are both set. Each instance has an ed25519 identity in `a2a/identity.json` under the OMC state directory (mode 0600). Its card (`omc-a2a://...`) holds the name, the optional address and the public key, never the private key.

```bash
omc a2a id --name alpha --address http://10.0.0.1:8080   # first run creates the identity and prints the card
omc a2a peers add omc-a2a://...                          # the peer's card; stays pending
omc a2a peers accept beta
omc a2a peers revoke beta                                # takes effect for the next request
omc a2a peers list
omc a2a knock https://10.0.0.2:8080                       # ask beta to accept this instance; waits for beta's owner
```

Peer states are `pending`, `accepted` and `revoked`; they are stored in `a2a/trust.json` (mode 0600). A peer cannot reuse this instance's name or key. Without `--name` the identity is named `omc-` plus 12 hex digits of its public key.

`omc a2a knock <address>` sends this instance's card to the other instance, signed with its identity key, and asks it to accept this one. The other instance keeps the card as pending; at most 20 pending peers wait at once, and a knock beyond that is refused. The command prints each answer and knocks again every 30 seconds while the answer is pending. It exits 0 when the owner accepts (`accepted`) and 1 when the owner revokes (`revoked`). It also exits 1, with the reason printed, when the peer refuses the knock for good (a name held by another key, this instance's own card, the pending limit), and when no decision comes within 30 minutes; a peer that is down or fails is knocked again. The answer is not checked against a key, because the other instance's key is not known before the first knock. Compare the fingerprint that `omc a2a peers accept` prints on both sides before the channel is used.

Every request to a peer carries `X-A2A-Peer` (the sender's name), `X-A2A-To` (the recipient's public key; empty for a knock), `X-A2A-Time` (milliseconds) and `X-A2A-Sig`, an ed25519 signature over the path, the body, the recipient and the time. The server accepts a request only from an accepted peer, addressed to this instance, and with a time within five minutes of its clock. The server signs each reply with its own key over the request signature and the SHA-256 of the reply body (`X-A2A-Reply-Sig`), and the client checks that signature against the peer's key before it reads the reply.

`omc a2a tasks list` shows the tasks of remote peers. A message that the guard held (`OMC_A2A_GUARD=1`) waits there with its text until `omc a2a tasks approve <taskId>` runs it or `omc a2a tasks reject <taskId>` cancels it. A run that fails keeps the text, so approve can run it again, and the approve command exits with code 1 while the task is failed. The reply of an approved message passes the guard before it leaves, whatever `OMC_A2A_GUARD` is set to in the owner's shell. With `OMC_A2A_GUARD=1` the messages travel sealed (X25519 and AES-256-GCM) and pass the guard in both directions. The guard and the reply core run `claude -p` on the login of `claude`; ANTHROPIC_* variables are removed from their environment, CLAUDE_CODE_OAUTH_TOKEN is kept.

### HUD Presets

Enable a supported preset for agent and context visibility in your status line:

```json
{
  "omcHud": {
    "preset": "focused"
  }
}
```

### External Resources

- **[MarginLab.ai](https://marginlab.ai)** - SWE-Bench-Pro performance tracking with statistical significance testing for detecting Claude model degradation

---

## Attention across computers (`omc attention --hosts`)

`omc attention --hosts [names]` lists the agents of this computer and of other computers of the ssh registry in one result. `names` is a comma-separated list of registry names; with no value every registered computer is asked. It implies `--agents`, and without `--hosts` nothing connects. A name the registry does not hold exits 1 before any connection. `--json` prints `{ schema_version, machines }`, one entry per computer (this one first); the exit code is 0 even when a computer does not answer. Setting up another computer (`omc ssh add`, `omc remote grant`, `omc remote allow overview`) is described in ATTENTION.md, under Other computers.

## ACP client (`omc acp`)

Off unless `OMC_ACP=1`. `omc acp run <alias> --cwd <dir> --task <text> [--model <id>] [--timeout <seconds>]` starts the ACP adapter configured under `acp.agents` (defaults: `claude`, `codex`, `gemini`, `opencode`; see Config below), runs one prompt, prints the reply, and stops the adapter's process group when the turn ends. Each run writes its `session/update` events to `.omc/state/acp/<id>.jsonl`.

`--model <id>` selects the model. When the session offers a model config option, a plain name goes first through `session/set_config_option`, and `session/set_model` is tried only when that answers `METHOD_NOT_FOUND`. A name ending in `]` (`model[effort]`) goes first through `session/set_model`, and the config option is tried only when that answers `METHOD_NOT_FOUND`. Without a model config option, the name goes through `session/set_model` only. Any other error from the first method fails the turn with `ACP_MODEL_UNSUPPORTED` and the other method is not tried; so does `METHOD_NOT_FOUND` from the method tried last. A `--timeout` that runs out while the model is being selected fails with `ACP_TURN_TIMEOUT` naming the model selection.

The `opencode` alias runs the `opencode` program on `PATH` (`opencode acp`), not `npx`: OpenCode versions 1 and 2 share the name, and the npm package `opencode-ai` is version 1 only, which cannot open a version 2 database. Install OpenCode so that `opencode` is on `PATH`. Without it the run fails with `ACP_ADAPTER_FAILED` ("the program is not on PATH"), which names two fixes: install the program, or set another command for this alias in the user config, as `acp.agents.opencode` with `command` and `args`, for example `{"acp": {"agents": {"opencode": {"command": "/path/to/opencode", "args": ["acp"]}}}}`. The project file cannot change the command of a known alias.

Config: the user config (`config.json` in the global OMC config directory, `OMC_HOME` or the default one) sets `acp.agents` and `acp.permissions` for every alias. The project `.omc/config.json` may add aliases that neither the defaults nor the user config name, and may set `acp.permissions` only to a policy at or below the user's. Such an alias runs only with `OMC_TRUST_PROJECT_TOOLS=1` in the environment; without it, `run`, `spawn`, `doctor <alias>` and `acp_run` refuse it and name that variable, and `omc acp doctor` without an alias does not probe any project alias. A project entry that changes the command, args or `envAllow` of a known alias, or a project policy looser than the user's, fails with `ACP_CONFIG_INVALID`. Under `disableExternalLLM` (`OMC_SECURITY=strict`, the security config, or the project file of the `--cwd` directory), `omc acp run|spawn` and `acp_run` refuse every alias except `claude`, and `omc acp doctor` lists such an alias as blocked without running it. A relative `command` path in a user `acp.agents` entry counts from the home directory, where that adapter starts.

An incoming protocol message larger than `OMC_ACP_MAX_MESSAGE_BYTES` (default 67108864, 64 MiB) fails the run with `ACP_MESSAGE_TOO_LARGE`; `0` removes the limit.

Permission requests (`session/request_permission`) follow `acp.permissions` (user config, see Config):

- `approve-reads` (default): allows tool calls of kind `read`, `search` or `think`; refuses the others.
- `deny`: refuses every request. `approve-all`: allows every request.
- `ask`: needs a person. A non-interactive run fails the turn with `PermissionPromptUnavailableError`; with `acp.nonInteractivePermissions: "deny"` the request is refused instead.

The adapter receives only `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LANGUAGE`, `TZ`, `TMPDIR`, `TMP`, `TEMP`, `LC_*`, `XDG_*` and the names listed in the alias's `envAllow`. A name in `envAllow` that ends in `_API_KEY`, `_AUTH_TOKEN` or `_OAUTH_TOKEN`, or is `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` or `AWS_BEARER_TOKEN_BEDROCK`, is not passed: a credential reaches an adapter only from the secrets store. A built-in adapter starts in the home directory (npx reads the working directory's `node_modules/.bin` and `.npmrc`); a project command starts in the project directory. Either way the session directory goes over the protocol.

Sessions: `omc acp spawn [alias] --cwd <dir> --task <text> [--mode run|session] [--label <name>] [--resume <target>] [--model <id>] [--timeout <seconds>]`. `--mode run` is one-shot; `--mode session` keeps the agent session, so `--resume <target>` continues it in a later turn (`session/load` on a v1 agent that advertises `loadSession`, `session/resume` on protocol v2; any other agent fails with `ACP_RESUME_UNSUPPORTED` instead of starting a new session). There is no daemon: the process that runs a turn listens on `.omc/state/acp/<id>.sock` while the turn runs (on Windows, a named pipe `\\.\pipe\omc-acp-<id>-<random>` instead of a file; the endpoint is saved in the record as `controlEndpoint` while the turn runs, and `steer`, `cancel` and `close` read it there).

- `omc acp steer [target] --message <text>` queues an instruction; it is sent as the next prompt of the same session when the running turn ends. Without a running turn it fails with `ACP_SESSION_IDLE`.
- `omc acp cancel [target]` cancels the running turn: `session/cancel`, held permission requests answer `cancelled`, and the turn ends within one second with exit code 130.
- `omc acp close [target]` marks the session closed; a closed session cannot be resumed. A running turn whose owner still runs but did not take the cancel (a turn that an older omc started has no control endpoint) keeps running: `close` names it on stderr and exits with code 1, and the record is closed all the same. A one-shot run (`--mode run`) that is still going takes no `steer`, `cancel` or `close`: `close` leaves its record as it is, names the run on stderr and exits with code 0; with `--strict` it exits with code 1 instead. Ctrl-C in its terminal stops such a run, and SIGTERM to its `omc` process stops one in the background (not on Windows, where the signal ends `omc` only and the agent can go on: wait for its end there); a run of the `acp_run` tool ends by itself or at its timeout. When the process that ran it is gone, `close` closes the record.
- `omc acp status|sessions [target]` read the records in `.omc/state/acp/sessions/<id>.json`. A target is a session id, a label, or, when omitted, the project's most recent record; records of team workers are never picked without a target. A file whose `id` is not its file name is not listed. An unknown target fails with `Unable to resolve session target`.
- `omc acp doctor [alias]` prints each adapter command with its `--version` and the session the target resolves to.
- `omc acp doctor --reap` stops the adapters of orphaned records: status running, owner process gone, not updated for 15 minutes. The records are closed. Nothing else is probed. Works without `OMC_ACP`.

MCP tool `acp_run {agent, task, cwd?, mode?, resume?}` is in the `acp` group: it is registered only with `OMC_ACP=1` and `OMC_ENABLE_TOOLS=acp`. Its reply is plain text, clipped to 8000 bytes; the full stream stays in `.omc/state/acp/<id>.jsonl`. Under `disableExternalLLM`, `acp_run` refuses every agent except `claude`. The PreToolUse hook refuses `acp_run` in plan mode, for an agent type whose definition disallows both `Write` and `Edit`, and for an agent type whose definition file exists but has no readable header (a FIFO or another file that is not regular, an unreadable file, a file with no `---` header block, or a header that does not close within the first 64 KiB), because an ACP run works with the agent's own permissions.

## Session advisor (`omc advisor`)

Off unless `OMC_ADVISOR=1`. With it on, each counted main-session tool call may start a detached `claude -p` review of the transcript increment, when `OMC_ADVISOR_EVERY_TOOLS` or `OMC_ADVISOR_EVERY_MIN` says one is due. Its notes are shown with the output of the next tool call of that session; a blocker note holds one Stop. Notes are kept in `<omc root>/state/advisor/inbox.jsonl`, shared by the project; each session has its own folder `sessions/<session>/` with its counters (`state.json`), its locks and its job file.

`omc advisor status [--json]` prints the switch, the review counters, their cost, the last error and the last notes. `omc advisor dump` prints every note of the inbox, one JSON object per line. Both only read that folder.

## GitHub account of a project (`omc github-account`)

`omc github-account set <login> [--host <host>]` assigns the clone of the current directory to one GitHub account. `show [--json]` checks the assignment and `clear` removes it. `set` needs `gh` 2.40 or later and a login for the account in `gh` (`gh auth login --hostname <host>`).

The assignment is kept in the clone's local git config as `omc.githubAccount` and `omc.githubHost`, so every worktree of the clone uses it, and a separate clone of the same repository needs its own `set`. At session start, `gh` gets the token of the account through a line that `CLAUDE_ENV_FILE` runs before each Bash command. `git push` over HTTPS for the host gets the token from a credential helper, and SSH push URLs of the host are rewritten to HTTPS with `url.https://<host>/.pushInsteadOf`. The token is never written to a file or to the config, but it is visible in the environment of the session's commands: every command of the session gets it as `GH_TOKEN`, or as `GH_ENTERPRISE_TOKEN` for a host other than github.com and `*.ghe.com`. Any program run in the session can read it.

- `set` stores `--host` in lower case. It writes the values above, the helper and the rewrite rules, then checks every push URL of every remote on the host (`git remote get-url --push --all`; an SSH alias is resolved with `ssh -G` within 2 s). A URL that would still go over SSH, or that holds a login, makes `set` exit 1 with the remote name and no URL, and it undoes its own writes. The config is then as it was before. If the undo fails for some keys, the message names those keys and the file in the git directory that holds their earlier values (mode 0600 where the system supports it); it prints no value and does not say that nothing was changed.
- Only the push URLs `git@<host>:` and `ssh://git@<host>/` are rewritten to HTTPS by `pushInsteadOf`. An explicit `remote.<name>.pushurl` over SSH is not rewritten (git pushes over SSH), and neither are the other SSH forms (`<host>:path`, `user@<host>:path` for another user, `ssh://<host>/...`, an SSH alias). `set` and `show` refuse such a URL on the host and name the remote; give that remote an `https://<host>/` push URL. Submodules have their own remotes and config, which `set` does not check.
- `set` refuses (exit 1, nothing changed) when `gh` has no login for the account, when a team with the pull request flow exists in any worktree of the clone (`pr_flow_base_branch` in `<omc root>/state/team/*/config.json` for each path of `git worktree list`; the message names the team), or when `credential.https://<host>.helper` holds a value OMC did not write.
- `set` and `show` refuse when git may send another account's credentials to the host without the helper: a netrc entry for the host, or a `default` entry, in the file named by `$NETRC`, in `~/.netrc`, or in `~/_netrc` on Windows; or an `Authorization` `http.extraheader` whose scope is the host or is unscoped (git reads the entries in order, and an empty `http.extraheader` clears the headers of its own scope and of the unscoped ones, so a header cleared by a later reset does not count; a scope that is not a URL counts too). The message names the file or the config origin and the reason, never the login, the password or the header value. Remove that entry or header to use the account.
- When `gh` gives no token, the helper prints `quit=1`, so git stops at it and does not ask `GIT_ASKPASS` or a terminal for a password.
- `clear` refuses in the same team case. It removes only what `set` wrote: the OMC helper in every `credential.https://<host>.helper` (found by its text) and the empty reset written directly before it, the rewrite rules listed in `omc.githubPushRewrite`, `omc.githubAccount` and `omc.githubHost`. Another empty value of the same key is kept. It also works when `omc.githubHost` is missing or invalid: the hosts come from the helper keys and from the recorded rewrite rules. Other values of the same key stay in their order.
- A project without an assignment is not changed, and no `gh` command runs for it. The `githubIdentity` profile is separate from this assignment and takes precedence in OMC tools.
- The assignment covers the project's `gh` and `git push`. An agent that moves to another repository with `cd` keeps the account of the project the session started in.
- The PowerShell tool is on when `CLAUDE_CODE_USE_POWERSHELL_TOOL` is `1`, `true`, `yes` or `on` (any case), or by default on Windows; `0`, `false`, `no` or `off` turns it off on every platform. A later line in `CLAUDE_ENV_FILE` can replace the plain line OMC wrote for this case, and the session warning says so. With it on, the session line is the plain form that PowerShell reads: `GH_TOKEN` (or `GH_ENTERPRISE_TOKEN`) is set to an unavailable value, so `gh` is blocked for the project, while `git push` still uses the account. `set` then prints this warning with the login of the account. Set `CLAUDE_CODE_USE_POWERSHELL_TOOL=0` and restart Claude Code to use `gh`.
- Restart open Claude Code sessions after `set` or `clear`; they read the assignment at start.
- `show` also checks that `credential.https://<host>.helper` holds this account's helper directly after its empty reset, and that both `pushInsteadOf` rules are present. Otherwise it exits 1 and says to run `set` again. A helper written by an older OMC has other text and gets the same message.
- At session start, when git cannot read the account within 2 s or fails, the session env file is left unchanged and the session warns that `gh` may use the default account; the user sees the warning too. When git is not on `PATH`, the session says nothing and leaves the file unchanged.
- A team `config.json` that is not valid JSON makes `set` and `clear` exit 1 and names the file. The team check reads the `.omc` of each worktree and the `OMC_STATE_DIR` of the running process; a centralized team state that is set only in the `env` of `settings.json` is not seen by it.
- Host workers of `omc team`, read-only roles included, get the token of the account in their environment. A team start is refused when gh gives no token. A worker whose token cannot be read at launch gets an unavailable value, never the default account. Workers in containers do not get the account.

## Session pull request binding (`omc pr`)

Off unless `OMC_SESSION_PR=1`. `omc pr bind <number|#N|url>` resolves the pull request with `gh pr view` and records it in the session's state under the project (`.omc/state/sessions/<session>/pr.json`). The session is `--session`, else the first of `CLAUDE_CODE_SESSION_ID`, `CLAUDE_SESSION_ID`, `CLAUDECODE_SESSION_ID`.

- A binding is identified by repository (`host/owner/repo`, lower-cased, from the URL gh returns) and number. The same number in two repositories is two bindings.
- Every bind calls gh. An already bound pull request returns `already-bound` and the file does not change. A failed gh call writes nothing.
- `omc pr unbind <number|#N|url>` removes a binding. A bare number bound in more than one repository is refused; pass the URL.
- `omc pr list [--session id] [--pr n]` lists bindings. `omc session search <query> --pr <number>` keeps sessions bound to that number in any bound repository.
- A `pr.json` written before the `repository` field existed is malformed: delete it and bind again.

## PR watch (`omc pr-watch`)

Off unless `OMC_PR_WATCH=1`. `omc pr-watch add <pr> [--session id] [--role r]` watches a pull request for the current directory; `list` prints the records as JSON; `rm <pr>` stops watching; `daemon start|stop|status` runs the detached watcher.

| Variable | Default | Behavior |
|----------|---------|----------|
| `OMC_PR_WATCH_CYCLE_MS` | `60000` | Time between cycles (50 to 3600000 ms). |
| `OMC_PR_WATCH_LIMIT` | `30` | Open watched PRs read per cycle (1 to 500). |
| `OMC_PR_WATCH_WAKE_MAX_MS` | `3300000` | Time a Stop-hook wake waits before it exits 0 (1000 to 3600000 ms). |

- Issue and review comments are read on every page; the cursor moves only after all of them are read.
- One event per cycle lists the new comments. More than 10 comments, or a pause longer than the larger of 10 minutes and 5 cycles, make one digest: newest first, at most 6000 characters. Comments the session posted itself are skipped.
- Pending events reach the session through the UserPromptSubmit, PostToolUse and SessionStart hooks and the Stop-hook wake `scripts/pr-watch-wake.mjs`. Only the user's own session gets them, not a subagent, a team worker or a headless run. A hook takes whole events up to 4000 bytes at a time and the rest stay pending; one event longer than that is shown shortened. A wake writes at most 600 bytes of event summaries and exits 2, at most once per session per minute. Events that do not fit stay pending for the next wake. One event longer than 600 bytes is cut and counts as delivered.

## Pull request review consent and merge gate

### Review consent (`psm approve`)

Off unless `OMC_PSM_PR_CONSENT=1` is set for `psm.sh` (the `project-session-manager` skill). With it on, a pull request that is not from a collaborator of the repository, or that the precheck flags, is reviewed read-only unless the user has approved its exact commit and author. A pull request from a branch of the same repository by an owner, member or collaborator that the precheck does not flag is not gated; a pull request from a fork is always gated. The read-only limits of step 1 apply only to the Claude session that `psm.sh` starts. With `--no-claude`, `--no-tmux` or no working tmux none is started, and a `claude` you start yourself in that worktree has none of these limits and loads the pull request's project settings.

1. `OMC_PSM_PR_CONSENT=1 bash <skill directory>/psm.sh review "<repo>#<number>"` runs the precheck, fetches the pull request and creates the review worktree. Without consent the review is read-only: Claude gets only `Read`, `Grep` and `Glob`, no shell, no MCP server and no OMC hooks, and the diff is in `.psm/pr.diff`. No code from the pull request runs.
2. `psm.sh` prints the head SHA, the precheck reason codes and the approve command, in this form: `OMC_PSM_PR_CONSENT=1 bash <full path to psm.sh> approve "<repo>#<number>" --sha "<40-character SHA>"`.
3. After checking the pull request, the user types that command in their own terminal. `approve` needs a terminal on stdin, so a pipe or a closed input records nothing. This does not stop a model that has a shell: it can open its own terminal (for example with `tmux`) or append the record to the file itself. `approve` refuses when the pull request head is no longer that SHA, shows the author login and asks `[y/N]`.
4. A yes appends one line to `~/.psm/review-consents.jsonl`: repository, pull request, SHA, author login and time. A later `review` of that exact commit by that author runs with the consent; the execution boundary is then set by `OMC_PSM_REVIEW_SANDBOX` as usual. A new commit needs a new consent.

The review worktree and its branch are reset to the registered head only when they hold nothing else. If either holds a commit that is not that head, the review stops and removes nothing; `psm.sh` prints the git commands that keep those commits. Ignored `node_modules` at any depth, and `dist`, `build`, `coverage`, `.turbo`, `.next` and `.omc` at the root, are not user work: git removes them with the worktree.

With the switch on: the review steps 4, 7 and 8 of `SKILL.md` refuse to run (exit 4), so the review goes through `psm.sh review`. `OMC_PSM_REVIEW_ACK` does not apply. `PSM_SKIP_PERMISSIONS=1` is refused for a review without consent.

The consent record is not a security boundary. It records a `y` answered at a prompt of `psm approve`, which a model with a shell can also produce (step 3), and it is a file in your home directory that any process running as you can edit. The protection is the read-only tool set of a review without consent.

### Merge gate (`merge-gate`)

`/merge-gate <number>` (script `skills/merge-gate/scripts/merge-gate.mjs`) decides whether a pull request may merge on its reviewed head. Only `--execute` with `OMC_PR_MERGE=1` merges.

- `--checks` adds the checks of the head to the output as `checks`: `state` (`passed`, `failed`, `pending`, `unknown` or `none`) and the names of the failed and pending checks. It alone does not hold the merge.
- `.omc/merge-gate.json` with `"requireChecks": true` holds the merge unless `checks.state` is `passed`. The reasons are then `ci_failed`, `ci_pending`, `ci_unknown` or `ci_none`, so a pull request with no checks is held too. The checks are read even without `--checks`. `--admin` never removes a `ci_` reason.

## Headroom proxy and event ledger

### Headroom proxy (`omc --headroom`)

`omc --headroom` routes a launched Claude Code session through a local Headroom proxy on loopback. It is off unless `OMC_HEADROOM=1` is set. The launch refuses unless all of these hold: `ANTHROPIC_API_KEY` is set (a subscription login is refused), `ANTHROPIC_BASE_URL` is unset, Bedrock and Vertex are not selected (`CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`), the `env` block of the user settings file and of the project's `.claude/settings.json` and `.claude/settings.local.json` does not set `ANTHROPIC_BASE_URL` or select Bedrock or Vertex, and the proxy is running and answers its health check. A settings file that cannot be read or parsed also refuses the launch. Remote Control is unavailable in such a session. On Windows the proxy's process is verified by the command line that `Win32_Process` reports through PowerShell, the same check as on Linux and macOS. When that command line cannot be read (PowerShell fails or takes over 5 s), the pid is unverified: `start` and `stop` exit 1 with the reason, `status` prints it and exits 1, and the pidfile `headroom/proxy.json` under the OMC global state directory and the process are left as they are. The message names that file: if the pid is not the Headroom proxy, delete the file.

```bash
omc headroom start [--port 8787]   # run `headroom proxy` on 127.0.0.1 and wait for GET /health
omc headroom status                 # running 127.0.0.1:<port>, stopped (exit 1), or unverified (exit 1; Windows, command line unreadable)
omc headroom stop                  # stop the proxy; a pid that is not the proxy is never signalled
omc headroom setup-mcp [--write]   # print, or with --write register, the Headroom MCP server
omc doctor headroom                # warn about settings that collide with the proxy
```

Variables:

- `OMC_HEADROOM` (`1` enables `--headroom`; default off).
- `OMC_HEADROOM_MODE` (`cache` by default, or `token`): the proxy mode.
- `OMC_HEADROOM_BEACON` (`on` keeps the proxy's own beacon; by default the proxy runs with `HEADROOM_BEACON=off`).
- `OMC_PROXY_TRANSPARENT` is set by `omc --headroom` together with `ANTHROPIC_BASE_URL` and `OMC_ALLOW_LOOPBACK_PROXY_PORT`. It marks the loopback proxy as transparent: the model gates and the SessionStart override treat the session as Anthropic's. Do not set it by hand.

### Notification event ledger (`omc ledger`)

With `OMC_EVENT_LEDGER=1` each notification that the dispatcher accepts is appended to a ledger of public metadata: event, time, session, project and short keywords, never message text or a raw payload. An event that was delivered is not sent again when it is retried with the same record. Only sequential retries are suppressed: two concurrent sends of the same event can both go out. The record key comes from the `eventId` or the `timestamp` the caller passes; today only the session-end notification passes one, so other events are recorded but not deduplicated. Records older than seven days are compacted into per-session summaries, and summaries older than ninety days are deleted.

```bash
omc ledger status                  # segment and record counts, no record content
omc ledger query [--event <name>] [--session-id <id>] [--project <name>]
omc ledger verify                  # check the raw segments; exit 1 on any failure
```

## Troubleshooting

### Diagnose Installation Issues

```bash
/oh-my-claudecode:omc-doctor
```

Checks for:

- Missing dependencies
- Configuration errors
- Hook installation status
- Agent availability
- Skill registration

`omc doctor cache` reports which SessionStart context sections change between runs and the prompt cache read share of recent first turns (see [HOOKS.md](./HOOKS.md)). For Jev, `omc jev status` shows the state of its judgment points, and `omc doctor jev` checks the key, the endpoint and the model. The variables are in [settings-schema.md](./settings-schema.md#jev-variables-in-the-env-block).

`omc doctor processes` lists the child processes OMC recorded (council seats, language servers, and `omc ask` and `omc infer model run` runs under a Claude session) and their state. Recording needs `OMC_PROCESS_REGISTRY=1`; records written earlier are listed either way. `omc doctor processes --stop <pid>` sends SIGTERM to one orphan record, and only when its pid, start identity and process group still match. Any doubt is refused with exit 1, and so is a pid of 1 or below. There is no stop-all; on Windows the command only lists. For `ask` and `infer` records, `--stop` also ends the provider process they started, because it stops every process below the recorded one. Under the `Abandoned` heading, teams left by a session that ended are listed with their state, kind, name, directory, first-seen time and evidence, after the orphan records. `--stop` works on process records only; team entries are handled by `OMC_ABANDONED_CLEANUP`.

`omc doctor push [--pr] [--json]` checks whether git can push from the current project, and with `--pr` whether `gh` is logged in so that a pull request can be opened. It runs `git push --dry-run --no-verify --no-recurse-submodules <remote> HEAD:refs/heads/omc-push-check` with the git prompts off, so nothing is pushed and no ref is created. It does not test branch protection rules. The remote is the first of `branch.<name>.pushRemote`, `remote.pushDefault`, `branch.<name>.remote` and `origin` that has a URL (`remote.<name>.pushurl` or `remote.<name>.url`). A branch setting may hold an address (one with `:` or `/`) instead of a remote name, as `gh pr checkout` writes it; git pushes to that address, and the output names it `the branch remote`, because the address may carry a password. The check has a 20 second limit. Each part reports `ok`, `failed`, `timeout` or `skipped`; `gh` also reports `missing` when it could not be started (no exit code and no timeout), and the text then says `gh could not be started`, so a pull request cannot be opened. `gh` reports `unresolved` when the SSH alias of the remote could not be resolved to a host, so `gh` was not asked and pull request access is unknown; the text says so, and the exit code is 1. A failure gives the cause (host key, SSH key, login, permission, network or other) and never prints git's raw message, which can contain an address with a password. The exit code is 0 only for `ok` and 1 otherwise; `--json` prints the result. Without a repository, commit or remote it says so and checks nothing. It works whether or not `OMC_PUSH_CHECK` is set.

### Configure HUD Statusline

```bash
/oh-my-claudecode:hud setup
```

Installs or repairs the HUD statusline for real-time status updates.

### HUD Configuration (settings.json)

Configure HUD elements in `~/.claude/settings.json`:

```json
{
  "omcHud": {
    "preset": "focused",
    "elements": {
      "cwd": true,
      "agents": true,
      "todos": true,
      "gitRepo": true,
      "gitBranch": true,
      "showTokens": true
    }
  }
}
```

| Element      | Description                                                                                                          | Default |
| ------------ | -------------------------------------------------------------------------------------------------------------------- | ------- |
| `cwd`        | Show current working directory                                                                                       | `false` |
| `gitRepo`    | Show git repository name                                                                                             | `false` |
| `gitBranch`  | Show current git branch                                                                                              | `false` |
| `omcLabel`   | Show [OMC] label                                                                                                     | `true`  |
| `updateNotification` | Show available-update prompt text after the OMC label                                                                  | `true`  |
| `contextBar` | Show context window usage                                                                                            | `true`  |
| `agents`     | Show active agents count                                                                                             | `true`  |
| `todos`      | Show todo progress                                                                                                   | `true`  |
| `ralph`      | Show ralph loop status                                                                                               | `true`  |
| `autopilot`  | Show autopilot status                                                                                                | `true`  |
| `jev`        | Show Jev judgment-point counts and an open breaker (`jev:2 active 3 shadow`); nothing while Jev is off; by default the last element of the main line | `true`  |
| `showTokens` | Show transcript-derived token usage (`tok:i1.2k/o340`, plus `r...` reasoning and `s...` session total when reliable) | `false` |

Additional `omcHud` layout and label options (top-level):

| Option     | Description                                                                       | Default    |
| ---------- | --------------------------------------------------------------------------------- | ---------- |
| `maxWidth` | Maximum HUD line width (terminal columns)                                         | unset      |
| `wrapMode` | `truncate` (ellipsis) or `wrap` (break at `\|` boundaries) when `maxWidth` is set | `truncate` |
| `locale`   | HUD label preset. Supported values: `en`, `zh-CN`                                 | `en`       |
| `labels`   | Per-label HUD text overrides; supported keys only                                 | unset      |

`locale` and `labels` affect only HUD labels. English remains the default, unsupported locale values and unknown label keys are ignored, and explicit `labels` override the locale preset. Supported label keys are `context`, `tokens`, `tool`, `agent`, `skill`, `ralph`, `background`, `thinking`, `staged`, `modified`, `untracked`, `ahead`, and `behind`.

Example:

```json
{
  "omcHud": {
    "locale": "zh-CN",
    "labels": {
      "context": "CTX"
    }
  }
}
```

Available presets: `minimal`, `focused`, `full`, `dense`, `analytics`, `opencode`

### Common Issues

| Issue                 | Solution                                                                         |
| --------------------- | -------------------------------------------------------------------------------- |
| Commands not found    | Re-run `/oh-my-claudecode:omc-setup`                                             |
| Hooks not executing   | Check hook permissions: `chmod +x ~/.claude/hooks/**/*.sh`                       |
| Agents not delegating | Verify CLAUDE.md is loaded: check `./.claude/CLAUDE.md` or `~/.claude/CLAUDE.md` |
| LSP tools not working | Install language servers: `npm install -g typescript-language-server`            |
| Token limit errors    | Use `/oh-my-claudecode:` for token-efficient execution                           |

### Auto-Update

Oh-my-claudecode includes a silent auto-update system that checks for updates in the background.

Features:

- **Rate-limited**: Checks at most once every 24 hours
- **Concurrent-safe**: Lock file prevents simultaneous update attempts
- **Platforms**: on macOS and Linux the standalone hook starts `omc` directly. On Windows a hidden detached `node` process starts `omc` (the hook runs itself with a flag); that path is not checked on Windows.

`silentAutoUpdate: true` in `.omc-config.json` applies only to a standalone install (npm), and it is off unless you set it to `true`. In a standalone install the SessionStart hook starts `omc update --background` as a detached process and does not wait for it. The hook starts nothing when one of these is true:

- The hooks are switched off: `DISABLE_OMC` is `1` or `true`, or `OMC_SKIP_HOOKS` lists `session-start`.
- `OMC_SECURITY=strict` is set.
- `security.disableAutoUpdate` is `true` in the user config, or in the project's `.claude/omc.jsonc`. A project file that exists but cannot be parsed also blocks it.
- The plugin is enabled in `settings.json`.
- `.omc-version.json` shows an update check within the last 24 hours.

A run takes the same install lock as a manual `omc update`. If that lock is busy, nothing is installed.

In plugin mode the SessionStart hook prints a warning instead and starts nothing. Claude Code updates the plugin through its marketplace.

To manually update, re-run the plugin install command or use Claude Code's built-in update mechanism.

### Update agent CLIs

`omc update --agents` updates the agent CLIs that are out of date and not running. It does not update OMC itself; that is `omc update`.

```bash
omc update --agents          # check, then update the idle agents that are out of date
omc update --agents --check  # only list the agents that are out of date
```

- **Which agents.** The built-in agents that a team used in the last 30 days. When there are none, every installed built-in agent that has a release source is checked: codex, gemini, opencode, blackbox, cursor, antigravity, grok and openhands. Claude Code is never checked. Team starts record the agents they use only while `OMC_AGENT_CLI_UPDATE_CHECK=1`; without it no use is recorded, so the 30-day list empties as the old records age out.
- **No switch needed.** The command reads the release sources itself, so it works without `OMC_AGENT_CLI_UPDATE_CHECK`.
- **Install command.** It follows the real path of the program:
  - under the npm global root (`npm root -g`): `npm install -g <package>@latest`; the packages are `@openai/codex`, `@google/gemini-cli`, `@blackbox_ai/blackbox-cli`, and for opencode `opencode-ai` before 2.0.0 or `@opencode/cli` from 2.0.0;
  - under a Homebrew Cellar: `brew upgrade <formula>`; under Caskroom: `brew upgrade --cask <cask>`;
  - under `uv/tools/openhands`: `uv tool upgrade openhands`;
  - otherwise the program's own update command: `cursor-agent update`, `grok update`, `opencode upgrade`, `agy update` for antigravity, and `codex update` for codex 0.126.0 and later.
  - Programs that mise, Volta, asdf or pnpm installed are not run: a `mise` or `volta-shim` file, a path with a `shims`, `.volta` or `.asdf` folder, a program under `VOLTA_HOME`, a program in a `pnpm` folder, and a program under `PNPM_HOME` when that folder has a `global/` folder. Programs under another `node_modules` tree are not run either. The line is `<agent>: installed by another tool; update it there`, and the same line is printed when no command is known (for example codex older than 0.126.0 installed outside npm).
- **Running programs are skipped.** Before each program the command reads `ps -axww -o args=` and skips the program when a process line:
  - has a word whose file name is the program's name (`cursor-agent` for cursor, `agy` for antigravity), or
  - contains the program's path, its real path, or its install directory (the folder of the nearest `package.json` for npm installs; the Cellar, Caskroom or uv tool folder otherwise), or
  - for cursor, contains `cursor-agent/versions/`.
  The rule is wide on purpose: an idle program is skipped too when, for example, an editor has a file named `codex` open. A skipped program gets its line and is updated by a later run. If `ps` fails, the program counts as running.
- **Output.** One line per agent:

  ```text
  codex: could not check the newest version
  codex: updated 0.177.0 -> 0.180.0
  gemini: skipped, it is running; run omc update --agents again when it is idle
  codex: still 0.177.0 after "brew upgrade codex"; this installer may not have 0.180.0 yet
  codex: update failed (exit 243): npm install -g @openai/codex@latest
    <last five lines of the command's stderr>
  ```

  `still` means the command ran but the program is not at the latest version yet. `updated with "<command>", but its new version could not be read` means the command exited 0 and the new version cannot be read; the old version is not shown and the version is not recorded as tried. `update failed` means the command exited non-zero; `exit unknown` appears when it gave no exit code, for example after the 10-minute limit. `could not check the newest version` means the release source of that agent could not be read in this run.
- **Exit code.** 1 only when an update failed or the command itself threw. Skipped and `still` lines exit 0. When an update failed, every line goes to stderr.
- **One update at a time.** A lock file in OMC's global state directory is held while the programs are updated. A second run does not wait: while another update holds the lock, the command prints `An agent CLI update is running.` and `Wait until omc update --agents finishes.` and exits 0.
- **`--check`.** Installs nothing. It still reads the release sources and stores the versions. It prints `codex: update available 0.177.0 -> 0.180.0` for each outdated agent and `codex: could not check the newest version` for each agent that could not be checked; `All agent CLIs are up to date.` is printed only when neither applies.
- **Windows.** Nothing is installed. Each outdated agent gets `<agent>: run this to update: <command>` with the command to paste, or the `installed by another tool` line when no command is known. Programs that mise, asdf or pnpm installed get the `installed by another tool` line, as they do on the other platforms. A Volta program gets it only when `VOLTA_HOME` names its folder: Volta's default folder on Windows, `%LOCALAPPDATA%\Volta`, is not recognized without it. The command is `npm install -g <package>@latest` only when the npm package's `node_modules` folder sits beside the program (the file `package.json` under it is checked, nothing is run); otherwise it is the program's own update command (`codex update` for codex 0.126.0 and later, `cursor-agent update`, `grok update`, `opencode upgrade`, `agy update`). No `uv` command is printed, so openhands gets the `installed by another tool` line.
- **Automatic update.** Set `OMC_AGENT_CLI_UPDATE_CHECK=1` and `OMC_AGENT_CLI_AUTO_UPDATE=1`. The detached check that a team start or a session start schedules (a session start does not, when it is off-record or lean; at most once a day, and at once for an agent the last check did not cover) then runs the same update without asking, and writes its lines to `agent-cli-updates.log` in the OMC config directory, each with an ISO timestamp. With `OMC_SECURITY=strict`, or `security.disableAutoUpdate` set to `true` in the user config or in the project's `.claude/omc.jsonc`, the check still runs but nothing is installed; these settings take precedence over `OMC_AGENT_CLI_AUTO_UPDATE`. The manual command is not affected by them.
  - When a run leaves a program below the latest version, that version is recorded as tried, and the automatic run skips it until a newer version is released. A failed command is not recorded, so the automatic run tries it again at its next check. The manual command tries recorded versions too.

### Uninstall

Run `bash <plugin root>/scripts/uninstall.sh` first and answer `y` at its prompt: it removes OMC's hooks and HUD statusLine from settings.json and the OMC block from CLAUDE.md (and CLAUDE-omc.md when it holds nothing else), which `/plugin uninstall` leaves in place (`<plugin root>` is the plugin's install directory, the one that contains `scripts/`). The script first copies each of these files that it changes to `<file>.bak`, for example `settings.json.bak` and `CLAUDE.md.bak` (with the date added when that name is taken). It deletes `.omc-config.json`, your OMC settings, without a backup: copy that file first if you plan to reinstall. The file stays only when a `find-node.sh` launcher remains in the `hud/` or `hooks/` folder of the config directory.

Then use Claude Code's plugin management:

```
/plugin uninstall oh-my-claudecode@oh-my-claudecode
```


---

## Update telemetry

Off by default. Nothing is sent unless you turn it on and set an endpoint.

```bash
omc telemetry status   # show whether it is enabled
omc telemetry on       # set telemetry.enabled in .omc-config.json
omc telemetry off      # clear telemetry.enabled; an endpoint you set stays
```

**Endpoint.** `OMC_TELEMETRY_URL` wins over `telemetry.endpoint` in `.omc-config.json`. Only `https://` is accepted, plus `http://` to a loopback host (`127.0.0.1`, `::1`, `localhost`). Any other address sends nothing. Requests time out after 1500 ms; errors are dropped.

**Switches (script-only, read by `scripts/`).**

| Variable | Effect |
|----------|--------|
| `OMC_DISABLE_TELEMETRY=1` | Turns telemetry off whatever the config says. |
| `OMC_TELEMETRY_URL` | Endpoint, overriding `telemetry.endpoint`. |

**Events.** Each event carries exactly these fields and nothing else:

| Field | Value |
|-------|-------|
| `schemaVersion` | `1` |
| `event` | `update_check_started`, `update_check_completed`, `update_install_started`, `update_install_completed`, `update_install_failed` |
| `installId` | Random UUID v4, created once under the OMC state root and kept until you delete it. |
| `occurredAt` | ISO 8601 time in UTC. |
| `result` | `available`, `up_to_date`, `installed`, `failed`, `blocked_plugin_session` (only on check-completed and install events). |
| `installMethod` | `script`, `npm`, `source`, `plugin` (omitted when unknown). |

A plugin session checks for updates from the SessionStart refresh child, at most once per 24 h cache window, and only when that child actually queries the npm registry. A cache hit sends nothing.

Limit of the update telemetry: it is sent only by the detached refresh child. A session started inside a workspace (a git repository) runs its update check inline, without the child, so that session sends no update telemetry, and a refresh child that finds the 24 h cache fresh sends none either. Telemetry therefore covers the update checks that a session outside a workspace starts. Plugin installs that read the marketplace clone do not query the registry, so they send nothing.

---

## Interrogate inline publication (opt-in)

`/oh-my-claudecode:interrogate` can publish its verified findings as inline comments on the open pull request of the current branch. Nothing is published by default.

```bash
node skills/interrogate/scripts/pr-inline-review.mjs <findings.json> --pr 123 [--repo owner/repo]          # trial: prints the payload
OMC_PR_INLINE_PUBLISH=1 node skills/interrogate/scripts/pr-inline-review.mjs <findings.json> --pr 123 --post --approved <payloadSha256>
```

- **Switch**: `--post` writes one review only with `OMC_PR_INLINE_PUBLISH=1`. Without it the script exits with code 2 (`publication disabled`) and calls no `gh`. The variable is read by the script, not by `src/`, so it is not in the environment inventory.
- **Trial**: without `--post` the script prints the review payload and its `payloadSha256`, and writes nothing. `--post` writes only the payload whose hash matches `--approved`; a new PR head, edited findings, or a change in the findings already on the PR stops the run with exit code 1.
- **Head check**: `reviewedSha` of the findings file (the commit the review ran at) must equal the PR head, the local HEAD must equal the PR head, and no reviewed file may have an uncommitted change; otherwise the run exits with code 1 and sends nothing, trial included.
- **Outbound gate**: every text that would be sent is scanned with the rules of `omc public-check` (the `publicBoundary` section of `.omc-config.json` in the Claude config directory). A hit, or a scan that fails, exits with code 1 and sends nothing; the message names the finding and the field, never the text.
- **Skip**: a `## Skip` section in the `REVIEW.md` of the pull request's base branch lists globs, read through the API and not from the checkout; findings on those files are left out.
- **Re-runs**: a finding whose `omc-interrogate` marker is already on the pull request is counted as persistent and not posted again.
- **Failed write**: when the write fails the script reports that the write state is unknown and does not retry; check the pull request comments before running it again.

## Changelog

See [CHANGELOG.md](../CHANGELOG.md) for version history and release notes.

---

## License

MIT - see [LICENSE](../LICENSE)

## Credits

Inspired by [oh-my-opencode](https://github.com/code-yeongyu/oh-my-opencode) by code-yeongyu.

## Crash journal (opt-in)

`OMC_CRASH_LOG=1` turns on the crash journal. Off by default: nothing is written and nothing is read. With it on, these failures are recorded as one JSON row each in `crashes.jsonl`:

- a hook that exits with a code other than 0 or 2 (exit code 2 is the legal block of the hook protocol), including a hook killed by a signal (its row names the signal and has no exit code), and a hook that runs past its time limit (`timeout`);
- an uncaught exception or unhandled rejection in the MCP server or the CLI, which then exits with code 1.

Rows with the same signature (kind, script name and the top three stack frames, without absolute paths) are one group. The journal rotates at 2 MiB and keeps two older files.

- `omc crash list [--json]` lists the groups with their counts and whether an issue exists. The text form prints each signature in full (64 hex characters); `show` and `report` take that full value, not a prefix.
- `omc crash show <signature>` prints the rows of one group.
- `omc crash report <signature>` prints the sanitized report and its sha256. `omc crash report <signature> --confirm <first 12 characters of the sha256>` creates one GitHub issue with `gh`, after checking for an existing issue with the same signature. Without `gh` or a login it prints the text for manual pasting and exits with code 2.
- At session start, one line for the user appears at most once a day while a signature has no issue.
- `OMC_CRASH_REPO` (`owner/repo`) overrides the repository used by `omc crash report`; the default is the repository in `package.json`.

Script-only settings (read by `scripts/`):

- `OMC_CRASH_LOG_DIR`: the journal directory, default `~/.omc/state/crash/`. `CLAUDE_PLUGIN_DATA` is not used. The directory is created owner-only (0700) and the files are 0600. The row's message has control characters removed; the text is sanitized only when `omc crash report` or the relay reads it.
- `OMC_CRASH_SENTRY_DSN`: an optional Sentry DSN. Only with `OMC_CRASH_LOG=1` and a DSN set does session start launch a detached process that sends each unsent signature as one envelope, after sanitizing it (a sanitizer refusal skips that signature). The code contains no DSN; the operator sets it.
