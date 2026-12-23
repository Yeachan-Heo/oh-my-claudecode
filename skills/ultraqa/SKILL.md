---
name: ultraqa
description: Removed in 5.0.0. Points to /oh-my-claudecode:verify and forwards the task there; runs no workflow of its own.
disable-model-invocation: true
---

# ultraqa (removed in 5.0.0)

`ultraqa` was removed in 5.0.0 and is not an alias. It keeps no state and sets no mode.

Migration: `/oh-my-claudecode:verify`

For hostile scenarios: /oh-my-claudecode:adversarial-qa

Tell the user that `ultraqa` was removed and that `/oh-my-claudecode:verify` replaces it. Then carry out the task below with that workflow.

Task: {{ARGUMENTS}}
