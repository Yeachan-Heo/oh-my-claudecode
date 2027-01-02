"""Commands from a phone call to a Claude Code session: the owner's words, consent, sending, outcome.

request() checks a command and asks for consent; the body goes into a private folder, never into an argument
list. decided() acts on the consent decision: on yes it starts the sender (send.py), which runs outside the
call. collect() returns the sentences for outcomes on disk that were not said yet, so an outcome that came
after the call is said in the next one. told() records a sentence as said.

Everything that must survive a restart is a file in one folder per command: body.txt, meta.json (session,
name, digest of session and text, time of sending), status.json (state, and the sender's pid while it runs),
prompt.txt, result.json (written by the session) and said.txt (the sentence last said). The only things kept in
memory are the one open question and the processes of the senders this process started.

The rules are in code: one command waits for consent at a time; the same command to the same session is not
sent again within DUPLICATE_WINDOW_S; a busy session gets nothing; a result is spoken clipped to RESULT_MAX
characters, at the end of a sentence. Sentences come from the language pack.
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
RESULT_MAX = 300
POLL_EVERY_S = 1.0  # the caller of collect() looks at the outcomes this often
_STATE_KEYS = {
    "bez_wyniku": "send_no_result",
    "blokada": "send_blocked",
    "utracono": "send_lost",
    "nie_wyslano": "send_not_sent",
    "rozlaczono": "send_hangup",
}
_PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
_STILL_ACTIVE = 259


class Start(NamedTuple):
    asked: bool  # True: text is the question and consent waits for the answer; False: text refuses the command
    text: str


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


class Commands:
    """Commands of one phone process. `root` holds one folder per command."""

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

    def request(self, address: str, name: str, text: str, working: bool) -> Start:
        """Checks a command and asks for consent. `working` is True while the session is busy.

        Returns the question to read (asked), or the sentence that refuses the command.
        """
        if not address or address.startswith("-"):
            raise ValueError("bad session address")
        if not text.strip():
            raise ValueError("empty command")
        if self._open is not None:
            return Start(False, self._lang.text("send_consent_busy", name=self._open.name))
        if working:
            return Start(False, self._lang.text("send_busy", name=name))
        digest = _digest(address, text)
        if self._sent_recently(digest):
            return Start(False, self._lang.text("send_duplicate", name=name))
        folder_name = f"command-{uuid.uuid4().hex}"
        folder = self._root / folder_name
        self._root.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(self._root, 0o700)
        folder.mkdir(mode=0o700)
        send.write_private(folder / send.BODY_FILE, text)
        _write_meta(folder, {"session": address, "name": name, "digest": digest})
        send.write_private(folder / send.STATUS_FILE, json.dumps({"state": "czeka"}))
        try:
            question = self._consent.ask(
                folder_name, "message", self._lang.text("command_description", name=name, text=text)
            )
        except ConsentBusy:
            shutil.rmtree(folder, ignore_errors=True)
            return Start(False, self._lang.text("send_consent_busy", name=name))
        self._open = _Open(folder_name, name)
        return Start(True, question)

    def decided(self, decision: Decision) -> str | None:
        """Acts on the consent decision. None when the decision is not for a command or nothing is said now."""
        if self._open is None or self._open.folder != decision.action:
            return None
        opened = self._open
        self._open = None
        folder = self._root / opened.folder
        if not decision.allowed:
            # A hang-up keeps the folder: the next collect() says the command was not sent.
            if decision.reason != "hangup":
                shutil.rmtree(folder, ignore_errors=True)
            return None
        meta = _read_json(folder / send.META_FILE) or {}
        meta["sent_at"] = self._clock()
        _write_meta(folder, meta)
        send.write_private(folder / send.STATUS_FILE, json.dumps({"state": "wyslane"}))
        try:
            self._procs[opened.folder] = send.start(folder)
        except OSError:
            shutil.rmtree(folder, ignore_errors=True)
            return self._lang.text("send_not_sent", name=opened.name)
        return self._lang.text("send_started", name=opened.name)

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
            sentence = self._sentence(outcome[0], name, outcome[1])
            if _read_said(folder) != sentence:
                pairs.append((folder.name, sentence))
        return pairs

    def told(self, folder: str, sentence: str) -> None:
        """Records that the sentence was said, so the next collect() does not repeat it."""
        send.write_private(self._root / folder / send.SAID_FILE, sentence)

    def _outcome(self, folder: Path, status: dict) -> tuple[str, str | None] | None:
        """The state of one command as (state, result), or None while the sender still runs."""
        result = send.read_result(folder / send.RESULT_FILE)
        if result is not None:
            return "wynik", result
        state = status.get("state")
        if state == "czeka":
            # Not pending in this process, so the call ended before the answer: the command was never sent.
            send.write_private(folder / send.STATUS_FILE, json.dumps({"state": "rozlaczono"}))
            state = "rozlaczono"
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

    def _sent_recently(self, digest: str) -> bool:
        if not self._root.is_dir():
            return False
        now = self._clock()
        for folder in self._root.iterdir():
            meta = _read_json(folder / send.META_FILE)
            status = _read_json(folder / send.STATUS_FILE)
            if meta is None or status is None or meta.get("digest") != digest:
                continue
            sent_at = meta.get("sent_at")
            if not isinstance(sent_at, (int, float)) or isinstance(sent_at, bool):
                continue
            if now - sent_at < DUPLICATE_WINDOW_S and status.get("state") != "nie_wyslano":
                return True
        return False

    def _sentence(self, state: str, name: str, result: str | None) -> str:
        if state == "wynik":
            rest = self._lang.text("send_result_rest")
            return self._lang.text("send_result", name=name, result=clip_result(result or "", rest))
        return self._lang.text(_STATE_KEYS[state], name=name)
