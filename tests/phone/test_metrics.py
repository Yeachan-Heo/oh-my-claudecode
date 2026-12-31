"""Tests for metrics.py. Run from the repository root: python3 -m unittest discover tests/phone"""

from __future__ import annotations

import os
import stat
import sys
import tempfile
import unittest
from types import SimpleNamespace

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "scripts", "phone"))

import metrics  # noqa: E402

CALL = "call-test"


class FakeSession:
    """Collects `session.on` handlers and lets a test emit events."""

    def __init__(self) -> None:
        self.handlers: dict[str, list] = {}

    def on(self, name: str, fn) -> None:
        self.handlers.setdefault(name, []).append(fn)

    def emit(self, name: str, **kwargs) -> None:
        for fn in self.handlers.get(name, []):
            fn(SimpleNamespace(**kwargs))


def _message(role: str, text: str, metrics_: dict | None = None, interrupted: bool = False):
    return SimpleNamespace(
        type="message",
        role=role,
        text_content=text,
        metrics=metrics_ or {},
        interrupted=interrupted,
    )


class TurnMetricsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.tmp.name, "turns.jsonl")
        self.session = FakeSession()
        self.metrics = metrics.TurnMetrics(CALL, self.path)
        self.metrics.attach(self.session)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_silence_runs_from_end_of_speech_not_end_of_turn(self):
        # The end-of-turn decision (end_of_turn_delay) is not part of the silence.
        self.session.emit(
            "conversation_item_added",
            item=_message(
                "user",
                "dzień dobry",
                {"stopped_speaking_at": 100.0, "transcription_delay": 0.2, "end_of_turn_delay": 0.5},
            ),
        )
        self.session.emit("agent_state_changed", old_state="thinking", new_state="speaking", created_at=101.0)
        self.session.emit(
            "conversation_item_added",
            item=_message("assistant", "słucham", {"llm_node_ttft": 0.6, "tts_node_ttfb": 0.1}),
        )
        self.session.emit("close")
        turns = metrics.load_turns(self.path)
        self.assertEqual(len(turns), 1)
        t = turns[0]
        self.assertEqual(t["silence_ms"], 1000)
        self.assertEqual(t["stt_ms"], 200)
        self.assertEqual(t["llm_ttft_ms"], 600)
        self.assertEqual(t["tts_ttfb_ms"], 100)
        self.assertEqual(t["heard"], "dzień dobry")
        self.assertEqual(t["answer"], "słucham")
        self.assertFalse(t["interrupted"])
        self.assertEqual(t["call"], CALL)
        self.assertEqual(t["turn"], 1)

    def test_turn_interrupted(self):
        self.session.emit("conversation_item_added", item=_message("user", "halo", {"stopped_speaking_at": 1.0}))
        self.session.emit("agent_state_changed", old_state="thinking", new_state="speaking", created_at=1.5)
        self.session.emit("conversation_item_added", item=_message("assistant", "ale", interrupted=True))
        self.session.emit("close")
        self.assertTrue(metrics.load_turns(self.path)[0]["interrupted"])

    def test_missing_data_is_written_as_null(self):
        self.session.emit("conversation_item_added", item=_message("user", "halo"))
        self.session.emit("conversation_item_added", item=_message("assistant", "tak"))
        self.session.emit("close")
        t = metrics.load_turns(self.path)[0]
        self.assertIsNone(t["end_of_speech"])
        self.assertIsNone(t["first_sound"])
        self.assertIsNone(t["silence_ms"])
        self.assertIsNone(t["stt_ms"])
        self.assertIsNone(t["llm_ttft_ms"])
        self.assertIsNone(t["tts_ttfb_ms"])

    def test_two_agent_messages_are_one_turn(self):
        # An announcement before a tool and the answer after it are one turn.
        self.session.emit("conversation_item_added", item=_message("user", "co robi sesja", {"stopped_speaking_at": 1.0}))
        self.session.emit("agent_state_changed", old_state="listening", new_state="speaking", created_at=1.5)
        self.session.emit("conversation_item_added", item=_message("assistant", "Sprawdzam.", {"llm_node_ttft": 0.6}))
        self.session.emit("agent_state_changed", old_state="thinking", new_state="speaking", created_at=4.0)
        self.session.emit("conversation_item_added", item=_message("assistant", "Pracuje nad testami.", {"llm_node_ttft": 9.0}))
        self.session.emit("conversation_item_added", item=_message("user", "dzięki"))
        turns = metrics.load_turns(self.path)
        self.assertEqual(len(turns), 1)
        t = turns[0]
        self.assertEqual(t["answer"], "Sprawdzam. Pracuje nad testami.")
        self.assertEqual(t["silence_ms"], 500)
        self.assertEqual(t["llm_ttft_ms"], 600)
        self.assertFalse(t["interrupted"])

    def test_interrupted_when_any_answer_was_interrupted(self):
        self.session.emit("conversation_item_added", item=_message("user", "halo", {"stopped_speaking_at": 1.0}))
        self.session.emit("conversation_item_added", item=_message("assistant", "Sprawdzam."))
        self.session.emit("conversation_item_added", item=_message("assistant", "ale", interrupted=True))
        self.session.emit("close")
        self.assertTrue(metrics.load_turns(self.path)[0]["interrupted"])

    def test_turn_is_written_only_on_next_owner_message(self):
        self.session.emit("conversation_item_added", item=_message("user", "halo", {"stopped_speaking_at": 1.0}))
        self.session.emit("conversation_item_added", item=_message("assistant", "Sprawdzam."))
        self.assertFalse(os.path.exists(self.path))
        self.session.emit("conversation_item_added", item=_message("assistant", "Tak."))
        self.assertFalse(os.path.exists(self.path))
        self.session.emit("conversation_item_added", item=_message("user", "dzięki"))
        turns = metrics.load_turns(self.path)
        self.assertEqual([t["answer"] for t in turns], ["Sprawdzam. Tak."])

    def test_last_turn_written_once_on_close(self):
        self.session.emit("conversation_item_added", item=_message("user", "halo", {"stopped_speaking_at": 1.0}))
        self.session.emit("conversation_item_added", item=_message("assistant", "tak"))
        self.session.emit("close")
        self.session.emit("close")
        turns = metrics.load_turns(self.path)
        self.assertEqual([t["answer"] for t in turns], ["tak"])
        self.assertEqual(turns[0]["turn"], 1)

    def test_greeting_is_not_a_turn(self):
        self.session.emit("conversation_item_added", item=_message("assistant", "słucham"))
        self.assertEqual(self.metrics.turn, 0)
        self.assertFalse(os.path.exists(self.path))

    def test_turn_file_is_mode_0600(self):
        self.session.emit("conversation_item_added", item=_message("user", "halo", {"stopped_speaking_at": 1.0}))
        self.session.emit("conversation_item_added", item=_message("assistant", "tak"))
        self.session.emit("close")
        self.assertEqual(stat.S_IMODE(os.stat(self.path).st_mode), 0o600)

    def test_turn_directory_is_mode_0700(self):
        path = os.path.join(self.tmp.name, "calls", "turns.jsonl")
        session = FakeSession()
        metrics.TurnMetrics(CALL, path).attach(session)
        session.emit("conversation_item_added", item=_message("user", "halo", {"stopped_speaking_at": 1.0}))
        session.emit("conversation_item_added", item=_message("assistant", "tak"))
        session.emit("close")
        self.assertEqual(stat.S_IMODE(os.stat(os.path.dirname(path)).st_mode), 0o700)

    def test_store_text_off_drops_heard_and_answer_keeps_times(self):
        path = os.path.join(self.tmp.name, "quiet.jsonl")
        session = FakeSession()
        metrics.TurnMetrics(CALL, path, store_text=False).attach(session)
        session.emit(
            "conversation_item_added",
            item=_message("user", "dzień dobry", {"stopped_speaking_at": 100.0, "transcription_delay": 0.2}),
        )
        session.emit("agent_state_changed", old_state="thinking", new_state="speaking", created_at=101.0)
        session.emit(
            "conversation_item_added",
            item=_message("assistant", "słucham", {"llm_node_ttft": 0.6, "tts_node_ttfb": 0.1}),
        )
        session.emit("close")
        t = metrics.load_turns(path)[0]
        self.assertNotIn("heard", t)
        self.assertNotIn("answer", t)
        self.assertEqual(t["silence_ms"], 1000)
        self.assertEqual(t["stt_ms"], 200)
        self.assertEqual(t["llm_ttft_ms"], 600)
        self.assertEqual(t["tts_ttfb_ms"], 100)
        self.assertFalse(t["interrupted"])

    def test_summary_median_p90_max(self):
        turns = [{"silence_ms": 1000}, {"silence_ms": 2000}, {"silence_ms": 3000}, {"silence_ms": None}]
        self.assertEqual(
            metrics.summarize(turns),
            {"turns": 4, "silence_median_ms": 2000, "silence_p90_ms": 3000, "silence_max_ms": 3000},
        )

    def test_summary_without_data(self):
        self.assertEqual(
            metrics.summarize([{"silence_ms": None}]),
            {"turns": 1, "silence_median_ms": None, "silence_p90_ms": None, "silence_max_ms": None},
        )


if __name__ == "__main__":
    unittest.main()
