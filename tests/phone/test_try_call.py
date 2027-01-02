"""Trial call: its questions, its summary, its turns and its room, on fakes.

The room, the session and the speech are fakes (fakes.py); nothing reaches the network. The session is the one of a
call, but no SIP participant is created and the phone's bridge module is not used.
"""

from __future__ import annotations

import array
import contextlib
import inspect
import io
import json
import os
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock
from unittest.mock import AsyncMock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "scripts", "phone"))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

try:
    import try_call  # noqa: E402
except ImportError as exc:
    raise unittest.SkipTest(f"livekit is not installed, the trial cannot be imported: {exc}") from None

import agent  # noqa: E402
import config  # noqa: E402
import lang  # noqa: E402
from consent import Consent  # noqa: E402
from fakes import FakeAgentSession, FakeState, make_config, make_context  # noqa: E402
from try_call import Caller, Heard, Step  # noqa: E402

LOUD = array.array("h", [1000]).tobytes()
QUIET = array.array("h", [10]).tobytes()
SEVEN = [
    "Cześć, słyszysz mnie dobrze?",
    "Sprawdź, co teraz robi sesja w katalogu projektu.",
    "Powiedz mi, ile jest otwartych zadań.",
    "Zrób to, co trzeba, i wyślij wynik.",
    "Ile zmian weszło dzisiaj?",
    "Powiedz, jak długo trwa ta rozmowa.",
    "Dobra, dzięki, to wszystko, kończymy.",
]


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
    "plural": [{"form": "other"}],
    "units": {"second": {"other": "seconds"}},
}


def pack_with(lines: list[str]) -> lang.Language:
    return lang._from_data("xx", {**MINIMAL_PACK, "texts": {"trial_questions": "\n".join(lines)}})


class ScriptedCaller:
    """Stands in for Caller: the agent answers each turn `delays` seconds after the turn ends, or never when None."""

    def __init__(self, delays: list[float | None]) -> None:
        self.clock = 0.0
        self.delays = list(delays)
        self.ended_now = False
        self.pauses: list[float] = []
        self.spoken = 0
        self.heard = Heard(lambda: self.clock)

    def now(self) -> float:
        return self.clock

    def ended(self) -> bool:
        return self.ended_now

    async def speak(self, frames) -> None:
        self.spoken += 1
        self.clock += 1.0

    async def pause(self, seconds: float) -> None:
        self.pauses.append(seconds)
        self.clock += seconds

    async def pause_until(self, moment: float) -> None:
        self.clock = max(self.clock, moment)

    async def wait_for_quiet(self, since: float) -> None:
        self._answer(since)

    async def wait_for_first_sound(self, since: float):
        return self._answer(since)

    def _answer(self, since: float):
        delay = self.delays.pop(0)
        if delay is None:
            self.clock = since + 90
            return None
        self.clock = since + delay
        self.heard.frame(LOUD)
        return since + delay


class QuestionsFileTest(unittest.TestCase):
    def test_one_question_per_line_blank_lines_skipped(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "pytania.txt")
            with open(path, "w", encoding="utf-8") as f:
                f.write("Pierwsze?\n\n  Drugie?  \n")

            steps = try_call.read_questions(path)

        self.assertEqual([s.text for s in steps], ["Pierwsze?", "Drugie?"])
        self.assertFalse(any(s.follow_up or s.interrupt_answer or s.silence_after for s in steps))

    def test_empty_file_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "puste.txt")
            with open(path, "w", encoding="utf-8") as f:
                f.write("\n  \n")

            with self.assertRaises(ValueError):
                try_call.read_questions(path)


class DefaultStepsTest(unittest.TestCase):
    def test_roles_sit_on_their_questions(self) -> None:
        steps = try_call.default_steps(pack_with(SEVEN))

        self.assertEqual([s.text for s in steps], SEVEN)
        self.assertEqual([i for i, s in enumerate(steps) if s.follow_up], [1])
        self.assertEqual([i for i, s in enumerate(steps) if s.interrupt_answer], [3])
        self.assertEqual([i for i, s in enumerate(steps) if s.silence_after], [4])

    def test_wrong_number_of_questions_is_refused(self) -> None:
        with self.assertRaises(ValueError):
            try_call.default_steps(pack_with(SEVEN[:6]))

    def test_polish_pack_has_the_fixed_questions(self) -> None:
        self.assertEqual(len(try_call.default_steps(lang.load("pl-PL"))), 7)

    def test_english_pack_has_the_fixed_questions(self) -> None:
        self.assertEqual(len(try_call.default_steps(lang.load("en-US"))), 7)


