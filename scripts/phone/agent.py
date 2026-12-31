"""Voice process of the phone: one LiveKit job per call, with the session of the owner's agent.

Two kinds of job, told apart by the job metadata:
- `{"call": true}`: an outgoing call. The phone dials the owner; the model (models.choose) answers
  through bridge.py. With `notice` (a reason of the language pack, such as `limit`) the phone only
  says that sentence and hangs up: no model, no transcription.
- anything else: an incoming call. The full session makes outgoing calls only, so it is refused.

Values here are the agent mode's; settings come from config, sentences and phrases from lang.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import re
from collections.abc import AsyncIterable, Callable, Iterable, Mapping
from pathlib import Path

from livekit import agents, api
from livekit.agents import (
    Agent,
    AgentServer,
    AgentSession,
    FlushSentinel,
    RunContext,
    StopResponse,
    TurnHandlingOptions,
    function_tool,
    llm,
)
from livekit.agents.voice.agent_session import DEFAULT_TTS_TEXT_TRANSFORMS
from livekit.plugins import fishaudio, openai, silero

import bridge
import config
import dial
import lang
import metrics
import models
import phone_numbers

logger = logging.getLogger("omc.phone")

HOST = "127.0.0.1"  # the session reaches the phone on this machine only
TRANSCRIPTION_MODEL = "gpt-live-transcribe"
# Three rounds of tools, then the answer aloud. The library counts rounds from zero:
# with N the tools may run N+1 times before the model gets tool_choice="none".
MAX_TOOL_STEPS = 2

FISH_MODEL = "s3-pro"
FISH_LATENCY = "low"  # measured on this key: first sound 0.10-0.11 s, against 0.14-0.18 s for "balanced"
FISH_TEMPERATURE = 0.7
FISH_TOP_P = 0.7

# Turn end: the owner's pause lasts 0.5-3.0 s before the agent answers.
ENDPOINT_MIN_S = 0.5
ENDPOINT_MAX_S = 3.0
# Silero: silence after which an utterance is over.
END_OF_SPEECH_SILENCE_S = 0.35
# Interruption: the owner must talk for 0.5 s and 0 words, and after a false interruption the
# agent resumes after 2.0 s. Written out, so the environment cannot change them.
INTERRUPT_MIN_S = 0.5
INTERRUPT_MIN_WORDS = 0
INTERRUPT_FALSE_TIMEOUT_S = 2.0

CALL_LIMIT_S = 90 * 60  # with the session; the call is then ended with a farewell
RINGING_S = 40  # the phone rings for at most this long
SILENCE_AFTER_GREETING_S = 45  # no word of the owner after the greeting: voicemail
# A result or a sentence outside a turn waits for this much quiet, checking every SILENCE_STEP_S.
RESULT_SILENCE_S = 3.5
SILENCE_STEP_S = 0.2
# A result interrupted by voice is repeated: three tries in all.
RESULT_TRIES = 3

# Given to the model with every call. The session's own CLAUDE.md holds the rules.
CALL_INSTRUCTION = "A call with the owner is running. End the call only with the end_call tool."

_SIP_HINTS = {403: "Check that the destination country is enabled for the Twilio account."}
_tasks: set[asyncio.Task] = set()  # keeps references, so background tasks are not dropped


def _vad() -> silero.VAD:
    return silero.VAD.load(min_silence_duration=END_OF_SPEECH_SILENCE_S)


def _prewarm(proc: agents.JobProcess) -> None:
    """The VAD loads once per process, not at every call."""
    proc.userdata["vad"] = _vad()


def _check_start(cfg: config.PhoneConfig) -> None:
    """Stops the start with the name of the setting. Values never go into the message."""
    if cfg.trunk_id is None:
        raise SystemExit("missing setting trunkId")
    try:
        phone_numbers.variants(cfg.owner_number)
    except ValueError as exc:
        raise SystemExit(f"invalid setting ownerNumber: {exc}") from None
    models.check(cfg)


def build_server(cfg: config.PhoneConfig) -> AgentServer:
    """Serves on this machine only. One call at a time is the rule, so load never refuses a job."""
    server = AgentServer(
        host=HOST,
        port=cfg.port,
        setup_fnc=_prewarm,
        drain_timeout=CALL_LIMIT_S,
        load_threshold=math.inf,
    )
    server.rtc_session(agent_name=dial.AGENT_NAME)(_entry)
    server.on("worker_registered", _mark_ready)
    return server


def _spawn(coro) -> None:
    """Runs a task in the background and keeps a reference until it ends."""
    task = asyncio.get_running_loop().create_task(coro)
    _tasks.add(task)
    task.add_done_callback(_task_done)


def _task_done(task: asyncio.Task) -> None:
    _tasks.discard(task)
    if not task.cancelled() and task.exception() is not None:
        # Only the error type: a message can carry the call's text.
        logger.error("background task failed: %s", type(task.exception()).__name__)


def _metadata(ctx: agents.JobContext) -> dict:
    try:
        data = json.loads(ctx.job.metadata or "{}")
    except ValueError:
        return {}
    return data if isinstance(data, dict) else {}


def _has_phrase(text: str, phrases: tuple[str, ...]) -> bool:
    """Whether the text holds a phrase as whole words, ignoring letter case and punctuation."""
    words = " " + " ".join(re.findall(r"\w+", text.casefold())) + " "
    return any(" " + " ".join(re.findall(r"\w+", phrase.casefold())) + " " in words for phrase in phrases)


def _spoken_whole(handle) -> bool:
    """The sentence was not interrupted and reached the history. A voice (TTS) error leaves no chat item."""
    return not handle.interrupted and bool(handle.chat_items)


def _turns_path() -> str:
    """calls/turns.jsonl beside the runtime file: the TypeScript side keeps both in the phone's state folder."""
    return str(Path(os.environ[config.RUNTIME_ENV]).parent / "calls" / "turns.jsonl")


