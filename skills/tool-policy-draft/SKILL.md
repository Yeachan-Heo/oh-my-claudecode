---
name: tool-policy-draft
description: Draft a custom tool policy file with a narrow condition, test it, replay it on past Bash calls, and trust it only after the user decides. Manual use only.
argument-hint: "<what the policy should refuse or ask about>"
level: 2
disable-model-invocation: true
---

# Tool Policy Draft

Use this when the user wants a tool call refused, or asked about, by a rule of their own. A custom policy runs code, so the file is written, tested and replayed first, and trusted last.

## Procedure

1. Write `<root>/.omc/tool-policies/<name>.mjs` with a default export `{ name, description, events: ['PreToolUse'], tools: [...], fn }`. `fn(ctx)` reads `ctx.toolName`, `ctx.toolInput`, `ctx.payload` and `ctx.session`. It returns `undefined` to allow, or `{ decision, reason }` with `deny`, `ask` or `instruct`. `<root>` is the project root: the directory that holds `.git`, even when the session works in a subdirectory.
2. Keep the condition narrow: match one command or path shape, and give a reason the user can act on.
3. Test each case: `omc tool-policy test --tool Bash --command "<call>" --expect deny --file <root>/.omc/tool-policies/<name>.mjs`. Cover at least one call that must be allowed and one that must be refused.
4. Replay on past calls: `omc tool-policy backtest <root>/.omc/tool-policies/<name>.mjs --days 7`. Show the user each hit.
5. Stop there. Run `omc tool-policy trust <root>/.omc/tool-policies/<name>.mjs` only after the user decides. Trust is recorded by SHA-256, so every later edit needs a new decision.

## Rules

- Never run `trust` on the user's behalf.
- The hook reads policy files only in `<root>/.omc/tool-policies/` and `~/.omc/tool-policies/`. A file written anywhere else never runs, and `trust` refuses it and names both directories. Write to the root path, not to a relative `.omc/` path from the working directory.
- A policy file can import Node built-ins only, and it is not sandboxed: it runs with full user rights (files, processes, network). Trusting it or adding a pack means running that code. It runs in a worker that ends after `OMC_TOOL_POLICY_TIMEOUT_MS` (default 3000 ms); an error or a timeout allows the call and logs a row.
- Do not edit the switch files to enable a catalog policy unless the user asks for it.