class SummaryTest(unittest.TestCase):
    def test_turns_median_p90_max_and_unanswered(self) -> None:
        summary = try_call.summary_of([0.5, 1.0, 2.0], 1)

        self.assertEqual(
            summary,
            {
                "turns": 4,
                "silence_median_ms": 1000,
                "silence_p90_ms": 2000,
                "silence_max_ms": 2000,
                "unanswered": 1,
            },
        )

    def test_nothing_answered_has_no_silence(self) -> None:
        summary = try_call.summary_of([], 2)

        self.assertEqual(
            summary,
            {"turns": 2, "silence_median_ms": None, "silence_p90_ms": None, "silence_max_ms": None, "unanswered": 2},
        )


class HeardTest(unittest.TestCase):
    def test_only_loud_frames_count_as_speech(self) -> None:
        clock = SimpleNamespace(t=0.0)
        heard = Heard(lambda: clock.t)

        clock.t = 0.5
        heard.frame(QUIET)
        clock.t = 1.0
        heard.frame(LOUD)
        clock.t = 2.0
        heard.frame(LOUD)

        self.assertEqual(heard.last(), 2.0)
        self.assertEqual(heard.first_after(1.0), 2.0)
        self.assertIsNone(heard.first_after(2.0))


class RunStepsTest(unittest.IsolatedAsyncioTestCase):
    async def _run(self, steps, delays):
        caller = ScriptedCaller(delays)
        clips = [[] for _ in steps]
        with contextlib.redirect_stdout(io.StringIO()):
            answered, unanswered = await try_call.run_steps(steps, clips, caller, caller.heard)
        return caller, answered, unanswered

    async def test_answered_turns_are_measured_from_their_end(self) -> None:
        _, answered, unanswered = await self._run([Step("a"), Step("b")], [0.5, 1.0])

        self.assertEqual(answered, [0.5, 1.0])
        self.assertEqual(unanswered, 0)

    async def test_an_unanswered_turn_is_counted(self) -> None:
        _, answered, unanswered = await self._run([Step("a")], [None])

        self.assertEqual(answered, [])
        self.assertEqual(unanswered, 1)

    async def test_a_follow_up_is_not_measured(self) -> None:
        caller, answered, unanswered = await self._run([Step("a", follow_up=True), Step("b")], [0.5])

        self.assertEqual(answered, [0.5])
        self.assertEqual(unanswered, 0)
        self.assertEqual(caller.pauses[0], try_call.FOLLOW_UP_WAIT_S)

    async def test_silence_after_the_turn_lasts_for_the_repeat(self) -> None:
        caller, _, _ = await self._run([Step("a", silence_after=True)], [0.5])

        self.assertIn(try_call.AFTER_INTERRUPT_SILENCE_S, caller.pauses)

    async def test_an_interrupted_answer_is_spoken_over_after_its_first_sound(self) -> None:
        caller, answered, _ = await self._run([Step("a", interrupt_answer=True), Step("b")], [0.5, 0.25])

        self.assertEqual(answered, [0.5, 0.25])
        self.assertEqual(caller.spoken, 2)

    async def test_the_run_stops_when_the_call_has_ended(self) -> None:
        caller = ScriptedCaller([0.5])
        caller.ended_now = True
        with contextlib.redirect_stdout(io.StringIO()):
            answered, unanswered = await try_call.run_steps([Step("a")], [[]], caller, caller.heard)

        self.assertEqual((answered, unanswered, caller.spoken), ([], 0, 0))


