# Content rules: stream probe

## Step 1: event types (no live session)

Source: the mod types `claude-code/index.d.ts` that Claude Code writes for mods (the `claude-code.d.ts` of the installed Jev plugin types), header `Written by Claude Code 2.1.274`.

- `turn.step` input type `TurnStepInput` has the fields `turnId`, `index`, `model`, `effort?`, `messageCount`, `agentId?`. No field carries message contents: `messageCount` is a count.
- `next` for `turn.step` is typed `Next<'turn.step'>` over `Args<'turn.step'>`, which is the same `TurnStepInput`. The typed `next(e)` therefore has no slot for a changed message list.

Answers from the types:

1. Does the event carry the messages? No (`messageCount` only).
2. Does `next` accept changed messages? Not in the typed shape.

Closing condition of the step ("the types show no messages in the event"): met by this step-1 result alone.

## Step 2: live-session probe

Not run. It needs one live session with the probe branch in `firstRequest`, and answers to the three questions (request messages in `e`, a second `next` call from the same hook, what the user sees after partial output). Until then the streaming variant (C1-09g) is waiting.
