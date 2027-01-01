# omc attention

`omc attention` lists the sessions and OMC items that wait for a person. The list needs no switch. Replies (`omc attention reply`) and the status-line cache need `OMC_ATTENTION=1`; the status line refreshes the cache on request only, since each refresh runs `claude agents`.

## Queue

- Host sessions come from `claude agents --json --all`. A session is listed while its `status` is `waiting` or its `state` is `blocked`.
- OMC items come from the current directory: ultragoal goals in `review_blocked` or `failed`, and blocked missions.
- A blocked mission is listed while the host lists its session. A session that has ended drops out of the queue: its own `mission-state.json` is removed at its SessionEnd only with `OMC_ATTENTION=1`; without the switch the file stays, and its missions stay in `omc mission-board`. While the host does not answer, the blocked missions of the current directory stay listed, with a note that the liveness of their session was not checked; the output names the host status.
- Interrupted sessions come from the recovery records (`OMC_RECOVER=1`, see `omc recover`): a session whose turn was running and whose claude host is gone, in a restart or a crash. A session whose turn ended (Stop) is not listed, and neither is one dismissed with `omc recover dismiss`. Without `OMC_RECOVER=1` no records are written, so none are listed.
- `--all` keeps the host sessions of every directory. OMC items stay those of the current directory.
- Open questions of the agents (`ask_later`, see TOOLS.md) come in an `asks` list with `OMC_WISHLIST=1`. The list does not change the queue.
- Sorted by severity (high, medium, low), then by start time.

## Recommended action

- `omc attention reply <session-id> <text>` only for a session that waits for an input (`input needed`) or a worker request (`worker request`) and has a notification panel.
- Permission prompts, sandbox requests, dialogs and blocked sessions without a known wait are answered in the session terminal.
- `claude attach <id>` for a background session, with the short `id` the host lists. The full `sessionId` is not an attach target.

## All agents

`omc attention --agents` lists every Claude session on this computer and every team worker whose state can be read. It needs no switch. Reading never writes: team state is only read. Rows are grouped by location: the root of the git worktree of the directory, or the directory itself outside git. Two worktrees of one repository are two groups.

Each row shows:

- `state`: `waiting` (it waits for a person), `dead`, `working`, `idle`, or `unknown`.
- `since`: for a session, the time of the entry that sets the state (the last user message while `working`, the last entry otherwise). For a team worker, the time its state was written: when it was put to sleep or stopped by a restart, the time of its host session when the host lists it (counted as for a session: the last user message while `working`, the last entry otherwise), its own status, or its provider state. `since unknown` when no such time is known.
- `waiting_on`: what the row waits for, for example `permission prompt`, `trust dialog`, or `omc team wake <team>`.
- `last:`: the last answer, one line of at most 200 characters. It comes from the transcript when there is one; a team worker without a transcript shows the last three non-empty lines of its pane.

```
/home/me/shop
  waiting  session  checkout-fix  12m  permission prompt
      last: I need to run the migration.
  working  worker   fix-login/worker-1 (codex)  3m
      last: Editing auth.ts
  idle     worker   fix-login/worker-2 (claude)  2h  asleep; omc team wake fix-login
also waiting for you
  medium decision - -> cd /home/me/api && omc ultragoal status
      Ship login
      ? The review found a missing test.
teams that cannot be read
  add-search  /home/me/web  the team state is damaged
3 finished sessions not shown
```

- Items of the queue whose source is not the host (ultragoal, missions, recovery) are listed under `also waiting for you`. Host sessions are shown by their row instead.
- The `also waiting for you` items come from every directory of the listed sessions and teams, not only the current one. An ultragoal goal of a directory with another omc root gets `cd <dir> && omc ultragoal status` as its action, so the command runs in the directory of the goal. A mission takes the action of its session.
- Team workers are read from their team state; a worker that is parked by a sleep is `idle` and one stopped by a restart is `waiting` until `omc team wake <team>`.
- A session that has finished (`done`, `failed` or `stopped`) and has no process id, with its last entry older than 24 hours or unreadable, is not listed; it is counted in `N finished sessions not shown`.
- A session switched off-record is listed with no last answer. The hidden flag `--exclude-off-record` leaves it out, with the questions it asked, and counts it in `N off-record not shown`.
- Lists are capped: at most 200 rows, 200 items, 200 questions, and 200 unreadable teams, with the idle rows cut first; texts are cut to 500 characters. What is cut is counted as `N more not shown`.
- When `claude agents` gives no list, the first line says so, and the team workers are still listed.
- Agents of other vendors that run outside OMC panels are not listed.
- `--all` has no effect with `--agents`: every host session is listed.
- `omc attention --agents --json` prints the overview: `schema_version`, `generated_at`, `host`, `rows`, `items`, `asks`, `unreadable_teams`, `hidden_finished`, `hidden_off_record`, and `omitted` (the counts cut per list).
- `asks` lists the open questions only with `OMC_WISHLIST=1` (see TOOLS.md, Wish List). A question of a project whose directory no longer exists is left out, and nothing is deleted. A question of a session switched off-record is left out with `--exclude-off-record`.
- `refs` on a session row lists the issue and pull request numbers that the session works on, from its prompts and its branch name. They are recorded only with `OMC_WORK_REFS=1` (see HOOKS.md, Work refs). A team worker row has no `refs`.

## Other computers

`omc attention --hosts [names]` lists the agents of other computers beside this one. `names` is a comma-separated list of registry names; with no value every computer of the ssh registry is asked. It implies `--agents`. Without `--hosts` nothing connects. A name the registry does not hold exits 1 before any connection: `No ssh host named <name>. Known: <list>`.

Each other computer answers through its remote runner (the `overview` operation) over ssh. Connect one with three steps:

1. On this computer: `omc ssh add <name> <host>`.
2. On the other computer: `omc remote grant <name> --pubkey <file>`, and add the line it prints to its `authorized_keys`.
3. On the other computer: `omc remote allow <name> overview`.

A computer that gives no overview is still listed, first, with its reason (`no contact`, `no answer`, `not shown`, `failed`); the others are shown as usual. A computer whose team state sits under its own `OMC_STATE_DIR` lists those teams as unreadable until that variable is also set for ssh connections.

`omc attention --hosts --json` prints `{ schema_version, machines }`, one entry per computer (this one first). Its exit code is 0 even when some computers do not answer.

## Reply

`omc attention reply <session-id> <text>`:

- Uses the newest notification mapping of the session. The registry appends, so the first match may be a stale event.
- Refuses, sends nothing, and exits 1 when the host does not answer, when the host does not list the session, or when the session waits for anything a reply cannot answer: a permission prompt, a sandbox request, an open dialog (`dialog open`), or a blocked session without a known wait. The answer to such a session is given in its terminal.
- Records an approval gate by its decision (`approve` or `deny`) and never types the text into the pane.
- Exits 1 when no panel is known for the session; the message names `claude attach`.
- Requires `OMC_ATTENTION=1`. Without it the list does not offer a reply, and the reply command exits 1 without sending anything.
