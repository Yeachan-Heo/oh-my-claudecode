# Phase 2: Environment Configuration

**Skip condition**: If resuming and `lastCompletedStep >= 4`, skip Steps 2.0–2.3 and begin at Step 2.4 so retired setup values are always cleared before the phase exits.

## Resume Boundary

Capture the original progress marker once when Phase 2 starts. A resumed run that enters at Step 2.4 must not repeat the completed Steps 2.5/2.6/2.7 prompts or overwrite a higher progress marker:

```bash
if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: node is required to resume setup safely. Existing setup state was not modified."
  exit 1
fi
if ! RESUME_LAST_COMPLETED_STEP=$(node -e 'const v = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8").replace(/^\uFEFF/, "")).lastCompletedStep; process.stdout.write(v == null || v === false ? "0" : String(v))' ".omc/state/setup-state.json" 2>/dev/null); then
  echo "ERROR: Setup state is invalid JSON. Existing setup state was not modified."
  exit 1
fi
if [ "$RESUME_LAST_COMPLETED_STEP" -ge 4 ] 2>/dev/null; then
  RESUMED_PHASE_TWO_BOUNDARY="true"
else
  RESUMED_PHASE_TWO_BOUNDARY="false"
fi
```

## Step 2.0: Check Ralph Runtime Prerequisites

Ralph is an agent-driven persistence loop with no external language dependency. Its only hard prerequisites are the Node runtime that already runs OMC's hooks and a writable config directory for `.omc/state/` state files. Verify both without blocking the rest of setup:

```bash
node --version || echo "ERROR: Node is required for OMC hooks and Ralph state persistence."
mkdir -p "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" 2>/dev/null
touch "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/.omc-write-probe" 2>/dev/null && rm -f "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/.omc-write-probe" \
  || echo "WARNING: Config dir is not writable; Ralph state persistence will fail until it is."
```

## Step 2.1: Setup HUD Statusline

**Note**: If resuming and `lastCompletedStep >= 3`, skip to Step 2.2.

The HUD shows real-time status in Claude Code's status bar. Delegate all HUD/statusLine setup to the `hud` skill through `skill-router`:

Use the `skill-router` skill with args: `--load hud -- setup`

Do not generate, normalize, or patch `statusLine` paths inline in this phase. This is especially important on Windows, where backslash path handling must stay inside the `hud` skill.

This will:
1. Install the HUD wrapper script to `~/.claude/hud/omc-hud.mjs`
2. Configure `statusLine` in `~/.claude/settings.json`
3. Report status and prompt to restart if needed

After HUD setup completes, save progress:
```bash
CONFIG_TYPE=$(node -e 'const v = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8").replace(/^\uFEFF/, "")).configType; process.stdout.write(typeof v === "string" && v !== "" ? v : "unknown")' ".omc/state/setup-state.json" 2>/dev/null || echo "unknown")
bash "${OMC_SETUP_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT}}/scripts/setup-progress.sh" save 3 "$CONFIG_TYPE"
```

## Step 2.2: Repair Stale Plugin Cache References

After a marketplace update, Claude Code may still have old OMC cache paths in the running session or plugin registry. Repair those references before any cache cleanup so setup does not repeatedly emit stale plugin directory errors.

```bash
node "${OMC_SETUP_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT}}/scripts/repair-plugin-cache.mjs"
```

## Step 2.4: Clear Retired Setup Values

The `ultrawork` workflow was removed in 5.0.0 and the `defaultExecutionMode` config key is no longer read by any runtime surface. Upgrades from 4.x may still carry a dead persisted value in `.omc-config.json`. Clear it so the config matches the current contract:

