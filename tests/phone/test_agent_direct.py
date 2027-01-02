"""Voice process with a direct model: the session state, consent, commands and the outcome loop.

The agent mode is checked too: it keeps its own tools and starts none of these parts.
"""

from __future__ import annotations

import asyncio
import errno
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "scripts", "phone"))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import agent  # noqa: E402
import bridge  # noqa: E402
import commands  # noqa: E402
import config  # noqa: E402
import consent  # noqa: E402
import lang  # noqa: E402
import send  # noqa: E402
import state as state_mod  # noqa: E402
from fakes import OWNER, STRANGER, FakeAgentSession, FakeHandle, FakeState, make_config, make_context  # noqa: E402
from livekit.agents import StopResponse  # noqa: E402
from livekit.agents import llm as lk_llm  # noqa: E402

PACK = lang.load("pl-PL")
CALLER = "sip-caller"  # the identity of the SIP participant that types the PIN
OTHER = "sip-other"  # another participant in the same room
PIN = "123456"


def _llm_error(recoverable: bool = False) -> lk_llm.LLMError:
    return lk_llm.LLMError(timestamp=0.0, label="test", error=RuntimeError("test"), recoverable=recoverable)


class _Clock:
    """One clock for consent and commands, so the times in the tests are exact."""

    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


def _texts(items) -> list[str]:
    return [getattr(i, "text_content", None) or "" for i in items]


