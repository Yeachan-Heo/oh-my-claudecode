---
name: merge-readiness
description: Removed in 5.0.0. Points to /oh-my-claudecode:omc-review and forwards the task there; runs no workflow of its own.
disable-model-invocation: true
---

# merge-readiness (removed in 5.0.0)

`merge-readiness` was removed in 5.0.0 and is not an alias. It keeps no state and sets no mode.

Migration: `/oh-my-claudecode:omc-review` (the review skill installs under that name; quality gates call it `omc-review`)

Tell the user that `merge-readiness` was removed and that `/oh-my-claudecode:omc-review` replaces it. Then carry out the task below with that workflow.

Task: {{ARGUMENTS}}