```bash
CONFIG_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
case "$CONFIG_DIR" in
  "~") CONFIG_DIR="$HOME" ;;
  "~/"*) CONFIG_DIR="$HOME/${CONFIG_DIR#\~/}" ;;
  "~\\"*) CONFIG_DIR="$HOME/${CONFIG_DIR#\~\\}" ;;
esac
CONFIG_FILE="$CONFIG_DIR/.omc-config.json"

if [ -f "$CONFIG_FILE" ] && grep -q '"defaultExecutionMode"' "$CONFIG_FILE" 2>/dev/null; then
  if ! command -v node >/dev/null 2>&1; then
    echo "WARNING: node is required to clear the retired defaultExecutionMode key from $CONFIG_FILE."
    echo "The stale value is harmless (no runtime reads it), but install node and rerun setup to clean it."
  else
    TEMP_FILE=$(mktemp "${CONFIG_FILE}.tmp.XXXXXX")
    trap 'rm -f "$TEMP_FILE"' EXIT
    if node "${OMC_SETUP_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT}}/scripts/setup-json.mjs" cleanup "$CONFIG_FILE" "$TEMP_FILE" \
      && [ -s "$TEMP_FILE" ] \
      && mv "$TEMP_FILE" "$CONFIG_FILE"; then
      echo "Cleared retired defaultExecutionMode key (ultrawork was removed in 5.0.0)"
    else
      echo "WARNING: Failed to clear retired defaultExecutionMode. Existing config was not modified."
      rm -f "$TEMP_FILE"
    fi
    trap - EXIT
  fi
fi
```

**Note:** Never write a new `defaultExecutionMode` value. Generic keywords no longer route through a configured execution mode; invoke `/oh-my-claudecode:execute` or `/oh-my-claudecode:team` directly instead.

**Resume-only boundary:** If `RESUMED_PHASE_TWO_BOUNDARY` is `true`, stop Phase 2 after this cleanup, except Step 2.4b below, which still runs. Do not execute Steps 2.5, 2.6, or 2.7, do not prompt for task-tool or team settings again, and do not save a new progress value. Return to the setup orchestrator with the original `RESUME_LAST_COMPLETED_STEP` unchanged.

## Step 2.4a: Contained-Filesystem Addon (macOS)

A plugin installed from git on macOS has no `native/contained-fs-darwin-*.node`, and `omc graph run` refuses to start without it. On macOS run the package's postinstall script with `--repair`. It returns at once when the addon exists. A failed build prints the repair command and setup goes on:

```bash
if [ "$(node -p process.platform)" = "darwin" ]; then
  node "${CLAUDE_PLUGIN_ROOT}/scripts/postinstall-contained-fs.mjs" --repair
fi
```

Show the script's output to the user. On other platforms this step does nothing and asks nothing.

## Step 2.4b: SQLite Native Module

The full-text and code indexes load the `better-sqlite3` native module for the Node that runs Claude Code. Claude Code installs the plugin's dependencies from `bun.lock` and never runs build scripts; without Bun it does not fall back to npm, so the module can be absent in a new plugin version directory. This step builds it when it is missing and prints one status line: `ready`, `built`, `not built`, or `package missing`.

```bash
node "${OMC_SETUP_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT}}/scripts/rebuild-better-sqlite3.mjs"
```

Run it with a Bash timeout of 600000 ms and show the output. Setup goes on when the status is `not built` or `package missing`; the line says how to fix it.

## Step 2.5: OMC CLI Hint

The OMC CLI (`omc` command) provides standalone helper commands such as `omc hud`, `omc teleport`, and `omc team ...`.

```bash
if command -v omc &>/dev/null; then
  OMC_CLI_VERSION=$(omc --version 2>/dev/null | head -1 || echo "installed")
  echo "OMC CLI already installed: $OMC_CLI_VERSION"
else
  echo "Hint: the OMC CLI is not on PATH. Optional: npm i -g oh-my-claude-sisyphus@latest (see README)."
fi
```

**Note**: The CLI is optional. This step installs nothing and asks nothing; continue to Step 2.6.

## Step 2.6: Select Task Management Tool

First, detect available task tools:

```bash
BD_VERSION=""
if command -v bd &>/dev/null; then
  BD_VERSION=$(bd --version 2>/dev/null | head -1 || echo "installed")
fi

BR_VERSION=""
if command -v br &>/dev/null; then
  BR_VERSION=$(br --version 2>/dev/null | head -1 || echo "installed")
fi

if [ -n "$BD_VERSION" ]; then
  echo "Found beads (bd): $BD_VERSION"
fi
if [ -n "$BR_VERSION" ]; then
  echo "Found beads-rust (br): $BR_VERSION"
fi
if [ -z "$BD_VERSION" ] && [ -z "$BR_VERSION" ]; then
  echo "No external task tools found. Using built-in Tasks."
fi
```

If **neither** beads nor beads-rust is detected, skip this step (default to built-in).