class DirectCase(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = os.path.realpath(self.tmp.name)
        self.root = Path(self.base) / "commands"
        self.clock = _Clock()
        self.session = FakeAgentSession()
        self.state = FakeState()
        start = mock.patch.object(send, "start", return_value=mock.MagicMock(**{"poll.return_value": None}))
        self.send_start = start.start()
        self.addCleanup(start.stop)
        # The coordinator's checks pass unless a test says otherwise; the real check runs omc.
        check = mock.patch.object(send, "check", return_value=None)
        self.send_check = check.start()
        self.addCleanup(check.stop)
        self.direct = self._direct(self.state)

    def _direct(self, state: FakeState) -> agent._Direct:
        consent_ = consent.Consent("pl-PL", clock=self.clock)
        commands_ = commands.Commands("pl-PL", self.root, consent_, clock=self.clock)
        return agent._Direct(state=state, consent=consent_, commands=commands_)

    def _assistant(self) -> agent.Assistant:
        return agent.Assistant(make_context(), PACK, self.direct)

    def _run(self) -> SimpleNamespace:
        return SimpleNamespace(session=self.session)

    async def _owner(self, assistant, text: str, started: float | None = None, turn_ctx=None):
        """The owner's turn ends: the hook runs with the session attached, as in LiveKit."""
        turn_ctx = turn_ctx if turn_ctx is not None else lk_llm.ChatContext.empty()
        metrics = {} if started is None else {"started_speaking_at": started}
        message = SimpleNamespace(text_content=text, metrics=metrics)
        with mock.patch.object(agent.Assistant, "session", new_callable=mock.PropertyMock, return_value=self.session):
            await assistant.on_user_turn_completed(turn_ctx, message)
        return turn_ctx

    def _folders(self) -> list[str]:
        return os.listdir(self.root) if self.root.is_dir() else []

    def _status(self, folder: str) -> dict:
        return json.loads((self.root / folder / send.STATUS_FILE).read_text(encoding="utf-8"))

    def _tell_outcomes(self) -> list[str]:
        """Says the outcomes on disk as the call does: each sentence, then told. Returns the sentences."""
        pairs = self.direct.commands.collect()
        for folder, sentence in pairs:
            self.direct.commands.told(folder, sentence)
        return [sentence for _, sentence in pairs]

    async def _until(self, condition) -> None:
        """Waits for an event the test checks: the condition becomes true, not after a fixed time."""
        for _ in range(500):
            if condition():
                return
            await asyncio.sleep(0.01)
        self.fail("the condition was not reached")

    def _question_spoken_for(self, name: str = "praca", text: str = "Poluzuj rozmowę.") -> None:
        """A command whose question has been read: the consent window is open from now on."""
        start = self.direct.commands.request("t1", name, text, refusal=None)
        self.assertTrue(start.asked)
        self.direct.consent.question_spoken()


class AgentModeTest(DirectCase):
    async def test_agent_mode_keeps_only_end_call(self):
        assistant = agent.Assistant(make_context(), PACK)
        self.assertEqual([t.id for t in assistant.tools], ["end_call"])

    def test_agent_mode_keeps_the_call_instruction(self):
        self.assertEqual(agent.Assistant(make_context(), PACK).instructions, agent.CALL_INSTRUCTION)

    async def test_agent_mode_turn_has_no_snapshot(self):
        assistant = agent.Assistant(make_context(), PACK)
        turn_ctx = await self._owner(assistant, "jak tam")
        self.assertEqual(_texts(turn_ctx.items), [])

    def test_agent_mode_starts_no_direct_parts(self):
        self.assertIsNone(agent._direct_parts(make_config(model="agent"), PACK))

    def test_direct_mode_builds_its_parts(self):
        with mock.patch.dict(os.environ, {config.RUNTIME_ENV: os.path.join(self.base, "runtime.json")}):
            parts = agent._direct_parts(make_config(model="direct"), PACK)
        self.assertIsInstance(parts, agent._Direct)
        self.assertIsInstance(parts.state, state_mod.State)
        self.assertIsInstance(parts.consent, consent.Consent)
        self.assertIsInstance(parts.commands, commands.Commands)


class DirectToolsTest(DirectCase):
    def test_direct_mode_adds_only_the_command_tool(self):
        assistant = self._assistant()
        self.assertEqual({t.id for t in assistant.tools}, {"end_call", "prepare_command"})

    def test_direct_instruction_names_the_language_of_the_pack(self):
        self.assertIn(f"Speak {PACK.text('model_language')}.", self._assistant().instructions)

    def test_direct_instruction_carries_no_name_of_the_owner_or_of_the_session_agent(self):
        # The names are kept as SHA-256 hashes of their lower-cased form, so this file does not spell them out.
        name_hashes = {
            "ccc68482d9e0eee0789e64c7674421076738f8836857ea89bcd0afb832bf3fc3",
            "39c967ef901a2934ebc93ccedb62843768529dbd2e1646996948926f6a589f62",
            "2ab819d8b9a45ec5e5e5e64cc11548d1c13c47b52fcb52dee13aedef74e2fc2e",
        }
        words = re.findall(r"\w+", agent.DIRECT_INSTRUCTION.lower())
        self.assertFalse({hashlib.sha256(w.encode("utf-8")).hexdigest() for w in words} & name_hashes)

    def test_direct_instruction_assumes_no_work_on_omc_and_no_session_screen(self):
        self.assertNotIn("owner of OMC", agent.DIRECT_INSTRUCTION)
        self.assertNotIn("OMC work", agent.DIRECT_INSTRUCTION)
        self.assertNotIn("session_status", agent.DIRECT_INSTRUCTION)

    def test_the_assistant_has_no_session_screen_method(self):
        self.assertFalse(hasattr(agent.Assistant, "session_status"))


class TurnHookTest(DirectCase):
    async def test_snapshot_goes_into_this_turn_only(self):
        assistant = self._assistant()
        turn_ctx = await self._owner(assistant, "jak tam")
        self.assertTrue(any("SNAPSHOT" in t for t in _texts(turn_ctx.items)))
        self.assertFalse(any("SNAPSHOT" in t for t in _texts(assistant.chat_ctx.items)))

    async def test_consent_yes_sends_and_confirms_without_a_model_turn(self):
        assistant = self._assistant()
        self._question_spoken_for()
        with self.assertRaises(StopResponse):
            await self._owner(assistant, "tak", started=1001.0)
        self.assertEqual(self.session.said, [PACK.text("send_started", name="praca")])
        self.send_start.assert_called_once()
        history = _texts(assistant.chat_ctx.items)
        self.assertIn("tak", history)
        self.assertIn(agent.NOTE_SENT, history)
        self.assertFalse(any("SNAPSHOT" in t for t in history))

    async def test_consent_yes_whose_sender_does_not_start_tells_the_model_nothing_was_sent(self):
        assistant = self._assistant()
        self._question_spoken_for()
        self.send_start.side_effect = OSError("no interpreter")
        with self.assertRaises(StopResponse):
            await self._owner(assistant, "tak", started=1001.0)
        self.assertEqual(self.session.said, [PACK.text("send_not_sent", name="praca")])
        history = _texts(assistant.chat_ctx.items)
        self.assertIn(agent.NOTE_START_FAILED, history)
        self.assertNotIn(agent.NOTE_SENT, history)
        self.assertEqual(self._folders(), [])

    async def test_refusal_sends_nothing_and_notes_only_this_turn(self):
        assistant = self._assistant()
        self._question_spoken_for()
        turn_ctx = await self._owner(assistant, "nie, zmień", started=1001.0)
        self.assertTrue(any(agent.NOTE_NOT_SENT in t for t in _texts(turn_ctx.items)))
        self.assertEqual(self.session.said, [])
        self.send_start.assert_not_called()
        # The refusal stays on disk until its sentence is told, as every outcome does.
        (folder,) = self._folders()
        self.assertEqual(self._status(folder), {"state": "odmowa", "reason": "refused"})
        self.assertEqual(self._tell_outcomes(), [PACK.text("send_refused")])
        self.assertEqual(self._folders(), [])
        self.assertFalse(self.direct.consent.pending())

    async def test_answer_that_started_before_the_question_ended_is_not_consent(self):
        assistant = self._assistant()
        self.direct.commands.request("t1", "praca", "Poluzuj.", refusal=None)
        # The question is not read yet when the owner starts speaking: the answer does not count.
        turn_ctx = await self._owner(assistant, "tak", started=999.5)
        self.send_start.assert_not_called()
        self.assertTrue(any(agent.NOTE_NOT_SENT in t for t in _texts(turn_ctx.items)))

    async def test_answer_without_a_start_time_is_not_consent(self):
        assistant = self._assistant()
        self._question_spoken_for()
        await self._owner(assistant, "tak", started=None)
        self.send_start.assert_not_called()
        (folder,) = self._folders()
        self.assertEqual(self._status(folder), {"state": "odmowa", "reason": "early"})
        self.assertEqual(self._tell_outcomes(), [PACK.text("consent_reason_early")])
        self.assertEqual(self._folders(), [])


class PrepareCommandTest(DirectCase):
    async def test_empty_text_asks_what_to_write(self):
        assistant = self._assistant()
        for text in ("", "  ", "..."):
            with self.subTest(text=text):
                result = await assistant.prepare_command(self._run(), "praca", text)
                self.assertEqual(result, PACK.text("empty_command"))
        self.assertEqual(self.session.said, [])
        self.assertEqual(self._folders(), [])

    async def test_ambiguous_name_asks_and_sends_nothing(self):
        self.state = FakeState({"t1": "praca, pierwsza", "t2": "praca, druga"})
        self.direct = self._direct(self.state)
        result = await self._assistant().prepare_command(self._run(), "praca", "Poluzuj.")
        self.assertEqual(result, PACK.text("ambiguous_session", names="praca, pierwsza, praca, druga"))
        self.assertEqual(self.session.said, [])
        self.assertEqual(self._folders(), [])

    async def test_no_session_at_all_says_so(self):
        self.state = FakeState({})
        self.direct = self._direct(self.state)
        result = await self._assistant().prepare_command(self._run(), "praca", "Poluzuj.")
        self.assertEqual(result, PACK.text("no_session"))

    async def test_unknown_state_is_refused_before_the_check_and_nothing_is_sent(self):
        self.state = FakeState(unknown=("t1",))
        self.direct = self._direct(self.state)
        result = await self._assistant().prepare_command(self._run(), "praca", "Poluzuj.")
        self.assertEqual(result, PACK.text("state_unreadable"))
        self.send_check.assert_not_called()
        self.assertEqual(self.session.said, [])
        self.assertEqual(self._folders(), [])
        self.assertFalse(self.direct.consent.pending())

    async def test_busy_session_gets_no_command(self):
        self.state = FakeState(busy=("t1",))
        self.direct = self._direct(self.state)
        result = await self._assistant().prepare_command(self._run(), "praca", "Poluzuj.")
        self.assertEqual(result, PACK.text("send_busy", name="praca"))
        self.assertEqual(self._folders(), [])

    async def test_question_is_read_then_the_consent_window_opens(self):
        assistant = self._assistant()
        with self.assertRaises(StopResponse):
            await assistant.prepare_command(self._run(), "praca", "Poluzuj rozmowę.")
        expected = PACK.text(
            "consent_question",
            kind=PACK.text("consent_kind_message"),
            description=PACK.text("command_description", name="praca", text="Poluzuj rozmowę."),
        )
        self.assertEqual(self.session.said, [expected])
        # The whole command is in the question: the owner consents to what he hears.
        self.assertIn("Poluzuj rozmowę.", self.session.said[0])
        self.assertTrue(self.direct.consent.pending())

    async def test_coordinator_check_runs_before_the_question_and_its_refusal_is_said(self):
        self.send_check.return_value = "hooks_not_enabled"
        result = await self._assistant().prepare_command(self._run(), "praca", "Poluzuj.")
        self.send_check.assert_called_once_with("t1")
        self.assertEqual(result, PACK.text("send_refused_hooks_not_enabled"))
        self.assertEqual(self.session.said, [])
        self.assertFalse(self.direct.consent.pending())
        self.assertEqual(self._folders(), [])

    async def test_question_cut_off_drops_the_command(self):
        self.session.say = mock.Mock(return_value=FakeHandle(self.session.said, "pytanie", interrupted=True))
        result = await self._assistant().prepare_command(self._run(), "praca", "Poluzuj.")
        self.assertEqual(result, PACK.text("question_not_heard"))
        self.assertFalse(self.direct.consent.pending())
        (folder,) = self._folders()
        self.assertEqual(self._status(folder), {"state": "odmowa", "reason": "interrupted"})
        self.assertEqual(self._tell_outcomes(), [PACK.text("consent_reason_interrupted")])
        self.assertEqual(self._folders(), [])

    async def test_question_waits_until_the_owner_stops_speaking(self):
        self.session.user_state = "speaking"
        assistant = self._assistant()
        with mock.patch.object(agent, "SILENCE_STEP_S", 0.01):
            task = asyncio.create_task(assistant.prepare_command(self._run(), "praca", "Poluzuj."))
            await asyncio.sleep(0.05)
            self.assertEqual(self.session.said, [])
            self.session.user_state = "listening"
            with self.assertRaises(StopResponse):
                await asyncio.wait_for(task, 1)
        self.assertEqual(len(self.session.said), 1)

    async def test_command_the_tts_would_change_is_refused_before_the_question(self):
        for text in (
            "Napisz **wynik** testów.",
            "Uruchom ~~stare~~ testy.",
            "Zobacz [dokument](https://example.com/a).",
            "Zrób commit z dopiskiem [skip ci].",
            "Powiedz to szeptem: <whisper>x</whisper>.",
        ):
            with self.subTest(text=text):
                result = await self._assistant().prepare_command(self._run(), "praca", text)
                self.assertEqual(result, PACK.text("send_refused_spoken"))
                self.assertEqual(self.session.said, [])
                self.assertFalse(self.direct.consent.pending())
                self.assertEqual(self._folders(), [])

    async def test_underscores_are_asked_as_words_and_the_session_gets_the_command_as_said(self):
        text = "Popraw `src/__tests__/foo` i zmień __init__.py."
        with self.assertRaises(StopResponse):
            await self._assistant().prepare_command(self._run(), "praca", text)
        question = self.session.said[0]
        self.assertIn(self.direct.commands.speech(text), question)
        self.assertIn(PACK.text("underscore"), question)
        self.assertNotIn("_", question)
        self.assertNotIn("`", question)
        (folder,) = self._folders()
        body = (self.root / folder / send.BODY_FILE).read_text(encoding="utf-8")
        self.assertEqual(body, text)

    async def test_owner_speaking_during_the_sender_check_is_waited_out(self):
        def check(address: str) -> None:
            self.session.user_state = "speaking"

        self.send_check.side_effect = check
        assistant = self._assistant()
        with mock.patch.object(agent, "SILENCE_STEP_S", 0.01):
            task = asyncio.create_task(assistant.prepare_command(self._run(), "praca", "Poluzuj."))
            await self._until(lambda: self.send_check.called and self.session.user_state == "speaking")
            self.assertEqual(self.session.said, [])
            self.session.user_state = "listening"
            with self.assertRaises(StopResponse):
                await asyncio.wait_for(task, 1)
        self.assertEqual(len(self.session.said), 1)


class ReadAloudTest(unittest.IsolatedAsyncioTestCase):
    """The command is checked against the session's default text filters: the ones the TTS runs."""

    def test_every_default_filter_is_known_here(self):
        for name in agent.DEFAULT_TTS_TEXT_TRANSFORMS:
            with self.subTest(name=name):
                self.assertIn(name, agent._TEXT_FILTERS)

    async def test_plain_command_is_read_unchanged(self):
        self.assertEqual(await agent._read_aloud("Poluzuj rozmowę."), "Poluzuj rozmowę.")

    async def test_strikethrough_and_link_address_are_not_read(self):
        cases = (("Uruchom ~~stare~~ testy.", "stare"), ("Zobacz [dokument](https://example.com/a).", "https"))
        for text, removed in cases:
            with self.subTest(text=text):
                self.assertNotIn(removed, await agent._read_aloud(text))

    def test_only_white_space_differs_is_the_same_words(self):
        self.assertTrue(agent._same_words("Poluzuj  rozmowę.\n", "Poluzuj rozmowę."))
        self.assertFalse(agent._same_words("Poluzuj rozmowę.", "Poluzuj rozmowę!"))


class OutcomeLoopTest(DirectCase):
    def setUp(self) -> None:
        super().setUp()
        for name, value in (("POLL_EVERY_S", 0.01), ("RESULT_SILENCE_S", 0.01), ("SILENCE_STEP_S", 0.01)):
            patch = mock.patch.object(agent, name, value)
            patch.start()
            self.addCleanup(patch.stop)

    def _finished(self, result: str) -> str:
        """A command sent and answered by its session: the sender wrote result.json. Returns its folder name."""
        self._question_spoken_for()
        self.clock.now = 1001.0
        decision = self.direct.consent.answer("tak", 1000.5)
        self.direct.commands.decided(decision)
        (folder,) = self._folders()
        (self.root / folder / send.RESULT_FILE).write_text(json.dumps({"result": result}), encoding="utf-8")
        return folder

    async def _loop(self, ready: asyncio.Event, closed: asyncio.Event) -> asyncio.Task:
        return asyncio.create_task(agent._commands_loop(self.session, closed, self.direct, PACK, ready))

    async def test_outcome_is_said_once_and_then_marked_as_said(self):
        self._finished("Zrobione.")
        ready, closed = asyncio.Event(), asyncio.Event()
        ready.set()
        task = await self._loop(ready, closed)
        await asyncio.sleep(0.1)
        closed.set()
        await asyncio.wait_for(task, 1)
        self.assertEqual(self.session.said, [PACK.text("send_result", name="praca", result="Zrobione.")])
        self.assertEqual(self.direct.commands.collect(), [])

    async def test_outcome_waits_for_the_greeting_or_second_turn(self):
        self._finished("Zrobione.")
        ready, closed = asyncio.Event(), asyncio.Event()
        task = await self._loop(ready, closed)
        await asyncio.sleep(0.05)
        self.assertEqual(self.session.said, [])
        ready.set()
        await asyncio.sleep(0.1)
        closed.set()
        await asyncio.wait_for(task, 1)
        self.assertEqual(len(self.session.said), 1)

    async def test_outcome_that_cannot_be_spoken_stays_for_the_next_call(self):
        self._finished("Zrobione.")
        self.session.say = mock.Mock(side_effect=lambda text, **_: FakeHandle(self.session.said, text, interrupted=True))
        ready, closed = asyncio.Event(), asyncio.Event()
        ready.set()
        task = await self._loop(ready, closed)
        await asyncio.sleep(0.1)
        closed.set()
        await asyncio.wait_for(task, 1)
        self.assertEqual(
            self.direct.commands.collect(),
            [(self._folders()[0], PACK.text("send_result", name="praca", result="Zrobione."))],
        )

    async def test_a_refusal_is_not_said_once_a_new_command_has_replaced_it(self):
        # The model is still thinking, so the refusal waits for quiet. Then a new command is asked and said yes to,
        # and only then is the phone quiet: the refusal is no longer due and is not said.
        self.session.agent_state = "thinking"
        self._question_spoken_for()
        await self._owner(self._assistant(), "nie", started=1001.0)
        ready, closed = asyncio.Event(), asyncio.Event()
        ready.set()
        with mock.patch.object(self.direct.commands, "collect", wraps=self.direct.commands.collect) as collect:
            task = await self._loop(ready, closed)
            await self._until(lambda: collect.call_count >= 1)
            assistant = self._assistant()
            with self.assertRaises(StopResponse):
                await assistant.prepare_command(self._run(), "praca", "Poluzuj.")
            with self.assertRaises(StopResponse):
                await self._owner(assistant, "tak", started=1001.0)
            self.session.agent_state = "listening"
            await self._until(lambda: collect.call_count >= 2)
            closed.set()
            await asyncio.wait_for(task, 1)
        self.assertNotIn(PACK.text("send_refused"), self.session.said)
        self.assertEqual(len(self._folders()), 1)

    async def test_question_unanswered_in_time_is_refused(self):
        self._question_spoken_for()
        self.clock.now += consent.LIMIT_S + 1
        ready, closed = asyncio.Event(), asyncio.Event()
        task = await self._loop(ready, closed)
        await asyncio.sleep(0.05)
        closed.set()
        await asyncio.wait_for(task, 1)
        self.assertFalse(self.direct.consent.pending())
        (folder,) = self._folders()
        self.assertEqual(self._status(folder), {"state": "odmowa", "reason": "timeout"})
        self.assertEqual(self._tell_outcomes(), [PACK.text("consent_reason_timeout")])
        self.assertEqual(self._folders(), [])
        self.send_start.assert_not_called()

    async def test_hangup_before_consent_is_said_in_the_next_call(self):
        self.direct.commands.request("t1", "praca", "Poluzuj.", refusal=None)
        (folder,) = self._folders()
        ready, closed = asyncio.Event(), asyncio.Event()
        closed.set()
        task = await self._loop(ready, closed)
        await asyncio.wait_for(task, 1)
        self.assertFalse(self.direct.consent.pending())
        self.send_start.assert_not_called()
        next_call = commands.Commands(
            "pl-PL", self.root, consent.Consent("pl-PL", clock=self.clock), clock=self.clock
        )
        self.assertEqual(next_call.collect(), [(folder, PACK.text("send_hangup", name="praca"))])


class StartedSpeakingTest(unittest.TestCase):
    def test_epoch_seconds_from_the_metrics(self):
        self.assertEqual(agent._started_speaking_at(SimpleNamespace(metrics={"started_speaking_at": 5})), 5.0)

    def test_missing_or_bool_value_never_counts_as_consent(self):
        self.assertEqual(agent._started_speaking_at(SimpleNamespace(text_content="tak")), float("-inf"))
        self.assertEqual(agent._started_speaking_at(SimpleNamespace(metrics={"started_speaking_at": True})), float("-inf"))


class OutgoingDirectTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        env = mock.patch.dict(
            os.environ,
            {bridge.BRIDGE_DIR_ENV: self.tmp.name, config.RUNTIME_ENV: os.path.join(self.tmp.name, "runtime.json")},
        )
        env.start()
        self.addCleanup(env.stop)
        self.session = FakeAgentSession()
        session_patch = mock.patch.object(agent, "_session", return_value=self.session)
        session_patch.start()
        self.addCleanup(session_patch.stop)
        warm_up = mock.patch.object(agent.models, "warm_up")
        self.warm_up = warm_up.start()
        self.addCleanup(warm_up.stop)
        self.state = FakeState()
        consent_ = consent.Consent("pl-PL")
        parts = mock.patch.object(
            agent,
            "_direct_parts",
            return_value=agent._Direct(
                state=self.state,
                consent=consent_,
                commands=commands.Commands("pl-PL", Path(self.tmp.name) / "commands", consent_),
            ),
        )
        self.parts = parts.start()
        self.addCleanup(parts.stop)

    async def test_direct_call_starts_the_state_and_stops_it_when_the_session_closes(self):
        ctx = make_context({"call": True})
        await agent._outgoing(ctx, make_config(model="direct"))
        self.assertEqual(self.session.said, [lang.load("pl-PL").text("greeting")])
        self.state.start.assert_awaited_once()
        self.session.emit("close")
        await asyncio.sleep(0.05)
        self.state.stop.assert_awaited_once()

    async def test_direct_call_warms_up_the_model_with_its_own_instruction(self):
        await agent._outgoing(make_context({"call": True}), make_config(model="direct"))
        self.warm_up.assert_called_once()
        self.assertEqual(
            self.warm_up.call_args.kwargs["instruction"],
            agent.DIRECT_INSTRUCTION.format(language=lang.load("pl-PL").text("model_language")),
        )

    async def test_direct_call_apologizes_for_a_silence_of_the_agent(self):
        self.session.generate_reply = mock.Mock()
        with mock.patch.object(agent, "SILENCE_GUARD_S", 0.01):
            await agent._outgoing(make_context({"call": True}), make_config(model="direct"))
            self.session.emit("conversation_item_added", item=SimpleNamespace(type="message", role="user", metrics={}))
            await asyncio.sleep(0.05)
        self.session.generate_reply.assert_called_once()

    async def asyncTearDown(self) -> None:
        """The background tasks of a call end before the environment they write to is removed."""
        tasks = list(agent._tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    def _other_process(self) -> int:
        """The pid of a live process that is not this one: the claim of another call."""
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])

        def stop() -> None:
            child.kill()
            child.wait()

        self.addCleanup(stop)
        return child.pid

    async def _until_gone(self, path: Path) -> None:
        for _ in range(500):
            if not path.exists():
                return
            await asyncio.sleep(0.01)
        self.fail("the claim was not given back")

    async def test_a_direct_call_holds_the_claim_until_the_session_closes(self):
        claim = Path(self.tmp.name) / bridge.INCOMING_CLAIM
        await agent._outgoing(make_context({"call": True}), make_config(model="direct"))
        self.assertEqual(claim.read_text(encoding="utf-8"), str(os.getpid()))
        self.session.emit("close")
        await self._until_gone(claim)

    async def test_a_direct_call_dials_when_the_claim_cannot_be_written(self):
        ctx = make_context({"call": True})
        with (
            mock.patch.object(bridge, "claim_incoming", side_effect=OSError(errno.ENOSPC, "no space left")),
            self.assertLogs("omc.phone", level="WARNING") as logs,
        ):
            await agent._outgoing(ctx, make_config(model="direct"))
        self.assertEqual(len(logs.output), 1)
        ctx.api.sip.create_sip_participant.assert_awaited_once()
        self.assertEqual(self.session.said, [lang.load("pl-PL").text("greeting")])
        self.state.start.assert_awaited_once()

    async def test_a_cancelled_outgoing_call_gives_back_the_claim(self):
        claim = Path(self.tmp.name) / bridge.INCOMING_CLAIM
        dialing = asyncio.Event()

        async def dial(ctx, cfg):
            dialing.set()
            await asyncio.Event().wait()

        with mock.patch.object(agent, "_dial", new=dial):
            task = asyncio.create_task(agent._outgoing(make_context({"call": True}), make_config(model="direct")))
            await asyncio.wait_for(dialing.wait(), 5)
            self.assertTrue(claim.exists())
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertFalse(claim.exists())

    async def test_a_direct_call_dials_when_another_call_holds_the_claim(self):
        claim = Path(self.tmp.name) / bridge.INCOMING_CLAIM
        other = self._other_process()
        claim.write_text(str(other), encoding="utf-8")
        ctx = make_context({"call": True})
        await agent._outgoing(ctx, make_config(model="direct"))
        ctx.api.sip.create_sip_participant.assert_awaited_once()
        self.assertEqual(self.session.said, [lang.load("pl-PL").text("greeting")])
        self.state.start.assert_awaited_once()
        self.session.emit("close")
        await asyncio.sleep(0.05)
        self.assertEqual(claim.read_text(encoding="utf-8"), str(other))

    async def test_a_failed_dial_gives_the_claim_back(self):
        claim = Path(self.tmp.name) / bridge.INCOMING_CLAIM
        held_while_dialing = []

        async def dial(ctx, cfg):
            held_while_dialing.append(claim.exists())
            raise RuntimeError("no answer")

        with mock.patch.object(agent, "_dial", new=dial):
            await agent._outgoing(make_context({"call": True}), make_config(model="direct"))
        self.assertEqual(held_while_dialing, [True])
        self.assertFalse(claim.exists())
        self.state.stop.assert_awaited_once()


