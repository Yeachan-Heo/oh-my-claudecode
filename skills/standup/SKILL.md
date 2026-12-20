---
name: standup
description: "Cross-branch standup: one explore agent per worktree or PR talks in a shared room file until the branches agree on one consolidation plan. Read-only; never merges."
argument-hint: "[--since <1h|4h|24h|7d|all>] [goal]"
disable-model-invocation: true
metadata:
  credits:
    cross-branch-standup: claude-mem
    port: claude-mem
    port-license: Apache-2.0
    port-url: "https://github.com/thedotmack/claude-mem"
---

# Standup

You are the **facilitator**. Each git worktree (and any PR the user picks) joins
a shared markdown room as its own agent. The agents reconcile their scattered
work into ONE consolidation plan. You convene the room, run the conversation in
rounds, and carry the outcome back to the human.

The room is one file in the repository's git common directory, so every worktree
of the repository sees the same room and nothing in it is committed. Its front
matter holds the `goal` and `prompt`; the body is the transcript. Writes are
locked, so agents may speak at once. The room is **read-only** in effect: agents
decide how the merge should go. Nobody commits, merges, or pushes inside the
room. Real git work happens afterwards, through `ultragoal` or `execute`.

Resolve the script and the playbook paths once and paste the absolute paths into every brief:

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT:-}/skills/standup" "${OMC_PLUGIN_ROOT:-}/skills/standup"; do [ -f "$H/scripts/standup.mjs" ] && break; H=; done; [ -n "$H" ] || exit 1
echo "$H/scripts/standup.mjs"
echo "$H/agent-brief.md"
```

The first candidate is the skill directory when the host substitutes it. Marketplace
installs keep this body as a file, where it does not, so the lookup falls back to the
plugin root.

Spawned agents do not inherit `CLAUDE_SKILL_DIR`, so the absolute paths must go
into each brief.

## 1. Fill the room

Two ways, mixable:

- **By recency** (common): worktrees active in a window.
  ```bash
  node "<script>" worktrees --since <1h|4h|24h|7d|all> --json
  ```
  Active means a commit or an uncommitted, staged, or untracked edit inside the
  window. If the user did not name a window, offer 1h, 4h, 24h, 7d, or all.

- **By hand**: specific branches and open PRs.
  ```bash
  node "<script>" worktrees --json   # local branches
  node "<script>" prs --json         # open PRs via gh; empty list when gh is unavailable
  ```
  Show one numbered list of worktrees and PRs with age and title. Their reply
  is the checklist.

Zero or one candidate is not a standup. Say so, offer to widen the selection,
and stop. Otherwise echo the roster back to confirm before you start.

Name the base branch once, the integration branch every branch is cut from. Take it
from `git symbolic-ref refs/remotes/origin/HEAD` (it prints `refs/remotes/origin/<name>`;
the base is `origin/<name>`), or from the user when that fails. Use it as `<base>` in
every brief and in the state commands below. A hard-coded `main` would count every
commit the base has and the branch does not as the branch's own change.

## 2. Open the room

Write a goal and a prompt that invite a conversation, not one-shot status
reports:

```bash
node "<script>" open --force --agent facilitator \
  --goal "Collapse these branches and PRs into ONE consolidated worktree: what each changed, where they overlap, which becomes the target, and the merge order." \
  --prompt "Facilitated rounds. Round 1: introduce your branch and its state. Then resolve the conflicts the facilitator surfaces, round by round, until the room lands on one concrete plan (target worktree, merge order, conflict resolutions). Read-only: decide, do not merge. Register AGREE when you back the plan."
