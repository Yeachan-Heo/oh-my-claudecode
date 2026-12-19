---
name: ccg
description: Removed in 5.0.0. Points to ask and team and forwards the task there; runs no workflow of its own.
disable-model-invocation: true
---

# ccg (removed in 5.0.0)

`ccg` was removed in 5.0.0 and is not an alias. It keeps no state and sets no mode.

Migration: ask or team, i.e. `/oh-my-claudecode:ask` for each advisor CLI, then `/oh-my-claudecode:team` to combine the answers

Tell the user that `ccg` was removed and that `/oh-my-claudecode:ask` plus `/oh-my-claudecode:team` replace it. Then carry out the task below with those two workflows.

Task: {{ARGUMENTS}}
