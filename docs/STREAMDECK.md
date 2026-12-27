# Stream Deck control of interactive cmux sessions

## Scope

The Stream Deck control answers the pending actions of interactive Claude Code sessions that run in a cmux surface. A
pending action is one of three kinds: a permission prompt (`permission`), a question asked with AskUserQuestion
(`question`), or the session waiting at its idle prompt (`idle`).

- `omc deck status --json` lists the pending actions, oldest first. A row with `"reachable": false` belongs to a session
  that has no cmux surface; the panel cannot answer it.
- `omc deck reply <session> --id <id> --key <1-4|enter|esc|shift+tab>` sends one key to the surface of one pending action.
- Both commands need `deck.enabled` set to true in `.omc-config.json`. The switch is off by default, and while it is off the
  hooks record nothing.

Background sessions started with `claude --bg` by the session coordinator have no cmux surface. For them the answer path is
the coordinator tools, see the next section.

## Coordinator sessions

A session that the session coordinator started has a row with a `coordinator` field in `omc deck status --json`:

- `submit_answer` for a question;
- `decide_permission` for a permission prompt.

Answer those through the coordinator tools. `omc deck reply` does not answer a coordinator session through its surface
for these kinds, and refuses them before its checks (exit code 2, nothing sent, the entry kept), so the two answer paths do not compete for the same prompt.
A session added with `register_session` has no gates, so the coordinator lists no request or question for it: its `coordinator` field is `null`, and `omc deck reply` answers it through its surface.

## Hooks and entries

The entry of a session is one file, `deck/<session_id>.json` under the OMC global state directory, with mode 0600. It holds
the id of the event, the kind, the tool name and the tool-call id when the host gives one, the question with secrets
masked, the `CMUX_SURFACE_ID` and `CMUX_WORKSPACE_ID` of the hook environment (no other variable is stored), the PID of the
owning host and the time. One file holds one pending action per session: a second request in the same session replaces
the first, so two parallel permission prompts of one session cannot both be listed.

- A PermissionRequest hook writes a `permission` entry at once, with the tool name.
- An AskUserQuestion call writes a `question` entry from the pre-tool hook, before the question is shown.
- A Notification hook with the `idle_prompt` matcher writes an `idle` entry. Claude Code sends that Notification after a
  delay of the host (hooks.md:2687, hooks.md:2712), so an idle row can appear later than the prompt it describes.
- A PostToolUse or PostToolUseFailure hook removes the entry only when the finished tool call answers it: the same
  `tool_use_id`, or, when either side has no id, the same tool name and the same tool input. The entry keeps a SHA-256 digest of the tool input of its PermissionRequest, not the input itself, so a parallel call with other input leaves the entry in place. Two parallel calls with identical input cannot be told apart.
- The UserPromptSubmit hook, every Stop hook (blocked or not) and the SessionEnd hook remove the entry.
- `omc deck status` removes an entry whose host process is gone, and skips a file that is not an entry. `omc deck reply`
  refuses such an entry (check 3) and leaves it in place.
- A successful `omc deck reply` removes the entry it answered, except a question: its entry gets `answered_at` and stays until the hooks remove it (PostToolUse, PostToolUseFailure, Stop, SessionEnd) or the next reply finds the host no longer waiting. A question with several questions in one call is matched by its first line only, so the questions after the first cannot be answered from the panel.

The hooks write nothing and the commands list and send nothing while `deck.enabled` is off. The PermissionRequest and
Notification hooks are registered as `async`, so a permission dialog does not wait for them.

## Reply checks

`omc deck reply` runs these checks in this order. Before check 1, a permission or question of a coordinator session is refused, except a session added with `register_session`. Between checks 4 and 5, a question entry marked `answered_at` is refused while the host still waits. A refusal exits with code 2 and sends no key. A missing `cmux` binary
exits with code 1.

1. The `--id` matches the current entry of the session. A stale id is refused.
2. The entry names `CMUX_SURFACE_ID` and `CMUX_WORKSPACE_ID`. A missing one is refused and the refusal names it.
3. The host process of the entry is alive.
4. `claude agents --json` shows the session waiting for this kind of action. An interactive session has `status`
   `waiting` with `waitingFor` `permission prompt` (a permission) or `input needed` (a question). A busy or idle session has
   `status` `busy` or `idle`. A session with no `status` has no live process: its waiting value is not verified, so the reply is refused. When the host shows no such wait at all, the entry is removed and the command is refused. When the host
   waits for another kind, or with a text of another shape, the command is refused and the entry stays.
5. `cmuxCaptureSurface` reads the screen of the surface and checks that it shows this session's action: the idle prompt
   for `idle` (`paneLooksReady`); the first line of the question for `question`, compared after secret masking and
   whitespace normalisation; the tool name for `permission`, searched in the last 12 non-empty lines of the screen.
   Only then does `cmuxSendSurfaceKey` send the key. Right before the send, an entry written at the session's path while the
   screen was read refuses the reply: the newer entry stays and no key is sent. `shift+tab` is sent as one key event. A second reply with the same
   id finds no entry and sends nothing.

The screen checks for a permission and a question are verified only against test fakes; they have not been checked on a live
cmux (see the probe below). A permission check finds the raw tool name only. For an MCP tool, whose dialog may show another
name, or for an Edit or Write dialog whose long diff pushes the tool name above the last 12 lines, the reply is refused at check
5 with exit code 2 and nothing is sent. Until the probe records those dialogs, this is a known limit, not a verified behaviour.

## Probe status

Owner-run. The probe needs a machine with cmux and an interactive Claude Code session inside a cmux surface, so it was
not run for this change. The result below stays open until the owner records it.

Procedure for the owner, in a cmux surface that runs a Claude Code session:

1. `cmux identify` and keep its output (surface and workspace fields).
2. Send one key to that surface with the dialect that answers:
   - `cmux send-key-surface --surface "$CMUX_SURFACE_ID" --workspace "$CMUX_WORKSPACE_ID" enter`
   - if the first form is rejected as an unknown command, the legacy `cmux send-key --surface ... enter`.
3. Check that a hook sees the variables: a `PermissionRequest` hook with `deck.enabled` on writes the `CMUX_*`
   variables of its environment into `deck/<session_id>.json`. An empty `CMUX_SURFACE_ID` there means the host does not
   pass them.

Keys: the cmux API page (https://cmux.com/docs/api, read 2026-12-22) lists the send-key names `enter`, `tab`, `escape`, `backspace`, `delete`, `up`, `down`, `left` and `right`. The digits `1` to `4` and `shift+tab` that the panel sends are not in that list, and they are not verified on a live cmux. The owner sends `1` and `shift+tab` in step 2 too. A digit or `shift+tab` that cmux refuses ends as exit code 1 with nothing sent; the panel does not switch to text sends until the owner decides that.

Record in this file: the dialect that delivered the key, whether `--workspace` is accepted, whether `CMUX_SURFACE_ID`
is accepted by `--surface`, and whether the hook environment carries `CMUX_*`.

Until the probe is recorded, the implementation uses the default: `CMUX_SURFACE_ID` and `CMUX_WORKSPACE_ID` of the hook
environment are stored, the surface and workspace are passed as `--surface` and `--workspace`, and the command syntax follows the
cmux layer in `src/team/tmux-session.ts:1044-1170` (now `src/team/cmux.ts`). That syntax has not been checked on a live cmux.
