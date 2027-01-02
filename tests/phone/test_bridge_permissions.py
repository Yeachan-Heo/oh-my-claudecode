"""Tests for the permission question and answer of bridge.py: the two files, the silence while a question waits, and
the clean-up at the start of a call. The question is written the way the supervisor writes it (0600, in one step).

Run from the repository root: python3 -m unittest discover tests/phone
"""

from __future__ import annotations

import json
import os
import queue
import shutil
import stat
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "scripts", "phone"))

import bridge  # noqa: E402
import lang  # noqa: E402

LANGUAGE = "pl-PL"
QUESTION = {"id": "req-1", "kind": "delete", "description": "Usuwam katalog build."}


def write_private(path: Path, text: str) -> None:
    """Writes a file the way the supervisor does: created 0600, filled in one go."""
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
        handle.write(text)


def spoken(events: list[dict]) -> list[str]:
    """The text of every spoken sentence among the events the phone side printed."""
    return [
        event["event"]["delta"]["text"]
        for event in events
        if event.get("type") == "stream_event"
    ]


class PermissionFilesTest(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = Path(os.path.realpath(tempfile.mkdtemp(prefix="omc-bridge-perm-")))
        self.addCleanup(shutil.rmtree, self.directory, ignore_errors=True)
        env = mock.patch.dict(os.environ, {bridge.BRIDGE_DIR_ENV: str(self.directory)})
        env.start()
        self.addCleanup(env.stop)

    def ask(self, question: dict = QUESTION) -> None:
        write_private(self.directory / bridge.PERMISSION_QUESTION, json.dumps(question))

    def answer_file(self) -> Path:
        return self.directory / bridge.PERMISSION_ANSWER

    def test_the_open_question_is_read_and_the_phone_side_waits_for_it(self) -> None:
        self.assertIsNone(bridge.permission_question())
        self.assertFalse(bridge.permission_waiting())

        self.ask()

        self.assertEqual(bridge.permission_question(), QUESTION)
        self.assertTrue(bridge.permission_waiting())

    def test_the_answer_is_written_whole_private_and_ends_the_wait(self) -> None:
        self.ask()

        self.assertTrue(bridge.write_permission_answer("req-1", True, "yes"))

        self.assertEqual(
            json.loads(self.answer_file().read_text(encoding="utf-8")),
            {"id": "req-1", "allowed": True, "reason": "yes"},
        )
        self.assertEqual(stat.S_IMODE(self.answer_file().stat().st_mode), 0o600)
        # The write is one step: no temporary file is left next to the answer.
        self.assertEqual(
            sorted(path.name for path in self.directory.iterdir()),
            [bridge.PERMISSION_ANSWER, bridge.PERMISSION_QUESTION],
        )
        self.assertFalse(bridge.permission_waiting())

    def test_a_refusal_is_written_with_its_reason(self) -> None:
        self.ask()

        self.assertTrue(bridge.write_permission_answer("req-1", False, "interrupted"))

        self.assertEqual(
            json.loads(self.answer_file().read_text(encoding="utf-8")),
            {"id": "req-1", "allowed": False, "reason": "interrupted"},
        )

    def test_an_answer_for_another_request_is_not_written(self) -> None:
        self.ask()

        self.assertFalse(bridge.write_permission_answer("req-0", True, "yes"))

        self.assertFalse(self.answer_file().exists())
        self.assertTrue(bridge.permission_waiting())

    def test_nothing_is_written_without_an_open_question(self) -> None:
        self.assertFalse(bridge.write_permission_answer("req-1", True, "yes"))

        self.assertFalse(self.answer_file().exists())

    def test_a_question_is_answered_once(self) -> None:
        self.ask()
        self.assertTrue(bridge.write_permission_answer("req-1", False, "refused"))

        self.assertFalse(bridge.write_permission_answer("req-1", True, "yes"))

        self.assertFalse(json.loads(self.answer_file().read_text(encoding="utf-8"))["allowed"])

    def test_the_phone_side_says_nothing_while_the_question_waits(self) -> None:
        self.ask()
        printed: list[dict] = []
        finished = threading.Event()
        lines: queue.Queue[str | None] = queue.Queue()
        texts = lang.load(LANGUAGE)

        def speak() -> None:
            bridge._speak_turn(1, 1, lines, texts)
            finished.set()

        # With the announcement due at once, a phone side that was not silent would say it within the sleep below.
        with mock.patch.object(bridge, "_print_event", side_effect=printed.append), mock.patch.object(
            bridge, "ANNOUNCE_AFTER_S", 0.0
        ):
            thread = threading.Thread(target=speak, daemon=True)
            thread.start()
            time.sleep(0.3)
            self.assertEqual(printed, [])
            self.assertFalse(finished.is_set())

            # The session's answer is already there; it is said only once the question has its answer.
            (self.directory / "answer-1").write_text("Gotowe.", encoding="utf-8")
            self.assertTrue(bridge.write_permission_answer("req-1", True, "yes"))
            self.assertTrue(finished.wait(5))
            thread.join(5)

        self.assertEqual(spoken(printed), ["Gotowe."])

    def test_without_a_question_the_announcement_is_said(self) -> None:
        printed: list[dict] = []
        finished = threading.Event()
        lines: queue.Queue[str | None] = queue.Queue()
        texts = lang.load(LANGUAGE)
        announcement = texts.text("bridge_announce")

        def speak() -> None:
            bridge._speak_turn(1, 1, lines, texts)
            finished.set()

        with mock.patch.object(bridge, "_print_event", side_effect=printed.append), mock.patch.object(
            bridge, "ANNOUNCE_AFTER_S", 0.0
        ):
            thread = threading.Thread(target=speak, daemon=True)
            thread.start()
            deadline = time.monotonic() + 5
            while not printed and time.monotonic() < deadline:
                time.sleep(0.01)
            (self.directory / "answer-1").write_text("Gotowe.", encoding="utf-8")
            self.assertTrue(finished.wait(5))
            thread.join(5)

        self.assertTrue(spoken(printed)[0].startswith(announcement))

    def test_a_call_start_removes_the_permission_files(self) -> None:
        self.ask()
        bridge.write_permission_answer("req-1", True, "yes")

        bridge._clean(before=1)

        self.assertEqual(list(self.directory.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
