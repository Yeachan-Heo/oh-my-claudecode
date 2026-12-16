---
name: recall
description: "Reconstruct working context from artifacts in trust order — state files, notepad, verification ledger, decision trail, transcript tail — then report where work stands and the next action. After a break or crash."
aliases: []
metadata:
  credits:
    context-recovery: pstack
    author: Lauren Tan
    url: "https://github.com/cursor/plugins/tree/main/pstack"
    port: pstack-claude
    port-author: Michael Denyer
    port-url: "https://github.com/michael-denyer/pstack-claude"
---

# Recall

Reconstruct where the work stands from what was persisted, in order of
trust:

1. **Durable state**: `.omc/notepad.md`, `.omc/project-memory.json`, and the
   per-mode state in both active layouts (ralph/autopilot/team) — the
   session-scoped `.omc/state/sessions/{id}/` and the legacy
   `.omc/state/<mode>-state.json` fallback for runs persisted before a
   session id existed (docs/HOOKS.md keeps both live) — what was in flight,
   what iteration, what was blocked.
2. **Ledgers and trails**: under OMC's state root — the verification ledger
   (`state/verification-ledger.tsv`, by default the checkout's `.omc/state/`;
   `OMC_STATE_DIR` or a parent `.omc-workspace` moves the root) and every
   `<OMC root>/<project scope>/state/decision-trail-*.tsv` file (what was
   decided and why). Resolve a task path with `defaultDecisionTrailPath`
   from `show-me-your-work` for the target project, then enumerate the glob
   in that path's directory before reconstructing; do not scan sibling scopes.
   Also check the old `<OMC root>/state/decision-trail-*.tsv` location for
   project-owned history and follow `show-me-your-work`'s explicit migration
   instructions before appending. A matching slug in a shared root is not
   proof of ownership; report uncertain or conflicting histories separately.
3. **The transcript tail**: the last N messages of this session — what was
   said, what was promised.
4. **The shared record**: the repo's standing rules (AGENTS.md/CLAUDE.md)
   name project-specific places to check before declaring anything
   "never recorded".

## Report

- **Where it stands**: one paragraph, from the state files.
- **What was last proven**: from the ledger, with SHAs.
- **Open threads**: promised-but-not-done, from the transcript and trails.
- **The next action**: one concrete step, named — then take it if the user
  asked for continuation, propose it if they asked for status.

## Rules

- Report from the artifacts, not from memory; memory is what the artifacts
  are for.
- A thread with no artifact behind it is reported as "mentioned but not
  persisted", never reconstructed from vibes.
- Human rulings encountered in the trails keep their original wording, attributed
  to their source (the `why` skill's evidence tiers).
<!-- omc-native-guidance:playbooks:start -->
## Bundled playbooks
Catalog: `../map/playbooks/index.json` relative to this skill directory.
- `--playbook session-pickup`: read `../map/playbooks/session-pickup.md` (native owner `recall`).
Direct Skill invocations must inspect the invocation arguments. A bare `--playbook ID` or `--playbook=ID` selects exactly one listed recipe. Quoted or escaped flags, backtick spans, and text after a bare `--` remain literal task text.
Read the selected resource as additional instructions before proceeding. Missing, unknown, conflicting, or wrong-owner selections are errors; do not fall back to the ordinary workflow. Without an explicit selector, keep the ordinary skill behavior.
Selection does not execute a workflow, change state, grant permissions, or provide approval. Preserve the requested scope and any --review restriction.
<!-- omc-native-guidance:playbooks:end -->