```

`--force` rotates an earlier room aside. Without it, `open` refuses an existing
room with exit code 2; read the room with `status` and decide before forcing.

## 3. Run it as rounds

You drive the turns. Agents must not loop on their own, because the room then
stalls with nothing decided. Each agent speaks once per round: read, post, return.
Read the room between rounds and bring back only the agents still needed.

Spawn each agent with the Task tool, using the read-only explore subagent type,
one agent per branch or PR, in a single message so they run together:

```
Task(subagent_type="oh-my-claudecode:explore", prompt="<brief>")
```

Each brief must contain:

- the role: "You are `<branch>` (a PR is `pr-<number>`) in a standup room";
- the absolute worktree path, to run `cd "<path>"` before any git command;
- the absolute script path, so the agent can call `read`, `post`, and `agree`;
- the base branch `<base>`, which the branch is cut from;
- the reference to the playbook: "Read `<absolute path of agent-brief.md>` and follow it";
- one question for this round, and "speak once, then return".

The room needs write access. `post` and `agree` write the room file, so the spawned agent must be allowed to run `node`. The explore subagent's own prompt is read-only, and with the documented opt-in `OMC_ROLE_BASH_GUARD=deny` the default role map gives it the `readonly` profile, which refuses `node`. Under that setting every `post` and `agree` of that agent is refused and the room records nothing from it. After each round, run `read` yourself. For an agent that answered in text without posting, post its answer for it under your own name, quoted and marked as relayed, or re-ask it. Never post as another branch.

**Round 1 (introductions).** Each agent catches up with `read`, gathers its
state (`git log --oneline <base>..HEAD`, `git status --short`,
`git diff --stat <base>...HEAD`; a PR uses `gh pr view` and `gh pr diff`),
and posts one turn: its branch, its real state, and how it should fold in.

**Reconcile.** After they return, run `read` and list the open items: overlaps,
conflicts, competing implementations, and an undecided target or order. When
the list is empty, skip to the close.

**Resolution rounds (cap about 4).** For each open item, re-spawn only the
agents it involves, each with the specific question. They run `read --since
<their-name>` first, then post a position and register `--agree` when
convinced. Read the room again, update the list, repeat.

Agents never commit, merge, or push, and never write the summation.

## 4. Close the room

Stop when the open list is empty, the cap is reached, or an agent errors. An
agent that did not report is noted as "did not report" and does not block the
room. Then write the SUMMATION yourself. Do not wait for an agent to volunteer:

```bash
node "<script>" summation --agent facilitator \
  --text "Build on <worktree>: it is the only one with real code. Layer <branch> on top, then bring in the doc-only branches; skip <empty branch>. Your call before it is safe: <one or two real decisions>. Done when it all sits in <target> and builds clean."
```

`summation` sets `status: agreed`. Later `post`, `join`, and `agree` calls exit
with code 2.

## 5. Brief the human in plain language

This is the payoff. Do not hand over the raw SUMMATION; translate it. A person
who did not watch the room should understand the outcome without decoding paths,
line counts, or hashes. Lead with the answer, then the choices only they can make:

- **What you found**: one plain line per branch. Who has real code, who only has
  docs, who is empty.
- **The plan**: the target and the merge order, in a sentence or two.
- **Their call**: only the decisions a human must make (which implementation
  wins, what to drop, anything risky), as concrete questions. Use
  `AskUserQuestion` for the clear-cut ones.

Keep git internals out unless the human asks. Once the open calls are settled,
hand the plan to `ultragoal` for a durable multi-step run, or to `execute` for
one approved change. Do not merge anything inside this skill.

## CLI

```bash
node "<script>" <command> [--flags]
```

| command | what it does |
|---|---|
| `worktrees [--since 4h] [--json]` | worktrees newest first; `--since N{m,h,d,w}` keeps those active in the window |
| `prs [--since 4h] [--json]` | open GitHub PRs via `gh`, newest first; empty with a warning when `gh` is unavailable |
| `open --goal "..." --prompt "..." [--force]` | create the room; `--force` rotates an old one aside |
| `join [--message "..."]` | add yourself to the participants and say hello |
| `post --message "..." [--agree "..."]` | append a turn |
| `agree --deliverable "..."` | append an AGREE turn |
| `read [--tail N] [--since AGENT]` | print the room (goal, prompt, chat), or only the turns after AGENT's last one / at the tail |
| `status` | participants, AGREE lines, and `consensus: true` or `false` |
| `summation --text "..."` | write the SUMMATION and set `status: agreed` |

The agent name defaults to `STANDUP_AGENT`, then to the git branch. Pass
`--agent` explicitly. The room path defaults to
`<git-common-dir>/omc-standup/STANDUP.md`; set `OMC_STANDUP_FILE` to choose
another file. A lock directory older than `OMC_STANDUP_LOCK_STALE_MS` (default
30000) is taken over; a fresh lock is waited for and a timeout exits with code 3.

Each spawned agent plays its turns by `agent-brief.md`, the playbook for being
one voice in the room.