If beads or beads-rust is detected, use AskUserQuestion:

**Question:** "Which task management tool should I use for tracking work?"

**Options:**
1. **Built-in Tasks (default)** - Use Claude Code's native TodoWrite or available task-list surface. Tasks are session-only.
2. **Beads (bd)** - Git-backed persistent tasks. Survives across sessions. [Only if detected]
3. **Beads-Rust (br)** - Lightweight Rust port of beads. [Only if detected]

(Only show options 2/3 if the corresponding tool is detected)

Store the preference:

```bash
CONFIG_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
case "$CONFIG_DIR" in
  "~") CONFIG_DIR="$HOME" ;;
  "~/"*) CONFIG_DIR="$HOME/${CONFIG_DIR#\~/}" ;;
  "~\\"*) CONFIG_DIR="$HOME/${CONFIG_DIR#\~\\}" ;;
esac
CONFIG_FILE="$CONFIG_DIR/.omc-config.json"
mkdir -p "$(dirname "$CONFIG_FILE")"

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: node is required to update $CONFIG_FILE safely."
  echo "Install node and rerun setup. Existing config was not modified."
  exit 1
fi

# USER_CHOICE is "builtin", "beads", or "beads-rust" based on user selection
TEMP_FILE=$(mktemp "${CONFIG_FILE}.tmp.XXXXXX")
trap 'rm -f "$TEMP_FILE"' EXIT
if node "${OMC_SETUP_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT}}/scripts/setup-json.mjs" task "$CONFIG_FILE" "$TEMP_FILE" "USER_CHOICE" \
  && [ -s "$TEMP_FILE" ] \
  && mv "$TEMP_FILE" "$CONFIG_FILE"; then
  :
else
  echo "ERROR: Failed to update $CONFIG_FILE. Existing config was not modified."
  rm -f "$TEMP_FILE"
  exit 1
fi
trap - EXIT
echo "Task tool set to: USER_CHOICE"
```

**Note:** The beads context instructions will be injected automatically on the next session start.

## Step 2.8: Guard Set

The guard set is off by default and setup does not ask about it. It refuses a download piped into a shell or interpreter, `terraform destroy`, `kubectl` and cloud deletes, and it refuses reading and writing `.env` files. Its five rules start in observe mode: calls go through and are logged, and the rules you already have are not changed. Leave the switch files alone during setup. To turn the set on later, run `omc tool-policy guard-set enable` and report the file it wrote; `omc tool-policy guard-set disable` turns it off.

## Step 2.8: Auto Lint and Test After Edits

Off by default. Ask once per repository; nothing is enabled or saved without an explicit yes. Skip the whole step when the hook is not installed: an install without the plugin has no `auto-check.mjs` under `${OMC_SETUP_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT}}/scripts`. Say in one sentence that the auto check comes with the plugin and is not installed here, then go on to the next step.

1. From the project directory, run `node "${OMC_SETUP_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT}}/scripts/auto-check.mjs" detect`. It prints JSON with `repo` (the repository root), `preset` (`eslint`, `ruff`, `golangci-lint`, `rubocop`, or null) and `test` (an argv, or null).
2. If both `preset` and `test` are null, skip this step.
3. Show the user the repository root and the detected commands. The answer covers the main repository and all its git worktrees, including a checkout of another branch in one of them: its lint and test commands run that checkout's code. Then use AskUserQuestion, one question per detected field:
   - Lint, offered first and marked recommended: "Run the `<preset>` lint after each edit in `<repo>`? A failure goes back to Claude as a fix report."
   - Tests, offered second and not recommended: "Also run `<test>` when Claude stops after an edit in `<repo>`? A failure blocks the stop up to three times in a row."
4. Save every detected field: a yes sends its value, a no sends `null` for that field, and a field left out keeps its saved value: `echo '<json>' | node "${OMC_SETUP_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT}}/scripts/auto-check.mjs" save`, with `<json>` such as `{"preset":"eslint"}` or `{"preset":"eslint","test":["npm","test"]}`. The command writes `autoCheck.repos.<repo>` to the user config and keeps the other keys; an entry left without fields is removed. Nothing else is written, and the commands never run in other repositories.
5. Tell the user that the hook now runs for this repository and its git worktrees, and that `OMC_AUTO_CHECK=0` in the environment turns it off everywhere.