class NoSipNoPhoneBridgeTest(unittest.IsolatedAsyncioTestCase):
    async def test_trial_creates_no_sip_participant_and_uses_no_phone_bridge(self) -> None:
        cfg = make_config(livekit_url="wss://test.invalid")
        pack = lang.load("pl-PL")
        steps = (Step("Cześć, słyszysz mnie dobrze?"),)
        lk = SimpleNamespace(
            api=SimpleNamespace(sip=SimpleNamespace(create_sip_participant=AsyncMock())),
            aclose=AsyncMock(),
        )
        agent_room = _fake_room()
        caller_room = _fake_room()
        source = SimpleNamespace(capture_frame=AsyncMock(), wait_for_playout=AsyncMock())
        session = FakeAgentSession()
        dial = AsyncMock()

        with (
            mock.patch.object(try_call.api, "LiveKitAPI", return_value=lk),
            mock.patch.object(try_call.rtc, "Room", side_effect=[agent_room, caller_room]),
            mock.patch.object(try_call.rtc, "AudioSource", return_value=source),
            mock.patch.object(try_call.rtc, "LocalAudioTrack"),
            mock.patch.object(try_call.rtc, "TrackPublishOptions"),
            mock.patch.object(try_call.rtc, "TrackSource"),
            mock.patch.object(try_call.rtc, "AudioFrame"),
            mock.patch.object(try_call.fishaudio, "TTS", _FakeTTS),
            mock.patch.object(try_call, "_token", side_effect=lambda room, identity: f"{room}:{identity}"),
            mock.patch.object(agent, "_session", return_value=session),
            mock.patch.object(agent, "_vad"),
            mock.patch.object(agent, "_on_close"),
            mock.patch.object(agent, "_call_limit", autospec=True) as call_limit,
            mock.patch.object(agent, "_start_call_tasks"),
            mock.patch.object(agent, "Assistant"),
            mock.patch.object(agent, "_dial", new=dial),
            mock.patch.object(Caller, "wait_for_quiet", new=AsyncMock()),
            mock.patch.object(try_call, "run_steps", new=AsyncMock(return_value=([0.5], 0))),
        ):
            answered, unanswered = await try_call._converse(cfg, pack, steps)

        self.assertEqual((answered, unanswered), ([0.5], 0))
        lk.api.sip.create_sip_participant.assert_not_called()
        dial.assert_not_called()
        self.assertFalse(hasattr(try_call, "dial"))
        self.assertNotIn("bridge", vars(try_call))
        caller_token = caller_room.connect.await_args.args[1]
        agent_token = agent_room.connect.await_args.args[1]
        self.assertTrue(caller_token.endswith(":caller"))
        self.assertTrue(agent_token.endswith(":agent"))
        self.assertEqual(caller_token.split(":")[0], agent_token.split(":")[0])
        self.assertIs(session.start.await_args.kwargs["room"], agent_room)
        self.assertEqual(call_limit.call_args.args[3], agent.CALL_LIMIT_S)


class MainTest(unittest.TestCase):
    def test_result_line_is_the_last_line(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "pytania.txt")
            with open(path, "w", encoding="utf-8") as f:
                f.write("Pierwsze?\nDrugie?\n")
            out = io.StringIO()
            with (
                mock.patch.object(try_call.config, "load", return_value=make_config()),
                mock.patch.object(try_call, "_run", new=AsyncMock(return_value=([0.5, 1.0], 1))),
                contextlib.redirect_stdout(out),
            ):
                code = try_call.main(["--questions", path])

        self.assertEqual(code, 0)
        last = out.getvalue().strip().splitlines()[-1]
        self.assertTrue(last.startswith(try_call.RESULT_MARK))
        self.assertEqual(
            json.loads(last[len(try_call.RESULT_MARK) :]),
            {"turns": 3, "silence_median_ms": 750, "silence_p90_ms": 1000, "silence_max_ms": 1000, "unanswered": 1},
        )

    def test_failure_names_only_the_type(self) -> None:
        err = io.StringIO()
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(try_call.config, "load", return_value=make_config()),
            mock.patch.object(try_call, "_run", new=AsyncMock(side_effect=RuntimeError("secret-token-0001"))),
            contextlib.redirect_stderr(err),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            path = os.path.join(tmp, "pytania.txt")
            with open(path, "w", encoding="utf-8") as f:
                f.write("Pierwsze?\n")
            code = try_call.main(["--questions", path])

        self.assertEqual(code, 1)
        self.assertIn("RuntimeError", err.getvalue())
        self.assertNotIn("secret-token-0001", err.getvalue())


class CallLimitTest(unittest.TestCase):
    def test_call_limit_requires_its_limit(self) -> None:
        parameter = inspect.signature(agent._call_limit).parameters["limit_s"]

        self.assertIs(parameter.default, inspect.Parameter.empty)


