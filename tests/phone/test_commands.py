"""Tests for commands.py. Run from the repository root: python3 -m unittest discover tests/phone"""

from __future__ import annotations

import json
import os
import shutil
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "scripts", "phone"))

import commands  # noqa: E402
import lang  # noqa: E402
import send  # noqa: E402
from commands import DUPLICATE_WINDOW_S, RESULT_MAX, Commands, clip_result  # noqa: E402
from consent import Consent  # noqa: E402

SESSION = "session-one"
NAME = "Porządki"
TEXT = "Uruchom testy modułu i napisz wynik."
REST = "Reszta jest w sesji."
SPOKEN = 1000.0
ON_WINDOWS = sys.platform == "win32"


class FakeClock:
    def __init__(self, now: float = SPOKEN) -> None:
        self.now = now

    def __call__(self) -> float:
        return self.now


class CommandsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.root = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
        self.clock = FakeClock()
        self.consent = Consent("pl-PL", clock=self.clock)
        self.commands = self.fresh()
        self.texts = lang.load("pl-PL")
        patcher = mock.patch.object(send, "start", side_effect=self._start)
        self.start_mock = patcher.start()
        self.addCleanup(patcher.stop)
        self.procs: list[mock.Mock] = []

    def fresh(self) -> Commands:
        """A Commands object as after a restart: same folder, nothing kept in memory."""
        return Commands("pl-PL", Path(self.root) / "commands", self.consent, clock=self.clock)

    def _start(self, folder: Path) -> mock.Mock:
        proc = mock.Mock()
        proc.poll.return_value = None
        self.procs.append(proc)
        return proc

    @property
    def folder(self) -> Path:
        return Path(self.start_mock.call_args.args[0])

    def ask(self, text: str = TEXT, working: bool = False):
        start = self.commands.request(SESSION, NAME, text, working)
        if start.asked:
            self.consent.question_spoken()
        return start

    def answer(self, utterance: str, delay: float = 1.0):
        decision = self.consent.answer(utterance, started=self.clock.now + delay)
        self.assertIsNotNone(decision)
        return self.commands.decided(decision)

    def sender_writes(self, state: str, **extra) -> None:
        send.write_private(self.folder / send.STATUS_FILE, json.dumps({"state": state, **extra}))

    def write_result(self, text: str) -> None:
        send.write_private(self.folder / send.RESULT_FILE, json.dumps({"result": text}))

    def spoken(self, commands: Commands | None = None) -> list[str]:
        """Collects the outcomes, marks them as said, and returns the sentences."""
        owner = commands or self.commands
        pairs = owner.collect()
        for folder, sentence in pairs:
            owner.told(folder, sentence)
        return [sentence for _, sentence in pairs]

    def folders(self) -> list[str]:
        root = Path(self.root) / "commands"
        return sorted(p.name for p in root.iterdir()) if root.is_dir() else []

    def test_yes_sends_and_speaks_the_result(self):
        self.assertTrue(self.ask().asked)
        self.assertEqual(self.answer("tak"), self.texts.text("send_started", name=NAME))
        self.assertEqual(self.start_mock.call_count, 1)
        self.assertEqual(self.spoken(), [])
        self.write_result("Wszystkie testy przeszły.")
        self.assertEqual(
            self.spoken(), [self.texts.text("send_result", name=NAME, result="Wszystkie testy przeszły.")]
        )
        self.assertEqual(self.spoken(), [])

    def test_only_a_yes_sends_a_refusal_sends_nothing(self):
        self.ask()
        self.assertIsNone(self.answer("nie"))
        self.start_mock.assert_not_called()
        self.assertEqual(self.folders(), [])

    def test_hangup_before_consent_is_said_in_the_next_call(self):
        self.ask()
        self.assertIsNone(self.commands.decided(self.consent.cancel("hangup")))
        self.start_mock.assert_not_called()
        restarted = self.fresh()
        self.assertEqual(self.spoken(restarted), [self.texts.text("send_hangup", name=NAME)])
        self.assertEqual(self.spoken(restarted), [])
        self.start_mock.assert_not_called()

    def test_second_command_waits_for_the_first_one(self):
        self.ask()
        second = self.ask("Inne polecenie.")
        self.assertFalse(second.asked)
        self.assertEqual(second.text, self.texts.text("send_consent_busy", name=NAME))
        self.assertEqual(len(self.folders()), 1)

    def test_same_command_to_same_session_is_not_sent_twice_within_10_minutes(self):
        self.ask()
        self.answer("tak")
        self.clock.now += DUPLICATE_WINDOW_S - 1
        again = self.ask()
        self.assertFalse(again.asked)
        self.assertEqual(again.text, self.texts.text("send_duplicate", name=NAME))
        self.clock.now += 1
        self.assertTrue(self.ask().asked)

    def test_a_different_text_to_the_same_session_is_not_a_repeat(self):
        self.ask()
        self.answer("tak")
        self.assertTrue(self.ask("Zupełnie inne polecenie.").asked)

    def test_busy_session_gets_no_command(self):
        start = self.ask(working=True)
        self.assertFalse(start.asked)
        self.assertEqual(start.text, self.texts.text("send_busy", name=NAME))
        self.assertFalse(self.consent.pending())
        self.start_mock.assert_not_called()

    def test_empty_text_and_bad_address_are_refused(self):
        with self.assertRaises(ValueError):
            self.commands.request(SESSION, NAME, "   ", False)
        with self.assertRaises(ValueError):
            self.commands.request("-rm", NAME, TEXT, False)

    def test_question_names_the_session_and_the_text(self):
        start = self.ask()
        self.assertIn(NAME, start.text)
        self.assertIn(TEXT, start.text)

    def test_command_text_is_not_in_the_arguments_of_the_sender(self):
        self.ask()
        self.answer("tak")
        self.assertEqual(len(self.start_mock.call_args.args), 1)
        self.assertNotIn(TEXT, str(self.start_mock.call_args))
        self.assertEqual((self.folder / send.BODY_FILE).read_text(encoding="utf-8"), TEXT)

    @unittest.skipIf(ON_WINDOWS, "POSIX file modes")
    def test_command_and_metadata_files_are_0600(self):
        self.ask()
        self.answer("tak")
        for name in (send.BODY_FILE, send.META_FILE):
            self.assertEqual(stat.S_IMODE(os.stat(self.folder / name).st_mode), 0o600)

    @unittest.skipIf(ON_WINDOWS, "POSIX file modes")
    def test_commands_folder_is_0700(self):
        self.ask()
        self.assertEqual(stat.S_IMODE(os.stat(Path(self.root) / "commands").st_mode), 0o700)

    def test_sender_that_cannot_start_says_not_sent(self):
        self.ask()
        self.start_mock.side_effect = OSError("no interpreter")
        self.assertEqual(self.answer("tak"), self.texts.text("send_not_sent", name=NAME))
        self.assertEqual(self.folders(), [])

    def test_sender_that_did_not_reach_the_session_says_not_sent(self):
        self.ask()
        self.answer("tak")
        self.sender_writes("nie_wyslano")
        self.assertEqual(self.spoken(), [self.texts.text("send_not_sent", name=NAME)])

    def test_turn_ended_without_result_is_said_once(self):
        self.ask()
        self.answer("tak")
        self.sender_writes("bez_wyniku")
        self.assertEqual(self.spoken(), [self.texts.text("send_no_result", name=NAME)])
        self.assertEqual(self.spoken(), [])

    def test_no_result_is_said_once_and_a_later_result_comes_back(self):
        self.ask()
        self.answer("tak")
        self.sender_writes("bez_wyniku")
        self.assertEqual(self.spoken(), [self.texts.text("send_no_result", name=NAME)])
        self.write_result("Po czasie.")
        self.assertEqual(self.spoken(), [self.texts.text("send_result", name=NAME, result="Po czasie.")])
        self.assertEqual(self.spoken(self.fresh()), [])

    def test_blocked_session_is_said_once_and_the_result_comes_back(self):
        self.ask()
        self.answer("tak")
        self.sender_writes("blokada")
        self.assertEqual(self.spoken(), [self.texts.text("send_blocked", name=NAME)])
        self.assertEqual(self.spoken(), [])
        self.write_result("Tak.")
        self.assertEqual(self.spoken(), [self.texts.text("send_result", name=NAME, result="Tak.")])

    def test_empty_result_file_is_no_result(self):
        self.ask()
        self.answer("tak")
        self.sender_writes("bez_wyniku")
        self.spoken()
        send.write_private(self.folder / send.RESULT_FILE, json.dumps({"result": "  "}))
        self.assertEqual(self.spoken(), [])

    def test_sender_that_died_after_sending_says_lost(self):
        self.ask()
        self.answer("tak")
        self.sender_writes("wyslane", pid=12345)
        self.procs[-1].poll.return_value = 0
        self.assertEqual(self.spoken(), [self.texts.text("send_lost", name=NAME)])

    def test_after_restart_a_dead_sender_with_pid_is_lost(self):
        self.ask()
        self.answer("tak")
        self.sender_writes("wyslane", pid=12345)
        with mock.patch.object(commands, "pid_alive", return_value=False):
            self.assertEqual(self.spoken(self.fresh()), [self.texts.text("send_lost", name=NAME)])

    def test_after_restart_a_live_sender_is_not_collected(self):
        self.ask()
        self.answer("tak")
        self.sender_writes("wyslane", pid=12345)
        with mock.patch.object(commands, "pid_alive", return_value=True):
            self.assertEqual(self.spoken(self.fresh()), [])

    def test_sender_that_ended_without_state_or_pid_did_not_start(self):
        self.ask()
        self.answer("tak")
        self.assertEqual(self.spoken(), [])
        self.procs[-1].poll.return_value = 1
        self.assertEqual(self.spoken(), [self.texts.text("send_not_sent", name=NAME)])

    def test_after_restart_without_pid_the_sender_did_not_start(self):
        self.ask()
        self.answer("tak")
        self.assertEqual(self.spoken(self.fresh()), [self.texts.text("send_not_sent", name=NAME)])

    def test_result_written_before_restart_is_said_in_the_next_call(self):
        self.ask()
        self.answer("tak")
        self.write_result("OK")
        restarted = self.fresh()
        self.assertEqual(self.spoken(restarted), [self.texts.text("send_result", name=NAME, result="OK")])
        self.assertEqual(self.spoken(restarted), [])

    def test_interrupted_question_drops_the_command(self):
        self.ask()
        self.assertIsNone(self.commands.decided(self.consent.cancel("interrupted")))
        self.assertEqual(self.folders(), [])
        self.start_mock.assert_not_called()

    def test_question_not_read_aloud_drops_the_command(self):
        start = self.commands.request(SESSION, NAME, TEXT, False)
        self.assertTrue(start.asked)
        self.assertIsNone(self.answer("tak", delay=0.0))
        self.assertEqual(self.folders(), [])
        self.start_mock.assert_not_called()

    def test_answer_after_30_seconds_drops_the_command(self):
        self.ask()
        self.assertIsNone(self.answer("tak", delay=31.0))
        self.assertEqual(self.folders(), [])
        self.start_mock.assert_not_called()

    def test_answer_exactly_30_seconds_after_the_question_still_counts(self):
        self.ask()
        self.assertEqual(self.answer("tak", delay=30.0), self.texts.text("send_started", name=NAME))

    def test_after_a_timeout_a_new_command_can_be_asked(self):
        self.ask()
        self.answer("tak", delay=31.0)
        self.assertTrue(self.ask().asked)

    def test_long_result_is_clipped_at_the_end_of_a_sentence(self):
        self.ask()
        self.answer("tak")
        self.write_result("Pierwsze zdanie jest krótkie. " + "słowo " * 100)
        (sentence,) = self.spoken()
        self.assertEqual(
            sentence,
            self.texts.text("send_result", name=NAME, result="Pierwsze zdanie jest krótkie. " + REST),
        )