class _Reply:
    """The model's reply in flight: it ends when the test ends it, or when it is cut off."""

    def __init__(self) -> None:
        self.ended = asyncio.Event()

    def done(self) -> bool:
        return self.ended.is_set()

    async def wait_for_playout(self) -> None:
        await self.ended.wait()


class SilenceGuardTest(unittest.IsolatedAsyncioTestCase):
    """With a direct model: the apology after a silence of the agent, and no apology while a consent question is open."""

    def setUp(self) -> None:
        patch = mock.patch.object(agent, "SILENCE_GUARD_S", 0.01)
        patch.start()
        self.addCleanup(patch.stop)
        self.session = FakeAgentSession()
        self.session.generate_reply = mock.Mock()
        self.consent = consent.Consent("pl-PL")
        agent._silence_guard(self.session, self.consent, PACK)

    def _owner_spoke(self) -> None:
        self.session.emit("conversation_item_added", item=SimpleNamespace(type="message", role="user"))

    async def test_silence_without_a_question_is_apologized_for(self):
        self._owner_spoke()
        await asyncio.sleep(0.05)
        self.session.generate_reply.assert_called_once()
        instructions = self.session.generate_reply.call_args.kwargs["instructions"]
        self.assertIn("Apologize", instructions)
        self.assertIn("You have been silent", instructions)
        self.assertIn(PACK.text("model_language"), instructions)

    async def test_silence_while_a_consent_question_is_open_is_kept(self):
        self.consent.ask("action", "message", "Sending.")
        self._owner_spoke()
        await asyncio.sleep(0.05)
        self.session.generate_reply.assert_not_called()

    async def test_thinking_arms_the_guard_and_speaking_disarms_it(self):
        self.session.emit("agent_state_changed", new_state="thinking")
        self.session.emit("agent_state_changed", new_state="speaking")
        await asyncio.sleep(0.05)
        self.session.generate_reply.assert_not_called()
        self.session.emit("agent_state_changed", new_state="thinking")
        await asyncio.sleep(0.05)
        self.session.generate_reply.assert_called_once()

    async def test_the_apology_waits_while_the_owner_still_speaks(self):
        self.session.user_state = "speaking"
        self._owner_spoke()
        await asyncio.sleep(0.05)
        self.session.generate_reply.assert_not_called()
        self.session.user_state = "listening"
        await asyncio.sleep(0.05)
        self.session.generate_reply.assert_called_once()

    async def test_closing_the_session_cancels_the_guard(self):
        self._owner_spoke()
        self.session.emit("close")
        await asyncio.sleep(0.05)
        self.session.generate_reply.assert_not_called()

    async def test_a_reply_still_on_its_way_is_not_asked_for_a_second_time(self):
        reply = _Reply()
        self.session.current_speech = reply
        self.session.emit("agent_state_changed", new_state="thinking")
        await asyncio.sleep(0.05)
        self.session.generate_reply.assert_not_called()
        # Once that reply is over, a silence is the agent's again and the apology comes.
        reply.ended.set()
        self.session.emit("agent_state_changed", new_state="thinking")
        await asyncio.sleep(0.05)
        self.session.generate_reply.assert_called_once()

    async def test_a_model_error_disarms_the_guard(self):
        self._owner_spoke()
        self.session.emit("error", error=_llm_error())
        await asyncio.sleep(0.05)
        self.session.generate_reply.assert_not_called()

    async def test_a_recoverable_model_error_keeps_the_guard(self):
        self._owner_spoke()
        self.session.emit("error", error=_llm_error(recoverable=True))
        await asyncio.sleep(0.05)
        self.session.generate_reply.assert_called_once()


