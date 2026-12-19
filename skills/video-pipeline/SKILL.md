---
name: video-pipeline
description: "Plan and run a multi-agent video production with omc team: intake, approved brief, role library, requirement check, team start, dependent tasks, monitoring."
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
DISCOVER -> BRIEF -> TEAM DESIGN -> REQUIREMENTS -> START -> DISPATCH -> MONITOR
```

### 1. Discover

Ask the three baseline questions first: what the video is, how long it is, and the aspect ratio with the target platform. Then ask 2 to 4 style follow-ups at a time from `references/intake.md`. Do not ask everything at once. State any assumption you make from the user's words.

### 2. Brief

Write `.omc/video/<slug>/brief.md` from `assets/brief.md.tmpl`. Fill the `requires:` block with the environment variable names and binary names the run needs. Show the brief to the user and wait for approval. The brief is the contract: no team starts before it is approved.

### 3. Team design

Pick roles from `references/role-archetypes.md`. The session is the director; it does not work as a worker. Compose 4 to 7 worker roles: at least one renderer and an editor, plus whatever the brief needs. For each worker write `.omc/video/<slug>/roles/<role>.md` with its scope, its tools, its output files, and the skills it may load.

### 4. Requirements

Run the check before anything starts:

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT:-}/skills/video-pipeline" "${OMC_PLUGIN_ROOT:-}/skills/video-pipeline"; do [ -f "$H/scripts/check-requirements.mjs" ] && break; H=; done
node "$H/scripts/check-requirements.mjs" .omc/video/<slug>/brief.md
```

The lookup finds the skill directory in a marketplace install, where the body is a file and `${CLAUDE_SKILL_DIR}` is not substituted.

Exit code 1 lists the missing names as `missing env: NAME` or `missing bin: NAME`. Ask the user to set the variable or install the binary, then run the check again. Exit code 2 means the brief could not be read or its `requires:` block is malformed. Never write a key value into the brief, a role file, a task, or the chat. Names only.

### 5. Start

Start one team with a shared launch text that points every worker at the brief. Use `--json` so the reply carries the team name:

```bash
omc team N:claude:executor --no-decompose --json "Video <slug>: read .omc/video/<slug>/brief.md and your task with omc team api list-tasks. Your task names your role file under .omc/video/<slug>/roles/. Write only to .omc/video/<slug>/."
```

`N` is the number of worker roles. `--no-decompose` gives every worker the full launch text instead of splitting it.

The start creates one startup task per worker, owned by `worker-1` to `worker-N`, each with the launch text as its description. A worker claims its own startup task and marks it done before it exits. The launch text names no role for a particular worker, so the role for each worker comes from the dispatch tasks in step 6.

The reply's `teamName` is the team name for every later `omc team api` call. The runtime may add a suffix to the slug to avoid a name in use, so do not build the name from the launch text.

### 6. Dispatch

Create one task per scene or deliverable with `omc team api create-task --json`, using the `teamName` from step 5. Set `owner` to the worker that does it. Put the role name in the first sentence of the description, then the output file paths and the role file path. Leave `blocked_by` out for a task that can start at once. Give it the ids of the tasks it waits for only when those ids come from earlier `create-task` replies (`data.task.id`); do not reuse the ids of the startup tasks or ids from examples:

```bash
omc team api create-task --input '{"team_name":"<teamName from step 5>","subject":"renderer: scene 1","description":"Renderer role. Read .omc/video/<slug>/roles/renderer.md. Produce .omc/video/<slug>/scenes/scene-01/clip.mp4.","owner":"worker-2"}' --json
```

Create the renderer tasks first, then the editor's task with `blocked_by` set to the ids of every clip task. Use `update-task` to change `blocked_by` later. Owner is set at creation time. Use the smallest graph that still runs in parallel.

After the first dispatch, check with `list-tasks` that the owner has claimed the task (status `in_progress`). This flow has not been run end to end on a live team. If a task created after start stays pending while its owner is idle or gone, stop, report it to the user, and do not create the rest of the graph.

### 7. Monitor

Follow the team with `omc team status <team>` and `omc team api list-tasks --input '{"team_name":"<team>"}' --json`. Read `references/monitoring.md` for the warning signs and the intervention steps. When the output is complete, check it against the brief and shut the team down with `omc team shutdown <team>`.

## Rules

1. Interview before the brief. Three baseline questions, then 2 to 4 at a time.
2. The brief is the contract. Get the user's approval, and re-create tasks when it changes. Never edit a running team's scope in place.
3. One work directory per video: `.omc/video/<slug>/`. Every worker reads and writes there.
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
