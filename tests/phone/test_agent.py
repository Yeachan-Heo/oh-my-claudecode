"""Unit tests of the voice process: pronunciation, phrases, values, start checks, speech and the end of a call.

Every test here runs without a session or a room; test_agent_calls.py covers the call flows.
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
from fakes import OWNER, FakeAgentSession, FakeHandle, make_config, make_context  # noqa: E402
from livekit.agents import StopResponse  # noqa: E402
from livekit.agents import llm as lk_llm  # noqa: E402

PACK = lang.load("pl-PL")
# Keys of several words, a key that begins another one, and a key in upper case.
MULTIWORD = {"pull request": "pull requestu", "pull": "pulla", "OMC": "o em ce", "gjc": "gie jot ce"}


async def _collect(pieces: list[str], pronunciation: dict[str, str] | None = None) -> str:
    async def source():
        for piece in pieces:
            yield piece

    transform = agent._pronounce(PACK.pronunciation if pronunciation is None else pronunciation)
    return "".join([piece async for piece in transform(source())])


class PronunciationTest(unittest.IsolatedAsyncioTestCase):
    async def test_skroty_w_calych_slowach(self):
        self.assertEqual(await _collect(["Sprawdzam OMC i gjc."]), "Sprawdzam o em ce i gie jot ce.")

    async def test_gjc_w_kazdej_wielkosci_liter(self):
        self.assertEqual(await _collect(["GJC, Gjc, gJc"]), "gie jot ce, gie jot ce, gie jot ce")

    async def test_formy_pr(self):
        self.assertEqual(
            await _collect(["PR, PR-y, PR-ów, PR-a."]),
            "pull request, pull requesty, pull requestów, pull requesta.",
        )

    async def test_odmiany_z_koncowka(self):
        self.assertEqual(
            await _collect(["OMC-u, OMC-owi, PR-ach, PR-om."]),
            "o em ce, o em ce, pull requestach, pull requestom.",
        )

    async def test_slowa_z_skrotem_w_srodku_zostaja(self):
        text = "PRZETARG, omc, pr, GitHub, PRzy"
        self.assertEqual(await _collect([text]), text)

    async def test_slowo_podzielone_miedzy_kawalki(self):
        self.assertEqual(await _collect(["Sprawdzam O", "MC teraz"]), "Sprawdzam o em ce teraz")
        self.assertEqual(await _collect(["Testy P", "R", "-ów."]), "Testy pull requestów.")
        self.assertEqual(await _collect(["gj", "c."]), "gie jot ce.")

    async def test_slowo_na_koncu_strumienia_dochodzi(self):
        self.assertEqual(await _collect(["koniec OMC"]), "koniec o em ce")

    async def test_pusty_strumien(self):
        self.assertEqual(await _collect([]), "")

    async def test_slownik_z_ustawien_dziala_obok_pakietu(self):
        self.assertEqual(
            await _collect(["eFlorbik i OMC"], {**PACK.pronunciation, "eFlorbik": "e florbik"}),
            "e florbik i o em ce",
        )

    async def test_pusty_slownik_nie_zmienia_tekstu(self):
        self.assertEqual(await _collect(["OMC gjc"], {}), "OMC gjc")

    async def test_multiword_key_is_the_same_at_every_split(self):
        text = "Testy pull request, OMC i gjc."
        expected = "Testy pull requestu, o em ce i gie jot ce."
        self.assertEqual(await _collect([text], MULTIWORD), expected)
        for cut in range(1, len(text)):
            with self.subTest(cut=cut):
                self.assertEqual(await _collect([text[:cut], text[cut:]], MULTIWORD), expected)

    async def test_one_character_per_chunk(self):
        text = "Testy pull request, OMC i gjc."
        self.assertEqual(await _collect(list(text), MULTIWORD), "Testy pull requestu, o em ce i gie jot ce.")

    async def test_prefix_that_is_not_a_key_comes_out(self):
        self.assertEqual(await _collect(["pull ", "the"], {"pull request": "pull requestu"}), "pull the")
        self.assertEqual(await _collect(["pull", " the"], MULTIWORD), "pulla the")

    async def test_keys_next_to_each_other(self):
        self.assertEqual(
            await _collect(["OMC ", "gjc ", "pull", " request"], MULTIWORD),
            "o em ce gie jot ce pull requestu",
        )

    async def test_multiword_key_at_end_of_stream(self):
        self.assertEqual(await _collect(["Testy pull", " request"], MULTIWORD), "Testy pull requestu")
        self.assertEqual(await _collect(["Testy pull", " re"], MULTIWORD), "Testy pulla re")

    async def test_longest_key_wins(self):
        self.assertEqual(await _collect(["pull", " request"], MULTIWORD), "pull requestu")
        self.assertEqual(await _collect(["pull", " requests"], MULTIWORD), "pulla requests")

    async def test_whole_words_and_whitespace_inside_a_key(self):
        self.assertEqual(await _collect(["pullover, pull\n  Request"], MULTIWORD), "pullover, pull requestu")

    async def test_empty_map_with_split_key(self):
        self.assertEqual(await _collect(["pull", " request"], {}), "pull request")

    async def test_text_without_key_start_is_not_held(self):
        released = []

        async def source():
            yield "Ala ma kota"
            released.append("next piece asked")
            yield " i psa."

        stream = agent._pronounce(MULTIWORD)(source())
        self.assertEqual(await stream.__anext__(), "Ala ma kota")
        self.assertEqual(released, [])
        self.assertEqual("".join([piece async for piece in stream]), " i psa.")


class PhraseTest(unittest.TestCase):
    def test_poczta_tylko_cale_frazy(self):
        self.assertTrue(agent._has_phrase("Poczta głosowa, zostaw wiadomość po sygnale.", PACK.voicemail_phrases))
        self.assertTrue(agent._has_phrase("Abonent jest niedostępny.", PACK.voicemail_phrases))
        self.assertFalse(agent._has_phrase("abonent", PACK.voicemail_phrases))
        self.assertFalse(agent._has_phrase("skrzynka", PACK.voicemail_phrases))

    def test_slowa_stop(self):
        self.assertTrue(agent._has_phrase("nie, stop", PACK.stop_words))
        self.assertTrue(agent._has_phrase("Nie teraz.", PACK.stop_words))
        self.assertFalse(agent._has_phrase("stopa", PACK.stop_words))


class ValuesTest(unittest.TestCase):
    def test_wartosci_przerywania_i_limitu(self):
        # Written out in the code, so the environment cannot change them.
        self.assertEqual(agent.INTERRUPT_MIN_S, 0.5)
        self.assertEqual(agent.INTERRUPT_MIN_WORDS, 0)
        self.assertEqual(agent.INTERRUPT_FALSE_TIMEOUT_S, 2.0)
        self.assertEqual(agent.CALL_LIMIT_S, 90 * 60)
        self.assertEqual(agent.RINGING_S, 40)
        self.assertEqual(agent.SILENCE_AFTER_GREETING_S, 45)
        self.assertEqual(agent.RESULT_SILENCE_S, 3.5)
        self.assertEqual(agent.SILENCE_STEP_S, 0.2)
        self.assertEqual(agent.RESULT_TRIES, 3)
        self.assertEqual(agent.MAX_TOOL_STEPS, 2)
        self.assertEqual(agent.HOST, "127.0.0.1")

    def test_glos_fish_wartosci(self):
        self.assertEqual(
            (agent.FISH_MODEL, agent.FISH_LATENCY, agent.FISH_TEMPERATURE, agent.FISH_TOP_P),
            ("s3-pro", "low", 0.7, 0.7),
        )


class SessionTest(unittest.TestCase):
    def test_sesja_flagi_i_model(self):
        cfg = make_config()
        with (
            mock.patch.object(agent.models, "choose", return_value="llm") as choose,
            mock.patch.object(agent.openai, "STT", return_value="stt") as stt,
            mock.patch.object(agent.fishaudio, "TTS", return_value="tts") as tts,
            mock.patch.object(agent, "AgentSession") as session,
        ):
            agent._session(cfg, "vad")
        choose.assert_called_once_with(cfg)
        stt.assert_called_once_with(
            model="gpt-live-transcribe",
            language="pl",
            use_realtime=True,
            vad="vad",
            keywords=["OMC", "Claude", "sesja"],
        )
        tts.assert_called_once_with(
            model="s3-pro",
            voice_id=cfg.fish_voice_id,
            latency_mode="low",
            temperature=0.7,
            top_p=0.7,
        )
        kwargs = session.call_args.kwargs
        self.assertEqual(kwargs["llm"], "llm")
        self.assertEqual(kwargs["max_tool_steps"], 2)
        turn = kwargs["turn_handling"]
        self.assertEqual(turn["turn_detection"], "vad")
        self.assertEqual(turn["endpointing"], {"mode": "dynamic", "min_delay": 0.5, "max_delay": 3.0})
        self.assertEqual(
            turn["interruption"],
            {
                "mode": "vad",
                "min_duration": 0.5,
                "min_words": 0,
                "resume_false_interruption": True,
                "false_interruption_timeout": 2.0,
            },
        )
        self.assertEqual(turn["preemptive_generation"], {"enabled": False})
        transforms = kwargs["tts_text_transforms"]
        self.assertEqual(transforms[:-1], list(agent.DEFAULT_TTS_TEXT_TRANSFORMS))
        self.assertTrue(callable(transforms[-1]))

    def test_vad_ladowany_raz_w_prewarm(self):
        proc = SimpleNamespace(userdata={})
        with mock.patch.object(agent.silero.VAD, "load", return_value="vad") as load:
            agent._prewarm(proc)
        load.assert_called_once_with(min_silence_duration=0.35)
        self.assertEqual(proc.userdata["vad"], "vad")

    def test_plik_tur_obok_pliku_ustawien(self):
        with mock.patch.dict(os.environ, {config.RUNTIME_ENV: "/stan/phone/runtime.json"}):
            self.assertEqual(agent._turns_path(), os.path.join("/stan/phone", "calls", "turns.jsonl"))

    def test_powitanie_z_pakietu_albo_z_ustawien(self):
        self.assertEqual(agent._greeting(make_config(), PACK), PACK.text("greeting"))
        self.assertEqual(agent._greeting(make_config(greeting="Halo, to OMC."), PACK), "Halo, to OMC.")


class StartCheckTest(unittest.TestCase):
    def test_brak_trunku_zatrzymuje_start_z_nazwa(self):
        with self.assertRaises(SystemExit) as cm:
            agent._check_start(make_config(trunk_id=None))
        self.assertIn("trunkId", str(cm.exception))

    def test_zly_numer_zatrzymuje_start_bez_wartosci(self):
        with self.assertRaises(SystemExit) as cm:
            agent._check_start(make_config(owner_number="12345"))
        self.assertIn("ownerNumber", str(cm.exception))
        self.assertNotIn("12345", str(cm.exception))

    def test_model_spoza_listy_zatrzymuje_start(self):
        with self.assertRaises(SystemExit):
            agent._check_start(make_config(model="openai"))

    def test_poprawna_konfiguracja_przechodzi(self):
        agent._check_start(make_config())


class PrewarmAndServerTest(unittest.TestCase):
    def test_serwer_tylko_na_127_0_0_1_na_porcie_z_ustawien(self):
        with mock.patch.object(agent, "AgentServer") as server_cls:
            agent.build_server(make_config(port=8123))
        kwargs = server_cls.call_args.kwargs
        self.assertEqual(kwargs["host"], "127.0.0.1")
        self.assertEqual(kwargs["port"], 8123)
        self.assertEqual(kwargs["load_threshold"], float("inf"))
        self.assertEqual(kwargs["drain_timeout"], agent.CALL_LIMIT_S)

    def test_agent_nazwany_jak_w_dial(self):
        from dial import AGENT_NAME

        server = mock.MagicMock()
        with mock.patch.object(agent, "AgentServer", return_value=server):
            agent.build_server(make_config())
        self.assertEqual(server.rtc_session.call_args.kwargs["agent_name"], AGENT_NAME)


class MetadataTest(unittest.TestCase):
    def test_metadane_tylko_slownik_json(self):
        self.assertEqual(agent._metadata(make_context('{"call": true}')), {"call": True})
        self.assertEqual(agent._metadata(make_context("nie-json")), {})
        self.assertEqual(agent._metadata(make_context("[1]")), {})
        self.assertEqual(agent._metadata(make_context("")), {})


class ResultSpeechTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        for name, value in (("RESULT_SILENCE_S", 0.01), ("SILENCE_STEP_S", 0.01)):
            patch = mock.patch.object(agent, name, value)
            patch.start()
            self.addCleanup(patch.stop)

    async def test_wynik_mowi_gdy_nikt_nie_mowi(self):
        session = FakeAgentSession()
        await agent._say_result(session, asyncio.Event(), "Wynik.", PACK.stop_words)
        self.assertEqual(session.said, ["Wynik."])
        self.assertIs(session.say.call_args.kwargs["allow_interruptions"], True)

    async def test_wynik_czeka_gdy_wlasciciel_mowi_albo_agent_mysli(self):
        for field, value in (("user_state", "speaking"), ("agent_state", "thinking")):
            with self.subTest(field=field):
                session = FakeAgentSession()
                setattr(session, field, value)
                task = asyncio.create_task(agent._say_result(session, asyncio.Event(), "Wynik.", PACK.stop_words))
                await asyncio.sleep(0.05)
                self.assertEqual(session.said, [])
                setattr(session, field, "listening")
                await asyncio.wait_for(task, 1)
                self.assertEqual(session.said, ["Wynik."])

    async def test_przerwany_raz_powtarza_i_zabrzmi(self):
        session = FakeAgentSession()
        przerwania = [True, False]
        session.say = mock.Mock(
            side_effect=lambda text, **_: FakeHandle(session.said, text, interrupted=przerwania.pop(0))
        )
        await agent._say_result(session, asyncio.Event(), "Wynik.", PACK.stop_words)
        self.assertEqual(session.said, ["Wynik.", "Wynik."])

    async def test_wynik_przerywany_trzy_proby_i_blad(self):
        session = FakeAgentSession()
        session.say = mock.Mock(side_effect=lambda text, **_: FakeHandle(session.said, text, interrupted=True))
        with self.assertRaises(RuntimeError):
            await agent._say_result(session, asyncio.Event(), "Wynik.", PACK.stop_words)
        self.assertEqual(session.say.call_count, agent.RESULT_TRIES)

    async def test_prosba_o_stop_po_przerwaniu_konczy_bez_powtorki(self):
        session = FakeAgentSession()

        def interrupted(text, **_):
            session.owner_says("nie, stop")
            return FakeHandle(session.said, text, interrupted=True)

        session.say = mock.Mock(side_effect=interrupted)
        with self.assertRaises(RuntimeError):
            await agent._say_result(session, asyncio.Event(), "Wynik.", PACK.stop_words)
        self.assertEqual(session.say.call_count, 1)

    async def test_bez_glosu_nie_jest_podany(self):
        session = FakeAgentSession()
        session.say = mock.Mock(side_effect=lambda text, **_: FakeHandle(session.said, text, silent=True))
        with self.assertRaises(RuntimeError):
            await agent._say_result(session, asyncio.Event(), "Wynik.", PACK.stop_words)
        self.assertEqual(session.say.call_count, 1)

    async def test_zamkniecie_w_trakcie_przerywa_czekanie(self):
        session = FakeAgentSession()

        async def wisi() -> None:
            await asyncio.Event().wait()

        session.say = lambda text, **_: SimpleNamespace(wait_for_playout=wisi, interrupted=False, chat_items=[])
        closed = asyncio.Event()
        asyncio.get_running_loop().call_later(0.05, closed.set)
        with self.assertRaises(RuntimeError):
            await asyncio.wait_for(agent._say_result(session, closed, "Wynik.", PACK.stop_words), 1)

    async def test_zamkniete_przed_wynikiem_nic_nie_mowi(self):
        session = FakeAgentSession()
        closed = asyncio.Event()
        closed.set()
        with self.assertRaises(RuntimeError):
            await asyncio.wait_for(agent._say_result(session, closed, "Wynik.", PACK.stop_words), 1)
        self.assertEqual(session.said, [])


class OutsideTurnTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        for name, value in (("SILENCE_STEP_S", 0.01), ("RESULT_SILENCE_S", 0.01)):
            patch = mock.patch.object(agent, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        env = mock.patch.dict(os.environ, {bridge.BRIDGE_DIR_ENV: self.tmp.name})
        env.start()
        self.addCleanup(env.stop)

    async def test_zdania_poza_tura_brzmia_w_kolejnosci_i_znikaja(self):
        for number, text in ((1, "Wynik gotowy."), (2, "Drugi wynik.")):
            with open(os.path.join(self.tmp.name, f"later-{number}"), "w", encoding="utf-8") as f:
                f.write(text)
        session = FakeAgentSession()
        closed = asyncio.Event()
        task = asyncio.create_task(agent._speak_outside_turn(session, closed, PACK))
        for _ in range(200):
            if len(session.said) == 2:
                break
            await asyncio.sleep(0.01)
        closed.set()
        await asyncio.wait_for(task, 1)
        self.assertEqual(session.said, ["Wynik gotowy.", "Drugi wynik."])
        self.assertEqual(os.listdir(self.tmp.name), [])

    async def test_zdanie_niewypowiedziane_zostaje_dla_sesji(self):
        path = os.path.join(self.tmp.name, "later-1")
        with open(path, "w", encoding="utf-8") as f:
            f.write("Wynik.")
        session = FakeAgentSession()

        async def wisi() -> None:
            await asyncio.Event().wait()

        session.say = lambda text, **_: SimpleNamespace(wait_for_playout=wisi, interrupted=False, chat_items=[])
        closed = asyncio.Event()
        asyncio.get_running_loop().call_later(0.05, closed.set)
        await asyncio.wait_for(agent._speak_outside_turn(session, closed, PACK), 1)
        self.assertTrue(os.path.exists(path))


class EndCallTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.ctx = make_context()
        self.assistant = agent.Assistant(self.ctx, PACK)

    async def test_jedyne_narzedzie_to_end_call(self):
        self.assertEqual([tool.id for tool in self.assistant.tools], ["end_call"])

    async def test_pozegnanie_zanim_rozlaczenie(self):
        order: list[str] = []
        run = SimpleNamespace(session=FakeAgentSession(), wait_for_playout=mock.AsyncMock())
        run.session.say = mock.Mock(side_effect=lambda text, **_: order.append(text) or FakeHandle([], text))
        run.wait_for_playout.side_effect = lambda: order.append("playout")
        self.ctx.api.room.delete_room.side_effect = lambda *_: order.append("room")
        result = await self.assistant.end_call(run, "  Do usłyszenia.  ")
        self.assertEqual(order, ["Do usłyszenia.", "playout", "room"])
        self.assertEqual(result, PACK.text("hangup_done"))
        run.session.say.assert_called_once_with("Do usłyszenia.", allow_interruptions=False)

    async def test_puste_pozegnanie_nie_jest_mowione(self):
        run = SimpleNamespace(session=FakeAgentSession(), wait_for_playout=mock.AsyncMock())
        await self.assistant.end_call(run, "   ")
        run.session.say.assert_not_called()
        self.ctx.api.room.delete_room.assert_awaited_once()

    async def test_nieudane_rozlaczenie_mowi_to_modelowi(self):
        run = SimpleNamespace(session=FakeAgentSession(), wait_for_playout=mock.AsyncMock())
        run.wait_for_playout.side_effect = RuntimeError("tts")
        with self.assertLogs("omc.phone", level="ERROR") as logs:
            result = await self.assistant.end_call(run, "Pa.")
        self.assertEqual(result, PACK.text("hangup_failed"))
        self.assertIn("Nie obiecuj", result)
        self.assertEqual(logs.output, ["ERROR:omc.phone:ending the call failed: RuntimeError"])


class FirstTurnTest(unittest.IsolatedAsyncioTestCase):
    async def test_poczta_w_pierwszej_turze_rozlacza_bez_mowy(self):
        ctx = make_context()
        assistant = agent.Assistant(ctx, PACK)
        session = FakeAgentSession()
        with mock.patch.object(agent.Assistant, "session", new_callable=mock.PropertyMock, return_value=session):
            with self.assertRaises(StopResponse):
                await assistant.on_user_turn_completed(
                    lk_llm.ChatContext.empty(), SimpleNamespace(text_content="Zostaw wiadomość po sygnale")
                )
            await asyncio.sleep(0.02)
        ctx.api.room.delete_room.assert_awaited()
        session.aclose.assert_awaited()
        self.assertEqual(session.said, [])
        self.assertTrue(assistant.first_turn.is_set())

    async def test_pojedyncze_slowa_nie_sa_poczta(self):
        for words in ("abonent", "skrzynka", "poczta"):
            with self.subTest(words=words):
                ctx = make_context()
                assistant = agent.Assistant(ctx, PACK)
                with mock.patch.object(
                    agent.Assistant, "session", new_callable=mock.PropertyMock, return_value=FakeAgentSession()
                ):
                    await assistant.on_user_turn_completed(
                        lk_llm.ChatContext.empty(), SimpleNamespace(text_content=words)
                    )
                await asyncio.sleep(0.01)
                ctx.api.room.delete_room.assert_not_awaited()


class IncomingTest(unittest.IsolatedAsyncioTestCase):
    async def test_przychodzace_odrzucone_bez_modelu(self):
        ctx = make_context({"dzwon": True})
        with mock.patch.object(agent, "_session", side_effect=AssertionError("model started")):
            with self.assertLogs("omc.phone", level="WARNING"):
                await agent._incoming(ctx)
        ctx.api.room.delete_room.assert_awaited_once()


class HangUpTest(unittest.IsolatedAsyncioTestCase):
    async def test_blad_usuniecia_pokoju_nie_zatrzymuje_zamkniecia_sesji(self):
        ctx = make_context()
        ctx.api.room.delete_room.side_effect = RuntimeError("room gone")
        session = FakeAgentSession()
        with self.assertLogs("omc.phone", level="ERROR") as logs:
            await agent._hang_up(ctx, session)
        session.aclose.assert_awaited_once()
        self.assertEqual(logs.output, ["ERROR:omc.phone:could not delete the room: RuntimeError"])
        self.assertNotIn(OWNER, "".join(logs.output))


if __name__ == "__main__":
    unittest.main()
