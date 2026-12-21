# Delegate levels

| Level | Read and draft | Send | Admin | Hard blocks | Use |
|---|---|---|---|---|---|
| 1 | allowed | refused (guard) and denied (rules) | denied | refused | Read the inbox, summarize, draft replies for a person to send |
| 2 | allowed | asks on every call (native ask rule, also under bypassPermissions) | denied | refused | Send on behalf, one approval per message |
| 3 | allowed | allowed without a question | denied | refused | Scheduled work under standing orders |

Level 3 requires all of: at least one hard block, `audit: true`, `.omc/standing-orders.md`, and no sandbox finding in `.omc/policy.jsonc`. `omc delegate check` reports which of these are missing.

## Examples

Google Workspace: give the service account only `gmail.readonly` for level 1 and `gmail.send` for levels 2 and 3, with domain-wide delegation limited to those scopes. Read tools: `mcp__<server>__search*`. Send tools: `mcp__<server>__send*`.

Microsoft 365: grant `Mail.Read` only with an application access policy restricted to the delegate mailbox, and send-on-behalf only where the principal grants it. Set the tool patterns to match the MCP server's names.

The account scope is set at the provider; OMC enforces the level only inside Claude Code sessions.
