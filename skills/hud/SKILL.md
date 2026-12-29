---
name: hud
description: Configure the status bar HUD (statusline layout, presets, display elements)
argument-hint: "[setup|minimal|focused|full|status]"
role: config-writer  # DOCUMENTATION ONLY - This skill writes to ~/.claude/ paths
scope: ~/.claude/**  # DOCUMENTATION ONLY - Allowed write scope
level: 2
disable-model-invocation: true
omc-on-demand: true
---

# HUD Skill

Configure the OMC HUD (Heads-Up Display) for the statusline.

Note: All `~/.claude/...` paths in this guide respect `CLAUDE_CONFIG_DIR` when that environment variable is set.

## Quick Commands

| Command | Description |
|---------|-------------|
| `/oh-my-claudecode:hud` | Show current HUD status (auto-setup if needed) |
| `/oh-my-claudecode:hud setup` | Install/repair HUD statusline |
| `/oh-my-claudecode:hud minimal` | Switch to minimal display |
| `/oh-my-claudecode:hud focused` | Switch to focused display (default) |
| `/oh-my-claudecode:hud full` | Switch to full display |
| `/oh-my-claudecode:hud status` | Show detailed HUD status |

## Auto-Setup

Always run the setup script below for `/oh-my-claudecode:hud setup`. For plain `/oh-my-claudecode:hud`, check the config directory (`${CLAUDE_CONFIG_DIR:-$HOME/.claude}`). Run setup if `hud/omc-hud.mjs` is missing **or** `settings.json` is missing or has no `statusLine`. Check only whether the setting exists; do not print the settings file. After setup, report the script output and tell the user to restart Claude Code.

**IMPORTANT**: Run the script. Do NOT write the wrapper or edit `settings.json` by hand.

### Setup (One Command)

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hud-setup.mjs"
```

The script:
- copies the canonical wrapper `scripts/lib/hud-wrapper-template.txt` to `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/hud/omc-hud.mjs`, with its helpers (`omc-hud-cache.sh`, `find-node.sh`, `lib/config-dir.*`); the template is the single source of truth and is guarded by drift tests (`src/__tests__/hud-wrapper-template-sync.test.ts`, `src/__tests__/paths-consistency.test.ts`);
- sets `statusLine` to the same cached command the installer writes, so the HUD refreshes at most every 15 seconds per session. It replaces a missing `statusLine`, a legacy string, or an existing OMC `statusLine`;
- leaves a `statusLine` owned by another tool unchanged and reports it;
- removes the legacy `omc-hud.js`.

The command uses forward slashes and works on Windows as well.

To disable the 15-second refresh throttle, set `OMC_HUD_MIN_REFRESH_SECONDS=0` in the environment of Claude Code.

## Display Presets

### Minimal
Shows only the essentials:
```
[OMC] ralph | todos:2/5
```

### Focused (Default)
Shows all relevant elements:
```
[OMC] branch:[main] | ralph:3/10 | US-002 | skill:planner | ctx:67% | agents:2 | bg:3/5 | todos:2/5
```

### Full
Shows everything including multi-line agent details:
```
[OMC] repo:[oh-my-claudecode] branch:[main] | ralph:3/10 | US-002 (2/5) | ctx:[████░░]67% | agents:3 | bg:3/5 | todos:2/5
├─ O architect    2m   analyzing architecture patterns...
├─ e explore     45s   searching for test files
└─ s executor     1m   implementing validation logic
```

## Multi-Line Agent Display

When agents are running, the HUD shows detailed information on separate lines:
- **Tree characters** (`├─`, `└─`) show visual hierarchy
- **Agent code** (O, e, s) indicates agent type with model tier color
- **Duration** shows how long each agent has been running
- **Description** shows what each agent is doing (up to 45 chars)

## Display Elements

| Element | Description |
|---------|-------------|
| `[OMC]` | Mode identifier |
| `repo:[name]` | Git repository name (cyan) |
| `branch:[name]` | Git branch name (cyan); in a linked worktree followed by `wt:[name]`. The brackets let a double-click select only the value |
| `ralph:3/10` | Ralph loop iteration/max |
| `US-002` | Current PRD story ID |
| `skill:name` | Last activated skill (cyan) |
| `effort:high` | Effort level from Claude Code (dim low, cyan medium, yellow high, magenta xhigh, bold magenta max) |
| `ctx:67%` | Context window usage |
| `agents:2` | Running subagent count |
| `bg:3/5` | Background task slots |
| `todos:2/5` | Todo completion |
| `jev:1 active 0 shadow` | Jev judgment points that run, and an open breaker; nothing while Jev is off |

## Usage Limits

The five-hour and weekly limit values come from the `rate_limits` field that Claude Code sends on stdin. When stdin has none, the HUD reads them from the usage API with the OAuth token. A token without the `user:profile` scope (for example a `claude setup-token` token in headless setups, `CLAUDE_CODE_OAUTH_TOKEN`) gets no data from that API, so those values stay blank unless stdin carries `rate_limits`.

## Color Coding

- **Green**: Normal/healthy
- **Yellow**: Warning (context >70%, ralph >7)
- **Red**: Critical (context >85%, ralph at max)

## Configuration Location

HUD config is stored in `~/.claude/settings.json` under the `omcHud` key (or your custom config directory if `CLAUDE_CONFIG_DIR` is set).

Legacy config location (deprecated): `~/.claude/.omc/hud-config.json`

## Manual Configuration

You can manually edit the config file. Each option can be set individually - any unset values will use defaults.

```json
{
  "preset": "focused",
  "elements": {
    "omcLabel": true,
    "updateNotification": true,
    "ralph": true,
    "autopilot": true,
    "prdStory": true,
    "activeSkills": true,
    "lastSkill": true,
    "contextBar": true,
    "agents": true,
    "agentsFormat": "multiline",
    "backgroundTasks": true,
    "todos": true,
    "thinking": true,
    "thinkingFormat": "text",
    "effort": true,
    "permissionStatus": false,
    "apiKeySource": false,
    "profile": true,
    "promptTime": true,
    "sessionHealth": true,
    "sessionDisplay": "duration",
    "useBars": true,
    "modelBrackets": true,
    "showCallCounts": true,
    "callCountsFormat": "auto",
    "safeMode": true,
    "maxOutputLines": 4
  },
  "thresholds": {
    "contextWarning": 70,
    "contextCompactSuggestion": 80,
    "contextCritical": 85,
    "ralphWarning": 7
  },
  "staleTaskThresholdMinutes": 30,
  "contextLimitWarning": {
    "threshold": 80,
    "autoCompact": false
  }
}
```

### Stop guard

`omcHud.thresholds` and `omcHud.contextLimitWarning` control the HUD, not the Stop hook that asks you to run `/compact`. Set `OMC_CONTEXT_GUARD_THRESHOLD` to an integer from 1 to 94 (default 75%). Values of 95 or higher fall back to 75, not off. To disable just this hook, add `context-guard-stop` to the comma-separated `OMC_SKIP_HOOKS` environment variable.

### Call counts

The call-count badge covers the whole session transcript. Tool, agent and skill calls are counted once per `tool_use` id, also when the transcript repeats a record. For a transcript over 4 MiB the HUD keeps the counts and the position reached in `.omc/state/sessions/<session>/hud-call-counts.json` and reads only what was appended since. A backlog over 64 MiB is spread over several renders, which show the counts of the last 4 MiB until it is read. Lines over 16 MiB are not counted. The file is removed when its session ends.

### modelBrackets

Controls the `model:` field format:
- `true` (default): `model:[Sonnet 4.6]`
- `false`: `model: Sonnet 4.6` (pre-5.29 plain style without square brackets)

### callCountsFormat

Controls the call-count badge icon style:
- `"auto"` (default): emoji on macOS/Linux, ASCII on Windows/WSL
- `"emoji"`: force `🔧 🤖 ⚡`
- `"ascii"`: force `T: A: S:`

### sessionDisplay

What the `session:` field shows (requires `sessionHealth`):
- `"duration"` (default): elapsed time, e.g. `session:12m`
- `"id"`: first 8 characters of the current status-line `session_id`, e.g. `session:abcd1234`; omitted when Claude Code sends no ID

### safeMode

When `safeMode` is `true` (default), the HUD strips ANSI codes and uses ASCII-only output to prevent terminal rendering corruption during concurrent updates. This is especially important on Windows and when using terminal multiplexers.

### agentsFormat Options

- `count`: agents:2
- `codes`: agents:Oes (type-coded with model tier casing)
- `codes-duration`: agents:O(2m)es (codes with duration)
- `detailed`: agents:[architect(2m),explore,exec]
- `descriptions`: O:analyzing code | e:searching (codes + what they're doing)
- `tasks`: [analyzing code, searching...] (just descriptions)
- `multiline`: Multi-line display with full agent details on separate lines

## Troubleshooting

If the HUD is not showing:
1. Run `/oh-my-claudecode:hud setup` to auto-install and configure
2. Restart Claude Code after setup completes
3. If still not working, run `/oh-my-claudecode:omc-doctor` for full diagnostics

**Legacy string format migration:** Older OMC versions wrote `statusLine` as a plain string (e.g., `"~/.claude/hud/omc-hud.mjs"`). Modern Claude Code (v2.1+) requires an object format. Running the installer or `/oh-my-claudecode:hud setup` will auto-migrate legacy strings to the correct object format:
```json
{
  "statusLine": {
    "type": "command",
    "command": "node ${CLAUDE_CONFIG_DIR:-$HOME/.claude}/hud/omc-hud.mjs"
  }
}
```

**Node 24+ compatibility:** The HUD wrapper script imports `homedir` from `node:os` (not `node:path`). If you encounter `SyntaxError: The requested module 'path' does not provide an export named 'homedir'`, re-run the installer to regenerate `omc-hud.mjs`.

Manual verification:
- HUD script: `~/.claude/hud/omc-hud.mjs`
- Settings: `~/.claude/settings.json` should have `statusLine` configured as an object with `type` and `command` fields

---

*The HUD updates automatically every ~300ms during active sessions.*
