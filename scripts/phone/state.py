"""Current work for a phone call: every Claude Code session, the pull requests of the logged-in GitHub
user in the repositories those sessions work in, and an optional OMC journal. Read-only.

State.start() refreshes the sources in the background until State.stop(). Each command is a fixed argument
list, run without a shell and with a time limit. A failed read keeps the last good data and says so; it stops
neither the loop nor the other sources, and one broken session row does not drop the others. A missing `claude`,
`git` or `gh` is reported as a sentence with its reason, never as an empty list.

Sentences come from the language pack: every text is lang.Language.text(key, **fields), so this module holds
keys and values only.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import shutil
import time
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime
from functools import partial
from typing import Any, Awaitable, Callable
from urllib.parse import urlsplit

from lang import Language

logger = logging.getLogger("omc.phone")

SESSIONS_EVERY_S = 5.0
PR_EVERY_S = 30.0
JOURNAL_EVERY_S = 5.0
COMMAND_LIMIT_S = 10.0
STALE_AFTER_S = 60.0
MESSAGE_MAX = 200
SCREEN_LINES = 40  # the last lines of a session screen that go to the model
REDACT_PATH = os.path.normpath(
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "provider", "lib", "redact.cjs")
)
# Reads a JSON list of texts from stdin and writes the same list masked by redact.cjs, as JSON.
# The module path is an argument, not part of the code.
MASK_SCRIPT = (
    "const { mask } = require(process.argv[1]);"
    "let text = '';"
    "process.stdin.setEncoding('utf8');"
    "process.stdin.on('data', (chunk) => { text += chunk; });"
    "process.stdin.on('end', () => { process.stdout.write(JSON.stringify(JSON.parse(text).map((item) => mask(item)))); });"
)
TITLE_PREFIX = "GJC: "
JOURNAL_LINES = 40  # the last entries that go into the snapshot
JOURNAL_NEWEST = 6  # this many newest entries keep more text
JOURNAL_NEWEST_CHARS = 500
JOURNAL_OLDER_CHARS = 200
JOURNAL_TAIL_BYTES = 64 * 1024  # 40 entries of about 600 bytes fit with room to spare
MAX_REPOS = 3  # the directories of the listed sessions whose repository is read; a directory that is not one is skipped

PR_QUERY = """\
query($owner: String!, $name: String!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    open: pullRequests(states: OPEN, first: 100) {
      totalCount
      nodes {
        number title isDraft mergeable
        author { login }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      }
    }
    merged: pullRequests(states: MERGED, first: 100, orderBy: {field: UPDATED_AT, direction: DESC}) {
      nodes { mergedAt }
    }
  }
}
"""

ORDINAL_KEYS = ("state_ordinal_1", "state_ordinal_2", "state_ordinal_3", "state_ordinal_4", "state_ordinal_5")
STATE_KEYS = {
    "working": "state_working",
    "idle": "state_idle",
    "done": "state_done",
    "blocked": "state_blocked",
}
# The state of an interactive session has only a status, which is read as the state of the same meaning.
STATUS_STATE = {"busy": "working", "waiting": "blocked", "idle": "idle"}
# Known background states that are not running: no command goes to them. An idle background session has not finished
# its turn, so it has its own reason. Any other state that is not working, blocked, done or idle is unknown.
NOT_RUNNING_STATES = ("failed", "stopped")
GITHUB_HOST = "github.com"
# The address of each remote in the output of `git remote -v`: one line for fetch and one for push.
REMOTE_ADDRESS = re.compile(r"^\S+\s+(\S+)\s+\((?:fetch|push)\)\s*$", re.MULTILINE)
# The reason a command cannot go to a session, said to the owner.
REASON_KEYS = {
    "busy": "state_reason_busy",
    "waiting": "state_reason_waiting",
    "not_background": "state_reason_not_background",
    "session_not_running": "state_reason_not_running",
    "background_idle": "state_reason_background_idle",
    "unknown": "state_reason_unknown",
}


class ToolMissing(RuntimeError):
    """A program this module runs is not on PATH. Carries the program name only."""

    def __init__(self, tool: str) -> None:
        super().__init__(f"{tool} is not installed")
        self.tool = tool


class CommandExited(RuntimeError):
    """A program ran and ended with a failure code. Carries the code only: its output may carry private data."""

    def __init__(self, code: int | None) -> None:
        super().__init__(f"exit code {code}")
        self.code = code


@dataclass
class _Reading:
    data: Any = None  # last good result
    at: float = 0.0  # time.monotonic() of the last good result
    failed: bool = False  # whether the last attempt failed
    missing: str | None = None  # program that was missing at the last attempt
    first_read: asyncio.Event = field(default_factory=asyncio.Event)  # set after the first attempt, good or failed


async def _mask(texts: list[str]) -> list[str]:
    """The texts with their secrets masked by redact.cjs, in the same order. Without node, ToolMissing is raised; a failed
    or timed-out masking raises RuntimeError. No text is returned unmasked."""
    if not texts:
        return []
    if shutil.which("node") is None:
        raise ToolMissing("node")
    masked = json.loads(await _run("node", "-e", MASK_SCRIPT, REDACT_PATH, stdin=json.dumps(texts)))
    if not isinstance(masked, list) or len(masked) != len(texts) or not all(isinstance(t, str) for t in masked):
        raise RuntimeError("masking gave an unknown answer")
    return masked


async def _run(*argv: str, stdin: str | None = None, cwd: str | None = None) -> str:
    """Runs a program without a shell, with a time limit. `stdin` is sent to it as UTF-8. Stderr is dropped: it may carry private data."""
    program = shutil.which(argv[0])
    if program is None:
        raise ToolMissing(argv[0])
    process = await asyncio.create_subprocess_exec(
        program,
        *argv[1:],
        cwd=cwd,
        stdin=None if stdin is None else asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        input_bytes = None if stdin is None else stdin.encode("utf-8")
        output, _ = await asyncio.wait_for(process.communicate(input_bytes), COMMAND_LIMIT_S)
    except TimeoutError:
        process.kill()
        await process.wait()
        raise RuntimeError("command timed out") from None
    except asyncio.CancelledError:
        process.kill()
        raise
    if process.returncode != 0:
        raise CommandExited(process.returncode)
    return output.decode(errors="replace")


def _text(row: dict, key: str) -> str | None:
    value = row.get(key)
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError(f"field {key} is not text")
    return value


def _message(row: dict) -> str:
    value = row.get("waitingFor")
    if value is None:
        return ""
    return value if isinstance(value, str) else str(value)


def _status_ms(row: dict) -> float | None:
    value = row.get("statusMs")
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    return None


def _session(row: object) -> dict:
    """One row of `claude agents --json`. The address is the full sessionId. A background session has a `state`;
    an interactive one has only a `status`. Raises on a row that cannot be read; the caller keeps the others."""
    if not isinstance(row, dict):
        raise TypeError("row is not an object")
    address = _text(row, "sessionId")
    if not address:
        raise ValueError("row has no session id")
    state = _text(row, "state")
    return {
        "address": address,
        "name": _text(row, "name") or None,
        "topic": _text(row, "topic") or None,
        "title": _text(row, "title") or "",
        "cwd": _text(row, "cwd") or "",
        "state": state if state is not None else STATUS_STATE.get(_text(row, "status") or "", ""),
        "background": state is not None,
        "message": _message(row),
        "status_ms": _status_ms(row),
        "failed": False,
        "speech": "",
    }


def _failed_session(row: object) -> dict | None:
    """Stand-in for a row that cannot be read. Kept only when its session id is known, so it can still be named."""
    address = row.get("sessionId") if isinstance(row, dict) else None
    if not isinstance(address, str) or not address:
        return None
    return {
        "address": address,
        "name": None,
        "topic": None,
        "title": "",
        "cwd": "",
        "state": "",
        "background": False,
        "message": "",
        "status_ms": None,
        "failed": True,
        "speech": "",
    }


def _refusal_of(s: dict) -> str | None:
    """Why no command can go to this session, as a code from REASON_KEYS, or None when its state allows one.

    A command goes only to a background session that is done: an interactive session has no background turn to take it.
    A known background state that is not running gives session_not_running; an idle one gives background_idle; any other
    state gives unknown.
    """
    if s["failed"]:
        return "unknown"
    if s["state"] == "working":
        return "busy"
    if s["state"] == "blocked":
        return "waiting"
    if not s["background"]:
        return "not_background" if s["state"] == "idle" else "unknown"
    if s["state"] == "done":
        return None
    if s["state"] == "idle":
        return "background_idle"
    return "session_not_running" if s["state"] in NOT_RUNNING_STATES else "unknown"


def _directory(session: dict) -> str:
    return os.path.basename(session["cwd"].rstrip("/\\"))


def _untitled(session: dict) -> str:
    return session["title"].removeprefix(TITLE_PREFIX)


def _name_sessions(sessions: list[dict], lang: Language) -> None:
    """Gives each session the name it is read out by: topic, then name, then its directory.

    When several sessions without a topic or name share a directory, their titles are added to tell them apart.
    """
    no_name = lang.text("state_no_name")
    unnamed = [s for s in sessions if not s["topic"] and not s["name"]]
    counts = Counter(_directory(s) for s in unnamed)
    for s in sessions:
        directory = _directory(s) or no_name
        title = _untitled(s)
        if s["topic"]:
            s["speech"] = s["topic"]
        elif s["name"]:
            s["speech"] = s["name"]
        elif counts[_directory(s)] > 1 and title:
            s["speech"] = f"{directory}, {title}"
        else:
            s["speech"] = directory


def _ordinal(lang: Language, n: int) -> str:
    """Position among equal names, counted from zero."""
    if n < len(ORDINAL_KEYS):
        return lang.text(ORDINAL_KEYS[n])
    return lang.text("state_ordinal_more", number=n + 1)


def _tell_apart(sessions: list[dict], lang: Language) -> None:
    """Names must be unique, because the model picks a session by its name.

    On a repeat the title is added; when the title repeats too, an ordinal is added.
    """
    groups: dict[str, list[dict]] = {}
    for s in sessions:
        groups.setdefault(s["speech"], []).append(s)
    for speech, group in groups.items():
        if len(group) < 2:
            continue
        titles = Counter(_untitled(s) for s in group)
        for s in group:
            title = _untitled(s)
            if title and titles[title] == 1:
                s["speech"] = f"{speech}, {title}"
    counts = Counter(s["speech"] for s in sessions)
    numbering: Counter = Counter()
    for s in sessions:
        speech = s["speech"]
        if counts[speech] < 2:
            continue
        n = numbering[speech]
        numbering[speech] += 1
        s["speech"] = f"{speech}, {_ordinal(lang, n)}"


def _rows(listing: object) -> list:
    """The rows of `claude agents --json`: a list, or an object with an `agents` or `sessions` list."""
    if isinstance(listing, list):
        return listing
    if isinstance(listing, dict):
        for key in ("agents", "sessions"):
            if isinstance(listing.get(key), list):
                return listing[key]
    raise ValueError("unknown shape of claude agents --json")


async def _read_sessions(lang: Language) -> list[dict]:
    """Every session the host lists, read with one `claude agents --json` call."""
    rows = _rows(json.loads(await _run("claude", "agents", "--json")))
    sessions: list[dict] = []
    for row in rows:
        try:
            sessions.append(_session(row))
        except (TypeError, ValueError) as exc:
            # One broken row does not drop the others; it stays listed as unreadable when its session id is known.
            logger.warning("session row unreadable: %s", type(exc).__name__)
            failed = _failed_session(row)
            if failed is not None:
                sessions.append(failed)
    # The waiting text goes to the model, so it is masked first. Without the masking it is left out; the sessions stay.
    present = [s for s in sessions if s["message"]]
    try:
        masked = await _mask([s["message"] for s in present])
    except (RuntimeError, ValueError):
        logger.warning("waiting text not shown: masking failed")
        masked = [""] * len(present)
    for s, message in zip(present, masked):
        s["message"] = message
    _name_sessions(sessions, lang)
    _tell_apart(sessions, lang)
    return sessions


def _session_directories(sessions: list[dict]) -> list[str]:
    """The working directories of the first MAX_REPOS listed sessions that have one, each once."""
    directories: list[str] = []
    for s in sessions:
        if s["cwd"] and s["cwd"] not in directories:
            directories.append(s["cwd"])
    return directories[:MAX_REPOS]


def _remote_host(address: str) -> str | None:
    """The host of a remote address: https://host/path, ssh://user@host:port/path or user@host:path. None for a local path."""
    if "://" in address:
        authority = address.split("://", 1)[1].split("/", 1)[0]
    elif ":" in address and "/" not in address.split(":", 1)[0]:
        authority = address.split(":", 1)[0]
    else:
        return None
    host = authority.rpartition("@")[2].split(":", 1)[0].lower()
    return host or None


