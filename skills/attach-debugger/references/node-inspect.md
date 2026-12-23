# node inspect (REPL) and Node recipes

Source: hermes-agent/optional-skills/software-development/node-inspect-debugger/SKILL.md (MIT, Nous Research). Adapted for an agent that runs the REPL inside `tmux`.

The `node inspect` REPL needs an interactive terminal. Run it in a tmux pane and send keys to it; do not pipe commands into it from a plain shell.

## Start a session in tmux

```bash
tmux new-session -d -s dbg 'node inspect --port=9231 app.js'
tmux send-keys -t dbg 'sb(42)' Enter
tmux capture-pane -p -t dbg | tail -40
```

- `--port=9231` picks the inspector port. Pick a free port; a clash fails at startup.
- The inspector binds to `127.0.0.1` by default. Keep it that way.
- `tmux capture-pane -p` reads the pane as text. Read it after each command; do not assume a command finished.
- End with `tmux kill-session -t dbg` so no process stays paused.

## REPL commands

| Command | Meaning |
| --- | --- |
| `c` | continue to the next breakpoint |
| `n` | step over (next line) |
| `s` | step into a call |
| `o` | step out of the current function |
| `sb(LINE)` | set a breakpoint on the current file at LINE |
| `sb('file.js', LINE)` | set a breakpoint in another file |
| `cb(LINE)` | clear a breakpoint |
| `bt` | print the backtrace |
| `list(5)` | show source around the current line |
| `watch('expr')` | watch an expression; it prints on each pause |
| `repl` | evaluate in the paused frame; press Ctrl+C to leave |
| `exec('expr')` | evaluate one expression and print the result |

`repl` evaluates code in the paused frame. Read-only expressions only: a call that mutates state changes the bug you are watching.

## Vitest

Vitest runs test files in worker processes, which a parent inspector does not see. Pass the inspector flag to Vitest itself, with one file, parallelism off and the forks pool:

```bash
npx vitest run --inspect-brk --no-file-parallelism --pool=forks src/feature.test.ts
```

Do not put `--inspect-brk` in `NODE_OPTIONS`. That flag reaches every Node process in the chain (npx, Vitest and each worker), and each one pauses at its start and waits for a client. The port that matters is the test worker's, printed on stderr; attach `cdp-break.mjs` to that one. If the breakpoint never hits, the code ran in a worker the inspector did not attach to; check the pool option of your Vitest version rather than guessing.

## tsx

For TypeScript run directly by tsx:

```bash
node --inspect-brk --import tsx ./src/main.ts
```

tsx runs transpiled, whitespace-minified code, so a `.ts` line number does not exist in the running code. A probe such as `--break 'file\.ts$:N'` finds no breakpoint and times out. `--enable-source-maps` only maps the stack traces of errors; it does not move breakpoints, and `cdp-break.mjs` reports the locations of the running code. Under tsx, a breakpoint set by line does not stop at all. To break on a line of the code, build the project and start the emitted JavaScript with plain node, which does not go through tsx: `node --inspect-brk dist/main.js` (use the file your build writes). Then pass that file's name to `--break` as the URL regex, with a line number read from that emitted file, not from the `.ts` source.

## Reading `--cpu-profile` output

`cdp-break.mjs --cpu-profile <ms> <file>` writes a V8 `.cpuprofile`. Read it with the perf skill's reader:

```bash
node <plugin root>/scripts/perf-profile.mjs inspect --profile-json <file> --top 15
```

Self and inclusive time are separate rankings. Do not add inclusive rows together.

## Failure modes

- `ECONNREFUSED` on the port: the target is not running, or it was started without an inspector flag.
- `Debugger attached` but no pause: the breakpoint line has no code (a comment or a declaration without a body). Move it to the next executable line.
- Process exits right after `c`: the probe ended and the target ran to completion. That is expected for a short script; for a long one, set the breakpoint before the call you care about.
- Target paused on start with no client: `--inspect-brk` waits forever. Attach or stop the process.
