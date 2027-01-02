"""Trial call without a phone line: a simulated caller talks to the full session in a LiveKit room.

The room holds the caller and the voice session of this process. No SIP participant is created and no number is
dialed. The session answers through its own bridge inbox (OMC_PHONE_BRIDGE_DIR, set by src/phone/try.ts), so the
phone's bridge is never used. The caller speaks the questions of the language pack, or the questions of a file given
with --questions (one per line). The text of the questions goes to Fish Audio, which speaks it; that synthetic voice
goes to LiveKit and to OpenAI for recognition, and the answers go to Fish Audio to be spoken.
Silence is measured from the loud frames of the agent's audio.

The last line of stdout is `WYNIK ` followed by the summary as JSON.
"""

from __future__ import annotations

import argparse
import array
import asyncio
import json
import secrets
import sys
import time
from dataclasses import dataclass
from types import SimpleNamespace
from typing import Any, Callable, Sequence

from livekit import api, rtc
from livekit.agents.utils import http_context
from livekit.plugins import fishaudio

import agent
import config
import lang
import metrics
import models
from commands import Decided, Start
from consent import Consent, Decision

RESULT_MARK = "WYNIK "
SAMPLE_RATE = 24000  # Hz of the caller's audio
FRAME_S = 0.02
FRAME_SAMPLES = SAMPLE_RATE // 50
LOUD_PEAK = 500  # a 16-bit frame whose peak is above this is speech
TURN_END_SILENCE_S = 1.2  # quiet after the agent's last sound that ends a turn
ANSWER_WAIT_S = 90  # a turn waits this long for the agent to answer
FOLLOW_UP_WAIT_S = 5  # the caller goes on this long after a question, without waiting for the answer
INTERRUPT_AFTER_S = 1.2  # the caller speaks over an answer this long after its first sound
FIRST_SOUND_WAIT_S = 20  # the caller waits this long for the first sound of an answer it speaks over
AFTER_INTERRUPT_SILENCE_S = 12  # silence after the interrupting turn, for the interrupted answer to repeat
# What a trial's direct model is told when it prepares a command: no command reaches an OMC session in a trial.
TRIAL_COMMAND_REFUSAL = "A trial sends no command to a session."

# Roles of the default questions, by their place in the language pack. The words are in the pack, the roles here.
DEFAULT_ROLES: tuple[dict[str, bool], ...] = (
    {},
    {"follow_up": True},
    {},
    {"interrupt_answer": True},
    {"silence_after": True},
    {},
    {},
)


@dataclass(frozen=True)
class Step:
    """One sentence of the caller and what the caller does around it."""

    text: str
    follow_up: bool = False  # the caller goes on after FOLLOW_UP_WAIT_S; the answer to this sentence is not measured
    interrupt_answer: bool = False  # the caller speaks over this answer, after INTERRUPT_AFTER_S of it
    silence_after: bool = False  # the caller is silent for AFTER_INTERRUPT_SILENCE_S after this turn


class Heard:
    """Instants of the agent's speech in the room: the loud frames of the agent's audio track."""

    def __init__(self, clock: Callable[[], float]) -> None:
        self._clock = clock
        self._moments: list[float] = []

    def frame(self, data: bytes) -> None:
        if max(map(abs, array.array("h", data)), default=0) > LOUD_PEAK:
            self._moments.append(self._clock())

    def last(self) -> float | None:
        return self._moments[-1] if self._moments else None

    def first_after(self, moment: float) -> float | None:
        return next((t for t in self._moments if t > moment), None)


class Caller:
    """Speaks into the room and waits for the agent. Silence frames go on while nothing is said."""

    def __init__(
        self,
        *,
        source: Any,
        silence: Any,
        clock: Callable[[], float],
        heard: Heard,
        agent_state: Callable[[], str],
        ended: Callable[[], bool],
    ) -> None:
        self._source = source
        self._silence = silence
        self._clock = clock
        self._heard = heard
        self._agent_state = agent_state
        self._ended = ended

    def now(self) -> float:
        return self._clock()

    def ended(self) -> bool:
        return self._ended()

    async def speak(self, frames: Sequence[Any]) -> None:
        for frame in frames:
            await self._source.capture_frame(frame)
        await self._source.wait_for_playout()

    async def pause(self, seconds: float) -> None:
        for _ in range(round(seconds / FRAME_S)):
            await self._source.capture_frame(self._silence)

    async def pause_until(self, moment: float) -> None:
        while not self.ended() and self._clock() < moment:
            await self._source.capture_frame(self._silence)

    async def wait_for_quiet(self, since: float) -> None:
        """Returns once the agent listens and has been quiet for TURN_END_SILENCE_S, or after ANSWER_WAIT_S."""
        while not self.ended():
            await self._source.capture_frame(self._silence)
            now = self._clock()
            last = self._heard.last()
            if (
                last is not None
                and last > since
                and now - last > TURN_END_SILENCE_S
                and self._agent_state() == "listening"
            ):
                return
            if now - since > ANSWER_WAIT_S:
                return

    async def wait_for_first_sound(self, since: float) -> float | None:
        while not self.ended() and self._clock() - since < FIRST_SOUND_WAIT_S:
            await self._source.capture_frame(self._silence)
            first = self._heard.first_after(since)
            if first is not None:
                return first
        return self._heard.first_after(since)


