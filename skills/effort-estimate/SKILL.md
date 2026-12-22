---
name: effort-estimate
description: "Estimate an issue's implementation effort as SMALL (1 day or less), MEDIUM (2 to 3 days) or LARGE (3+ days), with reasoning, from the issue text and code exploration. Intermittent or platform-bound bugs are never SMALL."
disable-model-invocation: true
aliases: []
metadata:
  credits:
    effort-estimate: gemini-cli
    license: Apache-2.0
---

# Effort estimate

Estimate how much work a fix takes, as one of three levels, and say why. The estimate is for planning; it does not change the code. The general criteria apply to any repository.

## Input

- The issue title and body.
- The code exploration result: the source files, components and test files that the issue touches.
- If there is no exploration result, run `explore` (`agents/explore.md`) first and use its result. Do not estimate from the issue text alone.

## Procedure

1. Read `references/effort-levels.md` in this skill: the general criteria for each level. Its oh-my-claudecode section applies only when the repository being estimated is oh-my-claudecode, that is, its `package.json` name is `oh-my-claudecode`. In any other repository, skip that section.
2. Place the change at the highest level that any touched part reaches, by the general criteria. In the oh-my-claudecode repository, also apply its categories. If the affected subsystem is unclear there, read the matching section of `docs/ARCHITECTURE.md`. In any other repository, read that repository's own architecture notes or README instead.
3. Check the bug type. An intermittent, flaky, platform-specific or environment-specific bug (tmux, Windows, IDE) is never SMALL, because reproducing it and testing the fix take extra time.
4. Return only this JSON, with the reasoning in the string:

```json
{
  "effort_estimate": "SMALL",
  "effort_reasoning": "One to three sentences: the files, the level criteria and the risk that set the level."
}
```

`effort_estimate` is exactly one of `SMALL`, `MEDIUM` or `LARGE`.

## Levels

- SMALL: 1 day or less.
- MEDIUM: 2 to 3 days.
- LARGE: 3 days or more.

## Rules

- Estimate the change, not how important the issue is.
- Judge only the repository the issue is about. Do not carry the oh-my-claudecode categories into another repository.
- When the evidence is thin, say so in `effort_reasoning` and rate the level the evidence supports. Do not default to SMALL.
