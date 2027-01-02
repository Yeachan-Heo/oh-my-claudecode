"""Spoken consent for irreversible actions. The code decides; the language pack supplies the words.

The voice process reads the question returned by ask(), then calls question_spoken() once the
whole sentence has ended. An answer counts only when the whole utterance is made of the pack's
consent words (plus its addon words) and the utterance started after the question ended.

A consent belongs to one action. It is cleared as soon as it is decided, so it never covers the
next action. Silence for more than LIMIT_S after the question (poll()), a hang-up and an interrupted
question (cancel()) all refuse.

Every time comes from the injected clock. The `started` value given to answer() must come from the
same clock.
"""

from __future__ import annotations

import re
import time
import unicodedata
from dataclasses import dataclass
from typing import Callable, Literal, NamedTuple

import lang

LIMIT_S = 30
KINDS = ("message", "payment", "delete", "production_stop", "publish")

Reason = Literal["yes", "refused", "early", "timeout", "interrupted", "hangup"]


class Decision(NamedTuple):
    allowed: bool
    action: str
    reason: Reason


class ConsentBusy(Exception):
    """A question is already waiting for an answer."""


@dataclass
class _Pending:
    action: str
    spoken_at: float | None = None  # clock value when the question ended; None while it is still read


def _normal(text: str) -> str:
    return unicodedata.normalize("NFC", text).casefold()


def _tokens(text: str) -> frozenset[str]:
    return frozenset(re.findall(r"\w+", _normal(text)))


def _is_consent(utterance: str, core: frozenset[str], addons: frozenset[str]) -> bool:
    words = _tokens(utterance)
    return bool(words & core) and words <= core | addons


class Consent:
    """One consent question at a time, in one language."""

    def __init__(self, language: str, clock: Callable[[], float] = time.monotonic) -> None:
        self._texts = lang.load(language)
        self._core = frozenset(_normal(w) for w in self._texts.consent_words)
        self._addons = frozenset(_normal(w) for w in self._texts.consent_addons)
        self._clock = clock
        self._pending: _Pending | None = None

    def ask(self, action: str, kind: str, description: str) -> str:
        """Starts waiting for consent to `action` and returns the question to read aloud.

        `kind` is one of KINDS and is set by code. `description` is the description and purpose of
        the action, already in the language of the call.
        """
        if kind not in KINDS:
            raise ValueError(f"unknown consent kind {kind!r}")
        if self._pending is not None:
            raise ConsentBusy(f"consent for {self._pending.action!r} is still open")
        self._pending = _Pending(action)
        return self._texts.text(
            "consent_question",
            kind=self._texts.text(f"consent_kind_{kind}"),
            description=description,
        )

    def pending(self) -> bool:
        return self._pending is not None

    def question_spoken(self) -> None:
        """The question has been read to the end. The answer window starts now."""
        if self._pending is not None and self._pending.spoken_at is None:
            self._pending.spoken_at = self._clock()

    def answer(self, utterance: str, started: float) -> Decision | None:
        """Decides the pending action from one whole utterance. None when nothing is pending.

        Speech that started before the question ended is refused, whatever it says.
        """
        pending = self._pending
        if pending is None:
            return None
        self._pending = None
        if pending.spoken_at is None or started < pending.spoken_at:
            return Decision(False, pending.action, "early")
        if started - pending.spoken_at > LIMIT_S:
            return Decision(False, pending.action, "timeout")
        allowed = _is_consent(utterance, self._core, self._addons)
        return Decision(allowed, pending.action, "yes" if allowed else "refused")

    def poll(self) -> Decision | None:
        """Refuses when LIMIT_S has passed since the question ended without an answer."""
        pending = self._pending
        if pending is None or pending.spoken_at is None:
            return None
        if self._clock() - pending.spoken_at <= LIMIT_S:
            return None
        self._pending = None
        return Decision(False, pending.action, "timeout")

    def cancel(self, reason: Literal["interrupted", "hangup"]) -> Decision | None:
        """Refuses the pending action because the question was cut off or the call ended."""
        pending = self._pending
        if pending is None:
            return None
        self._pending = None
        return Decision(False, pending.action, reason)
