---
name: km
description: Knowledge Work context mode of this project (dev, knowledge or auto); runs omc km.
argument-hint: "on | off | auto | status"
disable-model-invocation: true
---

# km

Resolve the CLI once per invocation: use `omc` when it is on `PATH`; on a plugin-only install where `omc` is absent, run the plugin-bundled entrypoint `node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs` instead — the same prefix OMC's skill renderer emits. Every `omc km` below means the resolved command.

Run `omc km $ARGUMENTS` in the project and show its output. With no argument, run `omc km status`.

- `on`: knowledge context. The hook note also needs `OMC_KNOWLEDGE_MODE=1`.
- `off`: dev context.
- `auto`: decide per prompt from its terms and the project files.
- `status`: stored mode and switch state.
