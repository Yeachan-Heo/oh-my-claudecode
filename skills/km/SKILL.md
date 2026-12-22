---
name: km
description: Knowledge Work context mode of this project (dev, knowledge or auto); runs omc km.
argument-hint: "on | off | auto | status"
disable-model-invocation: true
---

# km

Run `omc km $ARGUMENTS` in the project and show its output. With no argument, run `omc km status`.

- `on`: knowledge context. The hook note also needs `OMC_KNOWLEDGE_MODE=1`.
- `off`: dev context.
- `auto`: decide per prompt from its terms and the project files.
- `status`: stored mode and switch state.
