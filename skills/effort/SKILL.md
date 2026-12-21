---
name: effort
description: "Estimate an issue's implementation effort as SMALL (1 day or less), MEDIUM (2 to 3 days) or LARGE (3+ days), with reasoning, from the issue text and code exploration. Intermittent or platform-bound bugs are never SMALL."
disable-model-invocation: true
aliases: []
metadata:
  credits:
    effort-estimate: gemini-cli
    license: Apache-2.0
---

# Effort

Estimate how much work a fix takes, as one of three levels, and say why. The estimate is for planning; it does not change the code.

## Input

- The issue title and body.
- The code exploration result: the source files, components and test files that the issue touches.
- If there is no exploration result, run `explore` (`agents/explore.md`) first and use its result. Do not estimate from the issue text alone.

## Procedure

1. Read `references/effort-levels.md` in this skill for the OMC categories and their levels.
2. If the affected subsystem is unclear, read the matching section of `docs/ARCHITECTURE.md`.
3. Place the change in the highest category it touches. One change in a LARGE area makes the whole estimate LARGE, even when most of the code is small.
4. Check the bug type. An intermittent, flaky, platform-specific or environment-specific bug (tmux, Windows, IDE) is never SMALL, because reproducing it and testing the fix take extra time.
5. Return only this JSON, with the reasoning in the string:

```json
{
  "effort_estimate": "SMALL",
  "effort_reasoning": "One to three sentences: the files, the category and the risk that set the level."
}
```

`effort_estimate` is exactly one of `SMALL`, `MEDIUM` or `LARGE`.

## Levels

- SMALL: 1 day or less.
- MEDIUM: 2 to 3 days.
- LARGE: 3 days or more.

## Rules

- Estimate the change, not how important the issue is.
- When the evidence is thin, say so in `effort_reasoning` and rate the level the evidence supports. Do not default to SMALL.