def _ready_path() -> Path:
    """voice-ready in the run folder beside the runtime file: the TypeScript side keeps both in the phone's state folder."""
    return Path(os.environ[config.RUNTIME_ENV]).parent / "run" / "voice-ready"


def _mark_ready(*_event: object) -> None:
    """LiveKit registered the worker. The supervisor's start waits for this empty file, mode 0600."""
    _ready_path().touch(mode=0o600)


def _greeting(cfg: config.PhoneConfig, pack: lang.Language) -> str:
    return cfg.greeting or pack.text("greeting")


# Pronunciation: the spelling in the text is replaced by the spoken form before it reaches the TTS.
# A key is one or more words; any run of whitespace between them counts as one space, and only whole
# words match. A key in lower case matches in any letter case; other keys match exactly.


def _key_pattern(text: str, ignore_case: bool) -> str:
    """Regex of a key or of its start: a space is any run of whitespace."""
    body = "".join(r"\s+" if char == " " else re.escape(char) for char in text)
    return f"(?i:{body})" if ignore_case else body


def _pronunciation_rules(keys: Iterable[str]) -> tuple[re.Pattern[str], re.Pattern[str]]:
    """Two rules: the whole words that are keys, and the end of a text that may still become a key."""
    ordered = sorted(keys, key=len, reverse=True)
    if not ordered:
        never = re.compile(r"(?!)")
        return never, never
    whole = "|".join(_key_pattern(key, key == key.lower()) for key in ordered)
    starts = "|".join(_key_pattern(key[:n], key == key.lower()) for key in ordered for n in range(1, len(key) + 1))
    return (
        re.compile(r"(?<![\w-])(?:" + whole + r")(?![\w-])"),
        re.compile(r"(?<![\w-])(?:" + starts + r")\Z"),
    )


def _settled_end(text: str, start: int, whole: re.Pattern[str], starts: re.Pattern[str]) -> int:
    """Where the text may be cut. Before the cut every key match is settled; from it on a key may still come."""
    end = start
    while True:
        future = starts.search(text, end)
        limit = future.start() if future else len(text)
        last = None
        for match in whole.finditer(text, end):
            if match.start() >= limit:
                break
            last = match
        # A match that starts before the limit and runs past it is settled now; the cut moves behind it.
        if last is None or last.end() <= limit:
            return limit
        end = last.end()


def _replace(text: str, start: int, end: int, whole: re.Pattern[str], spoken: Callable[[str], str]) -> str:
    """The text from start to end with its keys replaced. No match runs past end."""
    out = []
    pos = start
    for match in whole.finditer(text, start):
        if match.end() > end:
            break
        out.append(text[pos : match.start()])
        out.append(spoken(match.group()))
        pos = match.end()
    out.append(text[pos:end])
    return "".join(out)


