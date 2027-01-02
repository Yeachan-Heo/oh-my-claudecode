"""Model of a phone call, chosen by the `model` setting of the phone.

- openai: gpt model through the OpenAI Responses API, without storing the calls at OpenAI.
- claude-api: Claude through the Anthropic API, with livekit-plugins-anthropic.
- claude-p: Claude through `claude -p`, one process per call (ClaudeP below).
- agent: the session answers. The process is the phone side of bridge.py, so the words come from the session,
  which has the tools.

ClaudeP keeps one process per call and talks to it in stream-json.
"""

from __future__ import annotations

import asyncio
import dataclasses
import json
import logging
import shutil
import sys
import tempfile
import uuid
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

from livekit.agents import APIConnectionError, APIError, llm
from livekit.agents.types import DEFAULT_API_CONNECT_OPTIONS, NOT_GIVEN, APIConnectOptions, NotGivenOr
from livekit.agents.voice.generation import INSTRUCTIONS_MESSAGE_ID

from config import PhoneConfig

logger = logging.getLogger("omc.phone")

ALLOWED = ("openai", "claude-api", "claude-p", "agent")

# Defaults of the model settings; the phone.openaiModel, phone.openaiEffort, phone.claudeModel and phone.claudeEffort
# keys of calls.json replace them.
OPENAI_MODEL = "gpt-6.1-terra"
OPENAI_EFFORT = "medium"
OPENAI_SERVICE_TIER = "auto"
CLAUDE_API_MODEL = "claude-sonnet-5-6"
CLAUDE_P_MODEL = "sonnet"
CLAUDE_P_EFFORT = "low"

# A turn of the session may check or do something; meanwhile it speaks.
AGENT_TURN_TIMEOUT_S = 240
# One turn of a plain `claude -p` process. `agent` does not use it.
TURN_TIMEOUT_S = 20
# After closing the input, the process has this long to finish before it is killed.
CLOSE_TIMEOUT_S = 2
# One JSON line from claude -p can be long; the default 64 KiB is too little.
LINE_LIMIT = 1 << 24
CLAUDE_COMMAND: tuple[str, ...] = ("claude",)
AGENT_BRIDGE: tuple[str, ...] = (sys.executable, str(Path(__file__).with_name("bridge.py")))

NOT_HEARD = (
    "Note: the owner did not hear the answer to the previous utterance, because he had spoken again before it. "
    "If it still makes sense, combine it with the answer to this:\n\n"
)
TOOL_RULE = (
    'When you want to use a tool, answer with only one line: @@{"name":"<name>","arguments":{...}}. '
    "When you do not use a tool, answer with plain text, without @@."
)
NO_TOOL_NOTE = "Now answer aloud, without a tool."


def check(config: PhoneConfig) -> None:
    """Stops the start, naming the setting and not its value, when the model is not one of ALLOWED."""
    if config.model not in ALLOWED:
        raise SystemExit(f"invalid setting model; allowed: {', '.join(ALLOWED)}")


def choose(config: PhoneConfig) -> llm.LLM:
    """The model of the call. A plugin is imported only by the model that uses it."""
    check(config)
    if config.model == "openai":
        return _openai(config)
    if config.model == "claude-api":
        return _claude_api(config)
    if config.model == "claude-p":
        return ClaudeP(model=config.claude_model or CLAUDE_P_MODEL, effort=config.claude_effort or CLAUDE_P_EFFORT)
    return ClaudeP(model="agent", effort="", command=AGENT_BRIDGE)


def _openai(config: PhoneConfig) -> llm.LLM:
    # Imported here: the other models do not need the plugin.
    from livekit.plugins import openai
    from openai.types import Reasoning

    return openai.responses.LLM(
        model=config.openai_model or OPENAI_MODEL,
        service_tier=OPENAI_SERVICE_TIER,
        store=False,
        reasoning=Reasoning(effort=config.openai_effort or OPENAI_EFFORT),
    )


