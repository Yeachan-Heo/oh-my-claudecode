"""Tests for the direct call models (openai, claude-api, claude-p) and for the model settings in config.py.

claude-p runs a stand-in written in Python that speaks the stream-json protocol of claude, so no network is used.
The agent model is covered in test_models_agent.py. The model tests need livekit-agents; without it they are skipped
with the reason. The settings tests need nothing beyond the standard library.
Run from the repository root: python3 -m unittest discover tests/phone
"""

from __future__ import annotations

import asyncio
import copy
import json
import os
import shutil
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "scripts", "phone"))

import config  # noqa: E402

try:
    import livekit.plugins
    from livekit.agents import APIConnectionError, APIError, RunContext, function_tool, llm
    from livekit.agents.voice.generation import INSTRUCTIONS_MESSAGE_ID
    from livekit.plugins import openai

    import models
except ImportError as error:
    models = None
    SKIP_REASON = f"models.py needs livekit-agents, which cannot be imported here: {error}"
else:
    SKIP_REASON = ""

OWNER = "+48500100200"
RUNTIME = {
    "accountId": "AC-test-account",
    "from": "+15550000000",
    "ownerNumber": OWNER,
    "fishVoiceId": "test-voice-id",
    "language": "pl-PL",
    "livekitUrl": "wss://test.invalid",
    "port": 8092,
    "model": "agent",
    "session": {"model": "sonnet", "effort": "medium"},
    "directories": [],
    "storeText": True,
    "missedCall": False,
}
SECRETS = {
    "LIVEKIT_API_KEY": "lk-key-test",
    "LIVEKIT_API_SECRET": "lk-secret-test",
    "OPENAI_API_KEY": "sk-test-openai",
    "FISH_API_KEY": "fish-test-key",
}

# Stand-in for claude -p: reads one stream-json user line per turn and answers with stream-json events.
# Argument 1 is the log file, argument 2 a marker file; the first turn containing KILL ends the process once.
STUB = '''
import json
import os
import sys
import time

log, marker = sys.argv[1], sys.argv[2]


def record(obj):
    with open(log, "a", encoding="utf-8") as f:
        f.write(json.dumps(obj, ensure_ascii=False) + "\\n")


def send(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\\n")
    sys.stdout.flush()


def text(piece):
    return {"type": "stream_event", "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": piece}}}


def result(error=False):
    return {"type": "result", "subtype": "success", "is_error": error}


record({"start": sys.argv})
send({"type": "system", "subtype": "init"})
for line in sys.stdin:
    content = json.loads(line)["message"]["content"]
    record({"in": content})
    if "KILL" in content and not os.path.exists(marker):
        open(marker, "w").close()
        os._exit(3)
    if "INTERRUPT" in content:
        send(text("Pa"))
        time.sleep(0.4)
        send(text("rt"))
        send(result())
    elif "TOOL" in content:
        send(text("@"))
        send(text('@{"name":"show_status","arguments":{"session":"work"}}'))
        send(result())
    elif "BAD" in content:
        send(text("@@{not json}"))
        send(result())
    elif "ERROR" in content:
        send(text("Oops"))
        send(result(error=True))
    else:
        send({"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": "Yes."}]}})
        send(text("Yes."))
        send(result())
'''


def _config(**changes) -> config.PhoneConfig:
    values = {
        "account_id": "test",
        "from_": "+15550000000",
        "owner_number": OWNER,
        "fish_voice_id": "test-voice",
        "language": "pl-PL",
        "livekit_url": "wss://test.invalid",
        "port": 8092,
        "model": "agent",
        "session_model": "test",
        "session_effort": "low",
        "directories": (),
        "store_text": True,
        "missed_call": False,
        "keywords": (),
        "pronunciation": {},
        "livekit_api_key": "test",
        "livekit_api_secret": "test",
        "openai_api_key": "test",
        "fish_api_key": "test",
    }
    values.update(changes)
    return config.PhoneConfig(**values)


def _status_tool():
    @function_tool()
    async def show_status(ctx: RunContext, session: str) -> str:
        """Shows the last screen of the given session.

        Args:
            session: Address of the session, from the snapshot.
        """
        return ""

    return show_status


def _context(*messages: tuple[str, str]) -> llm.ChatContext:
    chat_ctx = llm.ChatContext()
    chat_ctx.items.append(llm.ChatMessage(id=INSTRUCTIONS_MESSAGE_ID, role="system", content=["You are the phone agent."]))
    for role, content in messages:
        chat_ctx.add_message(role=role, content=content)
    return chat_ctx