def _pronounce(pronunciation: Mapping[str, str]) -> Callable[[AsyncIterable[str]], AsyncIterable[str]]:
    """A text transform for the TTS. Text that may still become a key waits in the stream until it is decided."""
    table = {" ".join(key.split()): value for key, value in pronunciation.items() if key.split()}
    whole, starts = _pronunciation_rules(table)

    def spoken(matched: str) -> str:
        key = " ".join(matched.split())
        return table.get(key) or table.get(key.lower(), matched)

    async def transform(stream: AsyncIterable[str]) -> AsyncIterable[str]:
        held = ""  # text not sent yet
        sent = ""  # the last character sent: a key cannot start right after a word character
        async for piece in stream:
            text = sent + held + piece
            end = _settled_end(text, len(sent), whole, starts)
            if end > len(sent):
                yield _replace(text, len(sent), end, whole, spoken)
            sent, held = text[end - 1 : end], text[end:]
        if held:
            text = sent + held
            yield _replace(text, len(sent), len(text), whole, spoken)

    return transform


def _tts(cfg: config.PhoneConfig) -> fishaudio.TTS:
    return fishaudio.TTS(
        model=FISH_MODEL,
        voice_id=cfg.fish_voice_id,
        latency_mode=FISH_LATENCY,
        temperature=FISH_TEMPERATURE,
        top_p=FISH_TOP_P,
    )


def _session(cfg: config.PhoneConfig, vad: silero.VAD) -> AgentSession:
    """The voice session of one call: transcription, the model of models.choose, the Fish voice and turn handling."""
    model = models.choose(cfg)
    session = AgentSession(
        stt=openai.STT(
            model=TRANSCRIPTION_MODEL,
            language=lang.code_for(cfg.language),
            use_realtime=True,
            vad=vad,
            keywords=list(cfg.keywords),
        ),
        llm=model,
        tts=_tts(cfg),
        vad=vad,
        tts_text_transforms=[*DEFAULT_TTS_TEXT_TRANSFORMS, _pronounce(cfg.pronunciation)],
        max_tool_steps=MAX_TOOL_STEPS,
        turn_handling=TurnHandlingOptions(
            turn_detection="vad",
            endpointing={"mode": "dynamic", "min_delay": ENDPOINT_MIN_S, "max_delay": ENDPOINT_MAX_S},
            interruption={
                "mode": "vad",
                "min_duration": INTERRUPT_MIN_S,
                "min_words": INTERRUPT_MIN_WORDS,
                "resume_false_interruption": True,
                "false_interruption_timeout": INTERRUPT_FALSE_TIMEOUT_S,
            },
            preemptive_generation={"enabled": False},
        ),
    )
    # The model is closed with the session: for claude -p that ends the process and removes its folder.
    session.on("close", lambda _ev: _spawn(model.aclose()))
    return session


def _on_close(ctx: agents.JobContext, closed: asyncio.Event) -> Callable[[object], None]:
    """Closing the session (the owner hung up, for one) deletes the room."""

    def handle(_ev: object) -> None:
        closed.set()
        _spawn(_delete_room(ctx))

    return handle


async def _delete_room(ctx: agents.JobContext) -> None:
    try:
        await ctx.api.room.delete_room(api.DeleteRoomRequest(room=ctx.job.room.name))
    except Exception as exc:
        # Only the error type: the message may carry the room name.
        logger.error("could not delete the room: %s", type(exc).__name__)


async def _hang_up(ctx: agents.JobContext, session: AgentSession | None) -> None:
    """Deletes the room and closes the session. Both steps run even when the first one fails."""
    try:
        await _delete_room(ctx)
        if session is not None:
            await session.aclose()
    except Exception as exc:
        logger.error("hang up failed: %s", type(exc).__name__)


def _call_limit(ctx: agents.JobContext, session: AgentSession, pack: lang.Language) -> None:
    async def end() -> None:
        try:
            await asyncio.sleep(CALL_LIMIT_S)
            await session.say(pack.text("call_time_limit"), allow_interruptions=False).wait_for_playout()
        finally:
            # The room goes even when the farewell did not play.
            await _hang_up(ctx, session)

    _spawn(end())


async def _voicemail_guard(ctx: agents.JobContext, session: AgentSession, first_turn: asyncio.Event) -> None:
    """After the greeting: when the owner says nothing for SILENCE_AFTER_GREETING_S, it is most likely voicemail."""
    try:
        await asyncio.wait_for(first_turn.wait(), timeout=SILENCE_AFTER_GREETING_S)
    except TimeoutError:
        logger.warning("the owner said nothing for %d s after the greeting, hanging up", SILENCE_AFTER_GREETING_S)
        await _hang_up(ctx, session)


async def _wait_for_quiet(session: AgentSession, closed: asyncio.Event) -> None:
    """Returns once the agent listens and the owner has not spoken for RESULT_SILENCE_S."""
    loop = asyncio.get_running_loop()
    quiet_since: float | None = None
    while True:
        if closed.is_set():
            raise RuntimeError("session closed before the result")
        if session.agent_state == "listening" and session.user_state != "speaking":
            now = loop.time()
            if quiet_since is None:
                quiet_since = now
            if now - quiet_since >= RESULT_SILENCE_S:
                return
        else:
            quiet_since = None
        await asyncio.sleep(SILENCE_STEP_S)


