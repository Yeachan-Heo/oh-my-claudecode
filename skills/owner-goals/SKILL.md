---
name: owner-goals
description: Map what the owner asked for across sessions into goals, rules and asks with verbatim quotes, and keep a ledger of overall requests with their progress. Manual use only; reads transcripts only on explicit request.
argument-hint: "goals [--days N] [--since \"YYYY-MM-DD HH:MM\"] | requests [--days N]"
disable-model-invocation: true
metadata:
  short_description: "Owner goals map and request progress ledger from the owner's own prompts; manual, reads transcripts on request."
  credits:
    owner-goals: claude-mem
    url: "https://github.com/thedotmack/claude-mem"
---

# Owner Goals

Two modes over the prompts the owner typed: `goals` builds a map of focus areas, asks and rules with verbatim quotes; `requests`
groups sessions into overall requests and records their progress. Both drop the prompts an agent wrote first; mark a session whose
prompts are not a human goal `ignore`.

## Privacy

The prompts go to your model provider. Transcripts are read only on request: `CLAUDE_CONFIG_DIR` (or `~/.claude`) `projects/` for Claude
Code, and `~/.codex/sessions` for Codex when present. Output goes to `.omc/owner-goals/` in the project root, kept out of git through
`.git/info/exclude` in a checkout. Secrets are masked and memory tags (`<private>`, system reminders) are stripped. Tell the user this
before the export starts.

## Locate the scripts

