"""Sender of one command to a Claude Code session. It runs in a process group of its own, so it keeps
running after the call that started it ends.

commands.py writes the body into a command folder (0600 files) and then starts this file with
`--dir <folder>`. The body never goes into an argument list: the session reads it from its file.

The sender asks `omc phone prompt` to register the session, send the prompt and wait for the turn. While
the turn runs it waits again, WAIT_MS at a time, until the turn ends, is blocked, or the session has written
its result file. Its own state goes to status.json:
- "wyslane" with its pid while it runs (no pid: it did not start, see commands.py);
- "nie_wyslano": omc gave no turn, so the command did not go out (omc exits 3 when the phone is off, 1 on failure);
- "blokada": the session waits for a decision at the computer;
- "utracono": omc reports the turn as lost;
- "bez_wyniku": the turn ended without a result file.
The states of omc are the ones `omc phone prompt` prints (src/phone/sessions.ts). The result file (result.json) is
written by the session and is the only source of the result. commands.py reads it first, in every state.

Run as a script: python3 send.py --dir <folder>
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any, Callable, NamedTuple

BODY_FILE = "body.txt"
META_FILE = "meta.json"
STATUS_FILE = "status.json"
PROMPT_FILE = "prompt.txt"
RESULT_FILE = "result.json"
SAID_FILE = "said.txt"
WAIT_MS = 900_000  # one wait of `omc phone prompt`
WAIT_GRACE_S = 60.0  # an omc call still running this long after its wait counts as lost
CHECK_LIMIT_S = 120.0  # `omc phone check` reads the host's session list; this is more than it needs
CHECK_FAILED = "check_failed"  # the code when no answer of `omc phone check` says whether the prompt may go
STATES = ("done", "working", "blocked", "lost", "failed")
_UNFINISHED_STATUS = {"blocked": "blokada", "lost": "utracono"}


class Reply(NamedTuple):
    state: str  # done, working, blocked, lost or failed; error when omc gave no usable answer
    turn: str | None


Caller = Callable[[list[str]], Reply]


def write_private(path: Path, text: str) -> None:
    """Writes a file in one step, readable by its owner only. Replaces an older file of the same name."""
    working = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    fd = os.open(working, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(text)
    os.replace(working, path)


def read_result(path: Path) -> str | None:
    """The result the session wrote, or None. A partly written or empty file is not a result."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    value = data.get("result") if isinstance(data, dict) else None
    if not isinstance(value, str) or not value.strip():
        return None
    return value.strip()


def session_prompt(body: str, result: str) -> str:
    """What the session is told. The command stays in its file; the session reads it there."""
    return (
        f"The owner sent this command by phone. Read the file {body} and do what it asks. "
        f'When you finish, write one sentence with the result to {result} as JSON with the key "result".'
    )


def _reply(output: bytes) -> Reply:
    """The last line of omc's output is one JSON object: {"state": ..., "turn": string or null}."""
    lines = output.decode("utf-8", errors="replace").strip().splitlines()
    try:
        data = json.loads(lines[-1]) if lines else None
    except ValueError:
        data = None
    if not isinstance(data, dict) or data.get("state") not in STATES:
        return Reply("error", None)
    turn = data.get("turn")
    return Reply(data["state"], turn if isinstance(turn, str) and turn else None)


def _omc_prompt(args: list[str]) -> Reply:
    """One call of `omc phone prompt` with one wait of WAIT_MS. Any failure to get an answer is an error reply."""
    program = shutil.which("omc")
    if program is None:
        return Reply("error", None)
    try:
        done = subprocess.run(
            [program, "phone", "prompt", *args, "--wait-ms", str(WAIT_MS)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=WAIT_MS / 1000 + WAIT_GRACE_S,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return Reply("error", None)
    # omc exits 0 with a state of its own. 1 is a failure and 3 a refusal (phone off): neither gives an answer.
    if done.returncode != 0:
        return Reply("error", None)
    return _reply(done.stdout)


def _check_reply(output: bytes) -> str | None:
    """The last line of `omc phone check` is {"ok": true, "code": null} or {"ok": false, "code": "..."}.
    None when the prompt may go; else the code of the check that refuses it."""
    lines = output.decode("utf-8", errors="replace").strip().splitlines()
    try:
        data = json.loads(lines[-1]) if lines else None
    except ValueError:
        data = None
    if not isinstance(data, dict) or not isinstance(data.get("ok"), bool):
        return CHECK_FAILED
    if data["ok"]:
        return None
    code = data.get("code")
    return code if isinstance(code, str) and code else CHECK_FAILED


def check(address: str) -> str | None:
    """The coordinator's checks for a prompt to this session, run before the owner is asked for consent.

    Returns the code of the refusal, or None when the prompt may go. `omc phone check` sends nothing. Any failure to get
    an answer is CHECK_FAILED: nothing is asked for a session that cannot be checked.
    """
    if not address or address.startswith("-"):
        return CHECK_FAILED
    program = shutil.which("omc")
    if program is None:
        return CHECK_FAILED
    try:
        done = subprocess.run(
            [program, "phone", "check", "--session", address],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=CHECK_LIMIT_S,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return CHECK_FAILED
    if done.returncode != 0:
        return CHECK_FAILED
    return _check_reply(done.stdout)


def _session(folder: Path) -> str | None:
    try:
        data = json.loads((folder / META_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    session = data.get("session") if isinstance(data, dict) else None
    return session if isinstance(session, str) and session and not session.startswith("-") else None


def _write_status(folder: Path, status: dict[str, Any]) -> None:
    write_private(folder / STATUS_FILE, json.dumps(status, ensure_ascii=False))


def follow(folder: Path, call: Caller = _omc_prompt) -> None:
    """Sends the command in `folder` and follows its turn until the turn ends, is blocked, or has a result."""
    _write_status(folder, {"state": "wyslane", "pid": os.getpid()})
    session = _session(folder)
    if session is None:
        _write_status(folder, {"state": "nie_wyslano"})
        return
    prompt = folder / PROMPT_FILE
    write_private(prompt, session_prompt(str(folder / BODY_FILE), str(folder / RESULT_FILE)))
    reply = call(["--session", session, "--body-file", str(prompt)])
    if reply.turn is None:
        _write_status(folder, {"state": "nie_wyslano"})
        return
    turn = reply.turn
    while reply.state == "working" and read_result(folder / RESULT_FILE) is None:
        reply = call(["--session", session, "--turn", turn])
    if read_result(folder / RESULT_FILE) is None:
        _write_status(folder, {"state": _UNFINISHED_STATUS.get(reply.state, "bez_wyniku")})


def start(folder: Path) -> subprocess.Popen[bytes]:
    """Starts the sender for `folder` in a process group of its own, so it outlives the call that starts it.

    POSIX: a new session, so a closed terminal does not stop it. Windows: a new process group with no console.
    """
    argv = [sys.executable, str(Path(__file__).resolve()), "--dir", str(folder)]
    options: dict[str, Any] = {
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "close_fds": True,
    }
    if sys.platform == "win32":
        options["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS
    else:
        options["start_new_session"] = True
    return subprocess.Popen(argv, **options)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="send.py")
    parser.add_argument("--dir", required=True, type=Path)
    follow(parser.parse_args(argv).dir)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
