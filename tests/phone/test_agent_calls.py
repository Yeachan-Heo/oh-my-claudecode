"""Call flows of the voice process: outgoing calls, notices, routing and one conversation over the real bridge.

The session and the room are fakes (fakes.py); the bridge is the real bridge.py, driven as the session
drives it (fake_session.py). Waits are shortened by patching the agent's constants.
"""

from __future__ import annotations

import asyncio
import os
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "scripts", "phone"))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

try:
    import agent  # noqa: E402
except ImportError as exc:
    raise unittest.SkipTest(f"livekit is not installed, the voice process cannot be imported: {exc}") from None

import bridge  # noqa: E402
import config  # noqa: E402
import lang  # noqa: E402
from fake_session import FakeSession as BridgeSession  # noqa: E402
from fakes import OWNER, FakeAgentSession, make_config, make_context  # noqa: E402
from livekit import api  # noqa: E402
from livekit.agents import StopResponse  # noqa: E402
from livekit.agents import llm as lk_llm  # noqa: E402

PACK = lang.load("pl-PL")


def _shortened_waits(testcase: unittest.TestCase, **changes: float) -> None:
    """Replaces the agent's waits with short ones for the rest of the test."""
    values = {"SILENCE_AFTER_GREETING_S": 0.01, "RESULT_SILENCE_S": 0.01, "SILENCE_STEP_S": 0.01, "CALL_LIMIT_S": 3600}
    values.update(changes)
    for name, value in values.items():
        patch = mock.patch.object(agent, name, value)
        patch.start()
        testcase.addCleanup(patch.stop)


def _sip_error(code: str, status: str) -> api.SipCallError:
    return api.SipCallError(
        "unavailable",
        "not answered",
        status=500,
        metadata={"sip_status_code": code, "sip_status": status},
    )


class OutgoingCallTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        _shortened_waits(self)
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
        self.ctx = make_context({"call": True})

    async def _start(self, cfg: config.PhoneConfig | None = None) -> None:
        await agent._outgoing(self.ctx, cfg or make_config())

    def _assistant(self):
        return self.session.start.call_args.kwargs["agent"]

    async def test_model_przed_numerem_a_wejscie_wylaczone_do_odebrania(self):
        order: list = []
        self.warm_up.side_effect = lambda *_, **__: order.append("model")
        self.session.input.set_audio_enabled = mock.Mock(side_effect=lambda on: order.append(("audio", on)))
        self.ctx.api.sip.create_sip_participant.side_effect = lambda *_, **__: order.append("dial")
        await self._start()
        self.assertEqual(order, ["model", ("audio", False), "dial", ("audio", True)])

    async def test_zadzwonienie_do_wlasciciela_przez_trunk_z_ustawien(self):
        await self._start()
        request = self.ctx.api.sip.create_sip_participant.call_args.args[0]
        self.assertEqual(request.room_name, "omc-phone-test")
        self.assertEqual(request.sip_call_to, OWNER)
        self.assertEqual(request.sip_trunk_id, "ST_test")
        self.assertTrue(request.wait_until_answered)
        self.assertEqual(request.ringing_timeout.seconds, 40)
        self.assertEqual(request.max_call_duration.seconds, agent.CALL_LIMIT_S + 60)

    async def test_powitanie_z_pakietu_i_z_ustawien(self):
        await self._start()
        self.session.say.assert_any_call(PACK.text("greeting"), allow_interruptions=False)
        session = FakeAgentSession()
        with mock.patch.object(agent, "_session", return_value=session):
            await self._start(make_config(greeting="Halo, tu OMC."))
        session.say.assert_any_call("Halo, tu OMC.", allow_interruptions=False)

    async def test_nagrywanie_livekit_wylaczone(self):
        await self._start()
        self.assertIs(self.session.start.call_args.kwargs["record"], False)

    async def test_nieodebrane_jeden_wpis_z_kodem_i_rozlaczenie(self):
        self.ctx.api.sip.create_sip_participant.side_effect = _sip_error("486", "Busy Here")
        with self.assertLogs("omc.phone", level="ERROR") as logs:
            await self._start()
        self.assertEqual(len(logs.records), 1)
        self.assertIn("486", logs.output[0])
        self.assertIn("Busy Here", logs.output[0])
        self.assertNotIn(OWNER, logs.output[0])
        self.ctx.api.room.delete_room.assert_awaited_once()
        self.session.aclose.assert_awaited_once()
        self.session.say.assert_not_called()

    async def test_403_podaje_przyczyne(self):
        self.ctx.api.sip.create_sip_participant.side_effect = _sip_error("403", "Forbidden")
        with self.assertLogs("omc.phone", level="ERROR") as logs:
            await self._start()
        self.assertEqual(len(logs.records), 1)
        self.assertIn("destination country", logs.output[0])

    async def test_wyjatek_sieci_rozlacza_z_typem_bledu(self):
        self.ctx.api.sip.create_sip_participant.side_effect = asyncio.TimeoutError()
        with self.assertLogs("omc.phone", level="ERROR") as logs:
            await self._start()
        self.assertEqual(len(logs.records), 1)
        self.assertIn("TimeoutError", logs.output[0])
        self.ctx.api.room.delete_room.assert_awaited_once()
        self.session.aclose.assert_awaited_once()

    async def test_bez_slowa_po_powitaniu_to_poczta_i_rozlaczenie(self):
        await self._start()
        await asyncio.sleep(0.1)
        self.ctx.api.room.delete_room.assert_awaited()
        self.session.aclose.assert_awaited()

    async def test_slowo_wlasciciela_po_powitaniu_nie_rozlacza(self):
        # Long enough that the owner's word, not the timer, decides.
        patch = mock.patch.object(agent, "SILENCE_AFTER_GREETING_S", 5.0)
        patch.start()
        self.addCleanup(patch.stop)
        await self._start()
        assistant = self._assistant()
        await assistant.on_user_turn_completed(lk_llm.ChatContext.empty(), SimpleNamespace(text_content="jak tam"))
        await asyncio.sleep(0.1)
        self.ctx.api.room.delete_room.assert_not_awaited()

    async def test_poczta_w_pierwszej_turze_rozlacza_bez_mowy(self):
        await self._start()
        assistant = self._assistant()
        with mock.patch.object(agent.Assistant, "session", new_callable=mock.PropertyMock, return_value=self.session):
            with self.assertRaises(StopResponse):
                await assistant.on_user_turn_completed(
                    lk_llm.ChatContext.empty(), SimpleNamespace(text_content="Zostaw wiadomość po sygnale")
                )
            await asyncio.sleep(0.02)
        self.ctx.api.room.delete_room.assert_awaited()
        self.assertEqual(self.session.said, [PACK.text("greeting")])

    async def test_limit_rozmowy_zegna_sie_i_rozlacza(self):
        patch = mock.patch.object(agent, "CALL_LIMIT_S", 0.01)
        patch.start()
        self.addCleanup(patch.stop)
        await self._start()
        await asyncio.sleep(0.1)
        self.assertIn(PACK.text("call_time_limit"), self.session.said)
        self.ctx.api.room.delete_room.assert_awaited()
        self.session.aclose.assert_awaited()

    async def test_zamkniecie_sesji_usuwa_pokoj(self):
        await self._start()
        self.session.emit("close")
        await asyncio.sleep(0.01)
        self.ctx.api.room.delete_room.assert_awaited_once()

    async def test_przychodzace_nie_wchodza_do_wychodzacych(self):
        ctx = make_context({"dzwon": True})
        with mock.patch.object(agent, "_outgoing", side_effect=AssertionError("outgoing")):
            await agent._incoming(ctx)
        ctx.api.room.delete_room.assert_awaited_once()


class NoticeTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.session = FakeAgentSession()
        for patch in (
            mock.patch.object(agent, "AgentSession", return_value=self.session),
            mock.patch.object(agent.fishaudio, "TTS", return_value="tts"),
            mock.patch.object(agent.models, "choose", side_effect=AssertionError("model chosen")),
            mock.patch.object(agent, "_session", side_effect=AssertionError("session with model")),
        ):
            patch.start()
            self.addCleanup(patch.stop)

    async def test_powod_mowi_zdanie_bez_modelu_i_rozlacza(self):
        ctx = make_context({"call": True, "notice": "limit"})
        await agent._notice(ctx, make_config(), "limit")
        self.session.say.assert_called_once_with(PACK.text("not_ready_limit"), allow_interruptions=False)
        kwargs = agent.AgentSession.call_args.kwargs
        self.assertNotIn("llm", kwargs)
        self.assertNotIn("stt", kwargs)
        request = ctx.api.sip.create_sip_participant.call_args.args[0]
        self.assertEqual(request.sip_call_to, OWNER)
        ctx.api.room.delete_room.assert_awaited_once()
        self.session.aclose.assert_awaited_once()
        self.assertIs(self.session.start.call_args.kwargs["record"], False)

    async def test_nieznany_powod_nikogo_nie_dzwoni(self):
        ctx = make_context({"call": True, "notice": "nieznany"})
        with self.assertLogs("omc.phone", level="ERROR") as logs:
            await agent._notice(ctx, make_config(), "nieznany")
        ctx.api.sip.create_sip_participant.assert_not_awaited()
        ctx.api.room.delete_room.assert_awaited_once()
        self.assertEqual(logs.output, ["ERROR:omc.phone:outgoing call failed: KeyError"])

    async def test_brak_odebrania_przy_powodzie_rozlacza_bez_mowy(self):
        ctx = make_context({"call": True, "notice": "busy"})
        ctx.api.sip.create_sip_participant.side_effect = _sip_error("486", "Busy Here")
        with self.assertLogs("omc.phone", level="ERROR"):
            await agent._notice(ctx, make_config(), "busy")
        self.session.say.assert_not_called()
        ctx.api.room.delete_room.assert_awaited_once()


class EntryTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        for name in ("_incoming", "_outgoing", "_notice"):
            patch = mock.patch.object(agent, name, new_callable=mock.AsyncMock)
            setattr(self, name, patch.start())
            self.addCleanup(patch.stop)
        load = mock.patch.object(agent.config, "load", return_value=make_config())
        load.start()
        self.addCleanup(load.stop)

    async def test_bez_call_true_przychodzace(self):
        await agent._entry(make_context({"dzwon": True}))
        self._incoming.assert_awaited_once()
        self._outgoing.assert_not_awaited()

    async def test_call_true_wychodzace(self):
        await agent._entry(make_context({"call": True}))
        self._outgoing.assert_awaited_once()
        self._incoming.assert_not_awaited()

    async def test_call_z_powodem_idzie_do_zdania(self):
        await agent._entry(make_context({"call": True, "notice": "blocked"}))
        self._notice.assert_awaited_once()
        self.assertEqual(self._notice.call_args.args[2], "blocked")
        self._outgoing.assert_not_awaited()

    async def test_call_jako_tekst_nie_jest_wychodzacym(self):
        await agent._entry(make_context('{"call": "true"}'))
        self._incoming.assert_awaited_once()


class ConversationTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        _shortened_waits(self, SILENCE_AFTER_GREETING_S=5.0)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        env = mock.patch.dict(
            os.environ,
            {bridge.BRIDGE_DIR_ENV: self.tmp.name, config.RUNTIME_ENV: os.path.join(self.tmp.name, "runtime.json")},
        )
        env.start()
        self.addCleanup(env.stop)
        # The bridge answers `later` only while a call is alive: the call file holds a live pid.
        with open(os.path.join(self.tmp.name, "call"), "w", encoding="utf-8") as f:
            f.write(str(os.getpid()))
        self.session = FakeAgentSession()
        patch = mock.patch.object(agent, "_session", return_value=self.session)
        patch.start()
        self.addCleanup(patch.stop)
        patch = mock.patch.object(agent.models, "warm_up")
        patch.start()
        self.addCleanup(patch.stop)

    async def test_powitanie_wynik_z_mostu_i_pozegnanie(self):
        ctx = make_context({"call": True})
        await agent._outgoing(ctx, make_config())
        self.assertEqual(self.session.said, [PACK.text("greeting")])
        assistant = self.session.start.call_args.kwargs["agent"]

        # The owner answers the greeting: the voicemail guard stands down.
        await assistant.on_user_turn_completed(lk_llm.ChatContext.empty(), SimpleNamespace(text_content="halo"))
        await asyncio.sleep(0.05)
        ctx.api.room.delete_room.assert_not_awaited()

        # The session says a sentence outside a turn; the owner is quiet, so it is spoken.
        BridgeSession(self.tmp.name).later("Wynik gotowy.")
        for _ in range(300):
            if "Wynik gotowy." in self.session.said:
                break
            await asyncio.sleep(0.01)
        self.assertIn("Wynik gotowy.", self.session.said)
        # A sentence that was spoken leaves no file behind.
        self.assertFalse(any(name.startswith("later-") for name in os.listdir(self.tmp.name)))

        # The session ends the call with a farewell: it is said first, then the room goes.
        run = SimpleNamespace(session=self.session, wait_for_playout=mock.AsyncMock())
        result = await assistant.end_call(run, "Do usłyszenia.")
        self.assertIn("Do usłyszenia.", self.session.said)
        self.assertEqual(result, PACK.text("hangup_done"))
        ctx.api.room.delete_room.assert_awaited()
