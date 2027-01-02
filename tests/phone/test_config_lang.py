"""Tests for config.py and lang.py. Run from the repository root: python3 -m unittest discover tests/phone"""

from __future__ import annotations

import copy
import json
import os
import string
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "scripts", "phone"))

import config  # noqa: E402
import lang  # noqa: E402

OWNER = "+48500100200"
STRANGER = "+48600300400"
SIX_REASONS = ("untrusted", "limit", "blocked", "busy", "start_failed", "claude_too_old")

RUNTIME = {
    "accountId": "AC-test-account",
    "from": STRANGER,
    "ownerNumber": OWNER,
    "fishVoiceId": "test-voice-id",
    "language": "pl-PL",
    "livekitUrl": "wss://example.invalid",
    "port": 8092,
    "model": "agent",
    "session": {"model": "sonnet", "effort": "medium"},
    "directories": ["/opt/projects-test"],
    "storeText": True,
    "missedCall": False,
}
SECRETS = {
    "LIVEKIT_API_KEY": "lk-key-test",
    "LIVEKIT_API_SECRET": "lk-secret-test",
    "OPENAI_API_KEY": "sk-test-VALUE-7731",
    "FISH_API_KEY": "fish-test-key",
}


def _placeholders(template: str) -> frozenset[str]:
    return frozenset(name for _, name, _, _ in string.Formatter().parse(template) if name)


def _pack_file(code: str) -> dict:
    return json.loads((lang.PACK_DIR / f"{code}.json").read_text(encoding="utf-8"))


MINIMAL_PACK = {
    "verified": False,
    "texts": {},
    "voicemail_phrases": ["x"],
    "greeting_words": ["x"],
    "stop_words": ["x"],
    "consent_words": ["yes"],
    "consent_addons": ["ok"],
    "keywords": ["x"],
    "pronunciation": {},
    "plural": [{"form": "one", "equals": [1]}, {"form": "other"}],
    "units": {"second": {"one": "second", "other": "seconds"}},
}


def _pack(**changes) -> lang.Language:
    data = copy.deepcopy(MINIMAL_PACK)
    data.update(changes)
    return lang._from_data("xx", data)


class LangTest(unittest.TestCase):
    def test_pl_pl_loads_polish_pack(self):
        self.assertEqual(lang.code_for("pl-PL"), "pl")
        pack = lang.load("pl-PL")
        self.assertEqual(pack.code, "pl")
        self.assertTrue(pack.verified)
        self.assertEqual(pack.text("greeting"), "Cześć, tu OMC. Jestem na linii.")

    def test_en_us_loads_english_pack_marked_unverified(self):
        self.assertEqual(lang.code_for("en-US"), "en")
        pack = lang.load("en-US")
        self.assertEqual(pack.code, "en")
        self.assertFalse(pack.verified)

    def test_unknown_language_lists_allowed_codes(self):
        with self.assertRaises(ValueError) as caught:
            lang.code_for("de-DE")
        self.assertIn("en, pl", str(caught.exception))

    def test_empty_language_is_rejected(self):
        with self.assertRaises(ValueError):
            lang.code_for("")

    def test_both_packs_have_the_same_keys(self):
        packs = {code: _pack_file(code) for code in lang.SUPPORTED}
        self.assertEqual(set(lang.SUPPORTED), {"en", "pl"})
        for section in ("texts", "pronunciation"):
            keys = {code: set(pack[section]) for code, pack in packs.items()}
            self.assertEqual(keys["pl"], keys["en"], section)
        self.assertEqual(set(packs["pl"]), set(packs["en"]))

    def test_both_packs_have_the_same_placeholders_per_key(self):
        pl = _pack_file("pl")["texts"]
        en = _pack_file("en")["texts"]
        for key in pl:
            self.assertEqual(_placeholders(pl[key]), _placeholders(en[key]), key)

    def test_every_not_ready_reason_has_a_sentence_in_both_packs(self):
        for code in lang.SUPPORTED:
            texts = _pack_file(code)["texts"]
            for reason in SIX_REASONS:
                self.assertIn(f"not_ready_{reason}", texts, code)

    def test_text_fills_placeholders(self):
        pack = _pack(texts={"hi": "Hej {name}, masz {count}."})
        self.assertEqual(pack.text("hi", name="Ania", count="2"), "Hej Ania, masz 2.")

    def test_text_missing_field_raises_naming_the_field(self):
        pack = _pack(texts={"hi": "Hej {name}."})
        with self.assertRaises(KeyError) as caught:
            pack.text("hi")
        self.assertIn("name", str(caught.exception))

    def test_both_packs_have_the_same_unit_names(self):
        self.assertEqual(set(_pack_file("pl")["units"]), set(_pack_file("en")["units"]))

    def test_trial_command_and_refusal_sentences_are_in_both_packs(self):
        keys = (
            "trial_questions",
            "command_description",
            "underscore",
            "send_started",
            "send_busy",
            "send_duplicate",
            "send_consent_busy",
            "send_refused",
            "send_hangup",
            "send_result",
            "send_result_empty",
            "send_too_long",
            "send_blocked",
            "send_lost",
            "send_not_sent",
            "send_refused_not_background",
            "send_refused_not_running",
            "send_refused_background_idle",
            "send_refused_hooks_not_enabled",
            "send_refused_root_not_allowed",
            "send_refused_not_listed",
            "send_refused_check_failed",
            "send_refused_spoken",
            "state_sendable",
            "state_not_sendable",
            "state_pr_unread",
            "state_reason_busy",
            "state_reason_waiting",
            "state_reason_not_background",
            "state_reason_not_running",
            "state_reason_background_idle",
            "state_reason_unknown",
            "pin_ask",
            "pin_wrong",
            "pin_refused",
            "model_error",
        )
        for code in lang.SUPPORTED:
            texts = _pack_file(code)["texts"]
            for key in keys:
                with self.subTest(code=code, key=key):
                    self.assertIn(key, texts)

    def test_command_description_names_the_session_and_the_whole_command(self):
        for code in lang.SUPPORTED:
            with self.subTest(code=code):
                template = _pack_file(code)["texts"]["command_description"]
                self.assertEqual(_placeholders(template), frozenset({"name", "text"}))
                pack = lang.load("pl-PL" if code == "pl" else "en-US")
                whole = "Run the tests. " * 20
                self.assertIn(whole, pack.text("command_description", name="X", text=whole))

    def test_unit_without_a_noun_for_every_plural_form_is_a_load_error(self):
        with self.assertRaises(ValueError) as caught:
            _pack(units={"second": {"one": "second"}})
        self.assertIn("second", str(caught.exception))

    def test_text_naming_an_unknown_unit_is_a_load_error(self):
        with self.assertRaises(ValueError) as caught:
            _pack(texts={"hi": "Left {hours:hour}."})
        self.assertIn("hour", str(caught.exception))

    def test_last_plural_rule_must_have_no_conditions(self):
        with self.assertRaises(ValueError):
            _pack(plural=[{"form": "one", "equals": [1]}])

    def test_unit_takes_only_a_whole_number(self):
        pack = _pack(texts={"hi": "{n:second}"})
        for bad in ("5", True, 1.5):
            with self.subTest(value=bad), self.assertRaises(TypeError):
                pack.text("hi", n=bad)

    def test_text_unknown_key_raises_naming_the_key(self):
        with self.assertRaises(KeyError) as caught:
            lang.load("pl-PL").text("no-such-key")
        self.assertIn("no-such-key", str(caught.exception))