## Step 2.8: Autonomous Memory (background summaries)

On a resumed Phase 2 boundary, skip this step (see the Resume-only boundary at the end of Step 2.4).

Preview first, read-only: run `omc memory gaps` in the project directory. If `omc` is not in `PATH`, run `node "${OMC_SETUP_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT}}/bridge/cli.cjs" memory gaps` instead. It lists the sessions of the last 30 days (idle for 12 hours to 30 days) that have no memory extract yet. Tell the user how many it lists; the first run reads at most 8 of them.

Use AskUserQuestion, once:

**Question:** "Read earlier sessions of this project in the background and keep a summary and skill drafts? Limits: at most 9 model calls per project per day (8 earlier sessions and 1 summary), and the content of the earlier sessions is sent to the model haiku. A git repository, its worktrees and its subdirectories are one project; one run per day, started only by a main session's start (not after /clear or compaction, not by subagents or workers). Skill drafts stay inactive until you promote them with `omc memory skills promote <name>`. Without the plugin (a `--no-plugin` install) this does not exist and does not run. Nothing runs without your yes."

**Options:**
1. **No (default)** - Nothing runs.
2. **Yes** - Enable the background summaries for this project only (the answer is saved for the project of the current directory).

Save the answer for this project with the `consent` command of `scripts/auto-memory.mjs`, run in the project directory. Set `AUTO_MEMORY_CHOICE` to `on` (Yes) or `off` (No):

```bash
node "${OMC_SETUP_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT}}/scripts/auto-memory.mjs" consent "AUTO_MEMORY_CHOICE" --project "$PWD" || { echo "ERROR: Failed to save the autonomous memory answer."; exit 1; }
echo "Autonomous memory for this project set to: AUTO_MEMORY_CHOICE"
```

## Step 2.9: Optional Features

On a resumed Phase 2 boundary, skip this step (see the Resume-only boundary at the end of Step 2.4).

This step changes nothing without the user's yes. Some features are on by default; this step does not change their defaults. Before each question, show the effects, the missing parts and when the change applies. Run the commands from the project directory. If `omc` is not in `PATH`, replace `omc` with `node "${OMC_SETUP_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT}}/bridge/cli.cjs"`. These are the only `omc features` commands this step uses: `list --group <id> --json`, `show <id> --json`, `enable <id>`, `enable <id> --mode <value>`, `doctor <id> --json`, `bundle list --group <id> --json`, `bundle show <id> --json` and `bundle enable <id>` with its options.

Never print a value read from a settings or config file; report only `set` or `not set`. Never ask the user to paste a key, token or secret.

1. **Browser.** Run `omc features show browser --json` and `omc features doctor browser --json`. Tell the user the effects, the missing parts and whether it works now. Then use AskUserQuestion: "Turn on browser control?" Options: **No (default)** - Nothing changes. **Yes** - Turn the browser switch on now. Run `omc features enable browser` only after Yes, and show its output. If its `show` output lists `modes`, ask for the mode as in item 5 instead.
2. **Areas.** Use AskUserQuestion with multiSelect in three questions, four areas each. Question A: Code and skills (`code`), Git and pull requests (`git`), Planning and tasks (`planning`), Safety and privacy (`safety`). Question B: Memory and knowledge (`memory`), Sessions and diagnostics (`sessions`), Cost and context (`cost`), Messages and notifications (`messages`). Question C: Long-running work (`long-running`), Teams and agents (`teams`), Browser, media and tools (`browser`), Models and providers (`models`). If nothing is selected, skip items 3 to 6.
3. **Bundles in each chosen area.** A bundle is a set of features that work together. Its plan changes only what the user agrees to.
   - For each chosen area, run `omc features bundle list --group <id> --json` and show a numbered list of its bundles with the title and the state. Bundles with a `starter` value come first, marked as good to start with. The user answers with numbers, or with none to go on to item 4.
   - For the bundle the user picks, run `omc features bundle show <id> --json`. Tell the user what it does (`guide`), its parts and add-ons from `members` with their `missing`, and its `conflicts`.
   - For each `choices` entry with pick `one` or `any` where no route is on, and each `uses` entry with several ids and none on, show the routes as a numbered list, ready routes first, and say how many may be picked: one for `one`, several for `any`. Pass each number the user gives as `--pick <id>`. A ready route is not on until it is picked, so ask even when one is ready.
   - Show the parts and add-ons from `members` with role `part` or `addon`. Pass the numbers the user leaves out as `--without <id>`. A part or add-on that starts off (`startsOff` in its `members` entry from `show --json`, left in the plan with its reason) stays off unless the user asks for it: pass each one the user wants as `--with <id>`.
   - Run `omc features bundle enable <id> [--pick <id>] [--without <id>]` without `--yes` (add `--with <id>` for each add-on the user wants). It prints the plan and saves nothing. Show the plan with its warnings.
   - For each consent kind the plan lists, use AskUserQuestion once, with the kind in the question: `costs-money` ("This bundle costs money") or `removes-protection` ("This change removes protection"). Options: **No (default)** - Nothing changes for that kind. **Yes** - Agree to that kind. A No to a part or add-on: leave it out with `--without <id>` and show the plan again. A No to anything else: stop work on this bundle.
   - Run `omc features bundle enable <id> [--pick <id>] [--without <id>] [--with <id>]` without `--yes` again, with the answers so far, and show the plan it prints. Its code is the one to save.
   - Use AskUserQuestion once: "Save this bundle plan?" Options: **No (default)** - Nothing is saved. **Yes** - Save the plan.
   - Run `omc features bundle enable <id> [--pick <id>] [--without <id>] [--with <id>] --plan <code> --yes [--allow costs-money] [--allow removes-protection]` only after Yes, with each `--allow` only for a kind the user agreed to. Take `<code>` from the latest plan. If the output shows another code, show the new plan and ask again. Show the output.
