# Standalone MCP server on SDK 2.x (`OMC_MCP_SDK=2`)

`OMC_MCP_SDK=2` serves the standalone MCP server (`src/mcp/standalone-server.ts`) on `@modelcontextprotocol/server`
2.x. The switch is off by default; without it the server runs on `@modelcontextprotocol/sdk` 1.x as before.
The team server and the channel servers stay on SDK 1.x.

## Package contents (static check, nothing installed)

Method: `npm view @modelcontextprotocol/server` and `npm pack` of `@modelcontextprotocol/server@2.6.0` and
`@modelcontextprotocol/core@2.6.0` into a temporary directory with a temporary `HOME`. The tarballs were unpacked and read.
Nothing was installed or built.

| Question | Result |
|---|---|
| Latest version | 2.6.0 (Apache-2.0, `engines.node >=20`) |
| Dependencies | `zod ^4.2.0`, `@opentelemetry/api ~1.9.0`, `@modelcontextprotocol/core 2.6.0` |
| Module format | `type: module`; `main` `./dist/index.cjs`; `import` and `require` exports |
| `ext/tasks` and `TasksExtension` | present (`dist/ext/tasks/index.mjs`) |
| Task methods | `TasksExtension.setup` registers `tasks/get`, `tasks/update`, `tasks/cancel` and the `tools/call` middleware |
| Stdio entry | `@modelcontextprotocol/server/stdio` exports `serveStdio` and `StdioServerTransport` |
| zod | the SDK needs `zod/v4`; OMC keeps `zod ^3.23.8`, so zod 4.6.7 is installed nested under the two SDK 2.x packages |

Result: the SDK packs and has `TasksExtension`, so tasks go through the SDK. The task store
is ours: `src/mcp/sdk2/task-store.ts` implements the SDK's `TaskStore` interface on JSON files.

Not checked for this change: the esbuild bundle (`scripts/build-mcp-server.mjs`, target `node18`) and the lockfile
install. The SDK 2.x module is loaded with a dynamic import only when `OMC_MCP_SDK=2` is set, so
the default bundle path does not load it.

## Live host

Not checked: this change has not been run in a live Claude Code session with `OMC_MCP_SDK=2`. The local part is in
`scripts/probe-mcp-sdk2-live.mjs`: the tools list and a plain python call over stdio.

## Behaviour with the switch on

- Tool list, instructions and session resources come from the same handlers as the SDK 1.x path
  (`src/mcp/standalone-handlers.ts`), so both paths answer the same bytes for the same tool list.
- Capabilities are declared by `src/mcp/sdk2/server.ts` itself, with the values the SDK 1.x path declares:
  `tools.listChanged` when the custom, ssh or extension group is on, and `resources` when session resources are on.
- Custom tools load at start on this path. On SDK 1.x they load after the host has initialized the session.
- A `tools/list_changed` sent before the host has connected may not reach it.
- Negotiation is done by the SDK: 2025-era clients (`initialize`, 2025-03-26 to 2025-11-25) and 2026-07-28 clients
  (per-request envelope) are served by the same server.
- A `python_repl` `execute` with a `researchSessionID`, from a client that declares the
  `io.modelcontextprotocol/tasks` extension in its 2026-07-28 envelope, returns a task at once. Its state is in
  `<OMC state>/mcp-tasks/<taskId>.json`, written atomically. `tasks/get` returns the result when the work completes.
  Stored secret literals are masked before the result is written; when they cannot be read, the output is withheld.
- `tasks/cancel` aborts the task's work. A python `execute` that is still queued for its session's lock, or whose bridge
  is still starting, runs no code. A running `execute` is stopped by stopping its session's bridge: the bridge serves one
  request at a time and cannot be interrupted while it runs code. The session's variables are lost and its next call starts
  a new bridge. Other tasks of the same session are not interrupted.
- A task still working when its server process has gone is settled as `failed` with the message
  `Server restarted while the task was running` when the next server starts. A task whose recorded process now starts
  at another time (Linux) is treated the same way.
- A task without a client `ttlMs` gets 24 hours. A finished task past its ttl is removed when the next server starts.
  Task files are readable by the owner only.
- Without the extension, and for every other tool, the call runs as it does on SDK 1.x.

Not in this change: the team server (`omc_run_team_start` and the task mapping of its job id) stays on SDK 1.x.
