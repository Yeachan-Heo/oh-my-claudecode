"""Tests for consent.py. Run from the repository root: python3 -m unittest discover tests/phone"""

from __future__ import annotations

import json
import os
import sys
import unittest
from typing import get_args

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "scripts", "phone"))

import consent  # noqa: E402
import lang  # noqa: E402
from consent import Consent, ConsentBusy, Decision  # noqa: E402

ACTION = "perm-1"
OTHER_ACTION = "perm-2"
SPOKEN = 1000.0


class FakeClock:
    def __init__(self, now: float = SPOKEN) -> None:
        self.now = now

    def __call__(self) -> float:
        return self.now


class ConsentPolishTest(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = FakeClock()
        self.consent = Consent("pl-PL", clock=self.clock)

    def _asked(self, action: str = ACTION) -> None:
        self.consent.ask(action, "delete", "Usunę plik testowy.")
        self.clock.now = SPOKEN
        self.consent.question_spoken()

    def test_yes_after_the_whole_question_allows(self):
        self._asked()
        self.clock.now = SPOKEN + 2
        self.assertEqual(self.consent.answer("tak", SPOKEN + 2), Decision(True, ACTION, "yes"))

    def test_only_consent_and_addon_words_allow(self):
        cases = {
            "Dobra, tylko zmień na jutro": False,
            "Poczekaj… dobra, najpierw testy": False,
            "Wyślij to do innej sesji": False,
            "dobra": False,
            "tak, czekaj, nie": False,
            "nie": False,
            "": False,
            "tak, wyślij": True,
            "no dobra, wyślij": True,
            "Tak!": True,
        }
        for utterance, expected in cases.items():
            with self.subTest(utterance=utterance):
                self.consent = Consent("pl-PL", clock=self.clock)
                self._asked()
                decision = self.consent.answer(utterance, SPOKEN + 2)
                self.assertEqual(decision.allowed, expected)
                self.assertEqual(decision.action, ACTION)

    def test_good_but_first_tests_refuses(self):
        self._asked()
        self.assertEqual(
            self.consent.answer("dobra, ale najpierw testy", SPOKEN + 2),
            Decision(False, ACTION, "refused"),
        )

    def test_speech_started_before_the_question_ended_refuses(self):
        self.consent.ask(ACTION, "payment", "Zapłacę fakturę.")
        self.clock.now = SPOKEN + 5
        self.consent.question_spoken()
        self.assertEqual(self.consent.answer("tak", SPOKEN + 3), Decision(False, ACTION, "early"))
        self.assertFalse(self.consent.pending())

    def test_answer_before_the_question_was_read_refuses(self):
        self.consent.ask(ACTION, "message", "Wyślę wiadomość.")
        self.assertEqual(self.consent.answer("tak", SPOKEN + 1), Decision(False, ACTION, "early"))

    def test_silence_for_30_seconds_refuses(self):
        self._asked()
        self.clock.now = SPOKEN + 30
        self.assertIsNone(self.consent.poll())
        self.assertTrue(self.consent.pending())
        self.clock.now = SPOKEN + 30.5
        self.assertEqual(self.consent.poll(), Decision(False, ACTION, "timeout"))
        self.assertFalse(self.consent.pending())
        self.assertIsNone(self.consent.answer("tak", SPOKEN + 31))

    def test_new_question_is_possible_after_a_timeout(self):
        self._asked(ACTION)
        self.clock.now = SPOKEN + 31
        self.consent.poll()
        self.consent.ask(OTHER_ACTION, "delete", "Usunę katalog.")
        self.clock.now = SPOKEN + 32
        self.consent.question_spoken()
        self.assertEqual(self.consent.answer("tak", SPOKEN + 33), Decision(True, OTHER_ACTION, "yes"))

    def test_answer_after_30_seconds_refuses(self):
        self._asked()
        self.assertEqual(self.consent.answer("tak", SPOKEN + 31), Decision(False, ACTION, "timeout"))

    def test_answer_exactly_30_seconds_after_the_question_still_counts(self):
        self._asked()
        self.assertEqual(self.consent.answer("tak", SPOKEN + 30), Decision(True, ACTION, "yes"))

    def test_hangup_refuses(self):
        self._asked()
        self.assertEqual(self.consent.cancel("hangup"), Decision(False, ACTION, "hangup"))
        self.assertFalse(self.consent.pending())
        self.assertIsNone(self.consent.answer("tak", SPOKEN + 1))

    def test_interrupted_question_refuses(self):
        self.consent.ask(ACTION, "production_stop", "Zatrzymam produkcję.")
        self.assertEqual(self.consent.cancel("interrupted"), Decision(False, ACTION, "interrupted"))
        self.assertFalse(self.consent.pending())
        self.assertIsNone(self.consent.cancel("interrupted"))

    def test_consent_does_not_cover_the_next_action(self):
        self._asked(ACTION)
        self.assertEqual(self.consent.answer("tak", SPOKEN + 1), Decision(True, ACTION, "yes"))
        self.assertIsNone(self.consent.answer("tak", SPOKEN + 2))
        self.clock.now = SPOKEN + 10
        self.consent.ask(OTHER_ACTION, "payment", "Zapłacę fakturę.")
        self.clock.now = SPOKEN + 11
        self.consent.question_spoken()
        # A "tak" said before the second question ended does not approve the second action.
        self.assertEqual(self.consent.answer("tak", SPOKEN + 10.5), Decision(False, OTHER_ACTION, "early"))

    def test_next_action_needs_its_own_answer(self):
        self._asked(ACTION)
        self.consent.answer("tak", SPOKEN + 1)
        self.clock.now = SPOKEN + 10
        self.consent.ask(OTHER_ACTION, "payment", "Zapłacę fakturę.")
        self.clock.now = SPOKEN + 11
        self.consent.question_spoken()
        self.assertTrue(self.consent.pending())
        self.assertEqual(self.consent.answer("tak", SPOKEN + 12), Decision(True, OTHER_ACTION, "yes"))

    def test_second_question_at_once_is_refused(self):
        self._asked(ACTION)
        with self.assertRaises(ConsentBusy):
            self.consent.ask(OTHER_ACTION, "delete", "Usunę katalog.")
        self.assertEqual(self.consent.answer("tak", SPOKEN + 1), Decision(True, ACTION, "yes"))

    def test_unknown_kind_is_refused(self):
        with self.assertRaises(ValueError):
            self.consent.ask(ACTION, "other", "Coś zrobię.")
        self.assertFalse(self.consent.pending())

    def test_question_names_kind_and_description(self):
        question = self.consent.ask(ACTION, "delete", "Usunę plik testowy.")
        self.assertIn("usunięcie", question)
        self.assertIn("Usunę plik testowy.", question)
        self.assertIn("tak", question)

    def test_no_question_means_no_decision(self):
        self.assertIsNone(self.consent.answer("tak", SPOKEN))
        self.assertIsNone(self.consent.poll())
        self.assertIsNone(self.consent.cancel("hangup"))

    def test_english_word_does_not_count_in_polish(self):
        self._asked()
        self.assertFalse(self.consent.answer("yes", SPOKEN + 1).allowed)


class ConsentEnglishTest(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = FakeClock()
        self.consent = Consent("en-US", clock=self.clock)

    def _asked(self, action: str = ACTION) -> None:
        self.consent.ask(action, "delete", "I will delete a test file.")
        self.clock.now = SPOKEN
        self.consent.question_spoken()

    def test_yes_after_the_whole_question_allows(self):
        self._asked()
        self.assertEqual(self.consent.answer("Yes.", SPOKEN + 2), Decision(True, ACTION, "yes"))

    def test_good_but_first_tests_refuses(self):
        self._asked()
        self.assertEqual(
            self.consent.answer("good, but run the tests first", SPOKEN + 2),
            Decision(False, ACTION, "refused"),
        )

    def test_yes_please_allows_and_no_refuses(self):
        self._asked()
        self.assertTrue(self.consent.answer("yes, please", SPOKEN + 2).allowed)
        self._asked()
        self.assertFalse(self.consent.answer("no", SPOKEN + 2).allowed)

    def test_polish_word_does_not_count_in_english(self):
        self._asked()
        self.assertFalse(self.consent.answer("tak", SPOKEN + 2).allowed)

    def test_speech_started_before_the_question_ended_refuses(self):
        self.consent.ask(ACTION, "message", "I will send a message.")
        self.clock.now = SPOKEN + 5
        self.consent.question_spoken()
        self.assertEqual(self.consent.answer("yes", SPOKEN + 3), Decision(False, ACTION, "early"))

    def test_silence_for_30_seconds_refuses(self):
        self._asked()
        self.clock.now = SPOKEN + 30.5
        self.assertEqual(self.consent.poll(), Decision(False, ACTION, "timeout"))

    def test_hangup_refuses(self):
        self._asked()
        self.assertEqual(self.consent.cancel("hangup"), Decision(False, ACTION, "hangup"))

    def test_question_names_kind_and_description(self):
        question = self.consent.ask(ACTION, "production_stop", "I will stop the production server.")
        self.assertIn("stopping production", question)
        self.assertIn("I will stop the production server.", question)
        self.assertIn("yes", question)


class ConsentPackTest(unittest.TestCase):
    def _pack_data(self, code: str) -> dict:
        return json.loads((lang.PACK_DIR / f"{code}.json").read_text(encoding="utf-8"))

    def test_both_packs_load_with_consent_words(self):
        for code in lang.SUPPORTED:
            with self.subTest(code=code):
                texts = lang.load(code)
                self.assertTrue(texts.consent_words)
                self.assertTrue(texts.consent_addons)

    def test_every_consent_word_is_one_token_in_both_packs(self):
        for code in lang.SUPPORTED:
            texts = lang.load(code)
            for word in texts.consent_words + texts.consent_addons:
                with self.subTest(code=code, word=word):
                    self.assertEqual(consent._tokens(word), frozenset({consent._normal(word)}))

    def test_pack_without_consent_words_or_addons_is_a_load_error(self):
        for key in ("consent_words", "consent_addons"):
            with self.subTest(key=key):
                data = self._pack_data("pl")
                del data[key]
                with self.assertRaises(ValueError) as caught:
                    lang._from_data("pl", data)
                self.assertIn(key, str(caught.exception))

    def test_empty_or_blank_consent_lists_are_a_load_error(self):
        for key in ("consent_words", "consent_addons"):
            for value in ([], [""], ["tak", "   "], "tak"):
                with self.subTest(key=key, value=value):
                    data = self._pack_data("pl")
                    data[key] = value
                    with self.assertRaises(ValueError):
                        lang._from_data("pl", data)

    def test_every_refusal_reason_has_a_sentence_in_both_packs(self):
        reasons = [reason for reason in get_args(consent.Reason) if reason != "yes"]
        for code in lang.SUPPORTED:
            texts = lang.load(code)
            for reason in reasons:
                with self.subTest(code=code, reason=reason):
                    self.assertTrue(texts.text(f"consent_reason_{reason}"))

    def test_well_and_so_are_not_english_consent_addons(self):
        addons = lang.load("en-US").consent_addons
        self.assertNotIn("well", addons)
        self.assertNotIn("so", addons)

    def test_every_kind_has_a_sentence_in_both_packs(self):
        for code in lang.SUPPORTED:
            texts = lang.load(code)
            for kind in consent.KINDS:
                with self.subTest(code=code, kind=kind):
                    self.assertTrue(texts.text(f"consent_kind_{kind}"))

    def test_unsupported_language_is_refused(self):
        with self.assertRaises(ValueError):
            Consent("de-DE")


if __name__ == "__main__":
    unittest.main()