async def _gh_repo(directory: str) -> tuple[str, str] | None:
    """The repository gh finds for the directory, as (`owner/name`, host), or None when its answer is not one.

    The host comes from the repository URL gh reports, not from the remote address: an SSH alias is not a host name.
    """
    text = await _run("gh", "repo", "view", "--json", "nameWithOwner,url", "--jq", ".nameWithOwner, .url", cwd=directory)
    name, _, url = text.strip().partition("\n")
    host = urlsplit(url.strip()).hostname or ""
    return (name, host) if name.count("/") == 1 and host else None


async def _repo_of(directory: str, known: bool) -> tuple[str, str] | None:
    """The repository (`owner/name`, host) of a directory, or None when it is no git repository or has no remote.

    gh is asked only for a directory with a remote. A failed gh call raises RuntimeError when the directory gave a
    repository before (`known`) or has a remote on github.com. On any other host gh does not know the repository, so its
    failure skips the directory. Without git or gh, ToolMissing is raised.
    """
    if not os.path.isdir(directory):
        return None
    try:
        remotes = await _run("git", "remote", "-v", cwd=directory)
    except CommandExited:
        return None
    addresses = REMOTE_ADDRESS.findall(remotes)
    if not addresses:
        return None
    try:
        return await _gh_repo(directory)
    except ToolMissing:
        raise
    except RuntimeError:
        if known or any(_remote_host(address) == GITHUB_HOST for address in addresses):
            raise
        return None


