"""Tests for models.py with the `agent` model: the model process runs bridge.py and the session is FakeSession.

Needs livekit-agents; without it the tests are skipped with the reason.
Run from the repository root: python3 -m unittest discover tests/phone
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "scripts", "phone"))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from config import PhoneConfig  # noqa: E402
from fake_session import FakeSession  # noqa: E402
from test_bridge import phone_side_command  # noqa: E402

try:
    from livekit.agents import APIConnectionError, RunContext, function_tool, llm
    from livekit.agents.voice.generation import INSTRUCTIONS_MESSAGE_ID

    import bridge
    import models
except ImportError as error:
    models = None
    SKIP_REASON = f"models.py needs livekit-agents, which cannot be imported here: {error}"
else:
    SKIP_REASON = ""

TURN = re.compile(r"^TURN (\d+)$", re.MULTILINE)
OWNER = "+48500100200"


def _config(model: str = "agent") -> PhoneConfig:
    return PhoneConfig(
        account_id="test",
        from_="+15550000000",
        owner_number=OWNER,
        fish_voice_id="test-voice",
        language="pl-PL",
        livekit_url="wss://test.invalid",
        port=8092,
        model=model,
        session_model="test",
        session_effort="low",
        directories=(),
        store_text=True,
        missed_call=False,
        keywords=(),
        pronunciation={},
        livekit_api_key="test",
        livekit_api_secret="test",
        openai_api_key="test",
        fish_api_key="test",
    )


def _context(instruction: str) -> llm.ChatContext:
    chat_ctx = llm.ChatContext()
    chat_ctx.items.append(llm.ChatMessage(id=INSTRUCTIONS_MESSAGE_ID, role="system", content=[instruction]))
    return chat_ctx


async def _collect(stream: llm.LLMStream) -> tuple[str, list]:
    speech: list[str] = []
    calls: list = []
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


def _end_call_tool():
    @function_tool()
    async def end_call(ctx: RunContext, farewell: str) -> str:
        """Ends the call.

        Args:
            farewell: The last words of the call.
        """
        return ""

    return end_call


@unittest.skipIf(models is None, SKIP_REASON)
class AgentModelTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        patch = mock.patch.dict(os.environ, {bridge.BRIDGE_DIR_ENV: str(self.directory), bridge.LANGUAGE_ENV: "pl-PL"})
        patch.start()
        self.addCleanup(patch.stop)
        # The model process runs the phone side with the test timings (see phone_side_command).
        command = mock.patch.object(models, "AGENT_BRIDGE", tuple(phone_side_command()))
        command.start()
        self.addCleanup(command.stop)
        self.session = FakeSession(self.directory, "pl-PL")
        self.seen = 0
        self.ctx = _context("Zasady.")
        self.model = models.choose(_config())
        self.addAsyncCleanup(self.model.aclose)

    async def take(self, words: str) -> tuple[int, str]:
        """Session side: waits until a turn with `words` comes; returns its number and the output."""
        while True:
            output = await asyncio.to_thread(self.session.wait, self.seen)
            numbers = [int(n) for n in TURN.findall(output)]
            if numbers:
                self.seen = max(numbers)
            if words in output:
                return max(numbers), output

    async def speak(self, text: str, tools: list | None = None) -> tuple[str, list]:
        """One owner turn through the model. The session's answer is the reply."""
        self.ctx.add_message(role="user", content=text)
        speech, calls = await _collect(self.model.chat(chat_ctx=self.ctx, tools=tools or []))
        if speech:
            self.ctx.add_message(role="assistant", content=speech)
        return speech, calls

    async def exchange(self, owner: str, reply: str) -> asyncio.Future:
        """One owner turn the session takes and answers. The answer's command stays open for the next turn."""
        chat = asyncio.create_task(self.speak(owner))
        number, _ = await self.take(owner)
        answer = asyncio.ensure_future(asyncio.to_thread(self.session.answer, number, reply))
        self.assertEqual(await asyncio.wait_for(chat, 10), (reply, []))
        return answer

    def test_every_allowed_model_passes_the_check_and_another_name_is_refused(self) -> None:
        for name in ("openai", "claude-api", "claude-p", "agent"):
            models.check(_config(name))
        self.assertIsInstance(models.choose(_config("agent")), models.ClaudeP)
        with self.assertRaisesRegex(SystemExit, "allowed: openai, claude-api, claude-p, agent"):
            models.check(_config("gemini"))

    async def test_warm_up_starts_the_process_before_the_first_turn(self) -> None:
        models.warm_up(self.model, instruction="Zasady rozmowy.", tools=[])
        number, output = await self.take("NEW CALL")
        self.assertEqual(number, 1)
        self.assertIn("Zasady rozmowy.", output)
        await self.model.aclose()

    async def test_turn_goes_to_the_session_and_the_answer_comes_back(self) -> None:
        answer = await self.exchange("Jaka gwarancja?", "Pięć lat.")
        await self.model.aclose()
        self.assertIn("CALL ENDED", await asyncio.wait_for(answer, 10))

    async def test_tool_call_from_the_session_is_a_tool_call_not_speech(self) -> None:
        end_call = _end_call_tool()
        chat = asyncio.create_task(self.speak("Na razie.", tools=[end_call]))
        number, _ = await self.take("Na razie.")
        answer = asyncio.ensure_future(
            asyncio.to_thread(self.session.answer, number, '@@{"name":"end_call","arguments":{"farewell":"Cześć."}}')
        )
        speech, calls = await asyncio.wait_for(chat, 10)
        self.assertEqual(speech, "")
        self.assertEqual([call.name for call in calls], ["end_call"])
        self.assertEqual(json.loads(calls[0].arguments), {"farewell": "Cześć."})
        await self.model.aclose()
        self.assertIn("CALL ENDED", await asyncio.wait_for(answer, 10))

    async def test_interrupted_turn_does_not_mix_with_the_next(self) -> None:
        first = asyncio.create_task(self.speak("PRZERWANE"))
        await self.take("PRZERWANE")
        first.cancel()
        await asyncio.gather(first, return_exceptions=True)
        second = asyncio.create_task(self.speak("nowa"))
        number, output = await self.take("nowa")
        self.assertIn(models.NOT_HEARD.strip(), output)
        self.assertNotIn("PRZERWANE", output)
        answer = asyncio.ensure_future(asyncio.to_thread(self.session.answer, number, "Pięć lat."))
        self.assertEqual(await asyncio.wait_for(second, 10), ("Pięć lat.", []))
        await self.model.aclose()
        self.assertIn("CALL ENDED", await asyncio.wait_for(answer, 10))

    async def test_dead_process_restarts_and_the_session_gets_the_whole_call(self) -> None:
        answer = await self.exchange("pierwsza", "Tak.")
        process = self.model._process
        process.kill()
        await process.wait()
        with self.assertRaises(APIConnectionError):
            await self.speak("w trakcie")
        # The restart writes a new call turn; the session's pending answer takes it, so the owner's turn comes next.
        models.warm_up(self.model, instruction="Zasady.", tools=[])
        self.assertIn("NEW CALL", await asyncio.wait_for(answer, 10))
        second = asyncio.create_task(self.speak("po śmierci"))
        number, output = await self.take("po śmierci")
        self.assertEqual(number, 4)
        self.assertIn("Owner: pierwsza", output)
        self.assertIn("Agent said: Tak.", output)
        reply = asyncio.ensure_future(asyncio.to_thread(self.session.answer, number, "Wracam."))
        self.assertEqual(await asyncio.wait_for(second, 10), ("Wracam.", []))
        await self.model.aclose()
        self.assertIn("CALL ENDED", await asyncio.wait_for(reply, 10))

    async def test_aclose_stops_the_process_and_removes_its_work_directory(self) -> None:
        answer = await self.exchange("cześć", "Tak.")
        workdir = Path(self.model._workdir)
        process = self.model._process
        await self.model.aclose()
        self.assertIsNotNone(process.returncode)
        self.assertFalse(workdir.exists())
        self.assertIsNone(self.model._process)
        self.assertIn("CALL ENDED", await asyncio.wait_for(answer, 10))


if __name__ == "__main__":
    unittest.main()
