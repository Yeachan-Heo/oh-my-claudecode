# omc attention

`omc attention` lists the sessions and OMC items that wait for a person. The list needs no switch. Replies (`omc attention reply`) and the status-line cache need `OMC_ATTENTION=1`; the status line refreshes the cache on request only, since each refresh runs `claude agents`.

## Queue

- Host sessions come from `claude agents --json --all`. A session is listed while its `status` is `waiting` or its `state` is `blocked`.
- OMC items come from the current directory: ultragoal goals in `review_blocked` or `failed`, and blocked missions.
- A blocked mission is listed while the host lists its session. A session that has ended drops out of the queue: its own `mission-state.json` is removed at its SessionEnd only with `OMC_ATTENTION=1`; without the switch the file stays, and its missions stay in `omc mission-board`. While the host does not answer, the blocked missions of the current directory stay listed, with a note that the liveness of their session was not checked; the output names the host status.
- Interrupted sessions come from the recovery records (`OMC_RECOVER=1`, see `omc recover`): a session whose turn was running and whose claude host is gone, in a restart or a crash. A session whose turn ended (Stop) is not listed, and neither is one dismissed with `omc recover dismiss`. Without `OMC_RECOVER=1` no records are written, so none are listed.
- `--all` keeps the host sessions of every directory. OMC items stay those of the current directory.
- Open questions of the agents (`ask_later`, see TOOLS.md) come in a `questions` list with `OMC_WISHLIST=1`. The list does not change the queue.
- Sorted by severity (high, medium, low), then by start time.

## Recommended action

- `omc attention reply <session-id> <text>` only for a session that waits for an input (`input needed`) or a worker request (`worker request`) and has a notification panel.
- Permission prompts, sandbox requests, dialogs and blocked sessions without a known wait are answered in the session terminal.
- `claude attach <id>` for a background session, with the short `id` the host lists. The full `sessionId` is not an attach target.

## Reply

`omc attention reply <session-id> <text>`:

- Uses the newest notification mapping of the session. The registry appends, so the first match may be a stale event.
- Refuses, sends nothing, and exits 1 when the host does not answer, when the host does not list the session, or when the session waits for anything a reply cannot answer: a permission prompt, a sandbox request, an open dialog (`dialog open`), or a blocked session without a known wait. The answer to such a session is given in its terminal.
- Records an approval gate by its decision (`approve` or `deny`) and never types the text into the pane.
- Exits 1 when no panel is known for the session; the message names `claude attach`.
- Requires `OMC_ATTENTION=1`. Without it the list does not offer a reply, and the reply command exits 1 without sending anything.