Each command block starts with this line, since the shell keeps no variables between calls. It sets `S` to the scripts
folder, enters the project root, or stops when no copy of the skill is found:

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/owner-goals" "${OMC_PLUGIN_ROOT:-}/skills/owner-goals"; do [ -f "$H/scripts/save-goals.mjs" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && H="$N/oh-my-claude-sisyphus/skills/owner-goals"; }; [ -n "$H" ] && [ -f "$H/scripts/save-goals.mjs" ] || { echo 'owner-goals scripts not found' >&2; exit 1; }; S="$H/scripts"; cd "$(node "$S/save-goals.mjs")"
```

`save-goals.mjs` with no arguments prints the project root.

## Language

Write the map, names, asks, rules and titles in the language of the owner's prompts. Quotes stay verbatim.

## Mode `goals`

1. Export the owner's prompts. Without `--since` the export covers the last `--days` days (default 31); with `--since` it also
   writes `new-owner-prompts.md`, the prompts from that local minute on:

   ```bash
   for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/owner-goals" "${OMC_PLUGIN_ROOT:-}/skills/owner-goals"; do [ -f "$H/scripts/save-goals.mjs" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && H="$N/oh-my-claude-sisyphus/skills/owner-goals"; }; [ -n "$H" ] && [ -f "$H/scripts/save-goals.mjs" ] || { echo 'owner-goals scripts not found' >&2; exit 1; }; S="$H/scripts"; cd "$(node "$S/save-goals.mjs")"
   node "$S/export-owner-prompts.mjs" --out .omc/owner-goals/prompts --days 31
   node "$S/export-owner-prompts.mjs" --out .omc/owner-goals/prompts --days 31 --since "YYYY-MM-DD HH:MM"
   ```

   `--start YYYY-MM-DD --end YYYY-MM-DD` reads a past period instead, both days included. Read `excluded-agent-written-prompts.md` only when a kept prompt
   looks agent-written.

2. Map the prompts. Give a subagent `references/map-prompt.md`, the absolute project root (`pwd` after the locator) and the prompts file below it (`.omc/owner-goals/prompts/owner-prompts.md`, or
   `.omc/owner-goals/prompts/new-owner-prompts.md` with `--since`). It writes `.omc/owner-goals/owner-map.md` and a goals file
   (`.omc/owner-goals/goals.json`) with `focus_areas`, `asks` and `rules`. Each position
   has quotes; a rule has 2 to 4 quotes, each at most 240 characters. Each quote carries `at`, the `YYYY-MM-DD HH:MM` of the prompt
   it was copied from.

3. Save the goals. The save checks every quote against the prompt of its minute and refuses the write when nothing is left:

   ```bash
   for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/owner-goals" "${OMC_PLUGIN_ROOT:-}/skills/owner-goals"; do [ -f "$H/scripts/save-goals.mjs" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && H="$N/oh-my-claude-sisyphus/skills/owner-goals"; }; [ -n "$H" ] && [ -f "$H/scripts/save-goals.mjs" ] || { echo 'owner-goals scripts not found' >&2; exit 1; }; S="$H/scripts"; cd "$(node "$S/save-goals.mjs")"
   node "$S/save-goals.mjs" --goals .omc/owner-goals/goals.json --prompts .omc/owner-goals/prompts/owner-prompts.md --map .omc/owner-goals/owner-map.md
   ```

   After `--since`, run this block instead, never the full run:

   ```bash
   for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/owner-goals" "${OMC_PLUGIN_ROOT:-}/skills/owner-goals"; do [ -f "$H/scripts/save-goals.mjs" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && H="$N/oh-my-claude-sisyphus/skills/owner-goals"; }; [ -n "$H" ] && [ -f "$H/scripts/save-goals.mjs" ] || { echo 'owner-goals scripts not found' >&2; exit 1; }; S="$H/scripts"; cd "$(node "$S/save-goals.mjs")"
   node "$S/save-goals.mjs" --goals .omc/owner-goals/goals.json --prompts .omc/owner-goals/prompts/owner-prompts.md --carried-before "YYYY-MM-DD HH:MM"
   ```

   A quote no prompt of its minute covers is dropped, unless the stored goals already hold it. A position left without quotes is
   dropped. An update that brings a new uncovered quote stops and writes nothing. The full run marks unnamed positions `dropped`; the
   `--carried-before` run keeps their status and takes the `--since` minute. The result is `.omc/owner-goals/owner-goals.json`.

4. Rules are never stored automatically. The save writes `rules-suggested.md`. Take the lines one at a time: for each line the owner
   approves, save it with the remember skill (the owner's corrections first). A rule the owner rejects is recorded with
   `--dismiss-rule ID`; the save drops it everywhere, including from `rules-suggested.md`:

   ```bash
   for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/owner-goals" "${OMC_PLUGIN_ROOT:-}/skills/owner-goals"; do [ -f "$H/scripts/save-goals.mjs" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && H="$N/oh-my-claude-sisyphus/skills/owner-goals"; }; [ -n "$H" ] && [ -f "$H/scripts/save-goals.mjs" ] || { echo 'owner-goals scripts not found' >&2; exit 1; }; S="$H/scripts"; cd "$(node "$S/save-goals.mjs")"
   node "$S/save-goals.mjs" --dismiss-rule ID
   ```

## Mode `requests`

Overall requests join one goal's conversations inside one project root (the git common root, so worktrees of one repo share
requests). Decisions are recorded once per session in `.omc/owner-goals/requests.json`.

1. Get one batch: up to 20 undecided sessions of one root, earliest first, with `remaining` and the root's `requests`. Repeat after each applied batch until `sessions` is empty:

   ```bash
   for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/owner-goals" "${OMC_PLUGIN_ROOT:-}/skills/owner-goals"; do [ -f "$H/scripts/save-goals.mjs" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && H="$N/oh-my-claude-sisyphus/skills/owner-goals"; }; [ -n "$H" ] && [ -f "$H/scripts/save-goals.mjs" ] || { echo 'owner-goals scripts not found' >&2; exit 1; }; S="$H/scripts"; cd "$(node "$S/save-goals.mjs")"
   node "$S/request-ledger.mjs" grouping-input --days 14
   ```
2. Decide each session. A decision names its sessions; `continue` adds them to a request of the same root by an `id` from `requests`, `new` starts a request (title optional, 5 to 7 words later), `ignore` marks a session that is not a human goal.
   Mixing roots in one decision, or joining a request of another root, is refused. When unsure, use `new`:

   ```bash
   for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/owner-goals" "${OMC_PLUGIN_ROOT:-}/skills/owner-goals"; do [ -f "$H/scripts/save-goals.mjs" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && H="$N/oh-my-claude-sisyphus/skills/owner-goals"; }; [ -n "$H" ] && [ -f "$H/scripts/save-goals.mjs" ] || { echo 'owner-goals scripts not found' >&2; exit 1; }; S="$H/scripts"; cd "$(node "$S/save-goals.mjs")"
   node "$S/request-ledger.mjs" apply - <<'JSON'
   {"decisions": [{"decision": "new", "sessions": ["<session>"], "title": "Live request cards for My Work"}]}
   JSON
   ```

   `apply` takes no `--days`: it decides the sessions that any `grouping-input --days N` batch lists.

3. Evidence for one request: `show <requestId>` prints its sessions, the git log of its root, and the verification ledger and decision
   trail files of each worktree of the root (`.omc/<project>/state/`):

   ```bash
   for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/owner-goals" "${OMC_PLUGIN_ROOT:-}/skills/owner-goals"; do [ -f "$H/scripts/save-goals.mjs" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && H="$N/oh-my-claude-sisyphus/skills/owner-goals"; }; [ -n "$H" ] && [ -f "$H/scripts/save-goals.mjs" ] || { echo 'owner-goals scripts not found' >&2; exit 1; }; S="$H/scripts"; cd "$(node "$S/save-goals.mjs")"
   node "$S/request-ledger.mjs" show <requestId>
   ```
4. Record progress from the evidence. `state` is `shipped`, `in-progress`, `stalled`, `abandoned` or `unknown`; `percent` is one of
   0, 10 to 30, 40 to 70, 80 to 95, or 100 for `shipped` only. `summary` is at most 280 characters, `narrative` at most 1200, at most
   12 `milestones` of at most 200 characters, and at most 10 `preferences`:

   ```bash
   for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/owner-goals" "${OMC_PLUGIN_ROOT:-}/skills/owner-goals"; do [ -f "$H/scripts/save-goals.mjs" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && H="$N/oh-my-claude-sisyphus/skills/owner-goals"; }; [ -n "$H" ] && [ -f "$H/scripts/save-goals.mjs" ] || { echo 'owner-goals scripts not found' >&2; exit 1; }; S="$H/scripts"; cd "$(node "$S/save-goals.mjs")"
   node "$S/request-ledger.mjs" record-progress - <<'JSON'
   {"request": "<requestId>", "state": "in-progress", "percent": 50, "summary": "...", "narrative": "...", "milestones": ["..."], "preferences": []}
   JSON
   ```

5. Titles, focus and story: `title-input` (lists requests to title), `record-titles` (takes `{"titles": [{"request", "title"}]}`, 5 to 7
   words each), `record-focus` (attaches a request to a focus area of `owner-goals.json` by its `focusId`) and `record-story` (saves the
   story as markdown to `.omc/owner-goals/story.md`, at most 12000 characters) run through `request-ledger.mjs` with the locator line.

## Limits

- Requests are grouped from Claude Code transcripts only; the export also reads Codex interactive sessions.
- `origin.kind` and `entrypoint` are used when the host writes them; otherwise the other rules judge the record.
- A repository whose git directory lies apart from its working tree (`git init --separate-git-dir`) does not share one store between its
  main checkout and its worktrees. The main checkout keeps `.omc/owner-goals/` in its working tree; each linked worktree keeps it in
  `<git directory>/.omc/owner-goals/`, because git names only that directory as the main worktree. Goals, requests and the story of one
  side are not visible from the other. Requests are grouped per store, so a worktree's requests do not join the main checkout's.
