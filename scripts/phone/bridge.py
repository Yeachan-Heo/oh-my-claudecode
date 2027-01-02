#!/usr/bin/env python3
"""Bridge between a phone call and the session that answers it (model `agent`).

Both sides share the directory named by OMC_PHONE_BRIDGE_DIR:

- Phone side: `bridge.py` without a command. The model process of the voice process runs it (models.ClaudeP):
  one JSON line on stdin is one owner turn; stdout carries stream-json events with the words to say.
- Session side: `bridge.py wait [after]`, `say <turn>`, `answer <turn>`, `later`, run from Bash or MCP.
  Each returns the text the session reads; only main() prints it.

A turn is the file `turn-<n>`. The session takes it once (`taken-<n>`) and its text is emptied, so no later
`wait` repeats it. Nothing stays on disk after the call: _clean() removes what the call left behind.

A permission question (`permission-question`, written by the supervisor) closes the turn it meets: the phone side
says nothing more of that turn, and the session's answer to it goes out as a later text, once the question is answered
(`permission-answer`, written by write_permission_answer).

Only the standard library and the phone's own lang and config modules are imported, so a session command starts fast.
"""

from __future__ import annotations

import json
import os
import queue
import secrets
import sys
import threading
import time
from pathlib import Path

import lang
from config import RUNTIME_ENV

BRIDGE_DIR_ENV = "OMC_PHONE_BRIDGE_DIR"
LANGUAGE_ENV = "OMC_PHONE_LANGUAGE"

STEP_S = 0.05
# One `wait` of the session. It fits the session's command timeout, which the session settings raise above it.
WAIT_S = 240
# After this much silence the phone says a short note, then again every ANNOUNCE_EVERY_S.
ANNOUNCE_AFTER_S = 6.0
ANNOUNCE_EVERY_S = 30.0
# The session has not taken the turn in this time: most likely it is not running.
NO_PICKUP_S = 60.0
# A turn longer than this closes itself; the answer then comes through `later`.
TURN_END_S = 200.0

# Texts the session or the model reads. The sentences spoken to the owner are in the language pack.
TURN_DATA_MARKER = "Turn data:\n"
END_OF_DATA = "END OF DATA. You answer this:"
NEW_CALL = (
    "NEW CALL. Call instruction:\n{instruction}\n\n"
    "The phone says the greeting. You do not answer this turn: run `wait {first}` right away."
)
UNHEARD_SENTENCE = "He did not hear this sentence of yours: {text}"
CALL_ENDED = "CALL ENDED."
CALL_ENDED_UNHEARD = " If he was still waiting for an answer, he did not hear it."
SILENCE = "SILENCE: nothing new, run `wait {after}` again"
NOT_DONE_HANGUP = "Not done: you can hang up only in the answer to the last turn."
CALL_OVER = "Not said: the call has ended. Say it in the next one."
SPOKE_AGAIN = "Not said, because he spoke again."

# A permission question the supervisor writes for the voice process, and the answer write_permission_answer() gives.
# An open question closes the turn it meets (_speak_turn); the question's answer is then said as a later text.
PERMISSION_QUESTION = "permission-question"
PERMISSION_ANSWER = "permission-answer"
# A call from the owner's number that has its PIN right, while it runs (written by the voice process, see mark_incoming_call).
INCOMING_CALL = "incoming-call"
# The claim of a call with a direct model, from its answer (or its dialing) until it ends: another call is refused
# while it is held. The file holds the pid of the process that took it, and nothing else: src/phone/process.ts reads it
# whole.
INCOMING_CLAIM = "incoming-claim"
# The tokens of the claims this process took and has not given back: only the call that took a claim gives it back.
_claims: set[str] = set()

# Files a call leaves behind; they are removed when a call starts and when it ends.
_REMOVED_AT_CLEAN = ("later-", "blocked", "agent-waiting", "permission-")


def _dir() -> Path:
    value = os.environ.get(BRIDGE_DIR_ENV, "").strip()
    if not value:
        raise SystemExit(f"missing environment setting {BRIDGE_DIR_ENV}")
    return Path(value)


def _ensure_dir() -> Path:
    directory = _dir()
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    return directory