def _owner_words(session: AgentSession) -> list[str]:
    """The owner's utterances in the session history, oldest first."""
    return [
        item.text_content or ""
        for item in session.history.items
        if getattr(item, "type", None) == "message" and item.role == "user"
    ]


async def _say_result(session: AgentSession, closed: asyncio.Event, text: str, stop_words: tuple[str, ...]) -> None:
    """Says a text when nobody speaks. A word of the owner interrupts it: the text then waits for quiet and is
    repeated, RESULT_TRIES times in all. A stop word after an interruption ends the repeats.

    Returns only after the whole text. Every other exit raises RuntimeError.
    """
    for _ in range(RESULT_TRIES):
        await _wait_for_quiet(session, closed)
        before = len(_owner_words(session))
        handle = session.say(text, allow_interruptions=True)
        played = asyncio.ensure_future(handle.wait_for_playout())
        closing = asyncio.ensure_future(closed.wait())
        try:
            await asyncio.wait({played, closing}, return_when=asyncio.FIRST_COMPLETED)
        finally:
            closing.cancel()
        if not played.done():
            played.cancel()
            raise RuntimeError("session closed while the text was playing")
        played.result()
        if _spoken_whole(handle):
            return
        if not handle.interrupted:
            raise RuntimeError("text was not spoken whole")
        await _wait_for_quiet(session, closed)
        if _has_phrase(" ".join(_owner_words(session)[before:]), stop_words):
            raise RuntimeError("owner asked to stop the text")
    raise RuntimeError("text interrupted by voice every time")


async def _speak_outside_turn(session: AgentSession, closed: asyncio.Event, pack: lang.Language) -> None:
    """Sentences the session said outside a turn (bridge.later) are spoken at the next quiet.

    A sentence that is not spoken before the call ends keeps its file: the bridge tells the session
    that the owner did not hear it.
    """
    while not closed.is_set():
        for path in bridge.pending_later():
            text = path.read_text(encoding="utf-8").strip()
            try:
                await _say_result(session, closed, text, pack.stop_words)
            except RuntimeError as exc:
                logger.warning("sentence outside a turn: %s", exc)
                if closed.is_set():
                    return
            path.unlink(missing_ok=True)
        await asyncio.sleep(SILENCE_STEP_S)


class Assistant(Agent):
    """The agent of a call. The model answers; `end_call` is its only tool."""

    def __init__(self, ctx: agents.JobContext, pack: lang.Language) -> None:
        self._ctx = ctx
        self._pack = pack
        self._turns = 0
        # Set at the owner's first turn: the voicemail guard waits for it.
        self.first_turn = asyncio.Event()
        super().__init__(instructions=CALL_INSTRUCTION)

    async def llm_node(self, chat_ctx, tools, model_settings):
        """A line break ends the announcement of bridge.py: it must sound at once, not with the rest of the answer."""
        async for chunk in Agent.default.llm_node(self, chat_ctx, tools, model_settings):
            yield chunk
            delta = getattr(chunk, "delta", None)
            if delta is not None and (delta.content or "").endswith("\n"):
                yield FlushSentinel()

    async def on_user_turn_completed(self, turn_ctx: llm.ChatContext, new_message: llm.ChatMessage) -> None:
        words = new_message.text_content or ""
        self._turns += 1
        if self._turns == 1:
            self.first_turn.set()
            if _has_phrase(words, self._pack.voicemail_phrases):
                logger.warning("voicemail: hanging up without speaking")
                _spawn(_hang_up(self._ctx, self.session))
                raise StopResponse()

    @function_tool()
    async def end_call(self, ctx: RunContext, farewell: str) -> str:
        """Says goodbye and ends the phone call.

        Call it when the call is finished: the caller said goodbye, said that is all, or asked to end it.
        Put the goodbye in `farewell`: the tool says it and only then hangs up.

        Args:
            farewell: One short sentence of goodbye.
        """
        try:
            if farewell.strip():
                await ctx.session.say(farewell.strip(), allow_interruptions=False).wait_for_playout()
            # Finish the playout first, then delete the room.
            await ctx.wait_for_playout()
            await _delete_room(self._ctx)
        except Exception as exc:
            logger.error("ending the call failed: %s", type(exc).__name__)
            return self._pack.text("hangup_failed")
        return self._pack.text("hangup_done")


