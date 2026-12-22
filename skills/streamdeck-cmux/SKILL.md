---
name: streamdeck-cmux
description: Operate interactive Claude Code sessions that run in cmux from an Elgato Stream Deck. Lists the pending permission prompts, questions and idle prompts, and answers one with a single key after the checks in docs/STREAMDECK.md. Invoke by hand only.
argument-hint: "[status|reply|keys]"
level: 2
disable-model-invocation: true
---

<!-- Ported from the MIT-licensed gajae-code guide docs/streamdeck-integration-guide-with-cmux.md (Yeachan-Heo and Gajae Code Contributors). The safety invariants and the key map are rewritten for OMC. -->

# Stream Deck + cmux operator skill

cmux is the terminal host. Claude Code is the interactive runtime. The hooks of this plugin record what a session waits
for, and `omc deck` is the only machine interface the panel uses. Scope, the reply checks and the probe result are in
`docs/STREAMDECK.md`.

## Do not use when

- cmux is not the terminal host of the session (the session has no `reachable` surface in `omc deck status --json`);
- `deck.enabled` is not true in `.omc-config.json`, so no pending action is recorded;
- the session is a background session started by the session coordinator: answer it with `submit_answer` or
  `decide_permission` of the coordinator instead;
- the requested action would overwrite a shared checkout with unrelated work;
- the operator expects generic UI automation instead of the deterministic `omc deck` and `cmux send` commands.

## Safety invariants

1. Back up the full Stream Deck profile before every structural layout change.
2. Preserve the original or default profile instead of rebuilding it by hand.
3. Never log, print or commit tokens, API keys or browser credentials. The entry files and `omc deck status --json` carry
   masked text only; do not copy the question text of an entry into a commit or a shared note.
4. Take the target surface from the pending-action entry (`CMUX_SURFACE_ID`, `CMUX_WORKSPACE_ID`), not from the focused
   tree decoration of `cmux tree`. Confirm the surface with `cmux identify --no-caller` when the operator asks which one is focused.
5. Answer a pending action only through `omc deck reply`, and only for a session that `omc deck status --json` lists with `"reachable": true`.
6. Use the `id` printed by `omc deck status --json` as the only authority for a reply. Pass it with `--id`; never reuse
   an id from an earlier status read.
7. Do not answer a stale, resolved or unreachable action from a fixed key. A reply that `omc deck reply` refuses with exit
   code 2 is reported to the operator; do not retry it with another key.
8. Send `shift+tab` only when the operator asks for a permission mode change. It cycles the permission modes of Claude Code, which include acceptEdits and bypass permissions; it does not change the thinking level. Send it as one atomic key event: `omc deck reply <session> --id <id> --key shift+tab`. Do not emulate it with
   separately delivered `esc`-prefixed text.
9. Do not open a second cmux surface for a session that already has one. Reply to the surface its entry names.
10. Do not reply to a surface that is not the entry's surface, even when it is focused. The entry is the only target.
11. Keep Stream Deck profiles, local plugin installations and generated artwork outside version control. The entry files
    under the OMC global state `deck/` directory are not committed, and they are not moved or copied elsewhere.

## Reading the panel

`omc deck status --json` returns `{"sessions": [...]}`, oldest first. Each row has:

- `session`: the session id to pass to `omc deck reply`;
- `id`: the pending-action id, the only authority for a reply;
- `kind`: `permission` (a tool waits for approval), `question` (an AskUserQuestion waits for an answer) or `idle`
  (the session waits at its prompt);
- `tool_name` and `question`: what the operator is asked (the question is masked and bounded);
- `reachable`: `false` when the session has no cmux surface. Such a row cannot be answered from the panel;
- `coordinator`: `submit_answer` or `decide_permission` when the session belongs to the session coordinator. Answer those
  through the coordinator tools, not through `omc deck reply`.

Show the operator the rows with `reachable: true` and their `kind`. Leave the decision to the operator.

## Replying

```sh
omc deck reply <session> --id <id> --key <1-4|enter|esc|shift+tab>
```

The command runs five checks before it sends anything, and each refusal exits with code 2 and sends no key:

1. The `--id` matches the current entry of the session.
2. The entry names `CMUX_SURFACE_ID` and `CMUX_WORKSPACE_ID`.
3. The host process that owns the session is alive.
4. `claude agents --json` shows the session waiting for this kind of action. When it does not, the entry is removed.
5. The screen of the surface shows the action: the idle prompt for `idle`, the tool name or the start of the question for
   `permission` and `question`.

A missing `cmux` binary exits with code 1.

Answer a permission prompt with the option number the screen shows (`1`, `2` or `3`). Answer a question with its option
number, or with `enter` when the screen has the option highlighted. Use `esc` to decline a question. At a `permission` entry, `shift+tab` may approve the edit and the edits after it: the window of an edit may offer that choice, so do not send it there as a bare mode change. Send it only as invariant 8 allows. On a live cmux window this is not verified.

## cmux key map

The session controls are typed into the session with `cmux send` and `cmux send-key`, on the surface the operator
names. The surface and the workspace are the ones the operator names: `omc deck status --json` does not return them. These controls are not replies to a pending action (invariant 5 covers those). Use the same flags as the cmux CLI:

```sh
cmux send --surface <surface> --workspace <workspace> '/model <profile>'
cmux send-key --surface <surface> --workspace <workspace> enter
```

| Control | Input | Effect |
|---|---|---|
| Model | `/model <profile>` then `enter` | Changes the model profile of the session. The profile must exist for the session. |
| Resume | `/resume` then `enter` | Opens the saved-session selector. |
| Exit | `/exit` then `enter` | Clean shutdown of the session. |
| Clear | `/clear` then `enter` | Clears the context; the session id stays. |
| Side question | `/btw <text>` then `enter` | An ephemeral side question that does not join the turn. |

Type a command and submit it only when the operator asks for the submit. A skill name typed into the prompt is left for the
operator to complete.

## STEER and ABORT

```text
STEER: esc -> wait 100 ms -> enter
ABORT: esc -> wait 100 ms -> esc
```

Keep the two controls distinct. Send each step as its own `cmux send-key` call, on the entry's surface. ABORT does not need
a hold unless the operator asks for one.

## Answer panel

The panel shows the rows of `omc deck status --json`. For each row with `reachable: true`:

- a `permission` row: the first key answers the prompt the screen shows; read the options on the screen before choosing;
- a `question` row: send the option number of the answer the operator picked;
- an `idle` row: the prompt is ready; send a text with `cmux send` only when the operator gives one.

A row whose `coordinator` is set is answered through the coordinator, not through `omc deck reply`.

After a successful reply, a permission or idle entry is removed, so the next `omc deck status --json` read no longer lists it. A question entry stays, marked answered: a second key for it is refused (exit code 2) while the host still waits, and the hooks remove it when the call ends. A question with several questions in one call cannot be answered past its first question from the panel. The hooks remove
an entry when the session moves on (the tool it names finishes or fails, a prompt is submitted, the turn ends, or the session
ends). Nothing is listed while `deck.enabled` is off.

## Verification

Run `omc deck status --json` before any reply, and read the `id` of the row you reply to in the same step. Report the exit
code of `omc deck reply` and its message. Do not report a key as sent unless the command exited with code 0.
