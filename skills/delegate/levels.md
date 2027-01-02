# Delegate levels

| Level | Read and draft | Send | Admin | Hard blocks | Use |
|---|---|---|---|---|---|
| 1 | allowed | refused (guard) and denied (rules) | denied | refused | Read the inbox, summarize, draft replies for a person to send |
| 2 | allowed | asks on every call (native ask rule, also under bypassPermissions) | denied | refused | Send on behalf, one approval per message |
| 3 | allowed | allowed without a question | denied | refused | Scheduled work under standing orders |

Level 3 requires all of: at least one hard block that is not a sentence (one with white space matches no tool, unless it is one permission rule such as `Bash(git push *)`; check warns of it at every level), `audit: true`, `.omc/standing-orders.md`, the sandbox enabled, `OMC_DELEGATE=1`, and no sandbox finding in `.omc/policy.jsonc`. `omc delegate check` reports which of these are missing.

## Scopes per level

Grant only these at the provider. Admin has no scope at any level.

Google Workspace (Gmail API):
- Level 1: `gmail.readonly`. Drafts need `gmail.compose`, which also sends.
- Levels 2 and 3: `gmail.readonly` and `gmail.send`. Drafts need `gmail.compose`, which also sends.

Microsoft 365 (Graph):
- Level 1: `Mail.Read`. Drafts need `Mail.ReadWrite`, which does not send.
- Levels 2 and 3: `Mail.Read`, `Mail.ReadWrite` for drafts, and `Mail.Send`.
- Application permissions reach every mailbox unless an application access policy limits them to the delegate mailbox.

Where a level holds `gmail.compose`, the account can send, so only the guard and the rules stop it. OMC enforces the level only inside Claude Code sessions.
