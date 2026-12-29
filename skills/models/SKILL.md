---
name: models
description: "Set model routing per role (team.roleRouting): provider, tier, effort; check panel diversity."
aliases: []
metadata:
  credits:
    role-model-sheet: pstack
    author: Lauren Tan
    url: "https://github.com/cursor/plugins/tree/main/pstack"
    port: pstack-claude
    port-author: Michael Denyer
    port-url: "https://github.com/michael-denyer/pstack-claude"
disable-model-invocation: true
omc-on-demand: true
---

# Models

Setup wizard for role-based model routing. OMC resolves each agent role to a
provider, model, and reasoning effort through `team.roleRouting` in the
project config (`.claude/omc.jsonc`) or the user config at
`claude-omc/config.jsonc` under OMC's platform config dir — `$XDG_CONFIG_HOME`
(default `~/.config`) on POSIX, `%APPDATA%` on Windows, the same resolver
`getConfigPaths()` uses — never a hard-coded `~/.config` path. Run
`omc config` to see the effective values before editing. This skill reads
the current routing, walks the user through changes, writes the block, and
checks panel diversity. It never edits config silently.

## What is configurable

Per role (canonical names: `orchestrator`, `planner`, `analyst`, `architect`,
`executor`, `debugger`, `critic`, `code-reviewer`, `security-reviewer`,
`test-engineer`, `designer`, `writer`, `code-simplifier`, `explore`,
`document-specialist`):

```jsonc
{
  "team": {
    "roleRouting": {
      "executor": { "provider": "claude", "model": "MEDIUM", "reasoningEffort": "high" },
      "code-reviewer": { "provider": "codex" }
    }
  }
}
```

- `provider`: `claude` | `codex` | `gemini` | `grok` | `cursor` | `antigravity`
  — except `orchestrator`, which is pinned to Claude
- `model`: tier `HIGH` | `MEDIUM` | `LOW`, or an explicit model ID
  — the **only** key `orchestrator` accepts; provider and reasoningEffort
  are rejected for it (config validation fails closed at team start), so
  the wizard offers model-only for that role
- `reasoningEffort`: per-provider only — Claude `low|medium|high|xhigh|max`,
  Codex `low|medium|high|xhigh|max|ultra`, Antigravity
  `low|medium|high|max`, Grok `none|minimal|low|medium|high|xhigh|max`
  (each Grok model accepts a subset; Grok rejects the rest when the worker
  starts); Gemini and Cursor accept no effort field.
  Offer only the seated provider's set — an off-list value is rejected at
  config load by `validateTeamConfig`, before any team starts
- unset roles keep their defaults; routing is resolved once at team start and
  frozen for that run

## Profiles

A named profile sets several model choices at once. Define it under
`modelProfiles.<name>` in the user or project config. A profile can hold
`main` (the main-loop model), `routing.tierModels`, `agents.<name>.model`, and
`team.roleRouting`. It never holds keys, accounts, endpoints, or provider
profiles.

```jsonc
{
  "modelProfiles": {
    // Cheapest: haiku for the main loop and the read-only roles
    "cheap": { "main": "haiku", "agents": { "explore": { "model": "haiku" }, "writer": { "model": "haiku" } } },
    // Everyday: sonnet for the main loop, opus for design
    "daily": { "main": "sonnet", "agents": { "executor": { "model": "sonnet" }, "architect": { "model": "opus" } } },
    // Strongest: opus everywhere that matters
    "strong": { "main": "opus", "agents": { "executor": { "model": "opus" }, "architect": { "model": "opus" } } }
  }
}
```

- Select a profile with `omc model-profile <name> --use` (user config) or
  `omc model-profile <name> --use --project` (project config). `omc model-profile
  --list` shows the profiles and marks the active one. `omc config` shows the
  active profile and its `main` model.
- Selection order: `OMC_MODEL_PROFILE`, then `activeModelProfile` from the
  project file, then from the user file. Environment overrides such as
  `OMC_TEAM_ROLE_OVERRIDES` still win over the profile.
- Profile values sit above the base `agents` and `routing` values of both files.
  Under `routing.forceInherit` (see GETTING-STARTED.md, Model routing
  configuration), profile agent models are not used where it applies.
- An unknown name in `OMC_MODEL_PROFILE` warns and runs without a profile. An
  unknown `activeModelProfile` in a config file fails config validation and
  lists the defined names.
- Team routing is frozen when a team starts, so a profile change applies from
  the next team start.
- `main` applies only through `omc launch --model-profile <name>`, which also
  sets `OMC_MODEL_PROFILE` for that launch. With plain `claude`, a profile sets
  agent and team models but not the main-loop model.

## Workflow

1. Read the active config file(s) and show each role's resolved
   provider/model/effort, marking defaults and their source. Preserve intentional
   choices, including older model IDs. Treat a value as an obsolete default
   only when version or migration evidence identifies it as such. Explain any
   proposed replacement; age alone is not evidence.
2. Ask for the desired reasoning budget and role changes. Keep unchanged
   choices. Offer only values supported by this runtime's config validator and
   the selected provider/model. A tier name resolving successfully does not
   prove that an explicit model ID is entitled. Check existing CLI availability
   without reading credentials or making billed model calls. CLI presence,
   account entitlement, and usable credentials are separate facts. Mark unknown
   availability rather than promising access.
   For `provider: codex`, run `omc models discover codex --json`. It asks the
   local codex app-server for its model list and account state; it makes no
   model call. `model` and `modelListed` cover the codex model OMC resolves by
   default; for an explicit codex model in the role map, compare it with the
   `models` ids. If it is not listed, warn. If `reason` is set (`not_installed`, `unauthorized`, `timeout`,
   `error`), say the check did not run and why. The list is `entitlement:
   unverified`: it never proves the account may use the model.
3. Show the complete proposed role map, reasoning budget, scope, and diff.
   Confirm them together before any write. A budget is a user choice, not
   permission to silently raise effort or replace a model family.
4. Apply only the confirmed block with one atomic edit to the project config
   unless the user chose user scope. Preserve unrelated keys and comments.
   Re-running an unchanged confirmed map is a no-op, not another appended
   routing block. Do not create a separate pstack model configuration.
5. Reload through OMC's config resolver and compare the resulting resolution
   with the confirmed map. Report validation failures without claiming the
   routing works. Warn on missing provider CLIs (`codex`, `gemini`, `grok`,
   `cursor-agent`, `agy`); do not install them or acquire access as part of
   this wizard.

## Panel diversity check

Multi-model panel runs work best when the panel spans model families.
Before such a run, check the seated panel: if every seat is
the same provider and the same model family, recommend diversifying one seat
to a different family. Two seats on one family plus one on another is
acceptable; three identical seats defeats the mechanism and should be called
out before the run starts.

## Notes

- This skill only writes configuration. It never starts a team, spawns
  agents, or changes model routing for an already-running team. Confirmed
  `team.roleRouting` changes apply to newly started teams only. In-session
  Agent calls use their own model/effort fields and host-supported values;
  this wizard does not rewrite them.
- `delegationRouting` is retired and has no effect (the retired-settings notice
  names it). Codex/Gemini routes already fell back to Claude Task. Move Codex/Gemini
  CLI workers to `team.roleRouting` (`/team` only). For a route to Claude, set
  `agents.<name>.model` instead; standalone installs do not apply it. For
  forceInherit, see GETTING-STARTED.md, Model routing configuration. This skill does not
  change Task delegation.