async def _incoming(ctx: agents.JobContext) -> None:
    # The number a caller shows can be faked, and the full session has every tool: no incoming calls.
    logger.warning("incoming call refused: the phone makes outgoing calls only")
    await _delete_room(ctx)


async def _dial(ctx: agents.JobContext, cfg: config.PhoneConfig) -> None:
    """Calls the owner through the outgoing trunk and waits until he answers. Raises when he does not."""
    request = api.CreateSIPParticipantRequest(
        room_name=ctx.job.room.name,
        sip_trunk_id=cfg.trunk_id,
        sip_call_to=cfg.owner_number,
        participant_identity="owner",
        participant_name="Owner",
        # Blocks until he answers; no answer, busy and a SIP error all end in an exception.
        wait_until_answered=True,
    )
    request.ringing_timeout.seconds = RINGING_S
    # LiveKit ends the call by itself when this process is gone; one minute more leaves time for the farewell.
    request.max_call_duration.seconds = int(CALL_LIMIT_S) + 60
    await ctx.api.sip.create_sip_participant(request)


def _log_dial_failure(exc: Exception) -> None:
    """One log line. For a SIP error it names the code and, for some codes, the cause.

    Never the owner's number or the call's text.
    """
    if isinstance(exc, api.SipCallError):
        code = exc.sip_status_code
        hint = _SIP_HINTS.get(code)
        logger.error("outgoing call failed, SIP code=%s, %s%s", code, exc.sip_status, f". {hint}" if hint else "")
    else:
        logger.error("outgoing call failed: %s", type(exc).__name__)


async def _outgoing(ctx: agents.JobContext, cfg: config.PhoneConfig) -> None:
    pack = lang.load(cfg.language)
    closed = asyncio.Event()
    session: AgentSession | None = None
    try:
        session = _session(cfg, ctx.proc.userdata["vad"])
        metrics.TurnMetrics(ctx.job.id, _turns_path(), cfg.store_text).attach(session)
        session.on("close", _on_close(ctx, closed))
        assistant = Assistant(ctx, pack)
        # record=False: without it LiveKit Cloud keeps the audio and transcript of the call when observability is on,
        # although the owner said the calls are not saved.
        await session.start(room=ctx.room, agent=assistant, record=False)
        # The model process starts before the number is dialed, so the first turn does not wait for it.
        models.warm_up(session.llm, instruction=CALL_INSTRUCTION, tools=assistant.tools)
        # Until he answers, the phone hears nothing: no ringing or operator's announcement reaches transcription.
        session.input.set_audio_enabled(False)
        _call_limit(ctx, session, pack)
        await _dial(ctx, cfg)
        session.input.set_audio_enabled(True)
        await session.say(_greeting(cfg, pack), allow_interruptions=False).wait_for_playout()
        # The 45 s count starts after the greeting.
        _spawn(_voicemail_guard(ctx, session, assistant.first_turn))
        _spawn(_speak_outside_turn(session, closed, pack))
    except Exception as exc:
        _log_dial_failure(exc)
        await _hang_up(ctx, session)


async def _notice(ctx: agents.JobContext, cfg: config.PhoneConfig, reason: str) -> None:
    """Dials the owner, says the sentence of the reason without interruption and hangs up.

    No model and no transcription: the sentence is all the call has.
    """
    pack = lang.load(cfg.language)
    session: AgentSession | None = None
    try:
        # The sentence is looked up before the dialing, so an unknown reason calls nobody.
        sentence = pack.text(f"not_ready_{reason}")
        session = AgentSession(
            tts=_tts(cfg),
            tts_text_transforms=[*DEFAULT_TTS_TEXT_TRANSFORMS, _pronounce(cfg.pronunciation)],
        )
        # record=False: same as in _outgoing, LiveKit must not record this call either.
        await session.start(room=ctx.room, agent=Agent(instructions=CALL_INSTRUCTION), record=False)
        session.input.set_audio_enabled(False)
        await _dial(ctx, cfg)
        await session.say(sentence, allow_interruptions=False).wait_for_playout()
    except Exception as exc:
        _log_dial_failure(exc)
    finally:
        await _hang_up(ctx, session)


async def _entry(ctx: agents.JobContext) -> None:
    cfg = config.load()
    metadata = _metadata(ctx)
    if metadata.get("call") is not True:
        await _incoming(ctx)
        return
    notice = metadata.get("notice")
    if isinstance(notice, str) and notice:
        await _notice(ctx, cfg, notice)
    else:
        await _outgoing(ctx, cfg)


if __name__ == "__main__":
    _cfg = config.load()
    _check_start(_cfg)
    agents.cli.run_app(build_server(_cfg))