class ClipResultTest(unittest.TestCase):
    def test_short_result_is_unchanged(self):
        self.assertEqual(clip_result("Gotowe.\nDwa wiersze.", REST), "Gotowe.\nDwa wiersze.")

    def test_cut_at_the_end_of_a_sentence_within_the_limit(self):
        text = "Jedno zdanie. " + "x" * 290 + ". Ogon."
        clipped = clip_result(text, REST)
        self.assertLessEqual(len(clipped), RESULT_MAX)
        self.assertEqual(clipped, "Jedno zdanie. " + REST)

    def test_without_a_sentence_end_cut_at_a_word(self):
        clipped = clip_result("słowo " * 100, REST)
        self.assertLessEqual(len(clipped), RESULT_MAX)
        self.assertEqual(clipped, " ".join(["słowo"] * 46) + " " + REST)

    def test_without_a_space_cut_hard(self):
        clipped = clip_result("a" * 500, REST)
        self.assertEqual(clipped, "a" * (RESULT_MAX - len(REST) - 1) + " " + REST)


class PidTest(unittest.TestCase):
    @unittest.skipIf(ON_WINDOWS, "POSIX process check")
    def test_own_process_is_alive(self):
        self.assertTrue(commands.pid_alive(os.getpid()))

    def test_windows_uses_its_own_check(self):
        with (
            mock.patch.object(commands.sys, "platform", "win32"),
            mock.patch.object(commands, "_pid_alive_windows", return_value=True) as windows,
        ):
            self.assertTrue(commands.pid_alive(4321))
        windows.assert_called_once_with(4321)


if __name__ == "__main__":
    unittest.main()
