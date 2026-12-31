"""Turn metrics: one JSON line per turn, and a summary of the silence.

A turn is the owner's utterance and the agent's reply. The greeting is not a turn.
Times are epoch seconds (time.time), as LiveKit reports them.

Silence is the agent's first sound minus the end of the owner's speech (stopped_speaking_at).
The time the VAD spent waiting for silence is already included there, so it is not subtracted.

Record fields (the meaning and units are the same as in the original metrics):
    call            call id
    turn            turn number in this call, from 1
    end_of_speech   epoch seconds, end of the owner's speech, or None
    first_sound     epoch seconds, first sound of the agent in the turn, or None
    silence_ms      first_sound - end_of_speech in milliseconds, or None
    stt_ms          speech-to-text delay in milliseconds, or None
    llm_ttft_ms     LLM time to first token in milliseconds, or None
    tts_ttfb_ms     TTS time to first byte in milliseconds, or None
    heard           what the owner said; absent when store_text is False
    answer          what the agent said; absent when store_text is False
    interrupted     True when any agent message of the turn was interrupted
"""

from __future__ import annotations

import json
import math
import os
import statistics
from typing import Any


def _ms(seconds: float | None) -> int | None:
    return None if seconds is None else round(seconds * 1000)


def silence_ms(end_of_speech: float | None, first_sound: float | None) -> int | None:
    if end_of_speech is None or first_sound is None:
        return None
    return _ms(first_sound - end_of_speech)


class TurnMetrics:
    """Attaches to an AgentSession and writes one line per turn.

    A turn is written only when the owner speaks again or the session closes, because the agent
    may speak several times in one turn (for example an announcement before a tool).
    """

    def __init__(self, call_id: str, path: str, store_text: bool = True) -> None:
        self.call_id = call_id
        self.path = path
        self.store_text = store_text
        self.turn = 0
        self._user: dict[str, Any] | None = None
        self._answers: list[Any] = []  # agent messages of the current turn, in order

    def attach(self, session: Any) -> None:
        session.on("conversation_item_added", self._item)
        session.on("agent_state_changed", self._state)
        session.on("close", self._closed)

    def _item(self, ev: Any) -> None:
        item = ev.item
        if getattr(item, "type", None) != "message":
            return
        if item.role == "user":
            self._write_turn()
            metrics = item.metrics or {}
            self._user = {
                "text": item.text_content or "",
                "end_of_speech": metrics.get("stopped_speaking_at"),
                "stt": metrics.get("transcription_delay"),
                "first_sound": None,
            }
            return
        # An agent message without an owner utterance before it is the greeting: not a turn.
        if item.role == "assistant" and self._user is not None:
            self._answers.append(item)

    def _state(self, ev: Any) -> None:
        # First sound of the agent after the owner's utterance.
        if ev.new_state == "speaking" and self._user is not None and self._user["first_sound"] is None:
            self._user["first_sound"] = ev.created_at

    def _closed(self, _ev: Any) -> None:
        self._write_turn()

    def _write_turn(self) -> None:
        """Writes the current turn if the agent answered. The turn is closed afterwards."""
        user = self._user
        answers = self._answers
        self._user = None
        self._answers = []
        if user is None or not answers:
            return
        # LLM and TTS times come from the first message: it answers the owner's question.
        metrics = answers[0].metrics or {}
        self.turn += 1
        record: dict[str, Any] = {
            "call": self.call_id,
            "turn": self.turn,
            "end_of_speech": user["end_of_speech"],
            "first_sound": user["first_sound"],
            "silence_ms": silence_ms(user["end_of_speech"], user["first_sound"]),
            "stt_ms": _ms(user["stt"]),
            "llm_ttft_ms": _ms(metrics.get("llm_node_ttft")),
            "tts_ttfb_ms": _ms(metrics.get("tts_node_ttfb")),
        }
        if self.store_text:
            record["heard"] = user["text"]
            record["answer"] = " ".join(t for t in (a.text_content or "" for a in answers) if t)
        record["interrupted"] = any(bool(a.interrupted) for a in answers)
        _append(self.path, record)


def _append(path: str, record: dict[str, Any]) -> None:
    directory = os.path.dirname(path)
    if directory:
        os.makedirs(directory, mode=0o700, exist_ok=True)
    # 0600 from the first write: the file can hold the owner's words.
    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
    with os.fdopen(fd, "a", encoding="utf-8") as f:
        f.write(json.dumps(record, ensure_ascii=False) + "\n")


def load_turns(path: str) -> list[dict[str, Any]]:
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def summarize(turns: list[dict[str, Any]]) -> dict[str, Any]:
    silences = sorted(t["silence_ms"] for t in turns if t.get("silence_ms") is not None)
    if not silences:
        return {"turns": len(turns), "silence_median_ms": None, "silence_p90_ms": None, "silence_max_ms": None}
    p90 = silences[max(0, math.ceil(0.9 * len(silences)) - 1)]
    return {
        "turns": len(turns),
        "silence_median_ms": round(statistics.median(silences)),
        "silence_p90_ms": p90,
        "silence_max_ms": silences[-1],
    }
