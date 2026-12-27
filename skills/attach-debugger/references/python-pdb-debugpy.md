# Python: pdb and debugpy

Source: hermes-agent/optional-skills/software-development/python-debugpy/SKILL.md (MIT, Nous Research). Adapted; the commands below are checked against Python's standard `pdb` module.

Use this fragment when a Python process is wrong and `print` does not settle it in a minute. Pick the smallest tool that can see the state you need.

## 1. In-process breakpoint

Put `breakpoint()` where the program should stop. It opens `pdb` on the terminal that runs the program.

- `PYTHONBREAKPOINT=0` turns every `breakpoint()` into a no-op. Use it to run the same code without stopping.
- `PYTHONBREAKPOINT=ipdb.set_trace` picks another hook, if `ipdb` is installed. Do not install it for this purpose.

Remove the `breakpoint()` call before you finish. Do not leave it in committed code.

## 2. Non-interactive pdb (use this from an agent shell)

An agent shell has no terminal for an interactive `(Pdb)` prompt. Drive `pdb` with commands instead:

```bash
python3 -m pdb -c "b fix.py:3" -c c -c "p x" -c q fix.py
```

Each `-c` runs one pdb command in order: set a breakpoint at `fix.py` line 3, continue to it, print `x`, quit. Replace the file, line, and expression. Keep the run short; a long `c` with no breakpoint runs the program to the end.

Useful pdb commands for `-c`: `b file:line` (breakpoint), `c` (continue), `n` (next line), `s` (step into), `p expr` (print), `pp expr` (pretty print), `l` (list source), `bt` (stack), `w` (where), `q` (quit). Each `-c` line is read as typed.

## 3. pytest

- `pytest --pdb` opens `pdb` at the first failing test. In an agent shell pass `--pdb` together with `-x` and feed commands through `PYTHONBREAKPOINT` or step 2 instead.
- `pytest --showlocals` (or `-l`) prints the local variables of each failing frame. This is the cheapest check and needs no debugger.
- `pytest -s` keeps `print` output visible while you inspect a failing test.

## 4. Post mortem

After an exception in a script, `python3 -m pdb -c c -c bt -c q script.py` runs until the exception and prints the stack. For an exception raised inside a function you already know, use `-c "p locals()"` on the frame with `w`/`u`/`d` to move between frames.

## 5. Attach to a running process (remote debugger)

Attaching to a live process changes that process. Confirm the owner agreed and the process is not production.

- Start the target with `python3 -m debugpy --listen 127.0.0.1:5678 --wait-for-client script.py`. The bind address is loopback only; never `0.0.0.0`.
- The `debug` MCP tool, when this session exposes it, attaches with `{action: "attach", port: 5678}` and then `set_breakpoint`, `stack_trace`, `variables`, and `evaluate`. The target's `debugpy` must be installed in the interpreter the program uses.
- Without that tool, say that remote attach needs the `debug` tool or an IDE that speaks DAP. Do not write a second DAP client in a shell script.
- Attach to an existing process by pid only when the operator asked for it. On Linux, check `/proc/sys/kernel/yama/ptrace_scope` first: `1` allows attach only to descendants, so `pid` attach of an unrelated process fails unless the operator changes the scope.

## 6. Pitfalls

- Threads: `pdb` stops only the thread that hit the breakpoint. Other threads keep running and may change the state you are reading. Print from the paused thread only and note the thread name.
- asyncio: a breakpoint inside a coroutine pauses the whole event loop. Inspecting another task needs the loop to be blocked on purpose; do not assume the other tasks are frozen.
- fork: a child made by `os.fork` inherits the breakpoint state but not the terminal. A `pdb` prompt in the child can hang the test. Set `PYTHONBREAKPOINT=0` for child processes.
- `debugpy` in a container: the port is reachable only on the container's loopback unless you publish it, and publishing it exposes the program. Keep it local.

## 7. Find debugger lines before commit

- In tracked files: `git diff -U0 HEAD -- '*.py' | rg -n '^\+.*(\bbreakpoint\(|pdb\.set_trace|debugpy\.)'` (HEAD also covers staged lines).
- Files this session created are not in `git diff`: run `rg -n 'breakpoint\(|pdb\.set_trace|debugpy\.' --type py <file>` on each one.
- Remove the lines this session added. Keep the ones that were in the repo before.

## Checks

- The step 2 command prints the value of `x` on stdout, and exit code 0.
- Record the breakpoint line, the expression, and the printed value in the report. A value read from a debugger is an observation; state the commit or input it came from.
