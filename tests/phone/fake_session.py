"""Session side of the bridge for tests: runs bridge.py the way the session's Bash runs it.

Each call is a real process with the environment the voice process gives its session. `wait` and `answer`
block until a turn comes (`answer` also waits for the next one), so tests run them in threads.
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

BRIDGE = Path(__file__).resolve().parents[2] / "scripts" / "phone" / "bridge.py"
# Longer than the bridge's own wait, so a test never hits the process timeout first.
TIMEOUT_S = 300


class FakeSession:
    """The commands of the session side, each one a `bridge.py` process."""

    def __init__(self, bridge_dir: str | os.PathLike[str], language: str = "pl-PL") -> None:
        self._env = {**os.environ, "OMC_PHONE_BRIDGE_DIR": str(bridge_dir), "OMC_PHONE_LANGUAGE": language}

    def _run(self, *arguments: str, stdin: str = "") -> str:
        result = subprocess.run(
            [sys.executable, str(BRIDGE), *arguments],
            input=stdin,
            capture_output=True,
            encoding="utf-8",
            timeout=TIMEOUT_S,
            env=self._env,
            check=False,
        )
        if result.returncode != 0:
            raise RuntimeError(f"bridge.py {arguments[0]} failed: {result.stderr}")
        return result.stdout

    def wait(self, after: int | None = None) -> str:
        return self._run("wait", *([] if after is None else [str(after)]))

    def say(self, turn: int, text: str) -> str:
        return self._run("say", str(turn), stdin=text)

    def answer(self, turn: int, text: str) -> str:
        return self._run("answer", str(turn), stdin=text)

    def later(self, text: str) -> str:
        return self._run("later", stdin=text)
