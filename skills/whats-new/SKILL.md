---
name: whats-new
description: Ask about OMC switches that wait for your decision and record each answer.
disable-model-invocation: true
---

# What's New

The CLI keeps the decision ledger and writes accepted switches. This skill only asks and relays.

## Steps

1. Run `omc whats-new --json`.
2. Show each `blocked` entry as text: `<id>` needs `<requires>`. Do not ask about it.
3. Ask about the `offer` entries with AskUserQuestion, at most 4 per call. Put each entry's `summary` in its question. Options per switch: `on` (writes `<env>=<value>` to the user's settings.json), `off`, `later`.
4. For each answer, run `omc whats-new record <id> on|off|later`. Show any non-zero exit output verbatim.
5. Stop after the last answer.

## Rules

- Change nothing else: no routing, gates, or settings beyond the answered switch.
- An `offer` list that is empty means nothing waits; say so and stop.