def _write(name: str, text: str) -> None:
    """Writes a file in one step, readable by its owner only."""
    directory = _ensure_dir()
    working = directory / f".{name}.{os.getpid()}"
    descriptor = os.open(working, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
        handle.write(text)
    working.replace(directory / name)


def _numbers(kind: str) -> list[int]:
    """Numbers of the files `<kind>-<n>`, oldest first."""
    names = (path.name.split("-") for path in _dir().glob(f"{kind}-*"))
    return sorted(int(parts[1]) for parts in names if len(parts) == 2 and parts[1].isdigit())


def _last_turn() -> int:
    return max(_numbers("turn"), default=0)


def _number_of(name: str) -> int | None:
    """The turn number in a name like `turn-4` or `part-4-1`; None for other names."""
    parts = name.lstrip(".").split("-")
    if len(parts) < 2:
        return None
    digits = parts[1].split(".")[0]
    return int(digits) if digits.isdigit() else None


def _clean(before: int) -> None:
    """Removes what the call left behind: later texts, the block mark, and turns and parts before `before`."""
    for path in _dir().iterdir():
        name = path.name.lstrip(".")
        number = _number_of(name)
        if name.startswith(_REMOVED_AT_CLEAN) or (number is not None and number < before):
            path.unlink(missing_ok=True)


def _pid_in(path: Path) -> int | None:
    """The pid a bridge file holds; None when the file is missing or holds no number."""
    try:
        return int(path.read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return None


def _pid_alive(pid: int) -> bool:
    """The process exists. Not os.kill(pid, 0) on Windows: there it ends the process."""
    if sys.platform == "win32":
        return _windows_pid_alive(pid)
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    return True


def _windows_pid_alive(pid: int) -> bool:
    """Asks the process handle whether the process still runs."""
    import ctypes
    from ctypes import wintypes

    still_active = 259
    process_query_limited_information = 0x1000
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel32.OpenProcess(process_query_limited_information, False, pid)
    if not handle:
        return False
    try:
        code = wintypes.DWORD()
        return bool(kernel32.GetExitCodeProcess(handle, ctypes.byref(code))) and code.value == still_active
    finally:
        kernel32.CloseHandle(handle)


def _call_active() -> bool:
    """The call's voice process is alive. A missing or unreadable `call` file is no call."""
    pid = _pid_in(_dir() / "call")
    return pid is not None and _pid_alive(pid)


def _claim_taken(path: Path) -> bool:
    """A claim file names a process that is still alive."""
    pid = _pid_in(path)
    return pid is not None and _pid_alive(pid)


def _create_exclusive_in_place(path: Path, text: str) -> bool:
    """Creates a file with `text` with O_EXCL, only when no file is there. False when one is.

    The file can be seen empty for a moment: this is the fallback for a file system without hard links.
    """
    try:
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        return False
    with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
        handle.write(text)
    return True


def _create_exclusive(path: Path, text: str, token: str) -> bool:
    """Creates a file with `text`, only when no file is there. False when one is.

    The text goes to a working file named by `token` first, which is hard-linked to `path`: `path` holds all of the text
    or nothing. Only an error other than FileExistsError from the link falls back to _create_exclusive_in_place.
    The working file is removed in every case.
    """
    working = path.with_name(f".{path.name}.{token}")
    descriptor = os.open(working, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(text)
        try:
            os.link(working, path)
        except FileExistsError:
            return False
        except OSError:
            return _create_exclusive_in_place(path, text)
        return True
    finally:
        working.unlink(missing_ok=True)


def _take_stale_claim(path: Path) -> bool:
    """Removes a claim whose process is gone. True when the claim is gone.

    The claim is moved aside first, so a live claim that another call takes meanwhile is put back, never removed.
    """
    parked = path.with_name(f"{path.name}-{os.getpid()}-{time.time_ns()}")
    try:
        os.rename(path, parked)
    except FileNotFoundError:
        return True
    except OSError:
        return False
    if _claim_taken(parked):
        # Put back, unless another claim has taken the place meanwhile.
        _create_exclusive(path, parked.read_text(encoding="utf-8"), secrets.token_hex(8))
        parked.unlink(missing_ok=True)
        return False
    parked.unlink(missing_ok=True)
    return True


def claim_incoming() -> str | None:
    """Takes the claim of a call with a direct model for this process. Returns the token that gives it back. None, and
    nothing written, while a call runs (a model `agent` call has a `call` file) or another live claim exists.

    The claim file appears whole, and holds the pid of this process.
    """
    if _call_active() or _claim_taken(_dir() / INCOMING_CLAIM):
        return None
    path = _ensure_dir() / INCOMING_CLAIM
    token = secrets.token_hex(8)
    for _ in range(2):  # the second try follows the removal of a stale claim
        if _create_exclusive(path, str(os.getpid()), token):
            _claims.add(token)
            return token
        if _claim_taken(path) or not _take_stale_claim(path):
            return None
    return None


def _remove_if_ours(path: Path) -> None:
    """Removes a file this process wrote. A file that names another pid stays, and a missing file is no error."""
    if _pid_in(path) == os.getpid():
        path.unlink(missing_ok=True)


def release_incoming_claim(token: str) -> None:
    """Gives back the claim that `token` names. Only the call that took it gives it back, once: a token that is not held
    here, or one given back already, changes nothing."""
    if token not in _claims:
        return
    _claims.discard(token)
    _remove_if_ours(_dir() / INCOMING_CLAIM)


def mark_incoming_call() -> None:
    """Marks a call from the owner's number that has its PIN right: the voice process's pid, in the format of `call`."""
    _write(INCOMING_CALL, str(os.getpid()))


def unmark_incoming_call() -> None:
    """Removes the mark of an incoming call, only when this process wrote it: another call's mark stays.
    A missing mark is no error."""
    _remove_if_ours(_dir() / INCOMING_CALL)


def _session_working(first: int) -> bool:
    """The session took an earlier turn of this call and has not given its answer: it is busy, not gone."""
    taken = [n for n in _numbers("taken") if n > first]
    return bool(taken) and not (_dir() / f"given-{taken[-1]}").exists()


def permission_question() -> dict | None:
    """The open permission question as the supervisor wrote it: {"id", "kind", "description"}. None when none is open."""
    try:
        return json.loads((_dir() / PERMISSION_QUESTION).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None


def permission_waiting() -> bool:
    """A question is open and has no answer yet. The phone side stays silent until then."""
    directory = _dir()
    return (directory / PERMISSION_QUESTION).exists() and not (directory / PERMISSION_ANSWER).exists()


def write_permission_answer(request_id: str, allowed: bool, reason: str) -> bool:
    """Gives the decision for the open question `request_id`, in one step. False, and nothing written, when that question is not open or already answered."""
    question = permission_question()
    if question is None or question.get("id") != request_id or (_dir() / PERMISSION_ANSWER).exists():
        return False
    _write(PERMISSION_ANSWER, json.dumps({"id": request_id, "allowed": bool(allowed), "reason": reason}))
    return True


def _language() -> lang.Language:
    """The pack for the call's language: OMC_PHONE_LANGUAGE, else the `language` of the runtime file."""
    tag = os.environ.get(LANGUAGE_ENV, "").strip()
    if not tag:
        tag = _runtime_language()
    return lang.load(tag)


def _runtime_language() -> str:
    path = os.environ.get(RUNTIME_ENV, "").strip()
    if not path:
        raise SystemExit(f"missing environment setting {LANGUAGE_ENV} or {RUNTIME_ENV}")
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        # Raised without the cause: the path and the file's text stay out of the message.
        raise SystemExit(f"unreadable file named by {RUNTIME_ENV}") from None
    language = data.get("language") if isinstance(data, dict) else None
    if not isinstance(language, str) or not language.strip():
        raise SystemExit("missing setting language in the runtime file")
    return language


def pending_later() -> list[Path]:
    """Session words said outside a turn and not spoken yet, oldest first. The voice process speaks and removes them."""
    return sorted(_dir().glob("later-*"), key=lambda path: int(path.name.split("-")[1]))


def _print_event(event: dict) -> None:
    print(json.dumps(event, ensure_ascii=False), flush=True)


def _say_out(text: str) -> None:
    _print_event({"type": "stream_event", "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": text}}})


def _owner_last(content: str) -> str:
    """Data first, the owner's words last: the session's shell may cut a long tool output from its start."""
    owner, marker, data = content.partition(TURN_DATA_MARKER)
    if not marker:
        return content
    return f"{marker}{data}\n\n{END_OF_DATA}\n{owner.strip()}"


def _unheard(before: int) -> str:
    """What the session did not take before the call ended, and the session's words that were never spoken."""
    directory = _dir()
    texts = [
        (directory / f"turn-{n}").read_text(encoding="utf-8")
        for n in _numbers("turn")
        if n < before and not (directory / f"taken-{n}").exists()
    ]
    texts += [
        UNHEARD_SENTENCE.format(text=path.read_text(encoding="utf-8").strip()) for path in pending_later()
    ]
    return "".join(f"{text.strip()}\n\n" for text in texts)


def _close_for_question(number: int, spoken: int) -> None:
    """Closes turn `number` for a permission question. Its sentences not said yet and its answer go out as later texts,
    except a `@@` tool call.

    The voice process cuts off the model's reply when it asks the question, so the turn must end here: a reply that
    waits for the question would never finish. The session's later `answer` sees the closed turn and writes a later text.
    """
    directory = _dir()
    # Closed first: an `answer` that comes now is a later text too, not a file nothing reads.
    _write(f"closed-{number}", "")
    unsaid: list[Path] = []
    index = spoken + 1
    while (directory / f"part-{number}-{index}").exists():
        unsaid.append(directory / f"part-{number}-{index}")
        index += 1
    if (directory / f"answer-{number}").exists():
        unsaid.append(directory / f"answer-{number}")
    for path in unsaid:
        text = path.read_text(encoding="utf-8").strip()
        path.unlink(missing_ok=True)
        # A text starting with `@@` is a tool call (the hang-up), not words to say: _aside leaves it out the same way.
        if text and not text.startswith("@@"):
            _write(f"later-{time.time_ns()}", text)


def _speak_turn(number: int, first: int, lines: queue.Queue[str | None], texts: lang.Language) -> bool:
    """Says what the session gives for turn `number`.

    Returns False when a newer owner line or the end of the call cut the turn short. Returns True when the turn ended:
    an answer, a blocked session, a permission question (the turn is closed for it) or a long task.
    """
    directory = _dir()
    start = last_speech = time.monotonic()
    spoken = 0
    announced = False
    while True:
        if permission_waiting():
            _close_for_question(number, spoken)
            return True
        now = time.monotonic()
        part = directory / f"part-{number}-{spoken + 1}"
        answer = directory / f"answer-{number}"
        sentence = ""
        if part.exists():
            spoken += 1
            sentence = part.read_text(encoding="utf-8").strip()
        elif answer.exists():
            _say_out(answer.read_text(encoding="utf-8").strip())
            return True
        elif (directory / "blocked").exists():
            reason = (directory / "blocked").read_text(encoding="utf-8").strip()
            _say_out(texts.text(f"not_ready_{reason}"))
            _write(f"closed-{number}", "")
            return True
        elif not lines.empty():
            return False
        elif (
            now - start > NO_PICKUP_S
            and not (directory / f"taken-{number}").exists()
            and not _session_working(first)
        ):
            _say_out(texts.text("bridge_no_session"))
            _write(f"closed-{number}", "")
            return True
        elif now - start > TURN_END_S:
            _write(f"closed-{number}", "")
            if answer.exists():
                continue
            _say_out(texts.text("bridge_long_task"))
            return True
        elif now - last_speech > (ANNOUNCE_EVERY_S if announced else ANNOUNCE_AFTER_S):
            sentence = texts.text("bridge_still_checking" if announced else "bridge_announce")
        if sentence:
            # The newline makes the voice process speak the sentence at once, without waiting for more text.
            _say_out(sentence + "\n")
            announced, last_speech = True, now
        time.sleep(STEP_S)


def phone_side() -> None:
    """Phone side: the model process. One stdin line is one owner turn; stdout is stream-json."""
    texts = _language()
    arguments = sys.argv[1:]
    instruction = arguments[arguments.index("--system-prompt") + 1] if "--system-prompt" in arguments else ""
    first = _last_turn() + 1
    _write("call", str(os.getpid()))
    _write(f"turn-{first}", NEW_CALL.format(instruction=instruction, first=first))
    _clean(first)

    lines: queue.Queue[str | None] = queue.Queue()

    def read_stdin() -> None:
        for line in sys.stdin:
            lines.put(line)
        lines.put(None)

    threading.Thread(target=read_stdin, daemon=True).start()
    heard = True
    while (line := lines.get()) is not None:
        number = _last_turn() + 1
        _write(f"turn-{number}", _owner_last(json.loads(line)["message"]["content"]))
        heard = _speak_turn(number, first, lines, texts)
        _print_event({"type": "result", "is_error": False})
    number = _last_turn() + 1
    (_dir() / "call").unlink(missing_ok=True)
    ending = CALL_ENDED + ("" if heard else CALL_ENDED_UNHEARD)
    _write(f"turn-{number}", _unheard(number) + ending)
    _clean(number)


def _take(numbers: list[int]) -> str:
    """Hands turns to the session. Each is taken once: its text is emptied, so no later `wait` repeats it."""
    directory = _dir()
    out: list[str] = []
    for number in numbers:
        try:
            text = (directory / f"turn-{number}").read_text(encoding="utf-8")
        except FileNotFoundError:
            continue  # The call ended meanwhile; its last turn carries these words.
        _write(f"taken-{number}", "")
        _write(f"turn-{number}", "")
        if text:
            out.append(f"TURN {number}\n{text}\n\n")
    return "".join(out)


def _turn_to_wait_after() -> int:
    """A session that just started takes the last turn nobody has answered, not only the next one."""
    directory = _dir()
    last = _last_turn()
    if last and not (directory / f"answer-{last}").exists() and not (directory / f"taken-{last}").exists():
        return last - 1
    return last


def wait(after: int | None = None) -> str:
    """Waits for turns newer than `after` and returns them, oldest first. The last one is the turn to answer."""
    if after is None:
        after = _turn_to_wait_after()
    deadline = time.monotonic() + WAIT_S
    while time.monotonic() < deadline:
        (_ensure_dir() / "agent-waiting").touch()
        newer = [n for n in _numbers("turn") if n > after]
        if newer:
            return _take(newer)
        time.sleep(STEP_S)
    return SILENCE.format(after=after)


def _with_note(note: str, rest: str) -> str:
    return f"{note}\n{rest}" if note else rest


def _aside(text: str) -> str:
    """Session words outside a turn. Returns a note when they cannot be said."""
    if text.lstrip().startswith("@@"):
        return NOT_DONE_HANGUP
    if not _call_active():
        return CALL_OVER
    _write(f"later-{time.time_ns()}", text)
    return ""


def say(turn: int, text: str) -> str:
    """Says `text` now, while `turn` goes on (for example: checking something)."""
    if _last_turn() > turn:
        return _with_note(SPOKE_AGAIN, wait(turn))
    if (_dir() / f"closed-{turn}").exists():
        return _aside(text)
    part = len(list(_dir().glob(f"part-{turn}-*"))) + 1
    _write(f"part-{turn}-{part}", text)
    return ""


def answer(turn: int, text: str) -> str:
    """Gives the answer to `turn`. Then waits for the next turn and returns it."""
    _write(f"given-{turn}", "")
    if (_dir() / f"closed-{turn}").exists():
        note = _aside(text)
    elif _last_turn() == turn:
        _write(f"answer-{turn}", text)
        note = ""
    else:
        # A late answer never fits a newer turn: the owner has already said something else.
        note = SPOKE_AGAIN
    return _with_note(note, wait(turn))


def later(text: str) -> str:
    """Says `text` outside a turn; the voice process speaks it at the next silence. Returns a note when it cannot."""
    return _aside(text)


def main() -> None:
    arguments = sys.argv[1:]
    command = arguments[0] if arguments else ""
    if command == "wait":
        output = wait(int(arguments[1]) if len(arguments) > 1 else None)
    elif command == "say":
        output = say(int(arguments[1]), sys.stdin.read())
    elif command == "answer":
        output = answer(int(arguments[1]), sys.stdin.read())
    elif command == "later":
        output = later(sys.stdin.read())
    else:
        phone_side()
        return
    if output:
        print(output)


if __name__ == "__main__":
    main()