async def _read_prs(sessions: list[dict], previous: list[dict], known: dict[str, str]) -> list[dict]:
    """Pull requests of the repositories the listed sessions work in; none when no session is in one.

    A directory or repository that fails to read does not stop the others. Its repository keeps its last data, marked
    failed; a directory that gave no repository before is listed as unread. `known` maps each directory to the repository
    its last good read gave, and is updated here.
    """
    wanted: dict[str, tuple[str, str]] = {}  # repository -> (host, directory it was found in)
    failed: dict[str, str] = {}  # repository whose read failed -> directory it belongs to
    unread: list[str] = []  # directories that failed and never gave a repository
    for directory in _session_directories(sessions):
        try:
            found = await _repo_of(directory, directory in known)
        except ToolMissing:
            raise
        except (RuntimeError, OSError):
            if directory in known:
                failed.setdefault(known[directory], directory)
            else:
                unread.append(directory)
            continue
        if found is None:
            known.pop(directory, None)
            continue
        known[directory] = found[0]
        wanted.setdefault(found[0], (found[1], directory))
    read: dict[str, dict] = {}
    for name, (host, directory) in wanted.items():
        try:
            read[name] = await _read_pr(name, host)
        except ToolMissing:
            raise
        except (RuntimeError, ValueError, KeyError, TypeError) as exc:
            logger.warning("pull requests not read: %s", type(exc).__name__)
            failed.setdefault(name, directory)
    last = {d["repo"]: d for d in previous if d["repo"] is not None}
    result: list[dict] = []
    for name in list(wanted) + [n for n in failed if n not in wanted]:
        if name in read:
            result.append(read[name])
        elif name in last:
            result.append({**last[name], "failed": True})
        else:
            result.append(_unread(failed[name]))
    result.extend(_unread(directory) for directory in unread)
    return result


