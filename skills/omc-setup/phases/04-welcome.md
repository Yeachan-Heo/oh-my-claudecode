# Phase 4: Completion

## Detect Upgrade

Read the previous setup metadata even on resume or `--force`. Step 2.4 leaves it intact until Mark Completion below. A config file alone is not evidence of an upgrade: Phase 2 can create one on a fresh install.

```bash
CONFIG_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
case "$CONFIG_DIR" in
  "~") CONFIG_DIR="$HOME" ;;
  "~/"*) CONFIG_DIR="$HOME/${CONFIG_DIR#\~/}" ;;
  "~\\"*) CONFIG_DIR="$HOME/${CONFIG_DIR#\~\\}" ;;
esac
if [ -f "$CONFIG_DIR/commands/ralph-loop.md" ]; then
  echo "upgrade-2x"
elif [ -f "$CONFIG_DIR/.omc-config.json" ]; then
  node -e 'const { setupVersion, setupCompleted, pendingLegacyMigration } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8").replace(/^\uFEFF/, "")); const legacy = pendingLegacyMigration === true || /^v?[2-4](\.|$)/.test(setupVersion) || (setupCompleted && (!setupVersion || setupVersion === "unknown")); console.log(legacy ? "legacy-setup" : "standard");' "$CONFIG_DIR/.omc-config.json"
else
  echo "standard"
fi
```

Set `IS_UPGRADE=true` only for `upgrade-2x` (the special 2.x welcome).

## Show Welcome Message

### For New Users (IS_UPGRADE is not true):

