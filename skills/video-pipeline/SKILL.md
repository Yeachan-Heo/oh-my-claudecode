---
name: video-pipeline
description: "Plan and run a multi-agent video production with omc team: intake, approved brief, role library, requirement check, team start per phase, monitoring."
disable-model-invocation: true
level: 3
---

# Video Pipeline

Turns a video request into an `omc team` run. This skill renders nothing itself. It plans the work, writes a brief the user approves, starts a team of workers with one role each, and watches them. Workers call the tools and services the user already has.

Adapted from the kanban video orchestrator in hermes-agent (MIT), `optional-skills/creative/kanban-video-orchestrator/`. The tracker, profiles, and tool names are replaced with `omc team`, its task API, and Claude Code tools.

## When not to use

- One continuous project that needs no specialists: write it directly.
- A one-shot conversion such as one video to one GIF: use ffmpeg directly.
- A static image, GIF, or audio-only output: use the matching skill.
- Work a single agent can finish: run it without a team.

## Workflow

```
DISCOVER -> BRIEF -> TEAM DESIGN -> REQUIREMENTS -> START -> NEXT PHASE -> MONITOR
```

### 0. Workspace

Resolve the video workspace to an absolute path before writing anything, and use that absolute path (where the examples write `$WS`, substitute its value) in every command, role file, and worker scope line:

```bash
WS="$(pwd)/.omc/video/<slug>"
```

Run every team with worktrees disabled: `export OMC_TEAM_WORKTREE_MODE=disabled`, and keep `team.ops.worktreeMode` disabled. With worktrees enabled, workers launch from `.omc/team/<team>/worktrees/<worker>`, where relative `.omc/video/...` paths do not reach the director's workspace and the uncommitted brief and role files are not present.

### 1. Discover

Ask the three baseline questions first: what the video is, how long it is, and the aspect ratio with the target platform. Then ask 2 to 4 style follow-ups at a time from `references/intake.md`. Do not ask everything at once. State any assumption you make from the user's words.

### 2. Brief

Write `$WS/brief.md` from `assets/brief.md.tmpl`. Fill the `requires:` block with the environment variable names and binary names the run needs. Show the brief to the user and wait for approval. The brief is the contract: no team starts before it is approved.

### 3. Team design

Pick roles from `references/role-archetypes.md`. The session is the director; it does not work as a worker. Compose 4 to 7 worker roles: at least one renderer and an editor, plus whatever the brief needs. The editor reads the clips, so it runs in a later phase (step 6). For each worker write `$WS/roles/<role>.md` with its scope, its tools, its output files, and the skills it may load.

### 4. Requirements