def _claude_api(config: PhoneConfig) -> llm.LLM:
    # config.load reads the key for this model; a config built by hand may still lack it.
    if config.anthropic_api_key is None:
        raise SystemExit("missing environment setting ANTHROPIC_API_KEY")
    try:
        from livekit.plugins import anthropic
    except ImportError:
        raise SystemExit("missing package livekit-plugins-anthropic, needed by model claude-api") from None
    return anthropic.LLM(model=config.claude_model or CLAUDE_API_MODEL, api_key=config.anthropic_api_key)


def warm_up(model: llm.LLM, *, instruction: str, tools: Sequence[llm.Tool]) -> None:
    """Starts the model process before the first turn. Models without a process have nothing to start."""
    if isinstance(model, ClaudeP):
        model.prewarm(instruction=instruction, tools=tools)


def _schemas(tools: Sequence[llm.Tool]) -> list[dict[str, Any]]:
    """The same schemas as the OpenAI plugin: strict for FunctionTool, raw for RawFunctionTool."""
    result: list[dict[str, Any]] = []
    for tool in llm.ToolContext(list(tools)).function_tools.values():
        if isinstance(tool, llm.RawFunctionTool):
            result.append(tool.info.raw_schema)
        else:
            result.append(llm.utils.build_strict_openai_schema(tool)["function"])
    return result


def _instruction_with_tools(instruction: str, tools: Sequence[llm.Tool]) -> str:
    lines = []
    for schema in _schemas(tools):
        parameters = json.dumps(schema.get("parameters", {}), ensure_ascii=False)
        lines.append(
            f"- {schema['name']}: {schema.get('description', '')}\n"
            f"  parameters (JSON schema): {parameters}"
        )
    if not lines:
        return instruction
    block = "Tools:\n" + "\n".join(lines) + "\n\n" + TOOL_RULE
    return f"{instruction}\n\n{block}" if instruction else block


def _instruction_from_context(chat_ctx: llm.ChatContext) -> str:
    """The agent's instruction is the context item with the instructions id. Without it the process starts with no text."""
    for item in chat_ctx.items:
        if item.id == INSTRUCTIONS_MESSAGE_ID and isinstance(item, llm.ChatMessage):
            return item.text_content or ""
    return ""


def _text_delta(event: dict) -> str | None:
    """Speech from a stream_event line. Other lines (assistant, warnings) carry no speech."""
    if event.get("type") != "stream_event":
        return None
    inner = event.get("event")
    if not isinstance(inner, dict) or inner.get("type") != "content_block_delta":
        return None
    delta = inner.get("delta")
    if not isinstance(delta, dict) or delta.get("type") != "text_delta":
        return None
    text = delta.get("text")
    return text if isinstance(text, str) and text else None


def _is_tool_call(text: str) -> bool:
    return text.lstrip().startswith("@@")