def _unread(directory: str) -> dict:
    """Stand-in for a directory whose repository has never been read. Only its name goes to the model, not its path."""
    return {"repo": None, "directory": os.path.basename(directory.rstrip("/\\")), "failed": True, "at": 0.0}


async def _read_pr(full_name: str, host: str) -> dict:
    """Open pull requests of the repository, and the merged ones since local midnight. The author is the logged-in user."""
    owner, _, name = full_name.partition("/")
    hostname = [] if host == GITHUB_HOST else ["--hostname", host]
    text = await _run(
        "gh",
        "api",
        "graphql",
        *hostname,
        "-f",
        f"query={PR_QUERY}",
        "-f",
        f"owner={owner}",
        "-f",
        f"name={name}",
    )
    data = json.loads(text)["data"]
    repo = data["repository"]
    midnight = datetime.now().astimezone().replace(hour=0, minute=0, second=0, microsecond=0)
    merged_today = sum(
        1
        for p in repo["merged"]["nodes"]
        if p["mergedAt"] and datetime.fromisoformat(p["mergedAt"]) >= midnight
    )
    return {
        "repo": full_name,
        "open": repo["open"]["totalCount"],
        "nodes": repo["open"]["nodes"],
        "merged_today": merged_today,
        "login": data["viewer"]["login"],
        "at": time.monotonic(),
        "failed": False,
    }


