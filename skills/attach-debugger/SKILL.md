---
name: attach-debugger
description: Attach a debugger to a running or freshly started Node or Python process when console output does not explain the bug. Manual only; loopback only; never attaches to production without consent.
disable-model-invocation: true
metadata:
  credits:
    live-session-rules: openclaw
    url: "https://github.com/openclaw/openclaw"
    license: MIT
---

# Attach Debugger

Use this when a bug needs live state at one point: a value at a breakpoint, a stack at the moment of failure, or an expression in a frame. Skip it when `console.log` or a failing test already shows the cause in a minute.

Do not use this for production processes. Attach only to a process the operator started for this investigation, and only after the operator agrees in the current conversation.

## Choose the tool

| Target | Tool | Notes |
| --- | --- | --- |
| Node, scripted probe | `node "${CLAUDE_SKILL_DIR}/scripts/cdp-break.mjs"` | Breakpoint, locals, evaluated expressions, heap snapshot, CPU profile. Needs Node 22. |
| Node, interactive | `node inspect` inside `tmux` | Only in a tmux pane; the agent shell cannot drive an interactive REPL. See [node inspect](references/node-inspect.md). |
| Python | `python3 -m pdb -c ...` | Non-interactive command form. See [Python fragment](references/python-pdb-debugpy.md). |
| Python, remote | `debugpy --listen 127.0.0.1:PORT --wait-for-client` plus the `debug` tool | Without the tool, say a DAP client is needed. |

Prefer the script before tmux: it needs no terminal and its output is JSON you can quote.

## Start the target

- `node --inspect-brk=0 app.js` pauses before the first line and prints the chosen port on stderr: `Debugger listening on ws://127.0.0.1:PORT/`. Use `--inspect-brk` when the bug happens at startup.
- `node --inspect=0 app.js` starts without pausing. Use it when the bug needs a warm process.
- `--inspect=0` takes a free port from the OS, so it cannot collide with one on 9229.
- Attach to a process already running with `kill -USR1 <pid>`, which makes Node open the inspector on the default port; then `node inspect -p <pid>` connects to it.

Inspector ports must bind to `127.0.0.1` only. The inspector gives code execution to anyone who can reach its port. Do not pass `--inspect=0.0.0.0:...`, and do not forward the port.

## Probe with the script

```bash
node "${CLAUDE_SKILL_DIR}/scripts/cdp-break.mjs" --port PORT --break 'app\.js$:42' --eval 'user.id' --timeout 30
```

`--break` takes a URL regex and a 1-based line. The output is JSON with `reason`, `frames`, `locals` (top frame, every scope except global, inner scope first) and `eval` (one value per `--eval`). Values longer than 2048 characters are cut. Names that look like credentials print as `<redacted>` unless `--show-secrets` is passed. Evaluated expressions cannot change state: a side effect is refused unless `--allow-side-effects` is passed, and only with the operator's consent. `--timeout` bounds each request to the inspector and the whole run; a CPU profile also waits for its own milliseconds. The target resumes when a breakpoint probe ends, and when a CPU profile or heap snapshot starts. The script refuses any host other than loopback. A heap snapshot pauses the target while it is written; raise `--timeout` for a large heap.

## Live session

Use this when one probe is not enough: set a breakpoint, read a value, step, then choose the next command from each answer. `debug-session.sh` keeps the REPL in its own tmux session on a private socket, so the agent shell can drive it one command at a time.

```bash
S="${CLAUDE_SKILL_DIR}/scripts/debug-session.sh"
"$S" start t1 'python3 -m pdb path/to/app.py'   # prints the session name
"$S" send t1 'b 7' 'c' 'p total'                   # each argument is one line, then Enter
"$S" capture t1                                    # screen of this session only
"$S" stop t1                                       # run it even after an error; kills the session
```

The script exits 3 when `OMC_PROVIDER` is set. In a provider session use the script mode (`cdp-break.mjs`, `pdb -c`).

Rules for live sessions:

- Give each debugger its own port. Two inspectors on one port collide, and `NODE_OPTIONS=--inspect-brk` passes the inspector to child processes, so each child needs its own port.
- Bind every inspector and debug server to `127.0.0.1`. Confirm the target with `/json/list` before you attach.
- Cleanup before commit: remove only the debugger lines this session added. In tracked files, `git diff -U0 HEAD -- '*.py' | rg -n '^\+.*(\bbreakpoint\(|pdb\.set_trace|debugpy\.)'` (HEAD also covers staged lines). Files this session created are not in `git diff`: search each Python one with `rg -n 'breakpoint\(|pdb\.set_trace|debugpy\.' --type py <file>`. Then remove those lines. Breakpoints, listeners and functions that were in the repo before the session stay.
- Rerun the normal test command without the debugger, with `PYTHONBREAKPOINT=0` set, so a leftover `breakpoint()` cannot pause the run.

## Checklist

1. Write the question first: which value, at which line, in which request.
2. Reproduce with the smallest input. Note the command, the commit, and the Node or Python version.
3. Start the target with the inspector flag and record the port.
4. Probe one breakpoint, read locals, and evaluate only read-only expressions. A probe that writes state changes the bug; the script refuses side effects by default, so do not pass `--allow-side-effects` on your own.
5. Map the transpiled location back to source. Breakpoints and frames show compiled lines unless the sourcemap is loaded; start Node with `--enable-source-maps` to map stack traces.
6. Remove breakpoints and stop the target. Report the observed values and what they do not prove.

## Pitfalls

- Vitest workers: run one file with `npx vitest run --inspect-brk --no-file-parallelism --pool=forks <file>` and attach to the test worker's port. Jest: run in band with `node --inspect-brk node_modules/jest/bin/jest.js --runInBand <file>`, so the tests run in the process you started. See [node inspect](references/node-inspect.md).
- tsx: start the script with `node --inspect-brk --import tsx ./file.ts` so the inspector attaches to the process that runs the code.
- Ports in use: use `--inspect=0` and read the chosen port from stderr. Do not kill another process to free a port.
- Paused process: a paused target does not serve requests. Resume it or stop it when the probe ends.
- Heap snapshot: the probe resumes a target paused by `--inspect-brk` before it takes the snapshot, so the code that runs before the snapshot runs first.

## Boundaries

- Do not attach to a process you did not start without the operator's agreement.
- Do not print tokens, cookies, or personal data from locals into a report. The script redacts credential-looking locals by name, but `--eval` output is printed as is: never evaluate a secret field. Name the field in the report and say it was redacted.
- Debugging ends at observation. A code fix goes through the bug-fix route.
