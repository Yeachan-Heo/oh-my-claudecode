---
name: connectors
description: Read-only source routing for ops and content work. Maps public sources through Agent-Reach and GitHub, scores maturity, writes an ops brief, and records publish drafts in an audit log when an owner consent file matches their channel and account. Requires OMC_CONNECTORS=1. Manual invocation only.
level: 3
disable-model-invocation: true
---

# Connectors

Find and score public signals before drafting. Agent-Reach and `gh` only read. OMC keeps the evidence cards, the brief and the consent gate. OMC never publishes.

Run every command with `OMC_CONNECTORS=1`.

## Loop

1. `omc connectors install-check` - routes, readiness and gates.
2. `omc connectors source-map --query "<q>"` - route choice and maturity-scored GitHub cards.
3. `omc connectors brief` - Markdown brief of today's cards.
4. Draft from the brief. Write the draft as JSON: `body`, `channel`, `account`, `sources`, `stop_conditions`.
5. `omc connectors publish-gate <draft.json>` - needs an owner consent file (see references/publish-gate.md).
6. The user or the channel tool publishes. Then `omc connectors github-reply-monitor --issue-url <url>` tracks replies.

## Rules

- Reads only. Every card has `operation: read` (references/card-shape.md).
- Do not use it for credential collection, account setup, private timeline dumps, mass outreach, captcha bypass, trading, paid data, or production actions.
- A route that needs cookies, platform login, private groups or DMs stops at metadata and opens a gate.
- `publish-gate` is a record and a consistency check, not enforcement. It compares only channel and account, does not evaluate the consent scope or time, and cannot tell who wrote the consent file. Read the consent file yourself before you pass it. Nothing stops a publish made with another tool.
- Owner live probe: `scripts/connectors-live-probe.mjs <issue-url>` runs every read command against the real agent-reach and gh binaries. It is not run in CI, it moves the reply-monitor cursor, and it writes under OMC_STATE_DIR only.

## Reference

- references/source-map.md - route boundaries and maturity scale
- references/card-shape.md - card shape and storage
- references/publish-gate.md - consent, draft and audit fields
- scripts/connectors-live-probe.mjs - owner live probe (see Rules)

Source: loopx value-connectors (Apache-2.0), docs/agent-reach-ops-source-map.md.
