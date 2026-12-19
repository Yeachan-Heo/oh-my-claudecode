---
name: merge-readiness
description: Removed in 5.0.0. Points to /oh-my-claudecode:review; runs no workflow of its own.
disable-model-invocation: true
---

# merge-readiness (removed in 5.0.0)

`merge-readiness` was removed in 5.0.0 and is not an alias. It keeps no state and sets no mode.

Migration: `/oh-my-claudecode:review` (quality gates name this skill `omc-review`)

Tell the user that `merge-readiness` was removed and that `/oh-my-claudecode:review` replaces it. Then carry out the task below with that workflow.

Task: {{ARGUMENTS}}
