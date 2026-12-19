---
name: figma
description: "Route Figma work to the matching Figma skill module: design-to-code, building in Figma, Code Connect, shaders, diagrams, generative plugins, motion, FigJam, Slides, SwiftUI. Modules are fetched once under the user's consent."
argument-hint: "<task> [Figma URL]"
disable-model-invocation: true
metadata:
  credits:
    idea: "opencode Figma plugin: a router plus a pinned-revision sync"
    url: "https://github.com/anomalyco/opencode"
---

# Figma

This skill is a router. Figma's own module text is not bundled here. It is fetched from one pinned revision of Figma's `mcp-server-guide` repository (`figma-skills.lock.json`) into the plugin data directory, and only after the user accepts the Figma Developer Terms.

## Before any Figma tool call

1. Pick the module from the tables below.
2. Read it: `node "${CLAUDE_PLUGIN_ROOT:-${OMC_PLUGIN_ROOT}}/scripts/figma-skills.mjs" path <module>`. It prints the absolute path of the module's `SKILL.md` in the plugin data directory. Read that file.
3. If `path` reports `not fetched`, run `node "${CLAUDE_PLUGIN_ROOT:-${OMC_PLUGIN_ROOT}}/scripts/figma-skills.mjs" status`. Ask the user to accept the Figma Developer Terms (https://www.figma.com/legal/developer-terms/). Run the same script with `fetch --accept-figma-terms` only after a clear yes. Never pass the flag without that yes.
4. Pass the module names you read in the tool call's `skillNames` argument.

If Claude Code lists skills supplied by the Figma MCP server, use those instead of the fetched modules.

## Tool to module

| Figma MCP tool | Module |
|---|---|
| `use_figma` | `figma-use` |
| `create_new_file` | `figma-create-new-file` |
| `get_design_context` | `figma-design-to-code` |
| `create_shader`, `update_shader` | `figma-shaders` |
| `generate_diagram` | `figma-generate-diagram` |
| `create_generative_plugin`, `update_generative_plugin` | `figma-generative-plugins` |
| `get_code_connect_suggestions` | `figma-code-connect` |
| `get_motion_context` | `figma-implement-motion` |

## Situation to module

| Situation | Module |
|---|---|
| Build screens on the Figma canvas from a brief | `figma-generate-design` |
| Create a design-system library file | `figma-generate-library` |
| Turn a Figma design into SwiftUI code | `figma-swiftui` |
| Work on a FigJam board | `figma-use-figjam` |
| Add motion or animation to a Figma design | `figma-use-motion` |
| Build a Figma Slides deck | `figma-use-slides` |

## Rules

- Read the module before its first tool call in a turn. Its text overrides this router where they differ.
- Code Connect needs a Figma Organization or Enterprise plan. Say so when `figma-code-connect` cannot run.
- Do not copy module text into the repository, into commits, or into the answer. Quote only short fragments when the user needs them.