async def _collect(stream: llm.LLMStream) -> tuple[str, list[llm.FunctionToolCall]]:
    speech: list[str] = []
    calls: list[llm.FunctionToolCall] = []
    try:
        async for fragment in stream:
            if fragment.delta is None:
                continue
            if fragment.delta.content:
                speech.append(fragment.delta.content)
            calls.extend(fragment.delta.tool_calls or [])
    finally:
        await stream.aclose()
    return "".join(speech), calls


class ModelSettingsTest(unittest.TestCase):
    """config.load reads the model settings and the Anthropic key. Needs no livekit-agents."""

    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.dir = Path(directory.name)

    def _env(self, runtime: dict, secrets: dict) -> dict:
        path = self.dir / "runtime.json"
        path.write_text(json.dumps(runtime), encoding="utf-8")
        return {config.RUNTIME_ENV: str(path), **secrets}

    def test_model_settings_are_read_and_default_to_none(self):
        cfg = config.load(self._env(RUNTIME, SECRETS))
        self.assertIsNone(cfg.openai_model)
        self.assertIsNone(cfg.openai_effort)
        self.assertIsNone(cfg.claude_model)
        self.assertIsNone(cfg.claude_effort)
        runtime = {
            **RUNTIME,
            "openaiModel": "gpt-test",
            "openaiEffort": "low",
            "claudeModel": "opus",
            "claudeEffort": "high",
        }
        cfg = config.load(self._env(runtime, SECRETS))
        self.assertEqual((cfg.openai_model, cfg.openai_effort), ("gpt-test", "low"))
        self.assertEqual((cfg.claude_model, cfg.claude_effort), ("opus", "high"))

    def test_agent_and_other_models_do_not_read_the_anthropic_key(self):
        for model in ("openai", "claude-p", "agent"):
            with self.subTest(model=model):
                cfg = config.load(self._env({**RUNTIME, "model": model}, SECRETS))
                self.assertIsNone(cfg.anthropic_api_key)

    def test_claude_api_reads_the_anthropic_key_from_the_environment(self):
        cfg = config.load(self._env({**RUNTIME, "model": "claude-api"}, {**SECRETS, "ANTHROPIC_API_KEY": "ak-test"}))
        self.assertEqual(cfg.anthropic_api_key, "ak-test")
        self.assertNotIn("ak-test", repr(cfg))

    def test_claude_api_without_the_key_names_the_variable_and_no_value(self):
        with self.assertRaises(SystemExit) as caught:
            config.load(self._env({**RUNTIME, "model": "claude-api"}, SECRETS))
        self.assertEqual(str(caught.exception), "missing environment setting ANTHROPIC_API_KEY")


