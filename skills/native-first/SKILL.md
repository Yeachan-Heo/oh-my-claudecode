---
name: native-first
description: Route init, code review and security review to Claude Code's native commands first; use OMC only when the user wants other models or adversarial review.
disable-model-invocation: true
---

# Native First

<!-- Rewritten from claude-octopus skills/skill-native-escalation-routing (MIT). -->

Claude Code already ships commands for the common setup and review tasks. Use them first.
Reach for OMC only when the request needs something the native commands do not provide.

## Default: Claude Code native

| Request | Use |
|---|---|
| Initialize or document the repo | `/init` |
| Review the current changes | `/code-review` (`/review` is an alias; pick an effort level) |
| Security review of the changes | `/security-review` |

For the first escalation of a review, use `/code-review ultra`: a multi-agent review run in the cloud.

## OMC path: escalate only when asked

Use the OMC path only when the user asks for one of these:

- opinions from other models or providers: `omc ask <provider>` (load the `ask` skill through `skill-router`; `skills/ask/SKILL.md`), `arena` (load it through `skill-router`; `skills/arena/SKILL.md`) for parallel candidates judged by another vendor, and the `security-reviewer` agent (`agents/security-reviewer.md`) for a second security opinion;
- adversarial review, debate, or stricter review of finished work: `oh-my-claudecode:omc-review` (`skills/review/SKILL.md`);
- verification of a team run: the `team-verify` stage of `team` (`skills/team/SKILL.md`);
- a hierarchical map of directories and AGENTS.md files: load `deepinit` through `skill-router` (`skills/deepinit/SKILL.md`) instead of `/init`.

If the request is ambiguous, answer with the native command and add one sentence naming the OMC path.
