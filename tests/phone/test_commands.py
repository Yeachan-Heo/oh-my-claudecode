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
from commands import COMMAND_MAX, DUPLICATE_WINDOW_S, RESULT_MAX, Commands, clip_result  # noqa: E402
from consent import Consent  # noqa: E402

SESSION = "session-one"
NAME = "Porządki"
TEXT = "Uruchom testy modułu i napisz wynik."
REST = "Reszta jest w sesji."
SPOKEN = 1000.0
OTHER_PID = 424242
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

    def fresh_in(self, language: str) -> tuple[Commands, Consent]:
        consent = Consent(language, clock=self.clock)
        return Commands(language, Path(self.root) / language, consent, clock=self.clock), consent

    def _start(self, folder: Path) -> mock.Mock:
        proc = mock.Mock()
        proc.poll.return_value = None
        self.procs.append(proc)
        return proc

    @property
    def folder(self) -> Path:
        return Path(self.start_mock.call_args.args[0])

    def ask(self, text: str = TEXT, refusal: str | None = None):
        start = self.commands.request(SESSION, NAME, text, refusal)
        if start.asked:
            self.consent.question_spoken()
        return start

    def decide(self, utterance: str, delay: float = 1.0) -> commands.Decided:
        decision = self.consent.answer(utterance, started=self.clock.now + delay)
        self.assertIsNotNone(decision)
        return self.commands.decided(decision)

    def answer(self, utterance: str, delay: float = 1.0) -> str | None:
        return self.decide(utterance, delay).text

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
        return sorted(p.name for p in root.iterdir() if p.is_dir()) if root.is_dir() else []

    def root_entries(self) -> list[str]:
        root = Path(self.root) / "commands"
        return sorted(p.name for p in root.iterdir()) if root.is_dir() else []

    def status_of(self) -> dict:
        (folder,) = self.folders()
        return json.loads((Path(self.root) / "commands" / folder / send.STATUS_FILE).read_text(encoding="utf-8"))

    def set_owner(self, owner: dict) -> None:
        (folder,) = self.folders()
        path = Path(self.root) / "commands" / folder / send.STATUS_FILE
        send.write_private(path, json.dumps({"state": "czeka", "owner": owner}))

    def test_yes_sends_and_speaks_the_result(self):
        self.assertTrue(self.ask().asked)
        self.assertEqual(self.decide("tak"), commands.Decided(self.texts.text("send_started", name=NAME), True))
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
        self.assertEqual(self.spoken(), [self.texts.text("send_refused")])
        self.assertEqual(self.folders(), [])

    def test_hangup_before_consent_is_said_in_the_next_call(self):
        self.ask()
        self.assertIsNone(self.commands.decided(self.consent.cancel("hangup")).text)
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
        start = self.ask(refusal="busy")
        self.assertFalse(start.asked)
        self.assertEqual(start.text, self.texts.text("send_busy", name=NAME))
        self.assertFalse(self.consent.pending())
        self.start_mock.assert_not_called()

    def test_every_refusal_code_says_its_reason_in_both_packs(self):
        # The codes of State.refusal() and send.check(), each with the sentence that says why nothing is sent.
        reasons = {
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
        for language in ("pl-PL", "en-US"):
            owner, consent = self.fresh_in(language)
            pack = lang.load(language)
            for code, key in reasons.items():
                with self.subTest(language=language, code=code):
                    start = owner.request(SESSION, NAME, TEXT, code)
                    self.assertFalse(start.asked)
                    self.assertEqual(start.text, pack.text(key, name=NAME))
                    self.assertFalse(consent.pending())
        self.start_mock.assert_not_called()

    def test_unknown_refusal_code_is_refused_as_a_failed_check(self):
        start = self.ask(refusal="something_new")
        self.assertFalse(start.asked)
        self.assertEqual(start.text, self.texts.text("send_refused_check_failed", name=NAME))
        self.assertFalse(self.consent.pending())
        self.start_mock.assert_not_called()

    def test_empty_text_and_bad_address_are_refused(self):
        with self.assertRaises(ValueError):
            self.commands.request(SESSION, NAME, "   ", None)
        with self.assertRaises(ValueError):
            self.commands.request("-rm", NAME, TEXT, None)

    def test_question_names_the_session_and_the_text(self):
        start = self.ask()
        self.assertIn(NAME, start.text)
        self.assertIn(TEXT, start.text)

    def test_body_keeps_the_command_as_said_and_the_question_reads_it(self):
        start = self.ask("Poluzuj rozmowę")
        (folder,) = self.folders()
        body = (Path(self.root) / "commands" / folder / send.BODY_FILE).read_text(encoding="utf-8")
        self.assertEqual(body, "Poluzuj rozmowę.")
        self.assertIn(self.texts.text("command_description", name=NAME, text="Poluzuj rozmowę."), start.text)

    def test_underscores_are_read_as_words_and_the_session_gets_the_command_as_said(self):
        text = "Popraw `src/__tests__/foo` i zmień __init__.py."
        start = self.ask(text)
        self.assertTrue(start.asked)
        spoken = self.commands.speech(text)
        self.assertIn(spoken, start.text)
        self.assertNotIn("_", spoken)
        self.assertNotIn("`", spoken)
        (folder,) = self.folders()
        body = (Path(self.root) / "commands" / folder / send.BODY_FILE).read_text(encoding="utf-8")
        self.assertEqual(body, text)

    def test_speech_differs_from_the_command_only_in_underscores_and_grave_accents(self):
        word = self.texts.text("underscore")
        text = "Popraw `src/__tests__/foo` i zmień __init__.py."
        spoken = self.commands.speech(text)
        without_words = spoken.replace(word, "").replace(" ", "")
        self.assertEqual(without_words, text.replace("`", "").replace("_", "").replace(" ", ""))
        self.assertEqual(self.commands.speech("Poluzuj rozmowę."), "Poluzuj rozmowę.")

    def test_command_of_the_limit_is_asked_whole_in_both_packs(self):
        words = {
            "pl-PL": "Uruchom testy modułu i napisz wynik, a potem podsumuj zmiany. ",
            "en-US": "Run the module tests and write the result, then sum up the changes. ",
        }
        for language, sentence in words.items():
            with self.subTest(language=language):
                text = (sentence * 20)[: COMMAND_MAX - 1] + "."
                self.assertEqual(len(text), COMMAND_MAX)
                owner, _ = self.fresh_in(language)
                start = owner.request(SESSION, NAME, text, None)
                self.assertTrue(start.asked)
                self.assertIn(text, start.text)

    def test_command_over_the_limit_is_refused_with_a_reason_not_cut(self):
        for language in ("pl-PL", "en-US"):
            with self.subTest(language=language):
                owner, consent = self.fresh_in(language)
                start = owner.request(SESSION, NAME, "a" * COMMAND_MAX + ".", None)
                self.assertFalse(start.asked)
                self.assertEqual(start.text, lang.load(language).text("send_too_long"))
                self.assertFalse(consent.pending())

    def test_question_records_its_owner_the_call_process(self):
        self.ask()
        self.assertEqual(self.status_of()["owner"]["pid"], os.getpid())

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
        self.assertEqual(self.decide("tak"), commands.Decided(self.texts.text("send_not_sent", name=NAME), False))
        self.assertEqual(self.folders(), [])

    def test_sender_that_did_not_reach_the_session_says_not_sent(self):
        self.ask()
        self.answer("tak")
        self.sender_writes("nie_wyslano")
        self.assertEqual(self.spoken(), [self.texts.text("send_not_sent", name=NAME)])
        self.assertEqual(self.folders(), [])

    def test_turn_ended_without_result_is_said_once(self):
        self.ask()
        self.answer("tak")
        self.sender_writes("bez_wyniku")
        self.assertEqual(self.spoken(), [self.texts.text("send_result_empty", name=NAME)])
        self.assertEqual(self.spoken(), [])

    def test_turn_without_result_is_not_said_as_still_working(self):
        self.ask()
        self.answer("tak")
        self.sender_writes("bez_wyniku")
        (sentence,) = self.spoken()
        self.assertEqual(sentence, self.texts.text("send_result_empty", name=NAME))
        self.assertNotIn("pracuje", sentence)

    def test_no_result_is_said_once_and_a_later_result_comes_back(self):
        self.ask()
        self.answer("tak")
        self.sender_writes("bez_wyniku")
        self.assertEqual(self.spoken(), [self.texts.text("send_result_empty", name=NAME)])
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

    def test_blocked_command_keeps_its_folder_until_the_result(self):
        self.ask()
        self.answer("tak")
        self.sender_writes("blokada")
        self.spoken()
        self.assertEqual(len(self.folders()), 1)

    def test_empty_result_file_is_no_result(self):
        self.ask()
        self.answer("tak")
        send.write_private(self.folder / send.RESULT_FILE, json.dumps({"result": "  "}))
        self.assertEqual(self.spoken(), [])

    def test_sender_that_died_after_sending_says_lost(self):
        self.ask()
        self.answer("tak")
        self.sender_writes("wyslane", pid=12345)
        self.procs[-1].poll.return_value = 0
        self.assertEqual(self.spoken(), [self.texts.text("send_lost", name=NAME)])

    def test_lost_folder_said_before_stays_for_a_late_result(self):
        self.ask()
        self.answer("tak")
        self.sender_writes("utracono")
        send.write_private(self.folder / send.SAID_FILE, self.texts.text("send_lost", name=NAME))
        self.assertEqual(self.spoken(), [])
        self.assertEqual(len(self.folders()), 1)

    def test_lost_command_keeps_its_folder_until_a_late_result(self):
        self.ask()
        self.answer("tak")
        self.sender_writes("utracono")
        self.assertEqual(self.spoken(), [self.texts.text("send_lost", name=NAME)])
        self.assertEqual(len(self.folders()), 1)
        self.write_result("Jednak wyszło.")
        self.assertEqual(self.spoken(), [self.texts.text("send_result", name=NAME, result="Jednak wyszło.")])
        self.assertEqual(self.folders(), [])

    def test_result_that_came_while_the_old_sentence_was_spoken_is_kept(self):
        self.ask()
        self.answer("tak")
        self.sender_writes("bez_wyniku")
        ((folder, sentence),) = self.commands.collect()
        self.write_result("Po czasie.")
        self.commands.told(folder, sentence)
        self.assertEqual(self.folders(), [folder])
        self.assertEqual(self.spoken(), [self.texts.text("send_result", name=NAME, result="Po czasie.")])
        self.assertEqual(self.folders(), [])

    def test_told_for_a_folder_that_is_gone_returns_quietly(self):
        self.commands.told("command-gone", self.texts.text("send_lost", name=NAME))
        self.assertEqual(self.folders(), [])

    def test_refusal_left_by_an_earlier_call_is_dropped_by_the_next_question(self):
        self.ask()
        self.answer("nie")
        restarted = self.fresh()
        self.assertTrue(restarted.request(SESSION, NAME, "Inne polecenie.", None).asked)
        self.consent.question_spoken()
        self.assertEqual(self.status_of()["state"], "czeka")
        self.assertEqual(self.spoken(restarted), [])

    def test_a_new_question_drops_the_refused_commands(self):
        self.ask()
        self.answer("nie")
        (refused,) = self.folders()
        self.assertTrue(self.ask().asked)
        (asked,) = self.folders()
        self.assertNotEqual(asked, refused)
        self.answer("tak")
        self.write_result("Gotowe.")
        self.assertEqual(self.spoken(), [self.texts.text("send_result", name=NAME, result="Gotowe.")])

    def test_waiting_command_is_dropped_a_week_after_it_was_sent(self):
        for state in ("blokada", "bez_wyniku"):
            with self.subTest(state=state):
                self.clock.now = SPOKEN
                self.ask(f"Polecenie {state}.")
                self.answer("tak")
                self.sender_writes(state)
                self.assertEqual(len(self.spoken()), 1)
                self.clock.now += commands.RESULT_WAIT_S - 1
                self.assertEqual(self.spoken(), [])
                self.assertEqual(len(self.folders()), 1)
                self.clock.now += 1
                self.assertEqual(self.spoken(), [])
                self.assertEqual(self.folders(), [])

    def test_waiting_command_never_said_is_said_once_a_week_after_it_was_sent(self):
        for state in ("blokada", "bez_wyniku"):
            with self.subTest(state=state):
                self.clock.now = SPOKEN
                self.ask(f"Polecenie {state}.")
                self.answer("tak")
                self.sender_writes(state)
                self.clock.now += commands.RESULT_WAIT_S
                self.assertEqual(len(self.spoken()), 1)
                self.assertEqual(len(self.folders()), 1)
                self.assertEqual(self.spoken(), [])
                self.assertEqual(self.folders(), [])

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

    def test_interrupted_question_says_why_and_drops_the_command(self):
        self.ask()
        self.assertIsNone(self.commands.decided(self.consent.cancel("interrupted")).text)
        self.start_mock.assert_not_called()
        self.assertEqual(self.spoken(), [self.texts.text("consent_reason_interrupted")])
        self.assertEqual(self.folders(), [])

    def test_question_not_read_aloud_says_why_and_drops_the_command(self):
        start = self.commands.request(SESSION, NAME, TEXT, None)
        self.assertTrue(start.asked)
        self.assertIsNone(self.answer("tak", delay=0.0))
        self.start_mock.assert_not_called()
        self.assertEqual(self.spoken(), [self.texts.text("consent_reason_early")])
        self.assertEqual(self.folders(), [])

    def test_answer_after_30_seconds_says_the_timeout_and_drops_the_command(self):
        self.ask()
        self.assertIsNone(self.answer("tak", delay=31.0))
        self.start_mock.assert_not_called()
        self.assertEqual(self.spoken(), [self.texts.text("consent_reason_timeout")])
        self.assertEqual(self.folders(), [])

    def test_answer_exactly_30_seconds_after_the_question_still_counts(self):
        self.ask()
        self.assertEqual(self.answer("tak", delay=30.0), self.texts.text("send_started", name=NAME))

    def test_after_a_timeout_a_new_command_can_be_asked(self):
        self.ask()
        self.answer("tak", delay=31.0)
        self.assertTrue(self.ask().asked)

    def test_every_refusal_before_the_sending_says_its_reason(self):
        cases = (
            ("nie", 1.0, self.texts.text("send_refused")),
            ("tak", -1.0, self.texts.text("consent_reason_early")),
        )
        for utterance, delay, sentence in cases:
            with self.subTest(utterance=utterance, delay=delay):
                self.ask()
                self.assertIsNone(self.answer(utterance, delay=delay))
                self.assertEqual(self.spoken(), [sentence])
                self.assertEqual(self.folders(), [])

    def test_refused_command_leaves_no_shortcut(self):
        self.ask()
        self.answer("nie")
        self.spoken()
        self.assertEqual(self.root_entries(), [])
        self.assertTrue(self.ask().asked)

    def test_finished_command_leaves_only_a_shortcut(self):
        self.ask()
        self.answer("tak")
        self.write_result("Gotowe.")
        self.assertEqual(self.spoken(), [self.texts.text("send_result", name=NAME, result="Gotowe.")])
        self.assertEqual(self.folders(), [])
        (shortcut,) = self.root_entries()
        self.assertTrue(shortcut.startswith("sent-"))

    def test_duplicate_is_still_refused_after_the_folder_is_gone(self):
        self.ask()
        self.answer("tak")
        self.write_result("Gotowe.")
        self.spoken()
        self.clock.now += DUPLICATE_WINDOW_S - 1
        again = self.ask()
        self.assertFalse(again.asked)
        self.assertEqual(again.text, self.texts.text("send_duplicate", name=NAME))
        self.clock.now += 1
        self.assertTrue(self.ask().asked)

    def test_question_of_a_live_other_call_is_not_ended(self):
        self.ask()
        self.set_owner({"pid": OTHER_PID, "start": "other-start"})
        with (
            mock.patch.object(commands, "pid_alive", return_value=True),
            mock.patch.object(commands, "process_start", return_value="other-start"),
        ):
            self.assertEqual(self.spoken(self.fresh()), [])
        self.assertEqual(self.status_of()["state"], "czeka")

    def test_question_of_a_call_that_ended_is_said_as_hangup(self):
        self.ask()
        self.set_owner({"pid": OTHER_PID, "start": "other-start"})
        with mock.patch.object(commands, "pid_alive", return_value=False):
            self.assertEqual(self.spoken(self.fresh()), [self.texts.text("send_hangup", name=NAME)])
        self.assertEqual(self.folders(), [])

    def test_current_reads_a_question_whose_call_ended_and_writes_nothing(self):
        self.ask()
        self.set_owner({"pid": OTHER_PID, "start": "other-start"})
        (folder,) = self.folders()
        with mock.patch.object(commands, "pid_alive", return_value=False):
            self.assertTrue(self.commands.current(folder, self.texts.text("send_hangup", name=NAME)))
        self.assertEqual(self.status_of()["state"], "czeka")

    def test_recycled_pid_is_another_process_and_does_not_keep_a_question_open(self):
        self.ask()
        self.set_owner({"pid": OTHER_PID, "start": "old-start"})
        with (
            mock.patch.object(commands, "pid_alive", return_value=True),
            mock.patch.object(commands, "process_start", return_value="new-start"),
        ):
            self.assertEqual(self.spoken(self.fresh()), [self.texts.text("send_hangup", name=NAME)])

    def test_question_of_this_process_that_is_no_longer_open_is_said_as_hangup(self):
        self.ask()
        self.set_owner({"pid": os.getpid(), "start": None})
        self.assertEqual(self.spoken(self.fresh()), [self.texts.text("send_hangup", name=NAME)])

    def test_hangup_is_written_so_another_call_says_it_while_the_owner_lives(self):
        self.ask()
        self.commands.decided(self.consent.cancel("hangup"))
        with (
            mock.patch.object(commands, "pid_alive", return_value=True),
            mock.patch.object(commands, "process_start", return_value="other-start"),
        ):
            self.assertEqual(self.spoken(self.fresh()), [self.texts.text("send_hangup", name=NAME)])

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


class ProcessStartTest(unittest.TestCase):
    def test_own_process_has_the_same_start_every_time(self):
        start = commands.process_start(os.getpid())
        if start is None:
            self.skipTest("the start of this process cannot be read here")
        self.assertEqual(commands.process_start(os.getpid()), start)

    def test_windows_start_uses_its_own_check(self):
        with (
            mock.patch.object(commands.sys, "platform", "win32"),
            mock.patch.object(commands, "_process_start_windows", return_value="133000000000") as windows,
        ):
            self.assertEqual(commands.process_start(4321), "133000000000")
        windows.assert_called_once_with(4321)


if __name__ == "__main__":
    unittest.main()