class ModelErrorTest(unittest.TestCase):
    def test_a_model_error_is_told_in_the_pack_sentence_and_other_errors_are_not(self):
        session = FakeAgentSession()
        told = agent._model_failed(session, PACK)
        told(SimpleNamespace(error=_llm_error()))
        told(SimpleNamespace(error=RuntimeError("not a model error")))
        self.assertEqual(session.said, [PACK.text("model_error")])

    def test_a_recoverable_model_error_is_not_told(self):
        session = FakeAgentSession()
        told = agent._model_failed(session, PACK)
        told(SimpleNamespace(error=_llm_error(recoverable=True)))
        self.assertEqual(session.said, [])


class DialLimitTest(unittest.IsolatedAsyncioTestCase):
    async def test_the_sip_call_limit_is_the_limit_of_the_model_plus_a_minute(self):
        for model, limit in (("direct", agent.DIRECT_CALL_LIMIT_S), ("agent", agent.CALL_LIMIT_S)):
            with self.subTest(model=model):
                ctx = make_context()
                await agent._dial(ctx, make_config(model=model))
                request = ctx.api.sip.create_sip_participant.call_args.args[0]
                self.assertEqual(request.max_call_duration.seconds, int(limit) + 60)


class LlmNodeTest(DirectCase):
    """Only words wait for an open consent question. A usage chunk or an empty one passes, so the stream ends."""

    async def _collect(self, assistant) -> list:
        return [chunk async for chunk in assistant.llm_node(lk_llm.ChatContext.empty(), [], None)]

    def _model(self, *chunks) -> mock.Mock:
        async def stream():
            for chunk in chunks:
                yield chunk

        return mock.Mock(side_effect=lambda *_args: stream())

    async def test_usage_after_a_tool_call_passes_while_the_question_waits(self):
        assistant = self._assistant()
        self.direct.consent.ask("action", "message", "Sending.")
        tool_call = SimpleNamespace(delta=SimpleNamespace(content=None, tool_calls=[object()]), usage=None)
        usage = SimpleNamespace(delta=None, usage=SimpleNamespace(prompt_tokens=10))
        with mock.patch.object(agent.Agent.default, "llm_node", self._model(tool_call, usage)):
            chunks = await asyncio.wait_for(self._collect(assistant), 1)
        self.assertEqual(chunks, [tool_call, usage])

    async def test_text_waits_for_the_answer_to_the_question(self):
        assistant = self._assistant()
        self.direct.consent.ask("action", "message", "Sending.")
        text = SimpleNamespace(delta=SimpleNamespace(content="Tak.", tool_calls=None), usage=None)
        with mock.patch.object(agent.Agent.default, "llm_node", self._model(text)):
            task = asyncio.create_task(self._collect(assistant))
            await asyncio.sleep(0.05)
            self.assertFalse(task.done())
            self.direct.consent.cancel("hangup")
            chunks = await asyncio.wait_for(task, 1)
        self.assertEqual(chunks, [text])