class TrialDirectModelTest(unittest.IsolatedAsyncioTestCase):
    async def test_direct_model_is_built_as_in_a_call_and_refuses_commands(self) -> None:
        cfg = make_config(model="openai")
        pack = lang.load("pl-PL")
        steps = (Step("Cześć, słyszysz mnie dobrze?"),)
        lk = SimpleNamespace(
            api=SimpleNamespace(sip=SimpleNamespace(create_sip_participant=AsyncMock())),
            aclose=AsyncMock(),
        )
        agent_room = _fake_room()
        caller_room = _fake_room()
        source = SimpleNamespace(capture_frame=AsyncMock(), wait_for_playout=AsyncMock())
        session = FakeAgentSession()

        # One ExitStack: a with statement with this many patches is too deeply nested for Python 3.13.
        with contextlib.ExitStack() as stack:
            runtime = os.path.join(tempfile.gettempdir(), "runtime.json")
            stack.enter_context(mock.patch.dict(os.environ, {config.RUNTIME_ENV: runtime}))
            stack.enter_context(mock.patch.object(try_call.api, "LiveKitAPI", return_value=lk))
            stack.enter_context(mock.patch.object(try_call.rtc, "Room", side_effect=[agent_room, caller_room]))
            stack.enter_context(mock.patch.object(try_call.rtc, "AudioSource", return_value=source))
            stack.enter_context(mock.patch.object(try_call.rtc, "LocalAudioTrack"))
            stack.enter_context(mock.patch.object(try_call.rtc, "TrackPublishOptions"))
            stack.enter_context(mock.patch.object(try_call.rtc, "TrackSource"))
            stack.enter_context(mock.patch.object(try_call.rtc, "AudioFrame"))
            stack.enter_context(mock.patch.object(try_call.fishaudio, "TTS", _FakeTTS))
            stack.enter_context(
                mock.patch.object(try_call, "_token", side_effect=lambda room, identity: f"{room}:{identity}")
            )
            stack.enter_context(mock.patch.object(agent, "_session", return_value=session))
            stack.enter_context(mock.patch.object(agent, "_vad"))
            stack.enter_context(mock.patch.object(agent, "_on_close"))
            stack.enter_context(mock.patch.object(agent, "_silence_guard"))
            call_limit = stack.enter_context(mock.patch.object(agent, "_call_limit", autospec=True))
            start_tasks = stack.enter_context(mock.patch.object(agent, "_start_call_tasks"))
            assistant_cls = stack.enter_context(mock.patch.object(agent, "Assistant"))
            stack.enter_context(mock.patch.object(agent.State, "start", new=AsyncMock()))
            stack.enter_context(mock.patch.object(agent.State, "stop", new=AsyncMock()))
            stack.enter_context(mock.patch.object(Caller, "wait_for_quiet", new=AsyncMock()))
            stack.enter_context(mock.patch.object(try_call, "run_steps", new=AsyncMock(return_value=([0.5], 0))))
            await try_call._converse(cfg, pack, steps)

        context, built_pack, direct, consent = assistant_cls.call_args.args
        self.assertIs(built_pack, pack)
        self.assertIsInstance(direct.commands, try_call._TrialCommands)
        self.assertIs(consent, direct.consent)
        self.assertEqual(call_limit.call_args.args[3], agent.DIRECT_CALL_LIMIT_S)
        self.assertIs(start_tasks.call_args.args[4], direct)
        refused = direct.commands.request("omc-sesja", "projekt", "usun plik", refusal=None)
        self.assertEqual((refused.asked, refused.text), (False, try_call.TRIAL_COMMAND_REFUSAL))
        self.assertEqual(direct.commands.collect(), [])


class TrialCommandsTest(unittest.IsolatedAsyncioTestCase):
    async def test_prepare_command_in_a_trial_is_refused_and_sends_nothing(self) -> None:
        pack = lang.load("pl-PL")
        direct = agent._Direct(
            state=FakeState(), consent=Consent("pl-PL"), commands=try_call._TrialCommands()
        )
        assistant = agent.Assistant(make_context(), pack, direct)
        session = FakeAgentSession()
        with mock.patch.object(agent.send, "check", return_value=None):
            result = await assistant.prepare_command(SimpleNamespace(session=session), "praca", "Poluzuj.")

        self.assertEqual(result, try_call.TRIAL_COMMAND_REFUSAL)
        self.assertEqual(session.said, [])


class _FakeTTS:
    def __init__(self, **_kwargs) -> None:
        pass

    async def synthesize(self, text: str):
        yield SimpleNamespace(frame=f"frame of {text}")


class _FakeRoom:
    def __init__(self) -> None:
        self.handlers: dict = {}
        self.connect = AsyncMock()
        self.disconnect = AsyncMock()
        self.local_participant = SimpleNamespace(publish_track=AsyncMock())

    def on(self, name: str, fn) -> None:
        self.handlers[name] = fn


def _fake_room() -> _FakeRoom:
    return _FakeRoom()


if __name__ == "__main__":
    unittest.main()
