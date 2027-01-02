"""Commands from a phone call to a Claude Code session: the owner's words, consent, sending, outcome.

request() checks a command and asks for consent; the body goes into a private folder, never into an argument
list. decided() acts on the consent decision: on yes it starts the sender (send.py), which runs outside the
call; on any other answer it writes the reason as the command's outcome. collect() returns the sentences for
outcomes on disk that were not said yet, so an outcome that came after the call is said in the next one.
told() records a sentence as said and, for a final outcome, removes the command's folder.

Everything that must survive a restart is a file in one folder per command: body.txt, meta.json (session,
name, digest of session and text, time of sending), status.json (state, the sender's pid while it runs, and
for a question still open its owner: the pid of the call's process and the start of that process), prompt.txt,
result.json (written by the session) and said.txt (the sentence last said). A finished command leaves one
small file, sent-<digest>.json, with the time it was sent: that is the shortcut for the duplicate window.
The only things kept in memory are the one open question and the processes of the senders this process started; a refusal stays a folder until its
sentence is told or the next question removes it.

The rules are in code: one command waits for consent at a time; a question open in another call belongs to
that call and is not ended while that call's process lives; the same command to the same session is not sent
again within DUPLICATE_WINDOW_S; a session that cannot take a command gets nothing, and the
reason is the refusal code given to request(); a command longer than COMMAND_MAX characters
is refused, never cut; a result is spoken clipped to RESULT_MAX characters, at the end of a sentence. Sentences
come from the language pack.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import uuid
from pathlib import Path
from typing import Callable, NamedTuple

import lang
import send
from consent import Consent, ConsentBusy, Decision

DUPLICATE_WINDOW_S = 600.0
COMMAND_MAX = 400  # a longer command is refused, never cut: the owner must hear all of it before consent
RESULT_MAX = 300
RESULT_WAIT_S = 7 * 24 * 3600.0  # a result not written within a week will not come: its folder goes then
POLL_EVERY_S = 1.0  # the caller of collect() looks at the outcomes this often
PS_TIMEOUT_S = 2.0
_STATE_KEYS = {
    "bez_wyniku": "send_result_empty",
    "blokada": "send_blocked",
    "utracono": "send_lost",
    "nie_wyslano": "send_not_sent",
    "rozlaczono": "send_hangup",
}
# The refusal codes of State.refusal(), send.check() and the read-aloud check of agent.prepare_command, each with the
# sentence that says why nothing is sent.
_REFUSAL_KEYS = {
    "unread": "state_unreadable",
    "unknown": "state_unreadable",
    "not_listed": "send_refused_not_listed",
    "busy": "send_busy",
    "waiting": "send_blocked",
    "not_background": "send_refused_not_background",
    "hooks_not_enabled": "send_refused_hooks_not_enabled",
    "session_id_invalid": "send_refused_check_failed",
    "session_not_found": "send_refused_not_listed",
    "session_not_background": "send_refused_not_background",
    "session_busy": "send_busy",
    "waiting_for_input": "send_blocked",
    "session_not_running": "send_refused_not_running",
    "background_idle": "send_refused_background_idle",
    "root_not_allowed": "send_refused_root_not_allowed",
    "host_read_failed": "send_refused_check_failed",
    "check_failed": "send_refused_check_failed",
    "spoken_changed": "send_refused_spoken",
}
_WAITING_STATES = ("blokada", "bez_wyniku", "utracono")  # a result may still come: the folder stays for RESULT_WAIT_S
_SENT_PREFIX = "sent-"
_PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
_STILL_ACTIVE = 259


class Start(NamedTuple):
    asked: bool  # True: text is the question and consent waits for the answer; False: text refuses the command
    text: str


class Decided(NamedTuple):
    text: str | None  # the sentence said now; None when nothing is said
    sent: bool  # True when the sender started, so the command is on its way; False otherwise


class _Open(NamedTuple):
    folder: str  # folder name, which is also the consent action
    name: str


def clip_result(text: str, rest: str) -> str:
    """The result in at most RESULT_MAX characters, cut at the end of a sentence (else at a word) and followed by `rest`."""
    if len(text) <= RESULT_MAX:
        return text
    part = text[: RESULT_MAX - len(rest) - 1]
    ends = list(re.finditer(r"[.!?](?=\s)", part))
    if ends:
        part = part[: ends[-1].end()]
    elif " " in part:
        part = part[: part.rfind(" ")]
    return f"{part.rstrip()} {rest}"


def _read_json(path: Path) -> dict | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _read_said(folder: Path) -> str | None:
    try:
        return (folder / send.SAID_FILE).read_text(encoding="utf-8")
    except OSError:
        return None


def _write_meta(folder: Path, meta: dict) -> None:
    send.write_private(folder / send.META_FILE, json.dumps(meta, ensure_ascii=False))


def _pid_of(status: dict) -> int | None:
    pid = status.get("pid")
    return pid if isinstance(pid, int) and not isinstance(pid, bool) and pid > 0 else None


def _digest(address: str, text: str) -> str:
    return hashlib.sha256(f"{address}\n{text}".encode("utf-8")).hexdigest()


def _spoken_text(text: str) -> str:
    """The command as the owner hears it: whole, and ended by a full stop unless it already ends a sentence."""
    spoken = text.strip()
    return spoken if spoken.endswith((".", "!", "?")) else f"{spoken}."


def _is_number(value: object) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _within_window(sent_at: object, now: float) -> bool:
    return isinstance(sent_at, (int, float)) and not isinstance(sent_at, bool) and now - sent_at < DUPLICATE_WINDOW_S


def pid_alive(pid: int) -> bool:
    """Whether a process with this pid runs. Windows has no signal 0: os.kill would end the process."""
    if sys.platform == "win32":
        return _pid_alive_windows(pid)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _pid_alive_windows(pid: int) -> bool:
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel32.OpenProcess(_PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not handle:
        return False
    try:
        code = wintypes.DWORD()
        if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
            return False
        return code.value == _STILL_ACTIVE
    finally:
        kernel32.CloseHandle(handle)


def process_start(pid: int) -> str | None:
    """An identity of one process start: the same for as long as that process lives. None when it cannot be read.

    A pid that another process has taken has another start, so it does not keep a question open.
    """
    if sys.platform == "win32":
        return _process_start_windows(pid)
    # The same text in every locale and zone, so one start always reads the same.
    env = {**os.environ, "LC_ALL": "C", "TZ": "UTC"}
    try:
        done = subprocess.run(
            ["ps", "-o", "lstart=", "-p", str(pid)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=env,
            timeout=PS_TIMEOUT_S,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    start = done.stdout.decode("ascii", errors="replace").strip()
    return start if done.returncode == 0 and start else None


def _process_start_windows(pid: int) -> str | None:
    import ctypes
    from ctypes import wintypes

    class _FileTime(ctypes.Structure):
        _fields_ = [("low", wintypes.DWORD), ("high", wintypes.DWORD)]

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.GetProcessTimes.argtypes = [wintypes.HANDLE] + [ctypes.POINTER(_FileTime)] * 4
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel32.OpenProcess(_PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not handle:
        return None
    try:
        created, exited, kernel, user = _FileTime(), _FileTime(), _FileTime(), _FileTime()
        times = [ctypes.byref(created), ctypes.byref(exited), ctypes.byref(kernel), ctypes.byref(user)]
        if not kernel32.GetProcessTimes(handle, *times):
            return None
        return str((created.high << 32) | created.low)
    finally:
        kernel32.CloseHandle(handle)


def _owner() -> dict:
    """The process of the call that asks: it owns the question while the question is open."""
    pid = os.getpid()
    return {"pid": pid, "start": process_start(pid)}


def _owner_alive(owner: object) -> bool:
    """Whether the owner's process still runs. A pid taken by another process since then is not the owner."""
    if not isinstance(owner, dict):
        return False
    pid = owner.get("pid")
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0 or not pid_alive(pid):
        return False
    recorded = owner.get("start")
    current = process_start(pid)
    return recorded is None or current is None or recorded == current


