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

Two modes over the prompts the owner typed: `goals` drops the prompts an agent wrote and builds a map of focus areas, asks and rules with
verbatim quotes; `requests` groups sessions into overall requests and records their progress. It does not check who wrote a session's first prompt, so mark a session an agent started with `ignore`.

## Privacy

Read this before the first run. The prompts go to the model provider you use for this session. Transcripts are read only when the
user asks for this skill: `CLAUDE_CONFIG_DIR` (or `~/.claude`) `projects/` for Claude Code, and `~/.codex/sessions` for Codex when
present. Everything is written under `.omc/owner-goals/` in the project root and kept out of git through `.git/info/exclude`
when the folder sits in a checkout. Secrets are masked before anything is written, and memory tags (`<private>`, system reminders)
are stripped. Tell the user this before the export starts.

## Locate the scripts

Every command below runs a script from this skill. The Bash tool does not keep shell variables between calls, so each command block starts
with this line, which sets `S` to the scripts folder, changes to the project root that holds the store, or stops with an error when no copy of the skill is found:

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/owner-goals" "${OMC_PLUGIN_ROOT:-}/skills/owner-goals"; do [ -f "$H/scripts/save-goals.mjs" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && H="$N/oh-my-claude-sisyphus/skills/owner-goals"; }; [ -n "$H" ] && [ -f "$H/scripts/save-goals.mjs" ] || { echo 'owner-goals scripts not found' >&2; exit 1; }; S="$H/scripts"; cd "$(node "$S/save-goals.mjs" | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).root')" || exit 1
```

## Language

Write the map, the focus-area names, the asks, the rules and the request titles in the language the owner's prompts are written in.
Quotes stay verbatim, in the language they were typed.

## Mode `goals`

1. Export the owner's prompts. Without `--since` the export covers the last `--days` days (default 31); with `--since` it also
   writes `new-owner-prompts.md`, the prompts from that local minute on, for an incremental update:

   ```bash
   for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/owner-goals" "${OMC_PLUGIN_ROOT:-}/skills/owner-goals"; do [ -f "$H/scripts/save-goals.mjs" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && H="$N/oh-my-claude-sisyphus/skills/owner-goals"; }; [ -n "$H" ] && [ -f "$H/scripts/save-goals.mjs" ] || { echo 'owner-goals scripts not found' >&2; exit 1; }; S="$H/scripts"; cd "$(node "$S/save-goals.mjs" | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).root')" || exit 1
   node "$S/export-owner-prompts.mjs" --out .omc/owner-goals/prompts --days 31
   node "$S/export-owner-prompts.mjs" --out .omc/owner-goals/prompts --days 31 --since "YYYY-MM-DD HH:MM"
   ```

   `--start YYYY-MM-DD --end YYYY-MM-DD` reads a past period instead. The export reports how many prompts it kept and how many it
   excluded as agent-written; read `excluded-agent-written-prompts.md` only when a kept prompt looks agent-written.

2. Map the prompts. Give a subagent `references/map-prompt.md` with the prompts file (`.omc/owner-goals/prompts/owner-prompts.md`, or
   `.omc/owner-goals/prompts/new-owner-prompts.md` with `--since`). It writes `.omc/owner-goals/owner-map.md` and a goals file
   (`.omc/owner-goals/goals.json`) with `focus_areas`, `asks` and `rules`. Each position
   has quotes; a rule has 2 to 4 quotes, each at most 240 characters. Each quote carries `at`, the `YYYY-MM-DD HH:MM` of the prompt
   it was copied from.

3. Save the goals. The save checks every quote against the prompt of its minute and refuses the write when nothing is left:

   ```bash
   for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/owner-goals" "${OMC_PLUGIN_ROOT:-}/skills/owner-goals"; do [ -f "$H/scripts/save-goals.mjs" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && H="$N/oh-my-claude-sisyphus/skills/owner-goals"; }; [ -n "$H" ] && [ -f "$H/scripts/save-goals.mjs" ] || { echo 'owner-goals scripts not found' >&2; exit 1; }; S="$H/scripts"; cd "$(node "$S/save-goals.mjs" | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).root')" || exit 1
   node "$S/save-goals.mjs" --goals .omc/owner-goals/goals.json --prompts .omc/owner-goals/prompts/owner-prompts.md --map .omc/owner-goals/owner-map.md
   node "$S/save-goals.mjs" --goals .omc/owner-goals/goals.json --prompts .omc/owner-goals/prompts/owner-prompts.md --carried-before "YYYY-MM-DD HH:MM"
   ```

   A quote no prompt of its minute covers is dropped, unless the stored goals already hold it. A position left without quotes is dropped. An update that brings a new uncovered quote stops
   and writes nothing. The first command is a full run: a position it does not name is marked `dropped`. The second, after `--since`, is an incremental run: it keeps the status of every position it does not name, and `--carried-before` takes the `--since` minute. The result is `.omc/owner-goals/owner-goals.json`.

4. Rules are never stored automatically. The save writes `rules-suggested.md`. Take the lines one at a time: for each line the owner
   approves, save it with the remember skill (the owner's corrections first). A rule the owner rejects is recorded with
   `--dismiss-rule ID`; the save drops that rule by id everywhere, including from `rules-suggested.md`, and keeps its text in `dismissed-rules.json` for the mapper:

   ```bash
   for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/owner-goals" "${OMC_PLUGIN_ROOT:-}/skills/owner-goals"; do [ -f "$H/scripts/save-goals.mjs" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && H="$N/oh-my-claude-sisyphus/skills/owner-goals"; }; [ -n "$H" ] && [ -f "$H/scripts/save-goals.mjs" ] || { echo 'owner-goals scripts not found' >&2; exit 1; }; S="$H/scripts"; cd "$(node "$S/save-goals.mjs" | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).root')" || exit 1
   node "$S/save-goals.mjs" --dismiss-rule ID
   ```

## Mode `requests`

Overall requests join conversations about one goal inside one project root (the git common root, so worktrees of one repo share
requests). Decisions are recorded once per session in `.omc/owner-goals/requests.json`.

1. Get one batch. It returns up to 20 undecided sessions of one root, earliest first, and `remaining` for the rest. Run it again after
   applying a batch until `sessions` is empty:

   ```bash
   for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/owner-goals" "${OMC_PLUGIN_ROOT:-}/skills/owner-goals"; do [ -f "$H/scripts/save-goals.mjs" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && H="$N/oh-my-claude-sisyphus/skills/owner-goals"; }; [ -n "$H" ] && [ -f "$H/scripts/save-goals.mjs" ] || { echo 'owner-goals scripts not found' >&2; exit 1; }; S="$H/scripts"; cd "$(node "$S/save-goals.mjs" | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).root')" || exit 1
   node "$S/request-ledger.mjs" grouping-input --days 14
   ```
2. Decide each session. A decision names its sessions; `continue` adds them to an existing `requestId` of the same root (use it only with an id you hold, for example from `show`), `new`
   starts a request (title optional, 5 to 7 words later), `ignore` marks a session that is not a human goal. Mixing roots in one
   decision, or joining a request of another root, is refused. When unsure, use `new`; a session an agent started is not filtered out, so mark it `ignore`:

   ```bash
   for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/owner-goals" "${OMC_PLUGIN_ROOT:-}/skills/owner-goals"; do [ -f "$H/scripts/save-goals.mjs" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && H="$N/oh-my-claude-sisyphus/skills/owner-goals"; }; [ -n "$H" ] && [ -f "$H/scripts/save-goals.mjs" ] || { echo 'owner-goals scripts not found' >&2; exit 1; }; S="$H/scripts"; cd "$(node "$S/save-goals.mjs" | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).root')" || exit 1
   node "$S/request-ledger.mjs" apply - <<'JSON'
   {"decisions": [{"decision": "new", "sessions": ["<session>"], "title": "Live request cards for My Work"}]}
   JSON
   ```

`apply` decides only sessions of the default 14-day window, whatever `--days` `grouping-input` used: a session older than that is refused with `is not an undecided session of the window`. Run `grouping-input` with the default window until `apply` takes `--days`.

3. Evidence for one request: `show <requestId>` prints its sessions, the git log of its root, and the verification ledger and decision
   trail files under `.omc/state/`:

   ```bash
   for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/owner-goals" "${OMC_PLUGIN_ROOT:-}/skills/owner-goals"; do [ -f "$H/scripts/save-goals.mjs" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && H="$N/oh-my-claude-sisyphus/skills/owner-goals"; }; [ -n "$H" ] && [ -f "$H/scripts/save-goals.mjs" ] || { echo 'owner-goals scripts not found' >&2; exit 1; }; S="$H/scripts"; cd "$(node "$S/save-goals.mjs" | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).root')" || exit 1
   node "$S/request-ledger.mjs" show <requestId>
   ```
4. Record progress from that evidence. `state` is `shipped`, `in-progress`, `stalled`, `abandoned` or `unknown`; `percent` is one of
   0, 10 to 30, 40 to 70, 80 to 95, or 100 for `shipped` only. `summary` is at most 280 characters, `narrative` at most 1200, at most
   12 `milestones` of at most 200 characters, and at most 10 `preferences`:

   ```bash
   for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/owner-goals" "${OMC_PLUGIN_ROOT:-}/skills/owner-goals"; do [ -f "$H/scripts/save-goals.mjs" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && H="$N/oh-my-claude-sisyphus/skills/owner-goals"; }; [ -n "$H" ] && [ -f "$H/scripts/save-goals.mjs" ] || { echo 'owner-goals scripts not found' >&2; exit 1; }; S="$H/scripts"; cd "$(node "$S/save-goals.mjs" | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).root')" || exit 1
   node "$S/request-ledger.mjs" record-progress - <<'JSON'
   {"request": "<requestId>", "state": "in-progress", "percent": 50, "summary": "...", "narrative": "...", "milestones": ["..."], "preferences": []}
   JSON
   ```

5. Titles, focus and story: the `request-ledger.mjs` commands `title-input` (lists requests to title), `record-titles` (takes
   `{"titles": [{"request", "title"}]}` with 5 to 7 words each), `record-focus` (attaches a request to a focus area of `owner-goals.json`
   by its `focusId`) and `record-story` (saves the story as markdown to `.omc/owner-goals/story.md`, at most 12000 characters) run the
   same way, with the locator line in the same block.

## Limits

- Requests are grouped from Claude Code transcripts only; the export also reads Codex interactive sessions.
- `origin.kind` and `entrypoint` are used when the host writes them. A record without them is judged by the other rules: not a
  subagent, not a meta record, not a prompt an agent wrote first. To see which labels a transcript carries, run the probe:

  ```bash
  for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/owner-goals" "${OMC_PLUGIN_ROOT:-}/skills/owner-goals"; do [ -f "$H/scripts/save-goals.mjs" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && H="$N/oh-my-claude-sisyphus/skills/owner-goals"; }; [ -n "$H" ] && [ -f "$H/scripts/save-goals.mjs" ] || { echo 'owner-goals scripts not found' >&2; exit 1; }; S="$H/scripts"; cd "$(node "$S/save-goals.mjs" | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).root')" || exit 1
  node "$S/../../../scripts/lib/transcript-reader.mjs" --owner-stats <transcript.jsonl>
  ```
- Nothing here runs on a schedule; each run is a manual request.
