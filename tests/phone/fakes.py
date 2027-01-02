"""Test doubles for the voice process: the job context, the agent session and speech handles.

Nothing here reaches the network. The numbers are this package's test numbers.
"""

from __future__ import annotations

import json
from types import SimpleNamespace
from unittest import mock

import config
import lang

OWNER = "+48500100200"
STRANGER = "+48600300400"


def make_config(**changes) -> config.PhoneConfig:
    pack = lang.load("pl-PL")
    values = dict(
        account_id="ACtest",
        from_="+15005550006",
        owner_number=OWNER,
        fish_voice_id="test-voice",
        language="pl-PL",
        livekit_url="wss://test.invalid",
        port=8092,
        model="agent",
        session_model="test-model",
        session_effort="low",
        directories=("/work/projects",),
        store_text=True,
        missed_call=False,
        keywords=pack.keywords,
        pronunciation=pack.pronunciation,
        trunk_id="ST_test",
        livekit_api_key="test-key",
        livekit_api_secret="test-secret",
        openai_api_key="test-openai",
        fish_api_key="test-fish",
    )
    values.update(changes)
    return config.PhoneConfig(**values)


def make_context(metadata: dict | str = "", *, vad: str = "vad") -> mock.MagicMock:
    """A LiveKit job context: the room API, the SIP API and the job metadata."""
    ctx = mock.MagicMock()
    ctx.api.room.delete_room = mock.AsyncMock()
    ctx.api.sip.create_sip_participant = mock.AsyncMock()
    ctx.job.room.name = "omc-phone-test"
    ctx.job.id = "AJ_test"
    ctx.job.metadata = metadata if isinstance(metadata, str) else json.dumps(metadata)
    ctx.proc.userdata = {"vad": vad}
    return ctx


class FakeHandle:
    """Speech handle in memory. Its text goes to `sink`; `silent` means no chat item, as after a voice error."""

    def __init__(self, sink: list[str], text: str, interrupted: bool = False, silent: bool = False) -> None:
        sink.append(text)
        self.interrupted = interrupted
        self.chat_items = [] if silent else [text]

    async def wait_for_playout(self) -> None:
        return None


def message(role: str, text: str, metrics: dict | None = None, interrupted: bool = False) -> SimpleNamespace:
    return SimpleNamespace(
        type="message",
        role=role,
        text_content=text,
        metrics=metrics or {},
        interrupted=interrupted,
    )


class FakeAgentSession:
    """Stands in for AgentSession: records what is said, keeps the `on` handlers and lets a test emit events.

    `owner_says` adds an owner's utterance to the history, as the end of a turn does.
    """

    def __init__(self) -> None:
        self.handlers: dict[str, list] = {}
        self.input = mock.MagicMock()
        self.start = mock.AsyncMock()
        self.aclose = mock.AsyncMock()
        self.llm = mock.MagicMock()
        self.said: list[str] = []
        self.history = SimpleNamespace(items=[])
        self.agent_state = "listening"
        self.user_state = "listening"
        # The model's reply in flight: None when no reply is on its way.
        self.current_speech = None
        self.say = mock.Mock(side_effect=lambda text, **_: FakeHandle(self.said, text))

    def owner_says(self, text: str) -> None:
        self.history.items.append(message("user", text))

    def on(self, name: str, fn=None):
        if fn is None:
            return lambda f: self.on(name, f)
        self.handlers.setdefault(name, []).append(fn)
        return fn

    def emit(self, name: str, **kwargs) -> None:
        for fn in self.handlers.get(name, []):
            fn(SimpleNamespace(**kwargs))


class FakeState:
    """Stands in for state.State: sessions by address, their speech names, the refusal of each session that has one."""

    def __init__(
        self,
        names: dict[str, str] | None = None,
        busy: tuple[str, ...] = (),
        unknown: tuple[str, ...] = (),
    ) -> None:
        self.names = {"t1": "praca"} if names is None else names
        self.busy = set(busy)
        self.unknown = set(unknown)
        self.start = mock.AsyncMock()
        self.stop = mock.AsyncMock()

    def find_address(self, name: str) -> str | None:
        wanted = name.strip().casefold()
        matches = [a for a, n in self.names.items() if wanted in {a.casefold(), n.casefold()}]
        return matches[0] if len(matches) == 1 else None

    def speech_name(self, address: str) -> str | None:
        return self.names.get(address)

    def speech_names(self) -> list[str]:
        return list(self.names.values())

    def refusal(self, address: str) -> str | None:
        if address in self.unknown:
            return "unknown"
        if address in self.busy:
            return "busy"
        return None

    def text(self) -> str:
        return "SNAPSHOT"
