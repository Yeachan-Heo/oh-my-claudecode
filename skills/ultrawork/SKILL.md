---
name: ultrawork
description: Removed in 5.0.0. Points to /oh-my-claudecode:execute and forwards the task there; runs no workflow of its own.
disable-model-invocation: true
---

# ultrawork (removed in 5.0.0)

`ultrawork` was removed in 5.0.0 and is not an alias. It keeps no state and sets no mode.

Migration: `/oh-my-claudecode:execute`

Tell the user that `ultrawork` was removed and that `/oh-my-claudecode:execute` replaces it. Then carry out the task below with that workflow.

Task: {{ARGUMENTS}}