@unittest.skipIf(models is None, SKIP_REASON)
class ModelChoiceTest(unittest.TestCase):
    def test_every_model_in_allowed_starts_or_names_what_is_missing(self):
        with mock.patch.object(openai.responses, "LLM", return_value="llm"):
            self.assertEqual(models.choose(_config(model="openai")), "llm")
        fake = types.ModuleType("livekit.plugins.anthropic")
        fake.LLM = mock.Mock(return_value="llm")
        with (
            mock.patch.dict(sys.modules, {"livekit.plugins.anthropic": fake}),
            mock.patch.object(livekit.plugins, "anthropic", fake, create=True),
        ):
            self.assertEqual(models.choose(_config(model="claude-api", anthropic_api_key="k")), "llm")
        self.assertIsInstance(models.choose(_config(model="claude-p")), models.ClaudeP)
        self.assertIsInstance(models.choose(_config(model="agent")), models.ClaudeP)

    def test_openai_defaults_and_settings(self):
        with mock.patch.object(openai.responses, "LLM", return_value="llm") as llm_class:
            self.assertEqual(models.choose(_config(model="openai")), "llm")
        kwargs = llm_class.call_args.kwargs
        self.assertEqual((kwargs["model"], kwargs["service_tier"], kwargs["store"]), ("gpt-6.1-terra", "auto", False))
        self.assertEqual(kwargs["reasoning"].effort, "medium")
        with mock.patch.object(openai.responses, "LLM", return_value="llm") as llm_class:
            models.choose(_config(model="openai", openai_model="gpt-test", openai_effort="low"))
        kwargs = llm_class.call_args.kwargs
        self.assertEqual(kwargs["model"], "gpt-test")
        self.assertEqual(kwargs["reasoning"].effort, "low")

    def test_claude_p_defaults_and_settings(self):
        model = models.choose(_config(model="claude-p"))
        self.assertIsInstance(model, models.ClaudeP)
        self.assertEqual((model.model, model._effort), ("sonnet", "low"))
        model = models.choose(_config(model="claude-p", claude_model="opus", claude_effort="high"))
        self.assertEqual((model.model, model._effort), ("opus", "high"))

    def test_claude_api_with_the_package_uses_the_default_and_the_setting(self):
        fake = types.ModuleType("livekit.plugins.anthropic")
        fake.LLM = mock.Mock(return_value="llm")
        with (
            mock.patch.dict(sys.modules, {"livekit.plugins.anthropic": fake}),
            mock.patch.object(livekit.plugins, "anthropic", fake, create=True),
        ):
            self.assertEqual(models.choose(_config(model="claude-api", anthropic_api_key="k")), "llm")
            models.choose(_config(model="claude-api", anthropic_api_key="k", claude_model="claude-haiku-5"))
        fake.LLM.assert_any_call(model="claude-sonnet-5-6", api_key="k")
        fake.LLM.assert_called_with(model="claude-haiku-5", api_key="k")

    def test_claude_api_without_the_package_names_the_package(self):
        with (
            mock.patch.dict(sys.modules, {"livekit.plugins.anthropic": None}),
            mock.patch.dict(vars(livekit.plugins)),
        ):
            vars(livekit.plugins).pop("anthropic", None)
            with self.assertRaises(SystemExit) as caught:
                models.choose(_config(model="claude-api", anthropic_api_key="k"))
        self.assertIn("livekit-plugins-anthropic", str(caught.exception))

    def test_claude_api_without_the_key_names_the_variable(self):
        with self.assertRaises(SystemExit) as caught:
            models.choose(_config(model="claude-api"))
        self.assertEqual(str(caught.exception), "missing environment setting ANTHROPIC_API_KEY")

    def test_wrong_model_names_the_setting_and_the_allowed_values_not_the_value(self):
        with self.assertRaises(SystemExit) as caught:
            models.check(_config(model="gemini"))
        message = str(caught.exception)
        self.assertIn("openai, claude-api, claude-p, agent", message)
        self.assertNotIn("gemini", message)


