# Probe details

Read this when you run `scripts/tool-prompt-probe.mjs` and need the sandbox, the failure output or the isolation limits. SKILL.md has the options and the reading rules.

## Sandbox

- Each sample runs in a fresh empty temporary git repository (`codex exec` refuses to run outside one), removed after its answer is read.
- An interrupt stops the running CLIs and their children, then removes the sandboxes.
- The sandbox stops a sample from grepping your repository through its working directory. `claude` has no tools and reads no files; `codex` and `gemini` can still read absolute paths they know. State that limit when you report a result.

## Output

- Only stdout is the answer. Stderr is never scored; it only feeds the failure text.
- A failed sample reports the start of its stderr, then the start of its stdout, 300 characters each.
- The samples of one provider run concurrently; one stderr line reports each finished sample.

## Isolation

- `claude` gets the flags the repository's advisor uses: `-p --tools '' --setting-sources '' --strict-mcp-config --mcp-config '{"mcpServers":{}}' --permission-mode plan --no-session-persistence --disable-slash-commands`.
- `--setting-sources ''` skips the user, project and local settings files. Their hooks, `env` and `apiKeyHelper` do not load, so a `claude` sample needs `/login` or a key in the environment. The probe does not check whether `claude -p --setting-sources ''` keeps a login that is stored in settings.
- Managed settings still load. The probe does not check whether `claude` still loads `CLAUDE.md`.
- `codex` (`exec --sandbox read-only -`) and `gemini` (`--approval-mode plan`) run in read-only mode only. Their MCP servers and user configuration still load.
- The probe removes these variables from the environment of every provider CLI: `CLAUDECODE`, `CLAUDE_SESSION_ID`, `CLAUDECODE_SESSION_ID`, `CLAUDE_CODE_ENTRYPOINT`, `RUST_LOG`, `RUST_BACKTRACE`, `RUST_LIB_BACKTRACE`.

## Scoring

- A real line is recovered when some answer line has token Jaccard of at least 0.6 with it.
- A line is stable when at least `ceil(2N/3)` of `N` samples recover it.

## Platform

- Windows is not supported. The provider CLIs are `.cmd` shims there, and the probe calls them without a shell.