Run the check before anything starts:

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT:-}/skills/video-pipeline" "${OMC_PLUGIN_ROOT:-}/skills/video-pipeline"; do [ -f "$H/scripts/check-requirements.mjs" ] && break; H=; done; [ -n "$H" ] || exit 1
OMC_TEAM_WORKER_ENV_PASSTHROUGH=NAME1,NAME2 node "$H/scripts/check-requirements.mjs" "$WS/brief.md"
```

The lookup finds the skill directory in a marketplace install, where the body is a file and `${CLAUDE_SKILL_DIR}` is not substituted. When no candidate has the script, the lookup exits 1 and nothing runs.

The check reads `OMC_TEAM_WORKER_ENV_PASSTHROUGH` from its own environment. Pass the same list, the names of the brief's `requires.env` entries, to the check and to the start in step 5. Names only, never values.

Exit code 1 lists the missing names as `missing env: NAME`, `missing bin: NAME` or `missing passthrough: NAME`. A `missing passthrough` name is set in the director's shell but not on the list, so its worker would not receive it. Add the name to the list, or ask the user to set the variable or install the binary, then run the check again. Exit code 2 means the brief could not be read, or it has no `requires:` block at column 0. Never write a key value into the brief, a role file, a task, or the chat. Names only.

### 5. Start

Start one team for the current phase. Each worker gets one numbered line of the launch text as its whole task, so every line names the worker's role, the brief, the role file and the output files. Every line is numbered, and `N` is the number of lines. Use `--json` so the reply carries the team name:

```bash
OMC_TEAM_WORKTREE_MODE=disabled OMC_TEAM_WORKER_ENV_PASSTHROUGH=NAME1,NAME2 omc team 2:claude:executor --json "1. Writer role. Read $WS/brief.md and $WS/roles/writer.md. Produce $WS/script.md. Write only to $WS/.
2. Storyboarder role. Read $WS/brief.md and $WS/roles/storyboarder.md. Produce $WS/storyboard.md. Write only to $WS/."
```

Do not add `--no-decompose`: it gives every worker the whole launch text instead of its line. The start splits the numbered lines into one scope per worker, and it refuses a count that does not match `N`.

The start creates one startup task per worker, owned by `worker-1` to `worker-N`. Its description is that worker's line, so the task is the worker's real work. A worker claims its task, does it, marks it done and exits. No task is created for a running worker after the start; see step 6.

The reply's `teamName` is the team name for every later `omc team api` call. The runtime may add a suffix to the slug to avoid a name in use, so do not build the name from the launch text.

### 6. Next phase

A worker exits after its task, so a task added to a running team has no worker to run it. A role that needs the output of an earlier role goes in a later phase. Finish the earlier phase first:

1. Check with `omc team api list-tasks --input '{"team_name":"<teamName from step 5>"}' --json` that every task of the team is `completed`.
2. Shut the team down with `omc team shutdown <teamName from step 5>`.
3. Start the next team with the numbered lines of the next phase (step 5). Its lines read the files the earlier phase wrote.

Order the phases as pre-production (writer, storyboarder, visual-designer, music-supervisor), then render and audio, then mix, edit, captions, masterer and reviewer. A renderer needs `script.md` and the storyboard, so it starts in a phase after the writer's. A renderer line lists every scene it owns as output files, so one worker renders several scenes and each scene is still made once. For example, phase 2 renders the clips with one line per renderer, and phase 3 is the editor, whose line reads `$WS/scenes/*/clip.mp4`. Use the smallest number of phases that still runs in parallel within each one.

If a task fails, or stays `in_progress` after its worker has exited, stop, report it to the user, and do not start the next phase. This phased flow is built from the start path above but has not been run end to end on a live team: check the first phase's task list before starting the second.

### 7. Monitor

Run `omc team wait <team>` in the background and end your turn. Inspect the team with `omc team status <team>` and `omc team api list-tasks --input '{"team_name":"<team>"}' --json`. Read `references/monitoring.md` for the warning signs and the intervention steps. When the output is complete, check it against the brief and shut the team down with `omc team shutdown <team>`.

## Rules

1. Interview before the brief. Three baseline questions, then 2 to 4 at a time.
2. The brief is the contract. Get the user's approval, and start the affected phase again when it changes. Never edit a running team's scope in place.
3. One work directory per video: the absolute `$WS` path. Every worker reads and writes there; keep team worktrees disabled so every worker shares the director's workspace.
4. The director never executes. Concrete work is always a task for a worker.
5. Do not over-decompose. Aim for the smallest task graph that still parallelizes well.
6. Check keys and binaries before the team starts. A worker that hits a missing key wastes its task.
7. Name external skills and services in the brief. The user must have them installed; this skill does not install them.

## Files

- `references/intake.md`: discovery questions per style, defaults.
- `references/role-archetypes.md`: role library, team heuristics, anti-patterns.
- `references/monitoring.md`: status commands, warning signs, interventions, finish criteria.
- `assets/brief.md.tmpl`: brief skeleton with the `requires:` block.
- `scripts/check-requirements.mjs`: reads `requires:` from a brief, reports missing variable names and binaries. Prints no values and runs no binaries.