async def run_steps(steps: Sequence[Step], clips: Sequence[Sequence[Any]], caller: Caller, heard: Heard) -> tuple[list[float], int]:
    """Speaks the steps in order. Returns the silences of the answered turns and the number of unanswered turns."""
    answered: list[float] = []
    unanswered = 0
    for number, (step, frames) in enumerate(zip(steps, clips), start=1):
        if caller.ended():
            break
        await caller.speak(frames)
        if step.follow_up:
            await caller.pause(FOLLOW_UP_WAIT_S)
            continue
        since = caller.now()
        if step.interrupt_answer:
            first = await caller.wait_for_first_sound(since)
            if first is not None:
                await caller.pause_until(first + INTERRUPT_AFTER_S)
        else:
            await caller.wait_for_quiet(since)
            first = heard.first_after(since)
        if first is None:
            unanswered += 1
            print(f"turn {number}: no answer")
        else:
            answered.append(first - since)
            print(f"turn {number}: silence {first - since:.2f} s")
        if step.silence_after:
            await caller.pause(AFTER_INTERRUPT_SILENCE_S)
    return answered, unanswered


def default_steps(pack: lang.Language) -> tuple[Step, ...]:
    """The fixed questions: the lines of the pack's `trial_questions`, one per sentence, in the order of DEFAULT_ROLES."""
    lines = [line.strip() for line in pack.text("trial_questions").split("\n")]
    lines = [line for line in lines if line]
    if len(lines) != len(DEFAULT_ROLES):
        raise ValueError(f"trial_questions must have {len(DEFAULT_ROLES)} lines, it has {len(lines)}")
    return tuple(Step(text, **roles) for text, roles in zip(lines, DEFAULT_ROLES))


def read_questions(path: str) -> tuple[Step, ...]:
    """The owner's own questions from a file, one per line. They are plain turns, without the roles of the fixed ones."""
    with open(path, encoding="utf-8") as f:
        lines = [line.strip() for line in f]
    steps = tuple(Step(line) for line in lines if line)
    if not steps:
        raise ValueError("the questions file has no questions")
    return steps


def summary_of(answered: Sequence[float], unanswered: int) -> dict[str, Any]:
    """Turns (answered and not), median, 90th percentile and maximum of the silences, in ms."""
    summary = metrics.summarize([{"silence_ms": round(seconds * 1000)} for seconds in answered])
    summary["turns"] = len(answered) + unanswered
    summary["unanswered"] = unanswered
    return summary


class _TrialCommands:
    """The commands of a trial: each command is refused at once, so nothing reaches an OMC session."""

    def speech(self, text: str) -> str:
        return text

    def request(self, address: str, name: str, text: str, refusal: str | None) -> Start:
        return Start(False, TRIAL_COMMAND_REFUSAL)

    def current(self, folder: str, sentence: str) -> bool:
        return False

    def decided(self, decision: Decision) -> Decided:
        return Decided(None, False)

    def collect(self) -> list[tuple[str, str]]:
        return []

    def told(self, folder: str, sentence: str) -> None:
        return None


def _trial_direct(cfg: config.PhoneConfig, pack: lang.Language) -> agent._Direct | None:
    """The direct model of a call, built as the call builds it, with its commands refused. None in agent mode."""
    direct = agent._direct_parts(cfg, pack)
    return None if direct is None else direct._replace(commands=_TrialCommands())


def _token(room: str, identity: str) -> str:
    return (
        api.AccessToken()
        .with_identity(identity)
        .with_grants(api.VideoGrants(room_join=True, room=room))
        .to_jwt()
    )