def _read_journal(path: str) -> dict:
    """Last non-empty entries of the journal and the file's modification time. Reads only the tail of the file."""
    mtime = os.path.getmtime(path)
    with open(path, "rb") as f:
        f.seek(0, os.SEEK_END)
        start = max(0, f.tell() - JOURNAL_TAIL_BYTES)
        f.seek(start)
        tail = f.read().decode("utf-8", errors="replace")
    lines = tail.splitlines()
    if start > 0:
        # The first line may start mid-way, so it is dropped.
        lines = lines[1:]
    present = [line.strip() for line in lines if line.strip()]
    return {"lines": present[-JOURNAL_LINES:], "mtime": mtime}


def _journal_entries(lines: list[str]) -> list[str]:
    """The entries the snapshot shows: the newest keep more text. Called after masking, so a cut never splits a secret."""
    # From this index on, the entries are the newest and keep more text.
    newest_from = len(lines) - JOURNAL_NEWEST
    return [entry[: JOURNAL_NEWEST_CHARS if i >= newest_from else JOURNAL_OLDER_CHARS] for i, entry in enumerate(lines)]


async def _read_journal_file(path: str) -> dict:
    """The journal entries, masked, and the file's modification time. Without masking there is no journal text at all."""
    data = await asyncio.to_thread(_read_journal, path)
    entries: list[str] = []
    if data["lines"]:
        # Masked as one text, so a secret over several lines (a key block) is found whole; the lines come back in place.
        entries = (await _mask(["\n".join(data["lines"])]))[0].split("\n")
    return {"entries": _journal_entries(entries), "mtime": data["mtime"]}


def _matches_pr_author(pr: dict, login: str) -> bool:
    author = (pr.get("author") or {}).get("login") or ""
    return author.casefold() == login.casefold()