def _gone_pid() -> int:
    """The pid of a process that has ended: the claim or the mark of a call that is gone."""
    process = subprocess.Popen([sys.executable, "-c", "pass"])
    process.wait()
    return process.pid


class IncomingDirectTest(unittest.IsolatedAsyncioTestCase):
    """A call to the phone from outside: a direct model with incomingCall on answers the owner's number only."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        env = mock.patch.dict(
            os.environ,
            {bridge.BRIDGE_DIR_ENV: self.tmp.name, config.RUNTIME_ENV: os.path.join(self.tmp.name, "runtime.json")},
        )
        env.start()
        self.addCleanup(env.stop)
        self.session = FakeAgentSession()
        session_patch = mock.patch.object(agent, "_session", return_value=self.session)
        session_patch.start()
        self.addCleanup(session_patch.stop)
        warm_up = mock.patch.object(agent.models, "warm_up")
        self.warm_up = warm_up.start()
        self.addCleanup(warm_up.stop)
        self.state = FakeState()
        consent_ = consent.Consent("pl-PL")
        self.direct = agent._Direct(
            state=self.state,
            consent=consent_,
            commands=commands.Commands("pl-PL", Path(self.tmp.name) / "commands", consent_),
        )
        self.cfg = make_config(model="direct", incoming_call=True)
        pin_env = mock.patch.dict(os.environ, {agent.INCOMING_PIN_ENV: PIN})
        pin_env.start()
        self.addCleanup(pin_env.stop)
        self.mark = Path(self.tmp.name) / bridge.INCOMING_CALL
        self.claim = Path(self.tmp.name) / bridge.INCOMING_CLAIM
        # The PIN lock runs on this clock: the tests move it with self.pin_now.
        self.pin_now = 1000.0
        pin_clock = mock.patch.object(agent, "_pin_now", side_effect=lambda: self.pin_now)
        pin_clock.start()
        self.addCleanup(pin_clock.stop)

    async def asyncTearDown(self) -> None:
        """The background tasks of a call end before the environment they write to is removed."""
        tasks = list(agent._tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    def _other_process(self) -> int:
        """The pid of a live process that is not this one: the claim or the mark of another call."""
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])

        def stop() -> None:
            child.kill()
            child.wait()

        self.addCleanup(stop)
        return child.pid

    def _caller(self, number: str | None):
        """A call whose SIP caller joins with this number. None: the caller shows no number."""
        ctx = make_context()
        attributes = {} if number is None else {agent.ATTR_PHONE: number}
        ctx.wait_for_participant = mock.AsyncMock(
            return_value=SimpleNamespace(attributes=attributes, identity=CALLER)
        )
        return ctx

    async def _until(self, condition) -> None:
        for _ in range(500):
            if condition():
                return
            await asyncio.sleep(0.01)
        self.fail("the condition was not reached")

    async def _type(self, ctx, keys: str, who: str = CALLER) -> None:
        """Waits until the call listens for the keypad, then types `keys` ('#' ends a try) as DTMF of `who`."""
        await self._until(lambda: ctx.room.on.called)
        handler = ctx.room.on.call_args.args[1]
        for key in keys:
            handler(SimpleNamespace(digit=key, participant=SimpleNamespace(identity=who)))
            await asyncio.sleep(0)

    async def _answer(self, ctx, keys: str, who: str = CALLER) -> None:
        """Answers the call and types `keys` on its keypad while it waits for the PIN."""
        task = asyncio.create_task(agent._answer_incoming(ctx, self.cfg, self.direct))
        await self._type(ctx, keys, who)
        await asyncio.wait_for(task, 5)

    async def test_the_owner_with_the_right_pin_is_answered_with_the_incoming_greeting(self):
        ctx = self._caller(OWNER)
        await self._answer(ctx, f"{PIN}#")
        self.assertEqual(self.session.said, [PACK.text("pin_ask"), PACK.text("greeting_incoming")])
        self.state.start.assert_awaited_once()
        self.warm_up.assert_called_once()
        self.assertEqual(self.session.input.set_audio_enabled.call_args_list, [mock.call(False), mock.call(True)])
        ctx.api.room.delete_room.assert_not_awaited()

    async def test_a_wrong_try_is_followed_by_one_more_try(self):
        ctx = self._caller(OWNER)
        await self._answer(ctx, f"999999#{PIN}#")
        self.assertEqual(
            self.session.said,
            [PACK.text("pin_ask"), PACK.text("pin_wrong"), PACK.text("pin_ask"), PACK.text("greeting_incoming")],
        )
        self.state.start.assert_awaited_once()

    async def test_three_wrong_tries_refuse_the_caller_without_a_model(self):
        ctx = self._caller(OWNER)
        with self.assertLogs("omc.phone", level="WARNING") as logs:
            await self._answer(ctx, "999999#" * 3)
        ask, wrong, refused = PACK.text("pin_ask"), PACK.text("pin_wrong"), PACK.text("pin_refused")
        self.assertEqual(self.session.said, [ask, wrong, ask, wrong, ask, refused])
        self.assertNotIn(PIN, "\n".join(logs.output))
        self.state.start.assert_not_awaited()
        self.warm_up.assert_not_called()
        ctx.api.room.delete_room.assert_awaited_once()
        ctx.room.off.assert_called_once()

    async def test_keys_of_another_participant_do_not_count(self):
        ctx = self._caller(OWNER)
        with mock.patch.object(agent, "PIN_TIME_S", 0.05):
            await self._answer(ctx, f"{PIN}#", who=OTHER)
        self.assertEqual(self.session.said, [PACK.text("pin_ask"), PACK.text("pin_refused")])
        self.state.start.assert_not_awaited()
        ctx.api.room.delete_room.assert_awaited_once()

    async def test_the_right_pin_marks_the_call_until_the_call_ends(self):
        ctx = self._caller(OWNER)
        await self._answer(ctx, f"{PIN}#")
        self.assertEqual(self.mark.read_text(encoding="utf-8"), str(os.getpid()))
        self.session.emit("close")
        await self._until(lambda: not self.mark.exists())

    async def test_a_failed_incoming_call_removes_its_mark(self):
        ctx = self._caller(OWNER)
        self.state.start.side_effect = RuntimeError("state failed")
        await self._answer(ctx, f"{PIN}#")
        self.assertFalse(self.mark.exists())
        self.state.stop.assert_awaited()

    async def test_a_cancelled_incoming_call_removes_its_mark_and_gives_back_the_claim(self):
        hold = asyncio.Event()

        async def start_and_wait() -> None:
            await hold.wait()

        self.state.start.side_effect = start_and_wait
        ctx = self._caller(OWNER)
        task = asyncio.create_task(agent._answer_incoming(ctx, self.cfg, self.direct))
        await self._type(ctx, f"{PIN}#")
        await self._until(lambda: self.state.start.called)
        self.assertTrue(self.mark.exists())
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertFalse(self.mark.exists())
        self.assertFalse(self.claim.exists())

    async def test_a_refused_pin_leaves_no_mark(self):
        ctx = self._caller(OWNER)
        await self._answer(ctx, "999999#" * 3)
        self.assertFalse(self.mark.exists())

    async def test_a_foreign_or_hidden_number_gets_no_model(self):
        for number in (STRANGER, None, ""):
            with self.subTest(number=number):
                ctx = self._caller(number)
                with mock.patch.object(agent, "_session", side_effect=AssertionError("model started")):
                    await agent._answer_incoming(ctx, self.cfg, self.direct)
                ctx.api.room.delete_room.assert_awaited_once()
        self.state.start.assert_not_awaited()
        self.assertEqual(self.session.said, [])

    async def test_no_caller_in_time_gets_no_model(self):
        ctx = make_context()
        ctx.wait_for_participant = mock.AsyncMock(side_effect=TimeoutError())
        with mock.patch.object(agent, "_session", side_effect=AssertionError("model started")):
            await agent._answer_incoming(ctx, self.cfg, self.direct)
        ctx.api.room.delete_room.assert_awaited_once()

    async def test_agent_mode_refuses_incoming_calls_without_a_direct_answer(self):
        ctx = make_context()
        with (
            mock.patch.object(agent.config, "load", return_value=make_config(model="agent")),
            mock.patch.object(agent, "_answer_incoming", side_effect=AssertionError("direct answer")),
        ):
            await agent._entry(ctx)
        ctx.api.room.delete_room.assert_awaited_once()

    async def test_a_direct_model_takes_the_incoming_call_from_the_entry_point(self):
        ctx = make_context()
        answer = mock.AsyncMock()
        with (
            mock.patch.object(agent.config, "load", return_value=self.cfg),
            mock.patch.object(agent, "_direct_parts", return_value=self.direct),
            mock.patch.object(agent, "_answer_incoming", answer),
        ):
            await agent._entry(ctx)
        answer.assert_awaited_once_with(ctx, self.cfg, self.direct)

    async def test_incoming_calls_off_refuse_the_owner_without_a_model(self):
        cfg = make_config(model="direct", incoming_call=False)
        ctx = self._caller(OWNER)
        answer = mock.AsyncMock(side_effect=AssertionError("direct answer"))
        with (
            mock.patch.object(agent.config, "load", return_value=cfg),
            mock.patch.object(agent, "_direct_parts", return_value=self.direct),
            mock.patch.object(agent, "_answer_incoming", answer),
            mock.patch.object(agent, "_session", side_effect=AssertionError("model started")),
        ):
            await agent._entry(ctx)
        answer.assert_not_awaited()
        ctx.api.room.delete_room.assert_awaited_once()
        self.state.start.assert_not_awaited()
        self.assertEqual(self.session.said, [])

    async def test_incoming_calls_on_answer_only_the_owner_through_the_entry_point(self):
        cfg = make_config(model="direct", incoming_call=True)
        owner = self._caller(OWNER)
        stranger = self._caller(STRANGER)
        with (
            mock.patch.object(agent.config, "load", return_value=cfg),
            mock.patch.object(agent, "_direct_parts", return_value=self.direct),
        ):
            answered = asyncio.create_task(agent._entry(owner))
            await self._type(owner, f"{PIN}#")
            await asyncio.wait_for(answered, 5)
            owner.api.room.delete_room.assert_not_awaited()
            # The owner's call ends first: with it his claim goes, and the stranger is refused by the number.
            self.session.emit("close")
            await self._until(lambda: not self.claim.exists())
            await agent._entry(stranger)
        self.assertEqual(self.session.said, [PACK.text("pin_ask"), PACK.text("greeting_incoming")])
        stranger.wait_for_participant.assert_awaited_once()
        stranger.api.room.delete_room.assert_awaited_once()
        self.state.start.assert_awaited_once()

    async def test_a_missing_pin_refuses_every_owner_call_before_the_caller_is_waited_for(self):
        ctx = self._caller(OWNER)
        with (
            mock.patch.dict(os.environ, {agent.INCOMING_PIN_ENV: ""}),
            mock.patch.object(agent, "_session", side_effect=AssertionError("model started")),
        ):
            await agent._answer_incoming(ctx, self.cfg, self.direct)
        ctx.wait_for_participant.assert_not_awaited()
        ctx.api.room.delete_room.assert_awaited_once()
        self.state.start.assert_not_awaited()

    async def test_a_pin_that_is_not_6_to_12_digits_refuses_every_owner_call(self):
        for pin in ("12345", "1234567890123", "12a456", ""):
            with self.subTest(pin=pin), mock.patch.dict(os.environ, {agent.INCOMING_PIN_ENV: pin}):
                ctx = self._caller(OWNER)
                await agent._answer_incoming(ctx, self.cfg, self.direct)
                ctx.wait_for_participant.assert_not_awaited()
                ctx.api.room.delete_room.assert_awaited_once()
        self.state.start.assert_not_awaited()


    async def test_a_second_call_while_one_runs_is_refused_before_the_pin_is_asked(self):
        first = self._caller(OWNER)
        answered = asyncio.create_task(agent._answer_incoming(first, self.cfg, self.direct))
        await self._until(lambda: first.room.on.called)
        said = list(self.session.said)
        second = self._caller(OWNER)
        with mock.patch.object(agent, "_session", side_effect=AssertionError("model started")):
            await agent._answer_incoming(second, self.cfg, self.direct)
        second.wait_for_participant.assert_not_awaited()
        second.api.room.delete_room.assert_awaited_once()
        self.assertEqual(self.session.said, said)
        self.assertTrue(self.claim.exists())
        await self._type(first, f"{PIN}#")
        await asyncio.wait_for(answered, 5)
        self.assertEqual(self.session.said, [PACK.text("pin_ask"), PACK.text("greeting_incoming")])
        self.assertEqual(self.mark.read_text(encoding="utf-8"), str(os.getpid()))
        first.api.room.delete_room.assert_not_awaited()

    async def test_a_refused_second_call_leaves_the_claim_and_the_mark_of_the_first(self):
        other = self._other_process()
        self.claim.write_text(str(other), encoding="utf-8")
        self.mark.write_text(str(other), encoding="utf-8")
        ctx = self._caller(OWNER)
        with mock.patch.object(agent, "_session", side_effect=AssertionError("model started")):
            await agent._answer_incoming(ctx, self.cfg, self.direct)
        ctx.wait_for_participant.assert_not_awaited()
        ctx.api.room.delete_room.assert_awaited_once()
        self.assertEqual(self.claim.read_text(encoding="utf-8"), str(other))
        self.assertEqual(self.mark.read_text(encoding="utf-8"), str(other))
        self.assertEqual(list(Path(self.tmp.name).glob(f".{bridge.INCOMING_CLAIM}.*")), [])
        self.assertFalse((Path(self.tmp.name) / agent.PIN_STATE_FILE).exists())

    async def test_a_claim_of_a_process_that_is_gone_does_not_block_the_owner(self):
        self.claim.write_text(str(_gone_pid()), encoding="utf-8")
        ctx = self._caller(OWNER)
        await self._answer(ctx, f"{PIN}#")
        self.assertEqual(self.session.said, [PACK.text("pin_ask"), PACK.text("greeting_incoming")])
        self.assertEqual(self.mark.read_text(encoding="utf-8"), str(os.getpid()))
        self.session.emit("close")
        await self._until(lambda: not self.mark.exists())
        self.assertFalse(self.claim.exists())

    async def test_the_claim_goes_back_when_a_call_is_refused_for_its_pin(self):
        await self._answer(self._caller(OWNER), "999999#" * agent.PIN_ATTEMPTS)
        self.assertFalse(self.claim.exists())
        self.assertFalse(self.mark.exists())

    async def _refused_without_a_pin_prompt(self) -> None:
        refused = self._caller(OWNER)
        with mock.patch.object(agent, "_session", side_effect=AssertionError("model started")):
            await agent._answer_incoming(refused, self.cfg, self.direct)
        refused.wait_for_participant.assert_not_awaited()
        refused.api.room.delete_room.assert_awaited_once()
        self.assertEqual(self.session.said, [])
        self.assertFalse(self.claim.exists())

    async def test_each_call_that_reaches_the_pin_adds_one_to_the_count(self):
        await self._answer(self._caller(OWNER), "999999#" * agent.PIN_ATTEMPTS)
        self.assertEqual(agent._read_pin_state(), (1, 0.0))
        await self._answer(self._caller(OWNER), "999999#" * agent.PIN_ATTEMPTS)
        self.assertEqual(agent._read_pin_state(), (2, 0.0))

    async def test_a_call_cancelled_after_two_wrong_tries_is_counted(self):
        ctx = self._caller(OWNER)
        answered = asyncio.create_task(agent._answer_incoming(ctx, self.cfg, self.direct))
        await self._type(ctx, "999999#" * 2)
        await self._until(lambda: self.session.said.count(PACK.text("pin_ask")) == 3)
        answered.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await answered
        self.assertEqual(agent._read_pin_state(), (1, 0.0))
        self.assertFalse(self.claim.exists())

    async def test_a_say_that_raises_still_counts_the_call(self):
        ctx = self._caller(OWNER)
        said = self.session.say.side_effect

        def say(text, **kwargs):
            if text == PACK.text("pin_wrong"):
                raise RuntimeError("session closed")
            return said(text, **kwargs)

        self.session.say.side_effect = say
        await self._answer(ctx, "999999#")
        self.assertEqual(agent._read_pin_state(), (1, 0.0))
        self.assertFalse(self.claim.exists())
        self.state.stop.assert_awaited_once()
        ctx.api.room.delete_room.assert_awaited_once()

    async def test_a_caller_who_hangs_up_ends_the_pin_wait_at_once(self):
        ctx = self._caller(OWNER)
        answered = asyncio.create_task(agent._answer_incoming(ctx, self.cfg, self.direct))
        await self._until(lambda: PACK.text("pin_ask") in self.session.said)
        self.session.emit("close")
        await asyncio.wait_for(answered, 5)
        self.assertEqual(self.session.said, [PACK.text("pin_ask")])
        self.assertFalse(self.claim.exists())

    async def test_three_calls_without_the_right_pin_lock_the_incoming_calls_for_fifteen_minutes(self):
        for _ in range(agent.PIN_CALLS_LIMIT):
            await self._answer(self._caller(OWNER), "999999#" * agent.PIN_ATTEMPTS)
        self.session.said.clear()
        await self._refused_without_a_pin_prompt()
        self.pin_now += agent.PIN_LOCK_S - 1
        await self._refused_without_a_pin_prompt()
        self.pin_now += 1
        await self._answer(self._caller(OWNER), f"{PIN}#")
        self.assertEqual(self.session.said, [PACK.text("pin_ask"), PACK.text("greeting_incoming")])

    async def test_a_right_pin_clears_the_count_and_a_new_count_starts_from_zero(self):
        await self._answer(self._caller(OWNER), "999999#" * agent.PIN_ATTEMPTS)
        await self._answer(self._caller(OWNER), "999999#" * agent.PIN_ATTEMPTS)
        await self._answer(self._caller(OWNER), f"{PIN}#")
        self.session.emit("close")
        await self._until(lambda: not self.claim.exists())
        self.assertFalse(agent._pin_locked())
        await self._answer(self._caller(OWNER), "999999#" * agent.PIN_ATTEMPTS)
        await self._answer(self._caller(OWNER), "999999#" * agent.PIN_ATTEMPTS)
        self.assertFalse(agent._pin_locked())
        await self._answer(self._caller(OWNER), "999999#" * agent.PIN_ATTEMPTS)
        self.assertTrue(agent._pin_locked())

    async def test_the_count_is_kept_in_a_file_that_holds_no_digit_the_caller_typed(self):
        for _ in range(agent.PIN_CALLS_LIMIT):
            await self._answer(self._caller(OWNER), "999999#" * agent.PIN_ATTEMPTS)
        text = (Path(self.tmp.name) / agent.PIN_STATE_FILE).read_text(encoding="utf-8")
        self.assertEqual(sorted(json.loads(text)), ["failed", "lockedUntil"])
        self.assertNotIn(PIN, text)
        self.assertNotIn("999999", text)
        # A new process reads the same file: the lock is kept without any state in memory.
        self.assertTrue(agent._pin_locked())


class PinTest(unittest.TestCase):
    def test_the_pin_is_read_from_the_environment_only_when_it_is_6_to_12_digits(self):
        cases = (("123456", "123456"), (" 123456789012 ", "123456789012"), ("12345", None), ("1234567890123", None))
        for value, expected in (*cases, ("12345a", None), ("", None)):
            with self.subTest(value=value), mock.patch.dict(os.environ, {agent.INCOMING_PIN_ENV: value}):
                self.assertEqual(agent._incoming_pin(), expected)

    def test_a_missing_pin_is_none(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertIsNone(agent._incoming_pin())

    def test_the_pin_is_compared_as_a_whole(self):
        self.assertTrue(agent._same_pin("123456", "123456"))
        self.assertFalse(agent._same_pin("12345", "123456"))
        self.assertFalse(agent._same_pin("123457", "123456"))
        self.assertFalse(agent._same_pin("", "123456"))


class IncomingFlagTest(unittest.TestCase):
    """The incomingCall flag of runtime.json: off when the file leaves it out, refused together with missedCall."""

    RUNTIME = {
        "accountId": "AC-test-account",
        "from": STRANGER,
        "ownerNumber": OWNER,
        "fishVoiceId": "test-voice-id",
        "language": "pl-PL",
        "livekitUrl": "wss://example.invalid",
        "port": 8092,
        "model": "openai",
        "session": {"model": "sonnet", "effort": "medium"},
        "directories": [],
        "storeText": False,
        "missedCall": False,
    }
    SECRETS = {
        "LIVEKIT_API_KEY": "lk-key-test",
        "LIVEKIT_API_SECRET": "lk-secret-test",
        "OPENAI_API_KEY": "openai-test",
        "FISH_API_KEY": "fish-test",
    }

    def _load(self, **changes) -> config.PhoneConfig:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "runtime.json"
            path.write_text(json.dumps({**self.RUNTIME, **changes}), encoding="utf-8")
            return config.load({config.RUNTIME_ENV: str(path), **self.SECRETS})

    def test_a_runtime_file_without_the_flag_reads_it_off(self):
        self.assertFalse(self._load().incoming_call)

    def test_the_flag_reads_on_when_missed_call_is_off(self):
        cfg = self._load(incomingCall=True)
        self.assertTrue(cfg.incoming_call)
        self.assertFalse(cfg.missed_call)

    def test_a_flag_that_is_not_true_or_false_is_refused_by_name(self):
        with self.assertRaises(SystemExit) as caught:
            self._load(incomingCall="yes")
        self.assertIn("incomingCall", str(caught.exception))

    def test_both_incoming_and_missed_call_on_are_refused_by_name(self):
        with self.assertRaises(SystemExit) as caught:
            self._load(incomingCall=True, missedCall=True)
        message = str(caught.exception)
        self.assertIn("incomingCall", message)
        self.assertIn("missedCall", message)


class PermissionTest(DirectCase):
    """The session's permission question (bridge.py), asked with the call's consent: the answer, the silence, the
    interruption, the hang-up, two questions in turn, and what the owner hears meanwhile."""

    def setUp(self) -> None:
        super().setUp()
        env = mock.patch.dict(os.environ, {bridge.BRIDGE_DIR_ENV: self.tmp.name})
        env.start()
        self.addCleanup(env.stop)
        for name, value in (("POLL_EVERY_S", 0.01), ("RESULT_SILENCE_S", 0.01), ("SILENCE_STEP_S", 0.01)):
            patch = mock.patch.object(agent, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        self.closed = asyncio.Event()

    def _question(self, request: str = "req-1", kind: str = "message") -> None:
        """Writes the question as the supervisor writes it for the voice process."""
        question = {"id": request, "kind": kind, "description": "Sending the message."}
        (Path(self.tmp.name) / bridge.PERMISSION_QUESTION).write_text(json.dumps(question), encoding="utf-8")

    def _answer_path(self) -> Path:
        return Path(self.tmp.name) / bridge.PERMISSION_ANSWER

    def _answered(self) -> dict:
        return json.loads(self._answer_path().read_text(encoding="utf-8"))

    def _supervisor_clears(self) -> None:
        """What the supervisor does after it has read the answer: both files go."""
        for name in (bridge.PERMISSION_QUESTION, bridge.PERMISSION_ANSWER):
            (Path(self.tmp.name) / name).unlink(missing_ok=True)

    def _loop(self, direct: agent._Direct | None) -> asyncio.Task:
        return asyncio.create_task(agent._permission_loop(self.session, self.closed, self.direct.consent, direct))

    async def _end(self, task: asyncio.Task) -> None:
        self.closed.set()
        await asyncio.wait_for(task, 1)

    def _question_text(self, kind: str = "message") -> str:
        return PACK.text(
            "consent_question", kind=PACK.text(f"consent_kind_{kind}"), description="Sending the message."
        )

    async def test_a_yes_decides_the_question_and_is_not_a_turn_for_the_session(self):
        self._question()
        task = self._loop(None)
        await self._until(self.direct.consent.pending)
        assistant = agent.Assistant(make_context(), PACK, None, self.direct.consent)
        with self.assertRaises(StopResponse):
            await self._owner(assistant, "tak", started=1001.0)
        self.assertEqual(self.session.said, [self._question_text()])
        self.assertEqual(self._answered(), {"id": "req-1", "allowed": True, "reason": "yes"})
        await self._end(task)

    async def test_a_refusal_is_written_and_is_not_a_turn_for_the_session(self):
        self._question()
        task = self._loop(None)
        await self._until(self.direct.consent.pending)
        assistant = agent.Assistant(make_context(), PACK, None, self.direct.consent)
        with self.assertRaises(StopResponse):
            await self._owner(assistant, "nie", started=1001.0)
        self.assertEqual(self._answered(), {"id": "req-1", "allowed": False, "reason": "refused"})
        await self._end(task)

    async def test_silence_after_the_question_is_a_refusal(self):
        self._question()
        task = self._loop(None)
        await self._until(self.direct.consent.pending)
        self.clock.now += consent.LIMIT_S + 1
        await self._until(self._answer_path().exists)
        self.assertEqual(self._answered(), {"id": "req-1", "allowed": False, "reason": "timeout"})
        await self._end(task)

    async def test_an_interrupted_question_is_a_refusal(self):
        self.session.say = mock.Mock(return_value=FakeHandle(self.session.said, "pytanie", interrupted=True))
        self._question()
        task = self._loop(None)
        await self._until(self._answer_path().exists)
        self.assertEqual(self._answered(), {"id": "req-1", "allowed": False, "reason": "interrupted"})
        self.assertFalse(self.direct.consent.pending())
        await self._end(task)

    async def test_a_call_ending_while_the_question_waits_is_a_refusal(self):
        self._question()
        task = self._loop(None)
        await self._until(self.direct.consent.pending)
        await self._end(task)
        self.assertEqual(self._answered(), {"id": "req-1", "allowed": False, "reason": "hangup"})

    async def test_two_questions_are_asked_one_after_the_other(self):
        self._question("req-1")
        task = self._loop(None)
        await self._until(self.direct.consent.pending)
        assistant = agent.Assistant(make_context(), PACK, None, self.direct.consent)
        with self.assertRaises(StopResponse):
            await self._owner(assistant, "tak", started=1001.0)
        self.assertEqual(self._answered(), {"id": "req-1", "allowed": True, "reason": "yes"})
        self._supervisor_clears()
        self.clock.now = 1005.0
        self._question("req-2", kind="delete")
        await self._until(lambda: len(self.session.said) == 2 and self.direct.consent.pending())
        with self.assertRaises(StopResponse):
            await self._owner(assistant, "nie", started=1006.0)
        self.assertEqual(self._answered(), {"id": "req-2", "allowed": False, "reason": "refused"})
        self.assertEqual(self.session.said[1], self._question_text("delete"))
        await self._end(task)

    async def test_a_plain_utterance_after_the_decision_is_a_turn_again(self):
        self._question()
        task = self._loop(self.direct)
        await self._until(self.direct.consent.pending)
        assistant = self._assistant()
        with self.assertRaises(StopResponse):
            await self._owner(assistant, "tak", started=1001.0)
        turn_ctx = await self._owner(assistant, "a co z sesją?")
        self.assertTrue(any("SNAPSHOT" in t for t in _texts(turn_ctx.items)))
        await self._end(task)

    async def test_a_command_question_open_keeps_the_permission_question_waiting(self):
        self.direct.commands.request("t1", "praca", "Poluzuj.", refusal=None)
        self._question()
        task = self._loop(self.direct)
        await asyncio.sleep(0.05)
        self.assertEqual(self.session.said, [])
        self.assertFalse(self._answer_path().exists())
        await self._end(task)

    async def test_nothing_is_said_outside_a_turn_while_the_permission_question_waits(self):
        self._question()
        (Path(self.tmp.name) / "later-1").write_text("Gotowe.", encoding="utf-8")
        task = asyncio.create_task(agent._speak_outside_turn(self.session, self.closed, PACK))
        await asyncio.sleep(0.05)
        self.assertEqual(self.session.said, [])
        self._supervisor_clears()
        await self._until(lambda: self.session.said == ["Gotowe."])
        await self._end(task)

    async def test_a_yes_while_the_model_is_thinking_decides_the_question(self):
        reply = _Reply()
        self.session.current_speech = reply
        self.session.interrupt = mock.AsyncMock(side_effect=reply.ended.set)
        self.session.agent_state = "thinking"
        self._question()
        task = self._loop(None)
        await self._until(lambda: self.session.said == [self._question_text()])
        self.session.interrupt.assert_awaited_once()
        assistant = agent.Assistant(make_context(), PACK, None, self.direct.consent)
        with self.assertRaises(StopResponse):
            await self._owner(assistant, "tak", started=1001.0)
        self.assertEqual(self._answered(), {"id": "req-1", "allowed": True, "reason": "yes"})
        await self._end(task)

    async def test_a_speech_that_allows_no_interruption_ends_before_the_question(self):
        reply = _Reply()
        self.session.current_speech = reply
        self.session.interrupt = mock.AsyncMock(side_effect=RuntimeError("speech does not allow interruptions"))
        self._question()
        task = self._loop(None)
        await self._until(self.direct.consent.pending)
        await asyncio.sleep(0.05)
        self.assertEqual(self.session.said, [])
        reply.ended.set()
        await self._until(lambda: self.session.said == [self._question_text()])
        await self._end(task)


class PackKeysTest(unittest.TestCase):
    """Every sentence key the voice process uses is in both language packs, with the same dynamic families."""

    def test_direct_mode_sentences_are_in_both_packs(self):
        phone = Path(__file__).resolve().parents[2] / "scripts" / "phone"
        for code in ("pl", "en"):
            texts = json.loads((phone / "lang" / f"{code}.json").read_text(encoding="utf-8"))["texts"]
            for key in ("greeting_incoming", "model_language"):
                with self.subTest(pack=code, key=key):
                    self.assertIn(key, texts)

    def test_every_key_the_voice_process_uses_is_in_both_packs(self):
        phone = Path(__file__).resolve().parents[2] / "scripts" / "phone"
        used: set[str] = set(commands._STATE_KEYS.values()) | set(state_mod.STATE_KEYS.values())
        used |= set(state_mod.ORDINAL_KEYS)
        used |= set(re.findall(r'"(state_[a-z0-9_]+)"', (phone / "state.py").read_text(encoding="utf-8")))
        families: set[str] = set()
        for source_path in phone.glob("*.py"):
            source = source_path.read_text(encoding="utf-8")
            used |= set(re.findall(r'\btext\(\s*"([a-z][a-z0-9_]*)"', source))
            families |= set(re.findall(r'\btext\(\s*f"([a-z][a-z0-9_]*_)\{', source))
        used |= {f"consent_kind_{kind}" for kind in consent.KINDS}
        packs = {
            path.stem: set(json.loads(path.read_text(encoding="utf-8"))["texts"])
            for path in sorted((phone / "lang").glob("*.json"))
        }
        self.assertEqual(sorted(packs), ["en", "pl"])
        for code, keys in packs.items():
            with self.subTest(pack=code):
                self.assertEqual(sorted(used - keys), [])
                for prefix in families:
                    self.assertTrue(any(key.startswith(prefix) for key in keys), prefix)
        for prefix in families:
            with self.subTest(family=prefix):
                self.assertEqual(
                    {key for key in packs["pl"] if key.startswith(prefix)},
                    {key for key in packs["en"] if key.startswith(prefix)},
                )


if __name__ == "__main__":
    unittest.main()