class ClaudeP(llm.LLM):
    """Claude through `claude -p`: one process per call, which keeps the call's history itself.

    Each chat() sends only the context items the process has not seen yet. Tools are part of the process's
    instruction. An answer that starts with `@@` is a tool call; the rest is speech. Call content is not logged.
    With `command` (bridge.py for `agent`) the process is that command and a turn may take longer.
    """

    def __init__(self, *, model: str, effort: str, command: tuple[str, ...] | None = None) -> None:
        super().__init__()
        self._command = command
        self._turn_timeout_s = AGENT_TURN_TIMEOUT_S if command else TURN_TIMEOUT_S
        self._model = model
        self._effort = effort
        self._start: asyncio.Task[asyncio.subprocess.Process] | None = None
        self._process: asyncio.subprocess.Process | None = None
        self._workdir: str | None = None
        self._reset()

    def _reset(self) -> None:
        """What the process knows. A new process knows nothing, so the state starts over with it."""
        # Ids of the context items the process already has.
        self._sent: set[str] = set()
        # Full texts of the turns the process spoke; they tell the assistant's own words apart.
        self._generated: list[str] = []
        # call_id of the tool calls the process generated itself.
        self._tool_call_ids: set[str] = set()
        # Text of the current turn from its start, also an interrupted one.
        self._turn_text: list[str] = []
        # Sent turns whose result has not been read yet: the next turn reads them first.
        self._unread = 0

    @property
    def model(self) -> str:
        return self._model

    @property
    def provider(self) -> str:
        return "claude-p"

    def prewarm(
        self,
        *,
        loop: asyncio.AbstractEventLoop | None = None,
        instruction: str | None = None,
        tools: Sequence[llm.Tool] = (),
    ) -> None:
        """Starts the process before the first turn. Without an instruction (a library call at startup) it does nothing."""
        if instruction is None or self._start is not None or self._process is not None:
            return
        loop_ = loop or asyncio.get_running_loop()
        self._start = loop_.create_task(self._start_process(instruction, tools))

    def chat(
        self,
        *,
        chat_ctx: llm.ChatContext,
        tools: list[llm.Tool] | None = None,
        conn_options: APIConnectOptions = DEFAULT_API_CONNECT_OPTIONS,
        parallel_tool_calls: NotGivenOr[bool] = NOT_GIVEN,
        tool_choice: NotGivenOr[llm.ToolChoice] = NOT_GIVEN,
        extra_kwargs: NotGivenOr[dict[str, Any]] = NOT_GIVEN,
    ) -> _Stream:
        # No retries: a retry in the same turn would start the process again and send the call a second time.
        return _Stream(
            self,
            chat_ctx=chat_ctx,
            tools=tools or [],
            conn_options=dataclasses.replace(conn_options, max_retry=0),
            choice=tool_choice if isinstance(tool_choice, str) else None,
        )

    async def aclose(self) -> None:
        """Closes the input, gives the process CLOSE_TIMEOUT_S to finish, then kills it and removes its work directory."""
        if self._start is not None:
            start, self._start = self._start, None
            await asyncio.gather(start, return_exceptions=True)
        process, workdir = self._process, self._workdir
        self._process = None
        self._workdir = None
        self._reset()
        if process is not None:
            if process.stdin is not None:
                process.stdin.close()
            try:
                await asyncio.wait_for(process.wait(), CLOSE_TIMEOUT_S)
            except TimeoutError:
                process.kill()
                await process.wait()
        if workdir is not None:
            shutil.rmtree(workdir, ignore_errors=True)
        await super().aclose()

    async def _start_process(self, instruction: str, tools: Sequence[llm.Tool]) -> asyncio.subprocess.Process:
        self._workdir = tempfile.mkdtemp(prefix="omc-phone-claude-")
        try:
            process = await asyncio.create_subprocess_exec(
                *(self._command or CLAUDE_COMMAND),
                "-p",
                "--model",
                self._model,
                "--effort",
                self._effort,
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--verbose",
                "--include-partial-messages",
                "--tools",
                "",
                "--setting-sources",
                "",
                "--strict-mcp-config",
                "--system-prompt",
                _instruction_with_tools(instruction, tools),
                cwd=self._workdir,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
                limit=LINE_LIMIT,
            )
        except BaseException:
            shutil.rmtree(self._workdir, ignore_errors=True)
            self._workdir = None
            raise
        self._process = process
        return process

    async def _stop_process(self) -> None:
        """Kills the process and resets the state. The next turn starts a new one and sends the whole call again."""
        process, workdir = self._process, self._workdir
        self._process = None
        self._workdir = None
        self._reset()
        if process is not None:
            if process.returncode is None:
                process.kill()
            await process.wait()
        if workdir is not None:
            shutil.rmtree(workdir, ignore_errors=True)

    async def _process_ready(self, chat_ctx: llm.ChatContext, tools: Sequence[llm.Tool]) -> asyncio.subprocess.Process:
        if self._start is not None:
            start, self._start = self._start, None
            return await start
        if self._process is not None:
            return self._process
        return await self._start_process(_instruction_from_context(chat_ctx), tools)

    async def _turn(
        self,
        chat_ctx: llm.ChatContext,
        tools: Sequence[llm.Tool],
        choice: str | None,
        speak: Callable[[str], None],
    ) -> llm.FunctionToolCall | None:
        """One turn: finishes the interrupted ones, sends the new items, reads the answer.

        A connection error kills the process. A content error (bad JSON, unknown tool, is_error) keeps it:
        the turn was read to its result, so the process state is consistent.
        """
        try:
            process = await self._process_ready(chat_ctx, tools)
            # The agent gets new words at once: they close the old turn instead of waiting for its answer.
            if not self._command:
                await self._drain(process, 0)
            content, ids = self._content(chat_ctx, choice)
            self._sent.update(ids)
            if self._command and self._unread:
                content = NOT_HEARD + content
            self._unread += 1
            await self._send(process, content)
            await self._drain(process, 1)
            ok = await self._receive(process, speak)
            full_text = "".join(self._turn_text)
            if self._command and self._turn_text and _is_tool_call(self._turn_text[-1]):
                # Speech before a tool call may already have gone out; the bridge sends the call as one piece.
                full_text = self._turn_text[-1]
            self._finish_turn()
        except APIConnectionError:
            await self._stop_process()
            raise
        except Exception as exc:
            await self._stop_process()
            # Only the exception type: its message may carry the call's content.
            logger.error("claude -p: %s", type(exc).__name__)
            raise APIConnectionError("claude -p did not answer") from None
        if not ok:
            raise APIError("claude -p ended the turn with an error")
        if not _is_tool_call(full_text):
            return None
        if choice == "none":
            raise APIError("model used a tool although tool_choice=none")
        return self._tool_call(full_text, {schema["name"] for schema in _schemas(tools)})

    async def _drain(self, process: asyncio.subprocess.Process, keep: int) -> None:
        """Reads, without speaking, the interrupted turns until `keep` of them stay unread."""
        while self._unread > keep:
            await self._receive(process, None)
            self._finish_turn()

    def _finish_turn(self) -> None:
        self._generated.append("".join(self._turn_text))
        self._turn_text.clear()
        self._unread -= 1

    def _content(self, chat_ctx: llm.ChatContext, choice: str | None) -> tuple[str, list[str]]:
        """The items the process does not have yet, as one user message."""
        lines: list[str] = []
        ids: list[str] = []
        for item in chat_ctx.items:
            if item.id in self._sent or item.id == INSTRUCTIONS_MESSAGE_ID:
                continue
            ids.append(item.id)
            description = self._describe(item)
            if description is not None:
                lines.append(description)
        if choice == "none":
            lines.append(NO_TOOL_NOTE)
        return "\n\n".join(lines), ids

    def _describe(self, item: llm.ChatItem) -> str | None:
        """Text of an item for the process; None when the process generated it itself."""
        if isinstance(item, llm.ChatMessage):
            text = item.text_content or ""
            if item.role == "user":
                return f"Owner: {text}" if text else None
            if item.role == "assistant":
                return None if self._is_own(text) else f"Agent said: {text}"
            return f"Turn data:\n{text}"
        if isinstance(item, llm.FunctionCall):
            if item.call_id in self._tool_call_ids:
                return None
            return f"Called tool {item.name} with arguments {item.arguments}"
        if isinstance(item, llm.FunctionCallOutput):
            return f"Result of tool {item.name}:\n{item.output}"
        return None

    def _is_own(self, text: str) -> bool:
        """An assistant message is the process's own when it starts what the process said.

        A prefix, because an interrupted turn stays cut short in the context, while the process has all of it.
        """
        normalized = " ".join(text.split())
        if not normalized:
            return True
        return any(" ".join(turn.split()).startswith(normalized) for turn in self._generated)

    async def _send(self, process: asyncio.subprocess.Process, content: str) -> None:
        line = json.dumps({"type": "user", "message": {"role": "user", "content": content}}, ensure_ascii=False)
        assert process.stdin is not None
        process.stdin.write(line.encode("utf-8") + b"\n")
        await process.stdin.drain()

    async def _receive(self, process: asyncio.subprocess.Process, speak: Callable[[str], None] | None) -> bool:
        """Reads the output up to the result. Text goes to `self._turn_text`; with `speak`, speech goes out as it comes.

        Text that starts with `@@` is a tool call and is not spoken. The decision is made once the first two
        characters of the answer are visible. Returns False when claude sent a result with is_error.
        """
        deadline = asyncio.get_running_loop().time() + self._turn_timeout_s
        undecided: list[str] = []
        mode = "decide"
        ok = True
        while True:
            event = await self._event(process, deadline)
            if event is None:
                raise APIConnectionError("claude -p ended during the turn")
            if event.get("type") == "result":
                ok = event.get("is_error") is not True
                break
            piece = _text_delta(event)
            if piece is None:
                continue
            self._turn_text.append(piece)
            if speak is None:
                continue
            if mode == "text":
                if self._command and _is_tool_call(piece):
                    mode = "tool"
                    continue
                speak(piece)
            elif mode == "decide":
                undecided.append(piece)
                visible = "".join(undecided).lstrip()
                if visible.startswith("@@"):
                    mode = "tool"
                    undecided.clear()
                elif len(visible) >= 2:
                    mode = "text"
                    speak("".join(undecided))
                    undecided.clear()
        if speak is not None and undecided:
            # The answer ended before the decision: it is short, so it is speech.
            speak("".join(undecided))
        return ok

    async def _event(self, process: asyncio.subprocess.Process, deadline: float) -> dict | None:
        """The next JSON event from the output. None when the output closed. Running out of time is a connection error."""
        loop = asyncio.get_running_loop()
        assert process.stdout is not None
        while True:
            remaining = deadline - loop.time()
            if remaining <= 0:
                raise APIConnectionError("claude -p did not finish the turn in time")
            try:
                line = await asyncio.wait_for(process.stdout.readline(), remaining)
            except TimeoutError:
                raise APIConnectionError("claude -p did not finish the turn in time") from None
            if not line:
                return None
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if isinstance(event, dict):
                return event

    def _tool_call(self, text: str, names: set[str]) -> llm.FunctionToolCall:
        # Error messages do not carry the answer's text.
        try:
            data = json.loads(text.lstrip()[2:])
        except ValueError:
            raise APIError("tool call: invalid JSON") from None
        if not isinstance(data, dict) or not isinstance(data.get("name"), str):
            raise APIError("tool call: missing name")
        arguments = data.get("arguments", {})
        if not isinstance(arguments, dict):
            raise APIError("tool call: arguments are not an object")
        if data["name"] not in names:
            raise APIError("tool call: unknown name")
        call_id = uuid.uuid4().hex
        self._tool_call_ids.add(call_id)
        return llm.FunctionToolCall(
            name=data["name"],
            arguments=json.dumps(arguments, ensure_ascii=False),
            call_id=call_id,
        )


class _Stream(llm.LLMStream):
    def __init__(
        self,
        model: ClaudeP,
        *,
        chat_ctx: llm.ChatContext,
        tools: list[llm.Tool],
        conn_options: APIConnectOptions,
        choice: str | None,
    ) -> None:
        super().__init__(model, chat_ctx=chat_ctx, tools=tools, conn_options=conn_options)
        # Speech has already gone to TTS, so a retry would repeat it.
        self._retry_on_chunk_sent = False
        self._model = model
        self._choice = choice
        self._id = uuid.uuid4().hex

    async def _run(self) -> None:
        call = await self._model._turn(self._chat_ctx, self._tools, self._choice, self._emit)
        if call is not None:
            self._event_ch.send_nowait(
                llm.ChatChunk(
                    id=self._id,
                    delta=llm.ChoiceDelta(role="assistant", tool_calls=[call]),
                )
            )

    def _emit(self, text: str) -> None:
        self._event_ch.send_nowait(
            llm.ChatChunk(id=self._id, delta=llm.ChoiceDelta(role="assistant", content=text))
        )
