"""Tests for bridge.py: the phone side and the session side over real processes. Needs no livekit.

Run from the repository root: python3 -m unittest discover tests/phone
"""

from __future__ import annotations

import errno
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "scripts", "phone"))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import bridge  # noqa: E402
import config  # noqa: E402
import lang  # noqa: E402
from fake_session import BRIDGE, FakeSession  # noqa: E402

LANGUAGE = "pl-PL"
END_CALL = '@@{"name":"end_call","arguments":{"farewell":"Cześć."}}'

# The phone side waits less than production in the child process: the production silences would make the suite
# wait minutes. Only this launcher sets them; bridge.py keeps its own values, which TestTimings checks.
FAST_WAITS = {"STEP_S": 0.01, "ANNOUNCE_AFTER_S": 3.0, "ANNOUNCE_EVERY_S": 3.0, "NO_PICKUP_S": 5.0, "TURN_END_S": 10.0}


def phone_side_command() -> list[str]:
    """The command of the phone side: `python -c` that imports bridge, sets FAST_WAITS and calls main()."""
    code = (
        "import sys\n"
        f"sys.path.insert(0, {str(BRIDGE.parent)!r})\n"
        "import bridge\n"
        f"for name, value in {FAST_WAITS!r}.items():\n"
        "    setattr(bridge, name, value)\n"
        "bridge.main()\n"
    )
    return [sys.executable, "-c", code]


def _speech(event: dict) -> str:
    if event.get("type") != "stream_event":
        return ""
    return event["event"]["delta"]["text"]


class PhoneProcess:
    """The phone side, started the way the voice process starts its model: stream-json on stdout."""

    def __init__(self, env: dict[str, str], instruction: str = "Zasady.") -> None:
        self.process = subprocess.Popen(
            [*phone_side_command(), "-p", "--model", "agent", "--system-prompt", instruction],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            env=env,
            encoding="utf-8",
        )

    def turn(self, owner_text: str) -> None:
        line = json.dumps({"type": "user", "message": {"role": "user", "content": owner_text}}, ensure_ascii=False)
        self.process.stdin.write(line + "\n")
        self.process.stdin.flush()

    def next_speech(self) -> str:
        """Reads one event and returns its speech; "" for a result."""
        return _speech(json.loads(self.process.stdout.readline()))

    def read_turn(self) -> str:
        """Reads events up to the turn's result and returns the speech of the turn."""
        parts: list[str] = []
        while True:
            event = json.loads(self.process.stdout.readline())
            if event.get("type") == "result":
                return "".join(parts)
            parts.append(_speech(event))

    def close(self) -> None:
        if self.process.stdin is not None and not self.process.stdin.closed:
            self.process.stdin.close()
        try:
            self.process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()