```
OMC Setup Complete!

You don't need to learn any commands. I now have intelligent behaviors that activate automatically.

WHAT HAPPENS AUTOMATICALLY:
- Complex tasks -> I parallelize and delegate to specialists

MAGIC KEYWORDS (optional power-user shortcuts):
Just include these words naturally in your request:

| Keyword | Effect | Example |
|---------|--------|---------|
| autopilot | Autonomous execution | "autopilot build me a todo app" |
| ralph | Persistence mode | "ralph: fix the auth bug" |
| ralplan | Iterative consensus planning | "ralplan this feature" |
| deep interview | Requirements interview | "deep interview me before coding" |
| deslop / anti-slop | Cleanup review | "deslop this module" |
| deep-analyze | Analysis mode | "deep-analyze the flaky test" |
| tdd | TDD mode | "tdd the parser" |
| deepsearch | Codebase search | "deepsearch where config is loaded" |
| cancelomc | Stop active OMC modes | "cancelomc" |

CANONICAL WORKFLOWS (Tier-0):
omc-plan -> execute -> omc-review -> verify, invoked as /oh-my-claudecode:omc-plan and /oh-my-claudecode:omc-review.
/deep-interview and /ralplan are independent planning workflows.
/research and /team are internal lanes; /autopilot, /autoresearch, /ralph, /ultragoal stay directly invocable.

TEAMS:
Spawn coordinated agents with shared task lists and real-time messaging:
- /oh-my-claudecode:team 3:executor "fix all TypeScript errors"
- /oh-my-claudecode:team 5:debugger "fix build errors in src/"
Teams use Claude Code's implicit agent team (spawn teammates directly with distinct `name` values; no TeamCreate/TeamDelete in Claude Code 2.1.178+). Team orchestration is explicit via /team — there is no bare "team" keyword.

MCP SERVERS:
Register extra MCP servers (web search, GitHub, etc.) through Claude Code's native MCP config (`claude mcp add ...` or the path selected by `CLAUDE_MCP_CONFIG_PATH`; by default, `$CLAUDE_CONFIG_DIR/.claude.json` when `CLAUDE_CONFIG_DIR` names a profile other than `~/.claude`, otherwise `~/.claude.json`). OMC's bundled MCP server is already registered via the plugin's .mcp.json.

HUD STATUSLINE:
The status bar now shows OMC state. Restart Claude Code to see it.

OMC CLI HELPERS (if installed):
- omc hud         - Render the current HUD statusline
- omc teleport    - Create an isolated git worktree
- omc team status - Inspect a running team job
- Session summaries are written to `.omc/sessions/*.json`

That's it! Just use Claude Code normally.
```

### Retired in 5.0.0 (older configuration only)

Show this section for `upgrade-2x` or `legacy-setup` from the Detect Upgrade output (`legacy-setup` covers any persisted `setupVersion` 2.x-4.x, so 4.x users see it, and includes migration the installer left pending). Skip it for `standard`.

The following commands and keywords were removed in 5.0.0 with no stub or alias:
/ultrawork, /ultraqa, /ultrapilot, /swarm, /pipeline, /merge-readiness,
/deep-dive, /sciomc, /ccg, /omc-teams, /setup, /mcp-setup, /omc-reference,
/learner, /writer-memory, /local-build-reminder.
Use the replacement instead — see the migration table in docs/MIGRATION.md
(commonly /execute for ultrawork, /verify for ultraqa, /team for omc-teams,
/omc-setup for setup, and Claude Code's native MCP config for mcp-setup;
/wiki for omc-reference).

### For Users Upgrading from 2.x (IS_UPGRADE is true):

```
OMC Setup Complete! (Upgraded from 2.x)

IMPORTANT: Some legacy 2.x and 3.x commands were retired in 5.0.0 and are
not aliased. Use the replacement workflows listed in the migration table.

WHAT'S NEW in 3.0:
You no longer NEED those commands. Everything is automatic now:
- Just say "autopilot build me ..." instead of /autopilot
- Just say "ralph: <task>" instead of /ralph
- Just say "cancelomc" instead of /cancel

MAGIC KEYWORDS (power-user shortcuts):
| Keyword | Same as old... | Example |
|---------|----------------|---------|
| autopilot | /autopilot | "autopilot build me a todo app" |
| ralph | /ralph | "ralph: fix the bug" |
| ralplan | /ralplan | "ralplan this feature" |
| deep interview | /deep-interview | "deep interview me before coding" |
| cancelomc | /cancel | "cancelomc" |

TEAMS (NEW!):
Spawn coordinated agents with shared task lists and real-time messaging:
- /oh-my-claudecode:team 3:executor "fix all TypeScript errors"
- Uses Claude Code's implicit agent team (spawn teammates directly with distinct `name` values; no TeamCreate/TeamDelete in Claude Code 2.1.178+)

HUD STATUSLINE:
The status bar now shows OMC state. Restart Claude Code to see it.

OMC CLI HELPERS (if installed):
- omc hud         - Render the current HUD statusline
- omc teleport    - Create an isolated git worktree
- omc team status - Inspect a running team job
- Session summaries are written to `.omc/sessions/*.json`

Your configuration is preserved; retired commands are not recreated.
```

## Optional Rule Templates

OMC includes rule templates you can copy to your project's `.claude/rules/` directory for automatic context injection:

| Template | Purpose |
|----------|---------|
| `coding-style.md` | Code style, immutability, file organization |
| `testing.md` | TDD workflow, 80% coverage target |
| `security.md` | Secret management, input validation |
| `performance.md` | Model selection, context management |
| `git-workflow.md` | Commit conventions, PR workflow |
| `karpathy-guidelines.md` | Coding discipline -- think before coding, simplicity, surgical changes |

Copy with the command below. It keeps a rule file the project already has and names it, and it leaves out the `README.md` of the templates:
```bash
mkdir -p .claude/rules
failed=0
for rule in "${OMC_SETUP_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT}}/templates/rules/"*.md; do
  name="${rule##*/}"
  if [ "$name" = README.md ]; then continue; fi
  if [ -e ".claude/rules/$name" ] || [ -L ".claude/rules/$name" ]; then
    echo "Kept the existing .claude/rules/$name"
  else
    cp "$rule" ".claude/rules/$name" || failed=1
  fi
done
[ "$failed" = 0 ]
```

See `templates/rules/README.md` for details.

## Mark Completion

Get the current OMC version and mark setup complete:

```bash
# Get current OMC version from CLAUDE.md
OMC_VERSION=""
CONFIG_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
case "$CONFIG_DIR" in
  "~") CONFIG_DIR="$HOME" ;;
  "~/"*) CONFIG_DIR="$HOME/${CONFIG_DIR#\~/}" ;;
  "~\\"*) CONFIG_DIR="$HOME/${CONFIG_DIR#\~\\}" ;;
esac
if [ -f ".claude/CLAUDE.md" ]; then
  OMC_VERSION=$(grep -m1 'OMC:VERSION:' .claude/CLAUDE.md 2>/dev/null | sed -E 's/.*OMC:VERSION:([^ ]+).*/\1/' || true)
elif [ -f "$CONFIG_DIR/CLAUDE.md" ]; then
  OMC_VERSION=$(grep -m1 'OMC:VERSION:' "$CONFIG_DIR/CLAUDE.md" 2>/dev/null | sed -E 's/.*OMC:VERSION:([^ ]+).*/\1/' || true)
fi
if [ -z "$OMC_VERSION" ]; then
  OMC_VERSION=$(omc --version 2>/dev/null | head -1 || true)
fi
if [ -z "$OMC_VERSION" ]; then
  OMC_VERSION="unknown"
fi

bash "${OMC_SETUP_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT}}/scripts/setup-progress.sh" complete "$OMC_VERSION"
```