@unittest.skipIf(models is None, SKIP_REASON)
class ClaudePTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        directory = tempfile.mkdtemp(prefix="test-models-direct-")
        self.addCleanup(shutil.rmtree, directory, True)
        script = Path(directory) / "stub.py"
        script.write_text(STUB, encoding="utf-8")
        self.log = Path(directory) / "log.jsonl"
        self.marker = Path(directory) / "killed"
        patch = mock.patch.object(
            models, "CLAUDE_COMMAND", (sys.executable, str(script), str(self.log), str(self.marker))
        )
        patch.start()
        self.addCleanup(patch.stop)

    def _model(self) -> models.ClaudeP:
        model = models.ClaudeP(model="sonnet", effort="low")
        self.addAsyncCleanup(model.aclose)
        return model

    def _records(self) -> list[dict]:
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text(encoding="utf-8").splitlines()]

    def _inputs(self) -> list[str]:
        return [record["in"] for record in self._records() if "in" in record]

    def _starts(self) -> list[list[str]]:
        return [record["start"] for record in self._records() if "start" in record]

    async def test_text_is_streamed(self):
        speech, calls = await _collect(self._model().chat(chat_ctx=_context(("user", "hello"))))
        self.assertEqual(speech, "Yes.")
        self.assertEqual(calls, [])

    async def test_process_arguments_and_instruction_with_tools(self):
        model = self._model()
        tool = _status_tool()
        model.prewarm(instruction="You are the phone agent.", tools=[tool])
        await _collect(model.chat(chat_ctx=_context(("user", "hello")), tools=[tool]))
        argv = self._starts()[0]
        self.assertEqual(argv[argv.index("--model") + 1], "sonnet")
        self.assertEqual(argv[argv.index("--effort") + 1], "low")
        self.assertEqual(argv[argv.index("--tools") + 1], "")
        self.assertEqual(argv[argv.index("--setting-sources") + 1], "")
        self.assertIn("--strict-mcp-config", argv)
        self.assertIn("--include-partial-messages", argv)
        instruction = argv[argv.index("--system-prompt") + 1]
        self.assertIn("You are the phone agent.", instruction)
        self.assertIn("show_status", instruction)
        self.assertIn("@@", instruction)

    async def test_prewarm_starts_the_process_before_the_first_turn(self):
        model = self._model()
        model.prewarm(instruction="You are the phone agent.", tools=[])
        for _ in range(100):
            if self._starts():
                break
            await asyncio.sleep(0.05)
        self.assertEqual(len(self._starts()), 1)
        speech, _ = await _collect(model.chat(chat_ctx=_context(("user", "hello"))))
        self.assertEqual(speech, "Yes.")
        self.assertEqual(len(self._starts()), 1)

    async def test_tool_call_is_a_tool_call_not_speech(self):
        tool = _status_tool()
        speech, calls = await _collect(
            self._model().chat(chat_ctx=_context(("user", "TOOL show the work")), tools=[tool])
        )
        self.assertEqual(speech, "")
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0].name, "show_status")
        self.assertEqual(json.loads(calls[0].arguments), {"session": "work"})

    async def test_tool_choice_none_adds_the_no_tool_note(self):
        model = self._model()
        await _collect(model.chat(chat_ctx=_context(("user", "hello")), tool_choice="none"))
        self.assertIn(models.NO_TOOL_NOTE, self._inputs()[0])

    async def test_invalid_tool_json_is_an_api_error_and_the_process_lives(self):
        model = self._model()
        context = _context(("user", "BAD"))
        with self.assertRaises(APIError):
            await _collect(model.chat(chat_ctx=context))
        context.add_message(role="user", content="hello")
        speech, _ = await _collect(model.chat(chat_ctx=context))
        self.assertEqual(speech, "Yes.")
        self.assertEqual(len(self._starts()), 1)

    async def test_is_error_result_is_an_api_error(self):
        with self.assertRaises(APIError):
            await _collect(self._model().chat(chat_ctx=_context(("user", "ERROR"))))

    async def test_second_turn_sends_only_the_new_items(self):
        model = self._model()
        context = _context(("user", "first"))
        speech, _ = await _collect(model.chat(chat_ctx=context))
        self.assertEqual(speech, "Yes.")
        context.add_message(role="assistant", content="Yes.")
        context.add_message(role="user", content="second")
        speech, _ = await _collect(model.chat(chat_ctx=context))
        self.assertEqual(speech, "Yes.")
        inputs = self._inputs()
        self.assertEqual(len(inputs), 2)
        self.assertIn("Owner: second", inputs[1])
        self.assertNotIn("first", inputs[1])
        self.assertNotIn("Agent said", inputs[1])
        self.assertNotIn("You are the phone agent.", inputs[1])
        self.assertEqual(len(self._starts()), 1)

    async def test_interrupted_turn_does_not_mix_with_the_next(self):
        model = self._model()
        context = _context(("user", "INTERRUPT"))
        stream = model.chat(chat_ctx=context)
        first = await stream.__anext__()
        self.assertEqual(first.delta.content, "Pa")
        await stream.aclose()
        context.add_message(role="user", content="new")
        speech, _ = await _collect(model.chat(chat_ctx=context))
        self.assertEqual(speech, "Yes.")
        inputs = self._inputs()
        self.assertEqual(len(inputs), 2)
        self.assertIn("Owner: new", inputs[1])
        self.assertNotIn("INTERRUPT", inputs[1])
        self.assertEqual(len(self._starts()), 1)

    async def test_process_death_restarts_and_the_process_gets_the_whole_call(self):
        model = self._model()
        context = _context(("user", "first"))
        await _collect(model.chat(chat_ctx=context))
        context.add_message(role="assistant", content="Yes.")
        context.add_message(role="user", content="KILL")
        with self.assertRaises(APIConnectionError):
            await _collect(model.chat(chat_ctx=context))
        context.add_message(role="user", content="after death")
        speech, _ = await _collect(model.chat(chat_ctx=context))
        self.assertEqual(speech, "Yes.")
        self.assertEqual(len(self._starts()), 2)
        last = self._inputs()[-1]
        self.assertIn("Owner: first", last)
        self.assertIn("Agent said: Yes.", last)
        self.assertIn("after death", last)

    async def test_aclose_stops_the_process_and_removes_its_work_directory(self):
        model = self._model()
        await _collect(model.chat(chat_ctx=_context(("user", "hello"))))
        workdir = Path(model._workdir)
        process = model._process
        await model.aclose()
        self.assertIsNotNone(process.returncode)
        self.assertFalse(workdir.exists())
        self.assertIsNone(model._process)


if __name__ == "__main__":
    unittest.main()