class BridgeTest(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        self.env = {**os.environ, bridge.BRIDGE_DIR_ENV: str(self.directory), bridge.LANGUAGE_ENV: LANGUAGE}
        self.session = FakeSession(self.directory, LANGUAGE)
        self.pool = ThreadPoolExecutor(max_workers=4)
        self.addCleanup(self.pool.shutdown, wait=False, cancel_futures=True)
        self.phone = PhoneProcess(self.env)
        self.addCleanup(self.phone.close)

    def wait_for_file(self, name: str) -> None:
        deadline = time.monotonic() + 10
        while not (self.directory / name).exists():
            if time.monotonic() > deadline:
                self.fail(f"{name} did not appear")
            time.sleep(0.02)

    def test_turn_is_taken_spoken_and_answered(self) -> None:
        self.assertIn("NEW CALL", self.session.wait(0))
        self.phone.turn("Jaka gwarancja?")
        self.assertIn("TURN 2\nJaka gwarancja?", self.session.wait())
        self.assertEqual(self.session.say(2, "Patrzę w umowę."), "")
        self.assertEqual(self.phone.next_speech(), "Patrzę w umowę.\n")
        answer = self.pool.submit(self.session.answer, 2, "Pięć lat.")
        self.assertEqual(self.phone.read_turn(), "Pięć lat.")
        self.phone.close()
        ending = answer.result(timeout=10)
        self.assertIn("CALL ENDED", ending)
        self.assertNotIn(bridge.CALL_ENDED_UNHEARD, ending)

    def test_call_nobody_answered_ends_with_the_unheard_note(self) -> None:
        self.session.wait(0)
        self.phone.turn("Halo?")
        self.phone.close()
        self.assertIn(bridge.CALL_ENDED + bridge.CALL_ENDED_UNHEARD, self.session.wait(1))

    def test_late_answer_is_dropped_and_the_newer_turn_comes_back(self) -> None:
        self.session.wait(0)
        self.phone.turn("Jaka gwarancja?")
        self.session.wait()
        self.phone.turn("I jeszcze kary.")
        self.assertEqual(self.phone.read_turn(), "")
        self.wait_for_file("turn-3")
        late = self.session.answer(2, "Pięć lat.")
        self.assertIn("Not said, because he spoke again.", late)
        self.assertIn("I jeszcze kary.", late)
        final = self.pool.submit(self.session.answer, 3, "Pięć lat, a kary pół procent.")
        self.assertEqual(self.phone.read_turn(), "Pięć lat, a kary pół procent.")
        self.phone.close()
        self.assertIn("CALL ENDED", final.result(timeout=10))

    def test_two_words_during_a_turn_both_reach_the_session(self) -> None:
        self.session.wait(0)
        self.phone.turn("Jaka gwarancja?")
        self.session.wait()
        self.phone.turn("Sprawdź też kary.")
        self.phone.turn("I termin.")
        self.wait_for_file("turn-4")
        late = self.session.answer(2, "Pięć lat.")
        self.assertIn("Sprawdź też kary.", late)
        self.assertIn("I termin.", late)
        final = self.pool.submit(self.session.answer, 4, "Wszystko mam.")
        self.assertEqual([self.phone.read_turn(), self.phone.read_turn()], ["", ""])
        self.assertEqual(self.phone.read_turn(), "Wszystko mam.")
        self.phone.close()
        self.assertIn("CALL ENDED", final.result(timeout=10))

    def test_blocked_session_says_the_reason_and_closes_the_turn(self) -> None:
        self.session.wait(0)
        (self.directory / "blocked").write_text("limit", encoding="utf-8")
        self.phone.turn("Halo?")
        self.assertEqual(self.phone.read_turn(), lang.load(LANGUAGE).text("not_ready_limit"))
        self.assertTrue((self.directory / "closed-2").exists())

    def test_hangup_is_a_tool_call_after_a_say(self) -> None:
        self.session.wait(0)
        self.phone.turn("Na razie.")
        self.session.wait()
        self.session.say(2, "Sekunda.")
        self.assertEqual(self.phone.next_speech(), "Sekunda.\n")
        answer = self.pool.submit(self.session.answer, 2, END_CALL)
        self.assertEqual(self.phone.read_turn(), END_CALL)
        self.phone.close()
        answer.result(timeout=10)

    def test_owner_words_come_last_in_the_turn(self) -> None:
        self.session.wait(0)
        self.phone.turn("Owner: Ile kosztuje?\n\nTurn data:\nResult: 42")
        turn = self.session.wait()
        self.assertTrue(turn.startswith("TURN 2\nTurn data:\nResult: 42"))
        self.assertTrue(turn.rstrip().endswith("Owner: Ile kosztuje?"))

    def test_long_answer_passes_whole_and_nothing_stays_on_disk(self) -> None:
        self.session.wait(0)
        self.phone.turn("Ile kosztuje?")
        self.session.wait()
        self.phone.turn("Długa?")
        self.assertEqual(self.phone.read_turn(), "")
        self.assertIn("Długa?", self.session.wait())
        long_text = "a" * 60000
        reply = self.pool.submit(self.session.answer, 3, long_text)
        self.assertEqual(self.phone.read_turn(), long_text)
        self.phone.close()
        reply.result(timeout=10)
        for path in self.directory.iterdir():
            content = path.read_text(encoding="utf-8")
            for secret in ("a" * 100, "Długa", "Ile kosztuje"):
                self.assertNotIn(secret, content, path.name)

    def test_answer_to_a_closed_turn_becomes_a_later_text(self) -> None:
        self.session.wait(0)
        (self.directory / "closed-2").write_text("", encoding="utf-8")
        (self.directory / "turn-3").write_text("Owner: Dobra.", encoding="utf-8")
        self.assertIn("Dobra.", self.session.answer(2, "Gwarancja to pięć lat."))
        with mock.patch.dict(os.environ, {bridge.BRIDGE_DIR_ENV: str(self.directory)}):
            self.assertEqual(
                [path.read_text(encoding="utf-8") for path in bridge.pending_later()],
                ["Gwarancja to pięć lat."],
            )
        self.assertIn("Not done", self.session.later('@@{"name":"end_call"}'))
        self.phone.close()
        self.assertIn(
            "He did not hear this sentence of yours: Gwarancja to pięć lat.",
            self.session.wait(3),
        )
        self.assertIn("Not said", self.session.later("Jeszcze jedno."))

    def _ask_permission(self) -> None:
        question = {"id": "req-1", "kind": "delete", "description": "Usuwam katalog build."}
        (self.directory / bridge.PERMISSION_QUESTION).write_text(json.dumps(question), encoding="utf-8")

    def _answer_permission(self) -> None:
        answer = {"id": "req-1", "allowed": True, "reason": "yes"}
        (self.directory / bridge.PERMISSION_ANSWER).write_text(json.dumps(answer), encoding="utf-8")

    def _pending_later(self) -> list[str]:
        with mock.patch.dict(os.environ, {bridge.BRIDGE_DIR_ENV: str(self.directory)}):
            return [path.read_text(encoding="utf-8") for path in bridge.pending_later()]

    def test_permission_question_closes_the_turn_and_the_answer_goes_out_later(self) -> None:
        self.session.wait(0)
        self.phone.turn("Usuń build.")
        self.session.wait()
        self._ask_permission()
        # The turn ends at once: the question is read while no reply of the model is waiting to finish.
        self.assertEqual(self.pool.submit(self.phone.read_turn).result(timeout=10), "")
        self.assertTrue((self.directory / "closed-2").exists())
        answer = self.pool.submit(self.session.answer, 2, "Katalog usunięty.")
        self._answer_permission()
        self.phone.turn("Dzięki.")
        self.assertIn("Dzięki.", answer.result(timeout=10))
        self.assertEqual(self._pending_later(), ["Katalog usunięty."])
        self.phone.close()

    def test_sentences_not_said_before_a_question_go_out_later_in_order(self) -> None:
        self.session.wait(0)
        self._ask_permission()
        (self.directory / "part-2-1").write_text("Sprawdzam.", encoding="utf-8")
        (self.directory / "answer-2").write_text("Gotowe.", encoding="utf-8")
        self.phone.turn("Usuń build.")
        self.assertEqual(self.pool.submit(self.phone.read_turn).result(timeout=10), "")
        self.assertEqual(self._pending_later(), ["Sprawdzam.", "Gotowe."])
        self.assertFalse((self.directory / "answer-2").exists())
        self.phone.close()

    def test_tool_call_left_unsaid_before_a_question_is_not_read_later(self) -> None:
        self.session.wait(0)
        self._ask_permission()
        (self.directory / "answer-2").write_text(END_CALL, encoding="utf-8")
        self.phone.turn("Usuń build.")
        self.assertEqual(self.pool.submit(self.phone.read_turn).result(timeout=10), "")
        self.assertEqual(self._pending_later(), [])
        self.phone.close()


class BridgeStateTest(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        patch = mock.patch.dict(os.environ, {bridge.BRIDGE_DIR_ENV: str(self.directory)})
        patch.start()
        self.addCleanup(patch.stop)

    def test_timings_are_the_ones_of_the_source(self) -> None:
        self.assertEqual(
            (bridge.STEP_S, bridge.WAIT_S, bridge.ANNOUNCE_AFTER_S, bridge.ANNOUNCE_EVERY_S),
            (0.05, 240, 6.0, 30.0),
        )
        self.assertEqual((bridge.NO_PICKUP_S, bridge.TURN_END_S), (60.0, 200.0))

    def test_busy_session_is_not_gone(self) -> None:
        (self.directory / "taken-2").write_text("", encoding="utf-8")
        self.assertTrue(bridge._session_working(1))
        (self.directory / "given-2").write_text("", encoding="utf-8")
        self.assertFalse(bridge._session_working(1))

    def test_missing_directory_setting_stops_with_its_name(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=True), self.assertRaisesRegex(SystemExit, bridge.BRIDGE_DIR_ENV):
            bridge._dir()

    def test_language_comes_from_the_runtime_file_without_the_variable(self) -> None:
        runtime = self.directory / "runtime.json"
        runtime.write_text(json.dumps({"language": "en-US"}), encoding="utf-8")
        with mock.patch.dict(os.environ, {config.RUNTIME_ENV: str(runtime)}, clear=True):
            self.assertEqual(bridge._language().code, "en")


class IncomingClaimTest(unittest.TestCase):
    """The claim of an incoming call: one at a time, refused while a call runs, taken over from a process that is gone.
    Only the owner of a claim or a mark removes it."""

    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        patch = mock.patch.dict(os.environ, {bridge.BRIDGE_DIR_ENV: str(self.directory)})
        patch.start()
        self.addCleanup(patch.stop)

    def _other_process(self) -> int:
        """The pid of a live process that is not this one."""
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])

        def stop() -> None:
            child.kill()
            child.wait()

        self.addCleanup(stop)
        return child.pid

    def _gone_pid(self) -> int:
        """The pid of a process that has ended."""
        process = subprocess.Popen([sys.executable, "-c", "pass"])
        process.wait()
        return process.pid

    def _names(self) -> list[str]:
        return sorted(path.name for path in self.directory.iterdir())

    def test_a_second_claim_is_refused_and_writes_nothing(self) -> None:
        self.assertTrue(bridge.claim_incoming())
        before = self._names()
        self.assertFalse(bridge.claim_incoming())
        self.assertEqual(self._names(), before)
        claim = self.directory / bridge.INCOMING_CLAIM
        self.assertEqual(claim.read_text(encoding="utf-8"), str(os.getpid()))

    def test_a_claim_of_a_live_process_refuses_and_is_not_touched(self) -> None:
        other = self._other_process()
        claim = self.directory / bridge.INCOMING_CLAIM
        claim.write_text(str(other), encoding="utf-8")
        self.assertFalse(bridge.claim_incoming())
        self.assertEqual(claim.read_text(encoding="utf-8"), str(other))
        self.assertEqual(self._names(), [bridge.INCOMING_CLAIM])

    def test_an_outgoing_call_in_progress_refuses_the_claim(self) -> None:
        (self.directory / "call").write_text(str(self._other_process()), encoding="utf-8")
        self.assertFalse(bridge.claim_incoming())
        self.assertFalse((self.directory / bridge.INCOMING_CLAIM).exists())

    def test_a_call_or_claim_of_a_process_that_is_gone_does_not_block(self) -> None:
        gone = str(self._gone_pid())
        (self.directory / "call").write_text(gone, encoding="utf-8")
        (self.directory / bridge.INCOMING_CLAIM).write_text(gone, encoding="utf-8")
        self.assertTrue(bridge.claim_incoming())
        self.assertEqual((self.directory / bridge.INCOMING_CLAIM).read_text(encoding="utf-8"), str(os.getpid()))
        self.assertEqual(self._names(), ["call", bridge.INCOMING_CLAIM])

    def test_the_owner_removes_its_own_claim_and_mark(self) -> None:
        token = bridge.claim_incoming()
        assert token is not None
        bridge.mark_incoming_call()
        bridge.unmark_incoming_call()
        bridge.release_incoming_claim(token)
        self.assertEqual(self._names(), [])

    def test_a_claim_is_given_back_once_and_only_by_the_call_that_took_it(self) -> None:
        first = bridge.claim_incoming()
        assert first is not None
        bridge.release_incoming_claim(first)
        second = bridge.claim_incoming()
        assert second is not None
        # The first call's second release finds a claim of another call: that claim stays.
        bridge.release_incoming_claim(first)
        self.assertEqual((self.directory / bridge.INCOMING_CLAIM).read_text(encoding="utf-8"), str(os.getpid()))
        bridge.release_incoming_claim(second)
        self.assertEqual(self._names(), [])

    def test_a_claim_is_taken_on_a_file_system_without_hard_links(self) -> None:
        with mock.patch("os.link", side_effect=OSError(errno.EPERM, "no hard links")):
            token = bridge.claim_incoming()
        self.assertIsNotNone(token)
        self.assertEqual((self.directory / bridge.INCOMING_CLAIM).read_text(encoding="utf-8"), str(os.getpid()))
        self.assertEqual(self._names(), [bridge.INCOMING_CLAIM])

    def test_a_claim_is_linked_from_a_working_file_named_by_its_token(self) -> None:
        linked: list[str] = []
        real_link = os.link

        def link(source, target):
            linked.append(Path(source).name)
            real_link(source, target)

        with mock.patch("os.link", side_effect=link):
            token = bridge.claim_incoming()
        self.assertEqual(linked, [f".{bridge.INCOMING_CLAIM}.{token}"])
        self.assertEqual(self._names(), [bridge.INCOMING_CLAIM])

    def test_a_file_that_exists_is_not_replaced_and_no_exclusive_create_follows(self) -> None:
        path = self.directory / bridge.INCOMING_CLAIM
        path.write_text("other", encoding="utf-8")
        with mock.patch.object(bridge, "_create_exclusive_in_place", side_effect=AssertionError("exclusive create")):
            self.assertFalse(bridge._create_exclusive(path, "1", "token-1"))
        self.assertEqual(path.read_text(encoding="utf-8"), "other")
        self.assertEqual(self._names(), [bridge.INCOMING_CLAIM])

    def test_a_failed_claim_write_leaves_no_working_file(self) -> None:
        with (
            mock.patch("os.link", side_effect=OSError(errno.EPERM, "no hard links")),
            mock.patch.object(bridge, "_create_exclusive_in_place", side_effect=OSError(errno.ENOSPC, "no space")),
            self.assertRaises(OSError),
        ):
            bridge.claim_incoming()
        self.assertEqual(self._names(), [])

    def test_a_claim_and_a_mark_of_another_process_stay(self) -> None:
        token = bridge.claim_incoming()
        assert token is not None
        other = str(self._other_process())
        claim = self.directory / bridge.INCOMING_CLAIM
        mark = self.directory / bridge.INCOMING_CALL
        # The claim of our token now names another process: giving the token back must not remove it.
        claim.write_text(other, encoding="utf-8")
        mark.write_text(other, encoding="utf-8")
        bridge.release_incoming_claim(token)
        bridge.release_incoming_claim("token-of-another-call")
        bridge.unmark_incoming_call()
        self.assertEqual(claim.read_text(encoding="utf-8"), other)
        self.assertEqual(mark.read_text(encoding="utf-8"), other)


if __name__ == "__main__":
    unittest.main()