async def _listen(track: rtc.Track, heard: Heard) -> None:
    async for event in rtc.AudioStream(track):
        heard.frame(bytes(event.frame.data))


async def _converse(cfg: config.PhoneConfig, pack: lang.Language, steps: Sequence[Step]) -> tuple[list[float], int]:
    room = f"omc-try-{secrets.token_hex(4)}"
    lk = api.LiveKitAPI()
    tts = fishaudio.TTS(model=agent.FISH_MODEL, sample_rate=SAMPLE_RATE)
    agent_room, caller_room = rtc.Room(), rtc.Room()
    closed = asyncio.Event()
    heard = Heard(time.perf_counter)
    tasks: list[asyncio.Task] = []
    session: Any = None
    direct: agent._Direct | None = None
    try:
        direct = _trial_direct(cfg, pack)
        clips: list[list[Any]] = []
        for step in steps:
            clips.append([chunk.frame async for chunk in tts.synthesize(step.text)])

        source = rtc.AudioSource(SAMPLE_RATE, 1)
        caller_room.on("track_subscribed", lambda track, *_: tasks.append(asyncio.create_task(_listen(track, heard))))
        caller_room.on("disconnected", lambda *_: closed.set())
        await caller_room.connect(cfg.livekit_url, _token(room, "caller"))
        await caller_room.local_participant.publish_track(
            rtc.LocalAudioTrack.create_audio_track("caller", source),
            rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_MICROPHONE),
        )
        await agent_room.connect(cfg.livekit_url, _token(room, "agent"))

        # The session of a call, minus the dialing: no SIP participant is created here, and no turn of the call's
        # metrics is written, so a trial leaves nothing in the phone's journal.
        context = SimpleNamespace(api=lk, job=SimpleNamespace(room=SimpleNamespace(name=room)))
        consent = direct.consent if direct is not None else Consent(cfg.language, clock=time.time)
        session = agent._session(cfg, agent._vad())
        session.on("close", agent._on_close(context, closed))
        if direct is not None:
            session.on("close", lambda _ev: agent._spawn(direct.state.stop()))
            # The guard hears the owner's words from the first one, so it is installed before the session starts.
            agent._silence_guard(session, consent, pack)
        assistant = agent.Assistant(context, pack, direct, consent)
        if direct is not None:
            await direct.state.start()
        await session.start(room=agent_room, agent=assistant, record=False)
        models.warm_up(session.llm, instruction=assistant.instructions, tools=assistant.tools)
        agent._call_limit(context, session, pack, agent._call_limit_s(cfg))

        caller = Caller(
            source=source,
            silence=rtc.AudioFrame.create(SAMPLE_RATE, 1, FRAME_SAMPLES),
            clock=time.perf_counter,
            heard=heard,
            agent_state=lambda: session.agent_state,
            ended=closed.is_set,
        )
        since = caller.now()
        await session.say(agent._greeting(cfg, pack), allow_interruptions=False).wait_for_playout()
        agent._start_call_tasks(session, closed, pack, consent, direct, assistant)
        await caller.wait_for_quiet(since)
        return await run_steps(steps, clips, caller, heard)
    finally:
        for task in tasks:
            task.cancel()
        if session is not None:
            await session.aclose()
        if direct is not None:
            await direct.state.stop()
        await agent_room.disconnect()
        await caller_room.disconnect()
        await lk.aclose()


async def _run(cfg: config.PhoneConfig, pack: lang.Language, steps: Sequence[Step]) -> tuple[list[float], int]:
    async with http_context.open():
        return await _converse(cfg, pack, steps)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Trial call without a phone line.")
    parser.add_argument("--questions", metavar="FILE", help="the caller's questions, one per line, instead of the fixed ones")
    args = parser.parse_args(argv)
    cfg = config.load()
    pack = lang.load(cfg.language)
    steps = read_questions(args.questions) if args.questions else default_steps(pack)
    try:
        answered, unanswered = asyncio.run(_run(cfg, pack, steps))
    except Exception as exc:
        # Only the type: a message can carry the call's text.
        print(f"trial failed: {type(exc).__name__}", file=sys.stderr)
        return 1
    summary = summary_of(answered, unanswered)
    print(
        f"turns {summary['turns']}, median {summary['silence_median_ms']} ms, "
        f"p90 {summary['silence_p90_ms']} ms, max {summary['silence_max_ms']} ms, unanswered {unanswered}"
    )
    print(RESULT_MARK + json.dumps(summary))
    return 0


if __name__ == "__main__":
    sys.exit(main())