4. **Features in each chosen area.** For each chosen area, run `omc features list --group <id> --json` and show a numbered list with the title, the state and the number of missing parts. The user answers with numbers. Choosing a number only picks the feature to look at; nothing is changed here.
5. **Consent per feature.** For each chosen feature, run `omc features show <id> --json` and show its effects, its missing parts and its `appliesAfter`.
   - No `modes` in the output: use AskUserQuestion (at most 4 per call): **No (default)** - Nothing changes. **Yes** - Turn it on. Run `omc features enable <id>` only after Yes, and show the output of each one.
   - `modes` in the output: show the effects of each mode from the `omc features show <id> --json` output first; an effect with `mode` applies only in that mode. Then use AskUserQuestion with one option per entry of `modes`, labeled with its `label`, plus **No (default)** - Nothing changes. Run `omc features enable <id> --mode <value>` only after the user picks that mode, and show its output. If there are more modes than one question holds, ask in several calls. Never run `enable` without `--mode` for such a feature.
   - Show a non-zero exit output verbatim.
   - `memory` is Decision memory (`OMC_MEMORY=1`), not the autonomous memory of Step 2.8. It is off unless the user answers Yes. Yes writes `OMC_MEMORY=1` to settings.json and applies in the next Claude Code session; `omc features show memory --json` lists its effects. `omc memory delete <id>` deletes an entry. Do not offer the optional parts (`omc memory semantic setup`, `omc memory share`, `omc memory sync`, `omc memory projects allow`) in this step; the user runs one only when asking for it.
6. **Restart.** Tell the user which changed features apply after a restart (`appliesAfter` is `restart`) and which apply to the next `omc` command (`next-command`). After a saved bundle plan, run `omc features show <id> --json` for each feature it changed and use its `appliesAfter`; `bundle show` and the plan do not carry it. If the memory feature (Decision memory, `OMC_MEMORY=1`) was turned on in item 3 or item 5, tell the user its first steps: start a new session, save with `omc: remember` at the start of a message, then start another new session and ask.

## Save Progress

```bash
CONFIG_TYPE=$(node -e 'const v = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8").replace(/^\uFEFF/, "")).configType; process.stdout.write(typeof v === "string" && v !== "" ? v : "unknown")' ".omc/state/setup-state.json" 2>/dev/null || echo "unknown")
if [ "${RESUMED_PHASE_TWO_BOUNDARY:-false}" != "true" ]; then
  bash "${OMC_SETUP_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT}}/scripts/setup-progress.sh" save 4 "$CONFIG_TYPE"
else
  echo "Resumed Phase 2: preserving lastCompletedStep=$RESUME_LAST_COMPLETED_STEP"
fi
```