class State:
    """The current work, refreshed in the background. Read it with text(); name a session with find_address()."""

    def __init__(self, lang: Language, journal: str | None = None) -> None:
        self._lang = lang
        self._journal = journal
        self._journal_reading = _Reading()
        self._sessions = _Reading()
        self._pr = _Reading()
        self._known_repos: dict[str, str] = {}  # directory -> repository (owner/name) of its last good read
        self._tasks: list[asyncio.Task] = []

    async def start(self) -> None:
        sources: list[tuple[_Reading, Callable[[], Awaitable[Any]], float]] = [
            (self._sessions, partial(_read_sessions, self._lang), SESSIONS_EVERY_S),
            (self._pr, self._fetch_prs, PR_EVERY_S),
        ]
        if self._journal is not None:
            sources.append((self._journal_reading, partial(_read_journal_file, self._journal), JOURNAL_EVERY_S))
        self._tasks = [asyncio.create_task(self._loop(reading, fetch, every)) for reading, fetch, every in sources]

    async def _fetch_prs(self) -> list[dict]:
        # The repositories come from the sessions, so the first session read comes first. Without sessions the section
        # says the read failed, instead of showing no pull requests.
        await self._sessions.first_read.wait()
        if self._sessions.data is None:
            raise RuntimeError("the sessions were not read")
        return await _read_prs(self._sessions.data, self._pr.data or [], self._known_repos)

    async def stop(self) -> None:
        for task in self._tasks:
            task.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks = []

    async def _loop(self, reading: _Reading, fetch: Callable[[], Awaitable[Any]], every: float) -> None:
        while True:
            await self._refresh(reading, fetch)
            await asyncio.sleep(every)

    async def _refresh(self, reading: _Reading, fetch: Callable[[], Awaitable[Any]]) -> None:
        try:
            reading.data = await fetch()
        except ToolMissing as exc:
            reading.data = None
            reading.failed = True
            reading.missing = exc.tool
            logger.warning("state read failed: %s is not installed", exc.tool)
        except Exception as exc:  # the error stays in the snapshot; the loop keeps running
            reading.failed = True
            reading.missing = None
            # Only the exception type: its message may carry a session address or screen text.
            logger.warning("state read failed: %s", type(exc).__name__)
        else:
            reading.failed = False
            reading.missing = None
            reading.at = time.monotonic()
        reading.first_read.set()

    def text(self) -> str:
        """Snapshot for the model. Every source has its age, or says that its read failed."""
        parts = [self._journal_text(), self._sessions_text(), self._pr_text()]
        return "\n".join(part for part in parts if part)

    def find_address(self, name: str) -> str | None:
        """Address of the session named by its address, topic, name, title or directory, ignoring case.

        None when nothing matches or more than one session does.
        """
        matches = self._matching(name)
        return matches[0]["address"] if len(matches) == 1 else None

    def speech_name(self, address: str) -> str | None:
        """Name of a session to read aloud, never its address. None when no such session exists."""
        for s in self._sessions.data or []:
            if s["address"] == address:
                return s["speech"]
        return None

    def speech_names(self) -> list[str]:
        """Names to read aloud, when an address is ambiguous."""
        return [s["speech"] for s in self._sessions.data or []]

    def refusal(self, address: str) -> str | None:
        """Why no command can go to the session at this address now, as a code, or None when its state allows one.

        Codes: unread (the last sessions read failed or never came), not_listed, and the codes of _refusal_of. A command
        must not go out on a guess, so every case that is not a done background session gives a code. The checks of the
        coordinator come after this one, in send.check().
        """
        reading = self._sessions
        if reading.failed or reading.data is None:
            return "unread"
        for s in reading.data:
            if s["address"] == address:
                return _refusal_of(s)
        return "not_listed"

    def _matching(self, name: str) -> list[dict]:
        wanted = name.strip().casefold()
        sessions = self._sessions.data or []
        if not wanted:
            return []
        # Address, topic, name and title first; the directory only when no session matches that way.
        by_label = [s for s in sessions if wanted in _labels(s)]
        if by_label:
            return by_label
        return [s for s in sessions if wanted in _directories(s)]

    def _read_phrase(self, reading: _Reading) -> str:
        return self._phrase(reading.failed, reading.at)

    def _phrase(self, failed: bool, at: float) -> str:
        age = int(time.monotonic() - at)
        if failed:
            return self._lang.text("state_read_failed", seconds=age)
        if age > STALE_AFTER_S:
            return self._lang.text("state_read_stale", seconds=age)
        return self._lang.text("state_read_fresh", seconds=age)

    def _no_data(self, reading: _Reading) -> str:
        if reading.missing is not None:
            return self._lang.text("state_tool_missing", tool=reading.missing)
        if reading.failed:
            return self._lang.text("state_read_error")
        return self._lang.text("state_not_read_yet")

    def _journal_text(self) -> str:
        if self._journal is None:
            return ""
        reading = self._journal_reading
        lang = self._lang
        if reading.data is None:
            return lang.text("state_journal_nodata", status=self._no_data(reading))
        seconds = max(0, int(time.time() - reading.data["mtime"]))
        changed = (
            lang.text("state_changed_seconds", seconds=seconds)
            if seconds < 60
            else lang.text("state_changed_minutes", minutes=seconds // 60)
        )
        lines = [lang.text("state_journal_head", changed=changed, read=self._read_phrase(reading))]
        lines += [lang.text("state_journal_entry", entry=entry) for entry in reading.data["entries"]]
        return "\n".join(lines)

    def _sessions_text(self) -> str:
        reading = self._sessions
        lang = self._lang
        if reading.data is None:
            return lang.text(
                "state_section_nodata",
                section=lang.text("state_sessions_section"),
                status=self._no_data(reading),
            )
        lines = [
            lang.text("state_sessions_head", read=self._read_phrase(reading), count=len(reading.data))
        ]
        for s in reading.data:
            title = _untitled(s)
            lines.append(
                lang.text(
                    "state_session_line",
                    address=s["address"],
                    name=s["speech"],
                    title=lang.text("state_session_title", title=title) if title else "",
                    directory=_directory(s) or lang.text("state_directory_unknown"),
                    state=self._session_state(s),
                )
            )
        return "\n".join(lines)

    def _session_state(self, s: dict) -> str:
        lang = self._lang
        if s["failed"]:
            return lang.text("state_session_read_error") + self._sendable_text(s)
        if s["state"] in STATE_KEYS:
            base = lang.text(STATE_KEYS[s["state"]])
        else:
            # A state this module does not know is shown as the host wrote it.
            base = s["state"] or lang.text("state_none")
        if s["status_ms"]:
            minutes = int((time.time() - s["status_ms"] / 1000) / 60)
            base = lang.text("state_with_since", state=base, minutes=minutes)
        message = s["message"][:MESSAGE_MAX]
        if message:
            base += lang.text("state_message", message=message)
        return base + self._sendable_text(s)

    def _sendable_text(self, s: dict) -> str:
        lang = self._lang
        reason = _refusal_of(s)
        if reason is None:
            return lang.text("state_sendable")
        return lang.text("state_not_sendable", reason=lang.text(REASON_KEYS[reason]))

    def _pr_text(self) -> str:
        reading = self._pr
        lang = self._lang
        if reading.data is None:
            return lang.text(
                "state_section_nodata",
                section=lang.text("state_pr_section"),
                status=self._no_data(reading),
            )
        # No repository among the sessions: no section at all.
        return "\n".join(self._repo_text(d) for d in reading.data)

    def _repo_text(self, d: dict) -> str:
        lang = self._lang
        if d["repo"] is None:
            return lang.text("state_pr_unread", directory=d["directory"])
        lines = [
            lang.text(
                "state_pr_head",
                repo=d["repo"],
                read=self._phrase(self._pr.failed or d["failed"], d["at"]),
                open=d["open"],
                merged=d["merged_today"],
            )
        ]
        mine = [p for p in d["nodes"] if _matches_pr_author(p, d["login"])]
        if mine:
            lines.append(lang.text("state_pr_author", author=d["login"], count=len(mine)))
            for p in mine:
                lines.append(
                    lang.text(
                        "state_pr_line",
                        number=p["number"],
                        title=p["title"],
                        summary=self._pr_summary(p),
                    )
                )
        return "\n".join(lines)

    def _pr_summary(self, p: dict) -> str:
        lang = self._lang
        draft = "state_pr_draft" if p.get("isDraft") else "state_pr_ready"
        conflict = {
            "MERGEABLE": "state_pr_mergeable",
            "CONFLICTING": "state_pr_conflict",
        }.get(p.get("mergeable"), "state_pr_merge_unknown")
        nodes = p["commits"]["nodes"]
        rollup = nodes[0]["commit"]["statusCheckRollup"] if nodes else None
        tests = {
            "SUCCESS": "state_pr_tests_passed",
            "FAILURE": "state_pr_tests_failed",
            "ERROR": "state_pr_tests_failed",
        }.get(rollup["state"] if rollup else None, "state_pr_tests_pending")
        return lang.text(
            "state_pr_summary",
            draft=lang.text(draft),
            conflict=lang.text(conflict),
            tests=lang.text(tests),
        )


def _labels(s: dict) -> set[str]:
    candidates = [s["address"], s["name"], s["topic"], s["speech"], s["title"], _untitled(s)]
    return {c.casefold() for c in candidates if c}


def _directories(s: dict) -> set[str]:
    return {s["cwd"].casefold(), _directory(s).casefold()}


class ScreenUnmasked(RuntimeError):
    """The session screen is not returned: screen() is off unless it is enabled."""


async def screen(address: str, *, enabled: bool = False) -> str:
    """Last SCREEN_LINES lines of the session screen for the model, with secrets masked by redact.cjs.

    Off unless enabled=True; then ScreenUnmasked is raised, as before. The whole text is masked before the cut, so a
    secret that crosses the cut is masked whole. Without node, ToolMissing is raised before the screen is read. A failed
    or timed-out masking raises RuntimeError. In every case no screen text is returned.

    A bad address is refused first, as ValueError, without running any command.
    """
    if not address or address.startswith("-"):
        raise ValueError("bad session address")
    if not enabled:
        raise ScreenUnmasked("session screen is off")
    if shutil.which("node") is None:
        raise ToolMissing("node")
    text = await _run("claude", "logs", address)
    masked = (await _mask([text]))[0]
    return "\n".join(masked.splitlines()[-SCREEN_LINES:])