class PluralTest(unittest.TestCase):
    def test_polish_nouns_follow_the_count(self):
        pack = lang.load("pl-PL")
        expected = {
            0: ("0 sekund", "0 minut", "od 0 minut"),
            1: ("1 sekundę", "1 minutę", "od 1 minuty"),
            2: ("2 sekundy", "2 minuty", "od 2 minut"),
            5: ("5 sekund", "5 minut", "od 5 minut"),
            12: ("12 sekund", "12 minut", "od 12 minut"),
            22: ("22 sekundy", "22 minuty", "od 22 minut"),
            25: ("25 sekund", "25 minut", "od 25 minut"),
        }
        for count, (seconds, minutes, since) in expected.items():
            with self.subTest(count=count):
                self.assertEqual(pack.text("state_read_fresh", seconds=count), f"Odczytano {seconds} temu.")
                self.assertEqual(pack.text("state_changed_minutes", minutes=count), f"{minutes} temu")
                self.assertEqual(
                    pack.text("state_with_since", state="pracuje", minutes=count), f"pracuje, {since}"
                )

    def test_english_nouns_follow_the_count(self):
        pack = lang.load("en-US")
        expected = {
            0: ("0 seconds", "0 minutes"),
            1: ("1 second", "1 minute"),
            2: ("2 seconds", "2 minutes"),
            5: ("5 seconds", "5 minutes"),
            12: ("12 seconds", "12 minutes"),
            22: ("22 seconds", "22 minutes"),
            25: ("25 seconds", "25 minutes"),
        }
        for count, (seconds, minutes) in expected.items():
            with self.subTest(count=count):
                self.assertEqual(pack.text("state_read_fresh", seconds=count), f"Read {seconds} ago.")
                self.assertEqual(pack.text("state_changed_minutes", minutes=count), f"{minutes} ago")
                self.assertEqual(
                    pack.text("state_with_since", state="working", minutes=count), f"working, for {minutes}"
                )

    def test_plural_rule_comes_from_the_pack(self):
        pack = _pack(plural=[{"form": "other"}], units={"second": {"other": "seconds"}}, texts={"t": "{n:second}"})
        self.assertEqual(pack.text("t", n=1), "1 seconds")


class ConfigTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.dir = Path(directory.name)

    def _env(self, runtime: dict | None = None, secrets: dict | None = None) -> dict:
        path = self.dir / "runtime.json"
        path.write_text(json.dumps(RUNTIME if runtime is None else runtime), encoding="utf-8")
        env = {config.RUNTIME_ENV: str(path), **SECRETS}
        if secrets is not None:
            env = {config.RUNTIME_ENV: str(path), **secrets}
        return env

    def _runtime(self, **changes) -> dict:
        runtime = copy.deepcopy(RUNTIME)
        for key, value in changes.items():
            if value is None:
                del runtime[key]
            else:
                runtime[key] = value
        return runtime

    def test_reads_runtime_file_and_secrets(self):
        cfg = config.load(self._env())
        self.assertEqual(cfg.account_id, "AC-test-account")
        self.assertEqual(cfg.from_, STRANGER)
        self.assertEqual(cfg.owner_number, OWNER)
        self.assertEqual(cfg.session_model, "sonnet")
        self.assertEqual(cfg.session_effort, "medium")
        self.assertEqual(cfg.directories, ("/opt/projects-test",))
        self.assertTrue(cfg.store_text)
        self.assertFalse(cfg.missed_call)
        self.assertEqual(cfg.livekit_api_key, "lk-key-test")
        self.assertEqual(cfg.openai_api_key, "sk-test-VALUE-7731")
        self.assertIsNone(cfg.sip_password)

    def test_keywords_default_to_the_pack_when_file_has_none(self):
        cfg = config.load(self._env())
        self.assertEqual(cfg.keywords, lang.load("pl-PL").keywords)
        self.assertEqual(cfg.keywords, ("OMC", "Claude", "sesja"))

    def test_keywords_in_file_replace_the_default(self):
        cfg = config.load(self._env(self._runtime(keywords=["Zorblak"])))
        self.assertEqual(cfg.keywords, ("Zorblak",))

    def test_pronunciation_in_file_adds_to_the_pack(self):
        cfg = config.load(self._env(self._runtime(pronunciation={"ABC": "a be ce"})))
        self.assertEqual(cfg.pronunciation["ABC"], "a be ce")
        self.assertEqual(cfg.pronunciation["OMC"], lang.load("pl-PL").pronunciation["OMC"])

    def test_optional_runtime_values_default_to_none(self):
        cfg = config.load(self._env())
        self.assertIsNone(cfg.trunk_id)
        self.assertIsNone(cfg.greeting)
        self.assertIsNone(cfg.destination_country)

    def test_secrets_stay_out_of_repr(self):
        cfg = config.load(self._env())
        self.assertNotIn("sk-test-VALUE-7731", repr(cfg))
        self.assertNotIn("lk-secret-test", repr(cfg))

    def test_optional_sip_password_is_read_when_set(self):
        cfg = config.load(self._env(secrets={**SECRETS, config.SIP_PASSWORD_ENV: "sip-test"}))
        self.assertEqual(cfg.sip_password, "sip-test")

    def test_missing_secret_names_the_variable_without_any_value(self):
        secrets = {name: value for name, value in SECRETS.items() if name != "LIVEKIT_API_KEY"}
        with self.assertRaises(SystemExit) as caught:
            config.load(self._env(secrets=secrets))
        message = str(caught.exception)
        self.assertIn("LIVEKIT_API_KEY", message)
        self.assertNotIn("lk-secret-test", message)
        self.assertNotIn("sk-test-VALUE-7731", message)

    def test_blank_secret_counts_as_missing(self):
        with self.assertRaises(SystemExit) as caught:
            config.load(self._env(secrets={**SECRETS, "FISH_API_KEY": "   "}))
        self.assertIn("FISH_API_KEY", str(caught.exception))

    def test_missing_runtime_file_setting_names_it(self):
        with self.assertRaises(SystemExit) as caught:
            config.load({"LIVEKIT_API_KEY": "x", **SECRETS})
        self.assertIn(config.RUNTIME_ENV, str(caught.exception))

    def test_missing_runtime_field_names_it_without_its_value(self):
        with self.assertRaises(SystemExit) as caught:
            config.load(self._env(self._runtime(ownerNumber=None)))
        message = str(caught.exception)
        self.assertIn("ownerNumber", message)
        self.assertNotIn(OWNER, message)

    def test_missing_nested_session_field_names_the_path(self):
        runtime = self._runtime()
        del runtime["session"]["effort"]
        with self.assertRaises(SystemExit) as caught:
            config.load(self._env(runtime))
        self.assertIn("session.effort", str(caught.exception))

    def test_invalid_value_names_the_setting_without_the_value(self):
        with self.assertRaises(SystemExit) as caught:
            config.load(self._env(self._runtime(port="PORT-VALUE-SECRET")))
        message = str(caught.exception)
        self.assertIn("port", message)
        self.assertNotIn("PORT-VALUE-SECRET", message)

    def test_boolean_is_not_accepted_as_port(self):
        with self.assertRaises(SystemExit) as caught:
            config.load(self._env(self._runtime(port=True)))
        self.assertIn("port", str(caught.exception))

    def test_unsupported_language_names_the_setting(self):
        with self.assertRaises(SystemExit) as caught:
            config.load(self._env(self._runtime(language="de-DE")))
        message = str(caught.exception)
        self.assertIn("language", message)
        self.assertIn("en, pl", message)


if __name__ == "__main__":
    unittest.main()