def _other_live_owner(owner: object) -> bool:
    """Whether a question is open in another call, in a process that still runs."""
    return isinstance(owner, dict) and owner.get("pid") != os.getpid() and _owner_alive(owner)


class Commands:
    """Commands of one phone process. `root` holds one folder per command that is not finished, and a shortcut per sent one."""

    def __init__(
        self,
        language: str,
        root: Path,
        consent: Consent,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._lang = lang.load(language)
        self._root = root
        self._consent = consent
        self._clock = clock
        self._open: _Open | None = None
        self._procs: dict[str, subprocess.Popen[bytes]] = {}

    def request(self, address: str, name: str, text: str, refusal: str | None) -> Start:
        """Checks a command and asks for consent. `refusal` is the code of the check that refuses the session, or None.

        The code comes from State.refusal(), send.check() or the read-aloud check of prepare_command. Returns the
        question to read (asked), or the sentence that refuses the command.
        """
        if not address or address.startswith("-"):
            raise ValueError("bad session address")
        if not text.strip():
            raise ValueError("empty command")
        if len(text.strip()) > COMMAND_MAX:
            return Start(False, self._lang.text("send_too_long"))
        if refusal is not None:
            return Start(False, self._lang.text(_REFUSAL_KEYS.get(refusal, "send_refused_check_failed"), name=name))
        if self._open is not None:
            return Start(False, self._lang.text("send_consent_busy", name=self._open.name))
        # The body is the command as the owner said it; the question reads it as speech (see speech()).
        command = _spoken_text(text)
        digest = _digest(address, command)
        spoken = _spoken_text(self.speech(text))
        if self._sent_recently(digest):
            return Start(False, self._lang.text("send_duplicate", name=name))
        folder_name = f"command-{uuid.uuid4().hex}"
        folder = self._root / folder_name
        self._root.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(self._root, 0o700)
        folder.mkdir(mode=0o700)
        send.write_private(folder / send.BODY_FILE, command)
        _write_meta(folder, {"session": address, "name": name, "digest": digest})
        send.write_private(folder / send.STATUS_FILE, json.dumps({"state": "czeka", "owner": _owner()}))
        try:
            question = self._consent.ask(
                folder_name, "message", self._lang.text("command_description", name=name, text=spoken)
            )
        except ConsentBusy:
            shutil.rmtree(folder, ignore_errors=True)
            return Start(False, self._lang.text("send_consent_busy", name=name))
        self._open = _Open(folder_name, name)
        # The owner has moved on to this question: no refusal on disk is said after a yes to it.
        self._drop_refusals()
        return Start(True, question)

    def decided(self, decision: Decision) -> Decided:
        """Acts on the consent decision. The text is None when the decision is not for a command or nothing is said.

        A yes starts the sender, and `sent` tells whether it did; the session's outcome comes later through collect().
        Any other answer is written to the folder as the command's outcome, which collect() says to the owner.
        """
        if self._open is None or self._open.folder != decision.action:
            return Decided(None, False)
        opened = self._open
        self._open = None
        folder = self._root / opened.folder
        if not decision.allowed:
            if decision.reason == "hangup":
                outcome = {"state": "rozlaczono"}
            else:
                outcome = {"state": "odmowa", "reason": decision.reason}
            send.write_private(folder / send.STATUS_FILE, json.dumps(outcome))
            return Decided(None, False)
        meta = _read_json(folder / send.META_FILE) or {}
        meta["sent_at"] = self._clock()
        _write_meta(folder, meta)
        send.write_private(folder / send.STATUS_FILE, json.dumps({"state": "wyslane"}))
        try:
            self._procs[opened.folder] = send.start(folder)
        except OSError:
            shutil.rmtree(folder, ignore_errors=True)
            return Decided(self._lang.text("send_not_sent", name=opened.name), False)
        return Decided(self._lang.text("send_started", name=opened.name), True)

    def speech(self, text: str) -> str:
        """The command as the question reads it aloud: each underscore is read as the pack's word for it and each grave
        accent is left out. Nothing else changes, so no word is lost."""
        if "_" in text:
            word = self._lang.text("underscore")
            text = text.replace("_", f" {word} ")
        return text.replace("`", "")

    def current(self, folder: str, sentence: str) -> bool:
        """Whether the folder still holds this sentence as its outcome. A folder removed or changed since collect() is
        not said. It writes nothing."""
        path = self._root / folder
        meta = _read_json(path / send.META_FILE)
        status = _read_json(path / send.STATUS_FILE)
        name = meta.get("name") if meta else None
        if status is None or not isinstance(name, str):
            return False
        outcome = self._outcome(path, status)
        return outcome is not None and self._sentence(outcome[0], name, outcome[1]) == sentence

    def collect(self) -> list[tuple[str, str]]:
        """Sentences for outcomes not said yet, as (command folder, sentence) pairs. Call told() after each one."""
        pairs: list[tuple[str, str]] = []
        if not self._root.is_dir():
            return pairs
        for folder in sorted(self._root.iterdir()):
            if not folder.is_dir() or (self._open is not None and folder.name == self._open.folder):
                continue
            meta = _read_json(folder / send.META_FILE)
            status = _read_json(folder / send.STATUS_FILE)
            name = meta.get("name") if meta else None
            if status is None or not isinstance(name, str):
                continue
            outcome = self._outcome(folder, status)
            if outcome is None:
                continue
            self._write_hang_up(folder, status, outcome)
            if outcome[0] in _WAITING_STATES and self._waited_too_long(meta):
                self._procs.pop(folder.name, None)
                shutil.rmtree(folder, ignore_errors=True)
                continue
            sentence = self._sentence(outcome[0], name, outcome[1])
            if _read_said(folder) == sentence:
                # Said before, but its folder was not removed then: only the removal is left.
                if outcome[0] not in _WAITING_STATES:
                    self.told(folder.name, sentence)
                continue
            pairs.append((folder.name, sentence))
        return pairs

    def told(self, folder: str, sentence: str) -> None:
        """Records that the sentence was said, so the next collect() does not repeat it.

        A final outcome then goes with its folder: only a shortcut for the duplicate window stays. A command whose
        session was blocked, gave no result or lost the command keeps its folder for RESULT_WAIT_S, because its result
        can still come.
        The folder also stays when its outcome changed while the sentence was spoken, and a folder that is already gone
        is left alone.
        """
        path = self._root / folder
        if not path.is_dir():
            return
        send.write_private(path / send.SAID_FILE, sentence)
        status = _read_json(path / send.STATUS_FILE) or {}
        outcome = self._outcome(path, status)
        if outcome is None:
            return
        self._write_hang_up(path, status, outcome)
        if outcome[0] in _WAITING_STATES:
            return
        meta = _read_json(path / send.META_FILE) or {}
        name = meta.get("name")
        if not isinstance(name, str) or self._sentence(outcome[0], name, outcome[1]) != sentence:
            # A new outcome came while the sentence was spoken: collect() says it next.
            return
        digest = meta.get("digest")
        if outcome[0] != "nie_wyslano" and isinstance(digest, str) and _is_number(meta.get("sent_at")):
            self._remember(digest, float(meta["sent_at"]))
        self._procs.pop(folder, None)
        shutil.rmtree(path, ignore_errors=True)

    def _drop_refusals(self) -> None:
        """Removes the folders of refused commands, from this call or an earlier one."""
        for path in self._root.iterdir():
            if path.is_dir() and (_read_json(path / send.STATUS_FILE) or {}).get("state") == "odmowa":
                shutil.rmtree(path, ignore_errors=True)

    def _waited_too_long(self, meta: dict) -> bool:
        """Whether a command sent RESULT_WAIT_S or more ago is still waiting for a result that will not come."""
        sent_at = meta.get("sent_at")
        return _is_number(sent_at) and self._clock() - float(sent_at) >= RESULT_WAIT_S

    def _write_hang_up(self, folder: Path, status: dict, outcome: tuple[str, str | None]) -> None:
        """Writes the hang-up of a question whose call is gone, so it stays the outcome after the call ends."""
        if outcome == ("rozlaczono", None) and status.get("state") == "czeka":
            send.write_private(folder / send.STATUS_FILE, json.dumps({"state": "rozlaczono"}))

    def _outcome(self, folder: Path, status: dict) -> tuple[str, str | None] | None:
        """The state of one command as (state, detail), or None while the sender still runs or another call is asking.

        The detail is the result for "wynik" and the reason for "odmowa"; it is None for the other states.
        Reads only: it writes nothing. A question whose call is gone reads as "rozlaczono"; the caller writes that.
        """
        result = send.read_result(folder / send.RESULT_FILE)
        if result is not None:
            return "wynik", result
        state = status.get("state")
        if state == "czeka":
            if _other_live_owner(status.get("owner")):
                return None
            # The asking call is gone, or it is this process and its question is no longer open: the call ended.
            return "rozlaczono", None
        if state == "odmowa":
            return "odmowa", status.get("reason")
        if state == "wyslane":
            if self._alive(folder.name, status):
                return None
            # The sender may have written its last state just before it ended.
            status = _read_json(folder / send.STATUS_FILE) or status
            state = status.get("state")
            if state == "wyslane":
                return ("utracono", None) if _pid_of(status) is not None else ("nie_wyslano", None)
        if state in _STATE_KEYS:
            return state, None
        return None

    def _alive(self, key: str, status: dict) -> bool:
        proc = self._procs.get(key)
        if proc is not None:
            if proc.poll() is None:
                return True
            del self._procs[key]
            return False
        pid = _pid_of(status)
        return pid is not None and pid_alive(pid)

    def _sent_path(self, digest: str) -> Path:
        return self._root / f"{_SENT_PREFIX}{digest}.json"

    def _remember(self, digest: str, sent_at: float) -> None:
        """Keeps the time a finished command was sent, for the duplicate window, and drops the shortcuts that expired."""
        now = self._clock()
        for path in self._root.glob(f"{_SENT_PREFIX}*.json"):
            shortcut = _read_json(path)
            if shortcut is None or not _within_window(shortcut.get("sent_at"), now):
                path.unlink(missing_ok=True)
        if _within_window(sent_at, now):
            send.write_private(self._sent_path(digest), json.dumps({"sent_at": sent_at}))

    def _sent_recently(self, digest: str) -> bool:
        if not self._root.is_dir():
            return False
        now = self._clock()
        for folder in self._root.iterdir():
            if not folder.is_dir():
                continue
            meta = _read_json(folder / send.META_FILE)
            status = _read_json(folder / send.STATUS_FILE)
            if meta is None or status is None or meta.get("digest") != digest:
                continue
            if status.get("state") != "nie_wyslano" and _within_window(meta.get("sent_at"), now):
                return True
        shortcut = _read_json(self._sent_path(digest))
        return shortcut is not None and _within_window(shortcut.get("sent_at"), now)

    def _sentence(self, state: str, name: str, detail: str | None) -> str:
        if state == "wynik":
            rest = self._lang.text("send_result_rest")
            return self._lang.text("send_result", name=name, result=clip_result(detail or "", rest))
        if state == "odmowa":
            if detail == "refused":
                return self._lang.text("send_refused")
            return self._lang.text(f"consent_reason_{detail}")
        return self._lang.text(_STATE_KEYS[state], name=name)
