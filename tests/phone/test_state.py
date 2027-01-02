"""Tests for state.py. No network: `claude` and `gh` are replaced by a fake `_run`.

Rows have the shape of `claude agents --json` (id, sessionId, name, cwd, state, waitingFor, and the optional
title, topic and statusMs). The fake language renders a key with its fields, so the tests check which key and
which values the state gives, not the sentences of a pack. The packs are checked in KeysTest.
Run from the repository root: python3 -m unittest discover tests/phone
Sessions, pull requests and journal entries are invented.
"""

from __future__ import annotations

import asyncio
import atexit
import json
import os
import re
import shutil
import string
import sys
import tempfile
import time
import unittest
from datetime import datetime, timezone
from functools import partial
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "scripts", "phone"))

import lang as lang_mod  # noqa: E402
import state as state_mod  # noqa: E402
from state import CommandExited, ScreenUnmasked, State, ToolMissing, screen  # noqa: E402

REAL_RUN = state_mod._run  # the real runner: node is run for real, so the masking is checked as it is
# The directory of the one background session the fake host lists by default; its repository is the fake `gh` one.
PR_DIR = os.path.realpath(tempfile.mkdtemp(prefix="telefon-pr-"))
atexit.register(shutil.rmtree, PR_DIR, ignore_errors=True)
PR_REPO = "Yeachan-Heo/oh-my-claudecode"
# The output of `git remote -v` for a directory whose remote is the fake repository on github.com.
GITHUB_REMOTES = f"origin\thttps://github.com/{PR_REPO}.git (fetch)\norigin\thttps://github.com/{PR_REPO}.git (push)\n"


class FakeLang:
    """Stands in for lang.Language: renders `<key field=value ...>` and records the keys it was asked for."""

    def __init__(self) -> None:
        self.used: set[str] = set()

    def text(self, key: str, **fields: object) -> str:
        self.used.add(key)
        parts = " ".join(f"{name}={value}" for name, value in sorted(fields.items()))
        return f"<{key} {parts}>" if parts else f"<{key}>"


def _row(
    address: str,
    name: str | None = None,
    title: str = "",
    cwd: str | None = "/work/inne",
    state: str | None = "working",
    message: str | None = None,
    since_s: float | None = 120,
    topic: str | None = None,
) -> dict:
    """A row of `claude agents --json`. since_s=None leaves statusMs out."""
    row = {
        "id": f"{address}-short",
        "sessionId": address,
        "name": name,
        "cwd": cwd,
        "state": state,
        "waitingFor": message,
        "title": title,
    }
    if topic is not None:
        row["topic"] = topic
    if since_s is not None:
        row["statusMs"] = int((time.time() - since_s) * 1000)
    return row


class FakeCommands:
    """Stands in for every command the state runs: `claude agents --json`, `claude logs <address>`, `git remote -v`,
    `gh repo view`, `gh api graphql`.

    `remotes` is the output of `git remote -v`, None for a directory that is no git repository. `repo` None makes
    `gh repo view` fail; `repo_by_dir` gives the repository of a directory instead, None for a failing one. `host` is the
    host gh reports for the repository. `failing_repos` makes `gh api graphql` fail for those `owner/name` repositories.
    """

    def __init__(
        self,
        rows: list | dict | None = None,
        screen_text: str = "",
        pr: dict | None = None,
        missing: tuple[str, ...] = (),
        repo: str | None = PR_REPO,
        remotes: str | None = GITHUB_REMOTES,
        host: str = "github.com",
        repo_by_dir: dict[str, str | None] | None = None,
        failing_repos: tuple[str, ...] = (),
    ) -> None:
        # By default the host lists one background session that works in PR_DIR, so its repository is read.
        if rows is None:
            rows = [_row("pr1", name="praca", cwd=PR_DIR, state="done")]
        self.rows = rows
        self.screen_text = screen_text
        self.pr = pr
        self.repo = repo
        self.remotes = remotes
        self.host = host
        self.repo_by_dir = repo_by_dir or {}
        self.failing_repos = set(failing_repos)
        self.missing = set(missing)
        self.calls: list[tuple[str, ...]] = []
        self.cwds: list[str | None] = []  # the directory each command ran in, in the order of calls

    async def __call__(self, *argv: str, stdin: str | None = None, cwd: str | None = None) -> str:
        self.calls.append(argv)
        self.cwds.append(cwd)
        if argv[0] in self.missing:
            raise ToolMissing(argv[0])
        if argv[0] == "node":
            return await REAL_RUN(*argv, stdin=stdin)
        if argv[:3] == ("claude", "agents", "--json"):
            return json.dumps(self.rows)
        if argv[:2] == ("claude", "logs"):
            return self.screen_text
        if argv[:3] == ("git", "remote", "-v"):
            if self.remotes is None:
                raise CommandExited(128)
            return self.remotes
        if argv[:3] == ("gh", "repo", "view"):
            name = self.repo_by_dir[cwd] if cwd in self.repo_by_dir else self.repo
            if name is None:
                raise RuntimeError("gh failed")
            return f"{name}\nhttps://{self.host}/{name}\n"
        if argv[:3] == ("gh", "api", "graphql"):
            full_name = "/".join(arg.partition("=")[2] for arg in argv if arg.startswith(("owner=", "name=")))
            if self.pr is None or full_name in self.failing_repos:
                raise RuntimeError("gh failed")
            return json.dumps(self.pr)
        raise AssertionError(f"unexpected command: {argv[0]}")


def _pr_node(
    number: int,
    author: str,
    title: str | None = None,
    mergeable: str = "MERGEABLE",
    draft: bool = False,
    rollup: str | None = "SUCCESS",
) -> dict:
    return {
        "number": number,
        "title": title or f"zmiana {number}",
        "isDraft": draft,
        "mergeable": mergeable,
        "author": {"login": author},
        "commits": {"nodes": [{"commit": {"statusCheckRollup": {"state": rollup} if rollup else None}}]},
    }


def _gh_answer(viewer: str, open_nodes: list[dict], merged_at: str) -> dict:
    return {
        "data": {
            "viewer": {"login": viewer},
            "repository": {
                "open": {"totalCount": len(open_nodes), "nodes": open_nodes},
                "merged": {"nodes": [{"mergedAt": merged_at}]},
            },
        }
    }


async def _read_sessions(st: State, commands: FakeCommands) -> None:
    with mock.patch.object(state_mod, "_run", commands):
        await st._refresh(st._sessions, partial(state_mod._read_sessions, st._lang))


async def _read_pr(st: State, commands: FakeCommands) -> None:
    # The pull requests come from the repositories of the listed sessions, so the sessions are read first.
    with mock.patch.object(state_mod, "_run", commands):
        await st._refresh(st._sessions, partial(state_mod._read_sessions, st._lang))
        await st._refresh(st._pr, st._fetch_prs)


class SesjeTest(unittest.IsolatedAsyncioTestCase):
    async def test_wszystkie_sesje_z_jednego_polecenia(self):
        # The host lists every session, so there is one command and no per-session read.
        st = State(FakeLang())
        commands = FakeCommands([_row("t1", name="praca"), _row("t2", name="druga")])
        await _read_sessions(st, commands)
        self.assertEqual([s["address"] for s in st._sessions.data], ["t1", "t2"])
        self.assertEqual(commands.calls, [("claude", "agents", "--json")])

    async def test_ksztalt_agents_sessions_albo_lista(self):
        # The three shapes scripts/lib/jev-pool.mjs reads.
        row = _row("t1", name="praca")
        for listing in ([row], {"agents": [row]}, {"sessions": [row]}):
            st = State(FakeLang())
            await _read_sessions(st, FakeCommands(listing))
            self.assertEqual([s["address"] for s in st._sessions.data], ["t1"])

    async def test_nieznany_ksztalt_to_blad_bez_sesji(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands({"other": []}))
        self.assertTrue(st._sessions.failed)
        self.assertIsNone(st._sessions.data)

    async def test_brak_claude_daje_zdanie_z_powodem(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands(missing=("claude",)))
        self.assertIsNone(st._sessions.data)
        self.assertIn("<state_section_nodata section=<state_sessions_section> status=<state_tool_missing tool=claude>>", st.text())

    async def test_state_none_i_name_none_nie_psuja_odczytu(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands([_row("t1", name=None, state=None, since_s=None)]))
        self.assertFalse(st._sessions.failed)
        text = st.text()
        self.assertIn("address=t1", text)
        self.assertIn("directory=inne", text)
        self.assertIn("state=<state_none>", text)

    async def test_brak_komunikatu_nie_wypisuje_pustego_pola(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands([_row("t1", name="praca", message=None)]))
        self.assertNotIn("state_message", st.text())

    async def test_blad_jednego_wiersza_nie_kasuje_reszty(self):
        # A row whose directory is not text cannot be read: it stays listed as unreadable, the other rows stay.
        st = State(FakeLang())
        rows = [_row("t1", name="praca"), _row("t2", name="druga", cwd=123)]
        await _read_sessions(st, FakeCommands(rows))
        self.assertFalse(st._sessions.failed)
        self.assertEqual(st.find_address("praca"), "t1")
        self.assertIn("state=<state_session_read_error>", st.text())

    async def test_wiersz_bez_id_pomijany(self):
        st = State(FakeLang())
        rows = [{"name": "bez adresu"}, _row("t1", name="praca")]
        await _read_sessions(st, FakeCommands(rows))
        self.assertEqual([s["address"] for s in st._sessions.data], ["t1"])

    async def test_adres_po_nazwie_tytule_i_katalogu(self):
        st = State(FakeLang())
        await _read_sessions(
            st,
            FakeCommands(
                [
                    _row("t1", name="praca"),
                    _row("t2", title="GJC: przeglad", cwd="/work/zeta"),
                ]
            ),
        )
        self.assertEqual(st.find_address("praca"), "t1")
        self.assertEqual(st.find_address("t1"), "t1")
        self.assertEqual(st.find_address("GJC: przeglad"), "t2")
        self.assertEqual(st.find_address("zeta"), "t2")
        self.assertIsNone(st.find_address("nie ma takiej"))

    async def test_adres_po_temacie_bez_wielkosci_liter(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands([_row("t14n", topic="OMC", cwd="/work/inne"), _row("t2", name="druga")]))
        self.assertEqual(st.find_address("OMC"), "t14n")
        self.assertEqual(st.find_address("omc"), "t14n")
        self.assertEqual(st.find_address("Omc"), "t14n")

    async def test_adres_niejednoznaczny_daje_none(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands([_row("t1", name="praca"), _row("t2", name="praca")]))
        self.assertIsNone(st.find_address("praca"))
        self.assertEqual(st.speech_names(), ["praca, <state_ordinal_1>", "praca, <state_ordinal_2>"])

    async def test_katalog_wspolny_dla_dwoch_sesji_daje_none(self):
        st = State(FakeLang())
        await _read_sessions(
            st, FakeCommands([_row("t1", name="a", cwd="/work/inne"), _row("t2", name="b", cwd="/work/inne")])
        )
        self.assertIsNone(st.find_address("inne"))

    async def test_pusta_nazwa_nie_pasuje(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands([_row("t1", name="praca")]))
        self.assertIsNone(st.find_address("  "))

    async def test_status_w_minutach_i_stan_slowami(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands([_row("t1", name="praca", state="working", message="testy", since_s=190)]))
        text = st.text()
        self.assertIn("state=<state_with_since minutes=3 state=<state_working>>", text)
        self.assertIn("<state_message message=testy>", text)

    async def test_idle_i_done_maja_wlasne_klucze(self):
        st = State(FakeLang())
        await _read_sessions(
            st,
            FakeCommands(
                [
                    _row("t1", name="cicha", state="idle", since_s=190),
                    _row("t2", name="koniec", state="done", since_s=190),
                ]
            ),
        )
        text = st.text()
        self.assertIn("<state_with_since minutes=3 state=<state_idle>>", text)
        self.assertIn("<state_with_since minutes=3 state=<state_done>>", text)

    async def test_nieznany_stan_pokazany_jak_podany(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands([_row("t1", name="praca", state="waiting-x", since_s=None)]))
        self.assertIn("state=waiting-x", st.text())


class NazwaTest(unittest.IsolatedAsyncioTestCase):
    async def test_temat_ma_pierwszenstwo_przed_name(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands([_row("t1", topic="OMC", name="x")]))
        self.assertEqual(st.speech_name("t1"), "OMC")

    async def test_name_bez_tematu(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands([_row("t1", name="praca")]))
        self.assertEqual(st.speech_name("t1"), "praca")

    async def test_katalog_gdy_brak_tematu_i_name(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands([_row("t1", title="GJC: cos", cwd="/work/inne")]))
        self.assertEqual(st.speech_name("t1"), "inne")

    async def test_katalog_z_koncowym_separatorem(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands([_row("t1", cwd="/work/inne/")]))
        self.assertEqual(st.speech_name("t1"), "inne")

    async def test_kolizja_katalogu_dopisuje_tytul_bez_przedrostka(self):
        st = State(FakeLang())
        await _read_sessions(
            st,
            FakeCommands(
                [
                    _row("t1", title="GJC: Obiektywna ocena rozmowy z Adrianem", cwd="/work/inne"),
                    _row("t2", title="GJC: Zapoznanie się z przekazaniem", cwd="/work/inne"),
                ]
            ),
        )
        self.assertEqual(st.speech_name("t1"), "inne, Obiektywna ocena rozmowy z Adrianem")
        self.assertEqual(st.speech_name("t2"), "inne, Zapoznanie się z przekazaniem")

    async def test_kolizja_nie_dotyczy_sesji_z_tematem(self):
        st = State(FakeLang())
        await _read_sessions(
            st,
            FakeCommands(
                [
                    _row("t1", topic="OMC", cwd="/work/inne"),
                    _row("t2", title="GJC: X", cwd="/work/inne"),
                ]
            ),
        )
        self.assertEqual(st.speech_name("t1"), "OMC")
        self.assertEqual(st.speech_name("t2"), "inne")

    async def test_nazwa_do_czytania_nigdy_nie_jest_adresem(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands([_row("t14n", name=None, title="", cwd="/work/inne")]))
        name = st.speech_name("t14n")
        self.assertNotEqual(name, "t14n")
        self.assertEqual(name, "inne")

    async def test_brak_sesji_nie_ma_nazwy(self):
        self.assertIsNone(State(FakeLang()).speech_name("t1"))

    async def test_adres_po_tytule_bez_przedrostka(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands([_row("t2", title="GJC: Zapoznanie się z przekazaniem", cwd="/work/inne")]))
        self.assertEqual(st.find_address("Zapoznanie się z przekazaniem"), "t2")

    async def test_bez_katalogu_i_nazwy_jest_bez_nazwy(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands([_row("t1", cwd="")]))
        self.assertEqual(st.speech_name("t1"), "<state_no_name>")


class RozroznianieTest(unittest.IsolatedAsyncioTestCase):
    async def test_powtorzona_nazwa_dostaje_tytul(self):
        st = State(FakeLang())
        await _read_sessions(
            st,
            FakeCommands(
                [
                    _row("t1", name="praca", title="GJC: A"),
                    _row("t2", name="praca", title="GJC: B"),
                ]
            ),
        )
        self.assertEqual(st.speech_name("t1"), "praca, A")
        self.assertEqual(st.speech_name("t2"), "praca, B")
        self.assertEqual(st.find_address("praca, B"), "t2")

    async def test_powtorzona_nazwa_bez_tytulu_dostaje_porzadkowy(self):
        st = State(FakeLang())
        await _read_sessions(
            st, FakeCommands([_row("t1", name="praca"), _row("t2", name="praca"), _row("t3", name="praca")])
        )
        self.assertEqual(
            st.speech_names(),
            ["praca, <state_ordinal_1>", "praca, <state_ordinal_2>", "praca, <state_ordinal_3>"],
        )
        self.assertEqual(len(set(st.speech_names())), 3)

    async def test_powtorzony_tytul_idzie_do_porzadkowego(self):
        st = State(FakeLang())
        await _read_sessions(
            st,
            FakeCommands(
                [
                    _row("t1", name="praca", title="GJC: Ten sam"),
                    _row("t2", name="praca", title="GJC: Ten sam"),
                ]
            ),
        )
        self.assertEqual(st.speech_names(), ["praca, <state_ordinal_1>", "praca, <state_ordinal_2>"])

    async def test_siodmy_i_dalej_dostaja_numer(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands([_row(f"t{i}", name="praca") for i in range(1, 8)]))
        self.assertEqual(st.speech_names()[-1], "praca, <state_ordinal_more number=7>")


class MigawkaTest(unittest.IsolatedAsyncioTestCase):
    async def _with_data(self, age_s: float) -> State:
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands([_row("t1", name="praca")]))
        st._sessions.at = time.monotonic() - age_s
        return st

    async def test_migawka_podaje_adres_nazwe_i_tytul(self):
        st = await self._with_data(0)
        text = st.text()
        self.assertIn("address=t1", text)
        self.assertIn("name=praca", text)
        self.assertNotIn("state_session_title", text)
        st._sessions.data[0]["title"] = "GJC: Zapoznanie"
        self.assertIn("<state_session_title title=Zapoznanie>", st.text())

    async def test_migawka_swieza(self):
        text = (await self._with_data(0)).text()
        self.assertIn("<state_read_fresh seconds=0>", text)
        self.assertNotIn("state_read_stale", text)

    async def test_migawka_stara(self):
        text = (await self._with_data(100)).text()
        self.assertIn("<state_read_stale seconds=100>", text)

    async def test_migawka_po_bledzie_bez_danych(self):
        st = State(FakeLang())
        st._sessions.failed = True
        self.assertIn("<state_section_nodata section=<state_sessions_section> status=<state_read_error>>", st.text())

    async def test_migawka_jeszcze_nie_odczytano(self):
        self.assertIn("<state_not_read_yet>", State(FakeLang()).text())

    async def test_blad_zostawia_stare_dane_i_mowi_to_wprost(self):
        st = await self._with_data(10)
        st._sessions.failed = True
        st._sessions.at = time.monotonic() - 10

        async def fetch():
            raise RuntimeError("claude failed")

        await st._refresh(st._sessions, fetch)
        self.assertTrue(st._sessions.failed)
        self.assertEqual(len(st._sessions.data), 1)
        self.assertIn("<state_read_failed seconds=10>", st.text())

    async def test_udany_odczyt_czysci_blad(self):
        st = State(FakeLang())
        st._sessions.failed = True

        async def fetch():
            return []

        await st._refresh(st._sessions, fetch)
        self.assertFalse(st._sessions.failed)
        self.assertEqual(st._sessions.data, [])


@unittest.skipUnless(shutil.which("node"), "the journal is masked by node")
class DziennikTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.plik = os.path.join(os.path.realpath(tmp.name), "dziennik.md")

    def _zapisz(self, tekst: str) -> None:
        with open(self.plik, "w", encoding="utf-8") as f:
            f.write(tekst)

    async def test_sekret_na_kilku_liniach_jest_maskowany_w_calosci(self):
        # The body lines of a key block match no rule alone; the block is masked as one text, so its lines do not leak.
        self._zapisz("-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEF\n-----END PRIVATE KEY-----\nkoniec\n")
        entries = (await state_mod._read_journal_file(self.plik))["entries"]
        self.assertNotIn("MIIEvQIBADANBgkqhkiG9w0BAQEF", "\n".join(entries))
        self.assertEqual(entries[-1], "koniec")

    async def test_krotszy_dziennik_bez_pustych_linii(self):
        # Non-empty entries are l1, l3, ..., l19 (ten of them), well under 40: all are kept.
        self._zapisz("\n".join(f"l{i}" if i % 2 else "" for i in range(1, 21)))
        entries = (await state_mod._read_journal_file(self.plik))["entries"]
        self.assertEqual(entries, [f"l{i}" for i in range(1, 20, 2)])

    async def test_najnowsze_szesc_do_500_znakow_starsze_do_200(self):
        # Words with spaces between them: a run of 40 characters without a space is a token the masking takes out.
        self._zapisz("\n".join(f"- 10:{i:02d} " + "ab " * 250 for i in range(10)))
        entries = (await state_mod._read_journal_file(self.plik))["entries"]
        self.assertEqual([len(e) for e in entries], [200] * 4 + [500] * 6)
        self.assertTrue(entries[0].startswith("- 10:00 "))
        self.assertTrue(entries[-1].startswith("- 10:09 "))

    async def test_40_wpisow_z_dwiema_dlugosciami(self):
        self._zapisz("\n".join(f"- 10:{i:02d} " + "ab " * 250 for i in range(50)))
        entries = (await state_mod._read_journal_file(self.plik))["entries"]
        self.assertEqual(len(entries), 40)
        self.assertEqual([len(e) for e in entries], [200] * 34 + [500] * 6)
        self.assertTrue(entries[0].startswith("- 10:10 "))
        self.assertTrue(entries[-1].startswith("- 10:49 "))

    async def test_kazdy_wpis_ucinany_do_500_znakow(self):
        self._zapisz("ab " * 200 + "\n")
        self.assertEqual(len((await state_mod._read_journal_file(self.plik))["entries"][0]), 500)

    async def test_czyta_ogon_duzego_pliku(self):
        self._zapisz("\n".join(f"linia {i:06d}" for i in range(20000)))
        self.assertGreater(os.path.getsize(self.plik), state_mod.JOURNAL_TAIL_BYTES)
        entries = (await state_mod._read_journal_file(self.plik))["entries"]
        self.assertEqual(entries[-1], "linia 019999")
        self.assertEqual(entries[0], "linia 019960")
        self.assertEqual(len(entries), 40)
        self.assertNotIn("linia 000000", entries)

    async def test_brak_pliku_to_blad_bez_danych(self):
        st = State(FakeLang(), journal=self.plik + ".nie-ma")
        await st._refresh(st._journal_reading, partial(state_mod._read_journal_file, self.plik + ".nie-ma"))
        self.assertTrue(st._journal_reading.failed)
        self.assertIn("<state_journal_nodata status=<state_read_error>>", st.text())

    async def test_migawka_dziennika_naglowek_i_wiek_pliku(self):
        self._zapisz("pierwszy\ndrugi\n")
        czas = time.time() - 120
        os.utime(self.plik, (czas, czas))
        st = State(FakeLang(), journal=self.plik)
        await st._refresh(st._journal_reading, partial(state_mod._read_journal_file, self.plik))
        text = st.text()
        self.assertTrue(text.startswith("<state_journal_head changed=<state_changed_minutes minutes=2>"))
        self.assertIn("<state_journal_entry entry=drugi>", text)

    async def test_bez_ustawienia_dziennika_nie_ma_sekcji(self):
        st = State(FakeLang())
        commands = FakeCommands([])
        with (
            mock.patch.object(state_mod, "_run", commands),
            mock.patch.object(state_mod, "_read_journal", side_effect=AssertionError("journal read")),
        ):
            await st.start()
            await asyncio.sleep(0)
            await st.stop()
        self.assertNotIn("journal", " ".join(argv[0] for argv in commands.calls))
        self.assertNotIn("state_journal", st.text())


class PrTest(unittest.IsolatedAsyncioTestCase):
    async def test_pr_zalogowanego_uzytkownika_i_scalone_od_polnocy(self):
        dzis = datetime.now().astimezone()
        answer = _gh_answer(
            "moj",
            [_pr_node(1, "moj"), _pr_node(2, "inny")],
            dzis.astimezone(timezone.utc).isoformat(),
        )
        st = State(FakeLang())
        await _read_pr(st, FakeCommands(pr=answer))
        self.assertEqual(st._pr.data[0]["open"], 2)
        self.assertEqual(st._pr.data[0]["merged_today"], 1)
        text = st.text()
        self.assertIn("<state_pr_author author=moj count=1>", text)
        self.assertIn("title=zmiana 1", text)
        self.assertNotIn("zmiana 2", text)

    async def test_autor_porownywany_bez_wielkosci_liter(self):
        st = State(FakeLang())
        await _read_pr(st, FakeCommands(pr=_gh_answer("Moj", [_pr_node(1, "moj")], "2000-01-01T00:00:00Z")))
        self.assertIn("<state_pr_author author=Moj count=1>", st.text())

    async def test_pr_zapytanie_bez_powloki_ze_stalymi_argumentami(self):
        commands = FakeCommands(pr=_gh_answer("x", [], "2000-01-01T00:00:00Z"))
        await _read_pr(State(FakeLang()), commands)
        argv = next(call for call in commands.calls if call[:3] == ("gh", "api", "graphql"))
        self.assertIn("owner=Yeachan-Heo", argv)
        self.assertIn("name=oh-my-claudecode", argv)
        self.assertIn("viewer { login }", argv[4][len("query=") :])

    async def test_pr_stan_szkic_konflikt_testy(self):
        answer = _gh_answer(
            "moj",
            [_pr_node(3, "moj", draft=True, mergeable="CONFLICTING", rollup="FAILURE")],
            "2000-01-01T00:00:00Z",
        )
        st = State(FakeLang())
        await _read_pr(st, FakeCommands(pr=answer))
        self.assertIn(
            "<state_pr_summary conflict=<state_pr_conflict> draft=<state_pr_draft> tests=<state_pr_tests_failed>>",
            st.text(),
        )

    async def test_pr_blad_bez_danych(self):
        st = State(FakeLang())
        await _read_pr(st, FakeCommands(pr=None))
        self.assertEqual([d["repo"] for d in st._pr.data], [None])
        self.assertIn(f"<state_pr_unread directory={os.path.basename(PR_DIR)}>", st.text())

    async def test_pr_brak_gh_daje_zdanie_z_powodem(self):
        st = State(FakeLang())
        await _read_pr(st, FakeCommands(missing=("gh",)))
        self.assertIsNone(st._pr.data)
        self.assertIn("<state_section_nodata section=<state_pr_section> status=<state_tool_missing tool=gh>>", st.text())


class UruchomTest(unittest.IsolatedAsyncioTestCase):
    async def test_bez_powloki_i_z_wyjsciem(self):
        proces = mock.MagicMock()
        proces.communicate = mock.AsyncMock(return_value=(b"ok\n", b""))
        proces.returncode = 0
        exec_ = mock.AsyncMock(return_value=proces)
        with (
            mock.patch.object(state_mod.shutil, "which", return_value="/usr/bin/claude"),
            mock.patch.object(asyncio, "create_subprocess_exec", exec_),
        ):
            wynik = await state_mod._run("claude", "agents", "--json")
        self.assertEqual(wynik, "ok\n")
        self.assertEqual(exec_.call_args.args, ("/usr/bin/claude", "agents", "--json"))
        self.assertNotIn("shell", exec_.call_args.kwargs)

    async def test_kod_wyjscia_rzuca_bez_stderr(self):
        proces = mock.MagicMock()
        proces.communicate = mock.AsyncMock(return_value=(b"", b"sekret"))
        proces.returncode = 1
        with (
            mock.patch.object(state_mod.shutil, "which", return_value="/usr/bin/claude"),
            mock.patch.object(asyncio, "create_subprocess_exec", mock.AsyncMock(return_value=proces)),
        ):
            with self.assertRaises(RuntimeError) as cm:
                await state_mod._run("claude", "agents", "--json")
        self.assertNotIn("sekret", str(cm.exception))

    async def test_brak_programu_rzuca_tool_missing_bez_uruchamiania(self):
        exec_ = mock.AsyncMock()
        with (
            mock.patch.object(state_mod.shutil, "which", return_value=None),
            mock.patch.object(asyncio, "create_subprocess_exec", exec_),
        ):
            with self.assertRaises(ToolMissing) as cm:
                await state_mod._run("gh", "api", "graphql")
        self.assertEqual(cm.exception.tool, "gh")
        exec_.assert_not_called()

    async def test_limit_polecenia_10_s(self):
        proces = mock.MagicMock()
        proces.communicate = mock.AsyncMock(return_value=(b"", b""))
        proces.returncode = 0
        limits: list[float] = []

        async def wait_for(awaitable, timeout):
            limits.append(timeout)
            return await awaitable

        with (
            mock.patch.object(state_mod.shutil, "which", return_value="/usr/bin/claude"),
            mock.patch.object(asyncio, "create_subprocess_exec", mock.AsyncMock(return_value=proces)),
            mock.patch.object(asyncio, "wait_for", wait_for),
        ):
            await state_mod._run("claude", "agents", "--json")
        self.assertEqual(limits, [10.0])

    async def test_limit_czasu_zabija_proces(self):
        proces = mock.MagicMock()
        proces.communicate = mock.AsyncMock(side_effect=TimeoutError)
        proces.kill = mock.Mock()
        proces.wait = mock.AsyncMock()
        with (
            mock.patch.object(state_mod.shutil, "which", return_value="/usr/bin/gh"),
            mock.patch.object(asyncio, "create_subprocess_exec", mock.AsyncMock(return_value=proces)),
        ):
            with self.assertRaises(RuntimeError) as cm:
                await state_mod._run("gh", "api", "graphql")
        self.assertEqual(str(cm.exception), "command timed out")
        proces.kill.assert_called_once()


class CyklTest(unittest.IsolatedAsyncioTestCase):
    async def test_start_i_stop_zatrzymuja_petle(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        dziennik = os.path.join(os.path.realpath(tmp.name), "dziennik.md")
        with open(dziennik, "w", encoding="utf-8") as f:
            f.write("wpis z dziennika\n")

        st = State(FakeLang(), journal=dziennik)
        # The session works in PR_DIR, so its repository is asked of gh, and the failure of gh shows in the section.
        commands = FakeCommands([_row("t1", name="praca", cwd=PR_DIR)])

        async def polecenie(*argv: str, **kwargs: object) -> str:
            if argv[0] == "gh":
                raise RuntimeError("gh failed")
            return await commands(*argv, **kwargs)

        with mock.patch.object(state_mod, "_run", side_effect=polecenie):
            await st.start()
            self.assertEqual(len(st._tasks), 3)
            # Each source is read before the snapshot is checked; the journal read runs node, so no fixed time is enough.
            for reading in (st._sessions, st._pr, st._journal_reading):
                await asyncio.wait_for(reading.first_read.wait(), 5)
            await st.stop()
        self.assertEqual(st._tasks, [])
        self.assertEqual(st.find_address("praca"), "t1")
        self.assertEqual([d["repo"] for d in st._pr.data], [None])
        self.assertIn(f"<state_pr_unread directory={os.path.basename(PR_DIR)}>", st.text())
        self.assertIn("<state_journal_entry entry=wpis z dziennika>", st.text())

    async def test_bez_dziennika_dwie_petle(self):
        st = State(FakeLang())
        commands = FakeCommands([_row("t1", name="praca", cwd=PR_DIR)])

        async def polecenie(*argv: str, **kwargs: object) -> str:
            if argv[0] == "gh":
                raise RuntimeError("gh failed")
            return await commands(*argv, **kwargs)

        with mock.patch.object(state_mod, "_run", side_effect=polecenie):
            await st.start()
            self.assertEqual(len(st._tasks), 2)
            await st.stop()

    async def test_pull_requests_wait_for_the_first_session_read(self):
        # The session list is read slowly: the pull requests come after it, never from an empty list.
        commands = FakeCommands(
            [_row("t1", name="praca", cwd=PR_DIR)],
            pr=_gh_answer("moj", [_pr_node(7, "moj")], "2000-01-01T00:00:00Z"),
        )
        order: list[str] = []

        async def polecenie(*argv: str, **kwargs: object) -> str:
            if argv[:3] == ("claude", "agents", "--json"):
                await asyncio.sleep(0.3)
                order.append("sessions")
            elif argv[:3] == ("gh", "api", "graphql"):
                order.append("pull requests")
            return await commands(*argv, **kwargs)

        st = State(FakeLang())
        with mock.patch.object(state_mod, "_run", side_effect=polecenie):
            await st.start()
            await asyncio.sleep(0.6)
            await st.stop()
        self.assertEqual(order, ["sessions", "pull requests"])
        self.assertIn("<state_pr_line number=7 ", st.text())


class EkranTest(unittest.IsolatedAsyncioTestCase):
    async def test_ekran_bez_przelacznika_nie_zwraca_tresci(self):
        commands = FakeCommands(screen_text="\n".join(f"l{i}" for i in range(60)))
        with mock.patch.object(state_mod, "_run", commands):
            with self.assertRaises(ScreenUnmasked):
                await screen("t1")
        self.assertEqual(commands.calls, [])

    @unittest.skipUnless(shutil.which("node"), "node runs redact.cjs")
    async def test_sekret_z_ekranu_nie_wychodzi_z_screen(self):
        text_screen = 'api_token=sekret-0001\n{"Authorization": "Bearer sekret-0002-abcdef"}\nostatnia linia'
        commands = FakeCommands(screen_text=text_screen)
        with mock.patch.object(state_mod, "_run", commands):
            text = await screen("t1", enabled=True)
        self.assertNotIn("sekret-0001", text)
        self.assertNotIn("sekret-0002", text)
        self.assertIn("ostatnia linia", text)
        self.assertEqual([c[:2] for c in commands.calls], [("claude", "logs"), ("node", "-e")])

    @unittest.skipUnless(shutil.which("node"), "node runs redact.cjs")
    async def test_sekret_na_granicy_40_linii_nie_wychodzi_z_screen(self):
        # 41 lines: the first one is cut off. The secret's key is on that line and its value on the first kept line,
        # so only masking the whole text before the cut hides the value.
        lines = ['{"api_key":', ' "sekret-0003"}'] + [f"l{i}" for i in range(2, 41)]
        commands = FakeCommands(screen_text="\n".join(lines))
        with mock.patch.object(state_mod, "_run", commands):
            text = await screen("t1", enabled=True)
        self.assertNotIn("sekret-0003", text)
        self.assertEqual(len(text.splitlines()), state_mod.SCREEN_LINES)

    async def test_brak_node_rzuca_tool_missing_przed_odczytem_ekranu(self):
        commands = FakeCommands(screen_text="api_token=sekret-0004")
        real_which = shutil.which

        def which_without_node(name: str, *args: object, **kwargs: object) -> str | None:
            return None if name == "node" else real_which(name, *args, **kwargs)

        with (
            mock.patch.object(state_mod.shutil, "which", side_effect=which_without_node),
            mock.patch.object(state_mod, "_run", commands),
        ):
            with self.assertRaises(ToolMissing) as cm:
                await screen("t1", enabled=True)
        self.assertEqual(cm.exception.tool, "node")
        self.assertEqual(str(cm.exception), "node is not installed")
        self.assertEqual(commands.calls, [])

    async def test_limit_maskowania_zabija_node_i_nie_zwraca_tresci(self):
        claude = mock.MagicMock()
        claude.communicate = mock.AsyncMock(return_value=(b"api_token=sekret-0005\n", b""))
        claude.returncode = 0
        node = mock.MagicMock()
        node.communicate = mock.AsyncMock(side_effect=TimeoutError)
        node.kill = mock.Mock()
        node.wait = mock.AsyncMock()
        spawn = mock.AsyncMock(side_effect=[claude, node])
        with (
            mock.patch.object(state_mod.shutil, "which", return_value="/usr/bin/x"),
            mock.patch.object(asyncio, "create_subprocess_exec", spawn),
        ):
            with self.assertRaises(RuntimeError) as cm:
                await screen("t1", enabled=True)
        self.assertEqual(str(cm.exception), "command timed out")
        node.kill.assert_called_once()
        self.assertEqual(spawn.await_count, 2)

    async def test_adres_z_myslnikiem_odrzucony_bez_polecenia(self):
        commands = FakeCommands()
        with mock.patch.object(state_mod, "_run", commands):
            with self.assertRaises(ValueError):
                await screen("-x")
        self.assertEqual(commands.calls, [])


class KeysTest(unittest.IsolatedAsyncioTestCase):
    async def test_klucze_sa_w_obu_pakietach(self):
        # Every key the state asks for must exist in both language packs; the sentences are not checked here.
        lang = FakeLang()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        dziennik = os.path.join(os.path.realpath(tmp.name), "dziennik.md")
        with open(dziennik, "w", encoding="utf-8") as f:
            f.write("wpis\n")
        st = State(lang, journal=dziennik)

        rows = [
            _row("t1", name="praca", state="working", message="testy", since_s=190),
            _row("t2", name="praca", state="idle"),
            _row("t3", name="praca", state="done"),
            _row("t4", name="praca", state="blocked"),
            _row("t5", name="praca", state="odd"),
            _row("t6", name="praca", state=None, since_s=None),
            _row("t7", name="praca", cwd=""),
            _row("t8", name="inna", title="GJC: Tytul"),
            _row("t9", name=None, cwd=123),
        ]
        pr = _gh_answer(
            "moj",
            [
                _pr_node(1, "moj", draft=True, mergeable="CONFLICTING", rollup="FAILURE"),
                _pr_node(2, "moj", mergeable="MERGEABLE", rollup="SUCCESS"),
                _pr_node(3, "moj", mergeable="UNKNOWN", rollup="ERROR"),
                _pr_node(4, "moj", rollup=None),
                _pr_node(5, "inny"),
            ],
            datetime.now().astimezone().astimezone(timezone.utc).isoformat(),
        )
        with mock.patch.object(state_mod, "_run", FakeCommands(rows, pr=pr)):
            await st._refresh(st._sessions, partial(state_mod._read_sessions, lang))
            await st._refresh(st._pr, st._fetch_prs)
        await st._refresh(st._journal_reading, partial(state_mod._read_journal_file, dziennik))
        st.text()

        # Stale data, a missing tool, and a failed journal read.
        st._sessions.at = time.monotonic() - 100
        st._journal_reading.data["mtime"] = time.time() - 120
        st.text()
        st._journal_reading.failed = True
        st.text()
        st._sessions.data = None
        st._sessions.missing = "claude"
        st._pr.data = None
        st._pr.failed = True
        st._pr.missing = None
        st._journal_reading.data = None
        st.text()
        st._sessions.missing = None
        st._sessions.failed = True
        st._journal_reading.failed = True
        st.text()
        st._sessions.data = None
        st.text()

        for code in ("pl-PL", "en-US"):
            pack = lang_mod.load(code)
            missing = sorted(lang.used - set(pack.texts))
            self.assertEqual(missing, [], f"keys missing from the {code} pack")


# Every state_* key and the fields its call passes. Both packs must have the key with exactly these placeholders.
STATE_FIELDS = {
    "state_no_name": (),
    "state_ordinal_1": (),
    "state_ordinal_2": (),
    "state_ordinal_3": (),
    "state_ordinal_4": (),
    "state_ordinal_5": (),
    "state_ordinal_more": ("number",),
    "state_read_fresh": ("seconds",),
    "state_read_stale": ("seconds",),
    "state_read_failed": ("seconds",),
    "state_read_error": (),
    "state_not_read_yet": (),
    "state_tool_missing": ("tool",),
    "state_journal_nodata": ("status",),
    "state_changed_seconds": ("seconds",),
    "state_changed_minutes": ("minutes",),
    "state_journal_head": ("changed", "read"),
    "state_journal_entry": ("entry",),
    "state_sessions_section": (),
    "state_pr_section": (),
    "state_section_nodata": ("section", "status"),
    "state_sessions_head": ("count", "read"),
    "state_session_line": ("address", "name", "title", "directory", "state"),
    "state_session_title": ("title",),
    "state_directory_unknown": (),
    "state_session_read_error": (),
    "state_working": (),
    "state_idle": (),
    "state_done": (),
    "state_blocked": (),
    "state_none": (),
    "state_with_since": ("state", "minutes"),
    "state_message": ("message",),
    "state_pr_head": ("repo", "read", "open", "merged"),
    "state_pr_unread": ("directory",),
    "state_sendable": (),
    "state_not_sendable": ("reason",),
    "state_reason_busy": (),
    "state_reason_waiting": (),
    "state_reason_not_background": (),
    "state_reason_background_idle": (),
    "state_reason_unknown": (),
    "state_reason_not_running": (),
    "state_pr_author": ("author", "count"),
    "state_pr_line": ("number", "title", "summary"),
    "state_pr_summary": ("draft", "conflict", "tests"),
    "state_pr_draft": (),
    "state_pr_ready": (),
    "state_pr_mergeable": (),
    "state_pr_conflict": (),
    "state_pr_merge_unknown": (),
    "state_pr_tests_passed": (),
    "state_pr_tests_failed": (),
    "state_pr_tests_pending": (),
}


def _placeholders(template: str) -> set[str]:
    return {name for _, name, _, _ in string.Formatter().parse(template) if name}


class StateTextTest(unittest.TestCase):
    def test_klucze_w_zrodle_sa_w_tabeli(self):
        with open(state_mod.__file__, encoding="utf-8") as f:
            used = set(re.findall(r'"(state_[a-z0-9_]+)"', f.read()))
        self.assertEqual(used, set(STATE_FIELDS))

    def test_kazdy_klucz_ma_dokladnie_swoje_pola_w_obu_pakietach(self):
        for code in ("pl-PL", "en-US"):
            texts = lang_mod.load(code).texts
            for key, fields in STATE_FIELDS.items():
                with self.subTest(code=code, key=key):
                    self.assertIn(key, texts)
                    self.assertEqual(_placeholders(texts[key]), set(fields))

    def test_zdania_bez_skrotow_i_symboli(self):
        for code in ("pl-PL", "en-US"):
            texts = lang_mod.load(code).texts
            for key in STATE_FIELDS:
                plain = re.sub(r"\{\w+(?::\w+)?\}", "", texts[key])
                with self.subTest(code=code, key=key):
                    self.assertFalse(set(plain) & set("#%*/=<>|[]`@&_"))
                    self.assertIsNone(re.search(r"\b(min|sek|godz|np|tzn|itd|itp|sec|hrs|etc)\b", plain))


def _interactive(address: str, status: str, name: str | None = None, waiting: str | None = None) -> dict:
    """A row of an interactive session: the host gives its sessionId and a status, and no id and no state."""
    row = {"sessionId": address, "name": name, "cwd": "/work/inne", "status": status}
    if waiting is not None:
        row["waitingFor"] = waiting
    return row


class RefusalTest(unittest.IsolatedAsyncioTestCase):
    """Only a background session that is done takes a command; every other state gives its reason as a code."""

    async def test_done_background_session_takes_a_command(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands([_row("t1", name="praca", state="done")]))
        self.assertIsNone(st.refusal("t1"))
        self.assertIn("<state_sendable>", st.text())

    async def test_working_and_blocked_give_their_reason(self):
        st = State(FakeLang())
        await _read_sessions(
            st,
            FakeCommands(
                [
                    _row("t1", name="praca", state="working"),
                    _row("t2", name="druga", state="blocked", message="permission prompt"),
                ]
            ),
        )
        self.assertEqual(st.refusal("t1"), "busy")
        self.assertEqual(st.refusal("t2"), "waiting")
        self.assertIn("<state_not_sendable reason=<state_reason_waiting>>", st.text())

    async def test_background_session_in_a_state_that_is_not_running_gives_session_not_running(self):
        st = State(FakeLang())
        await _read_sessions(
            st,
            FakeCommands(
                [
                    _row("t1", name="praca", state="failed"),
                    _row("t2", name="druga", state="stopped"),
                ]
            ),
        )
        self.assertEqual(st.refusal("t1"), "session_not_running")
        self.assertEqual(st.refusal("t2"), "session_not_running")
        self.assertIn("<state_not_sendable reason=<state_reason_not_running>>", st.text())

    async def test_idle_background_session_gives_its_own_reason(self):
        # An idle background session has not finished its turn, so it takes no command yet, and its reason says so.
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands([_row("t1", name="praca", state="idle")]))
        self.assertEqual(st.refusal("t1"), "background_idle")
        self.assertIn("<state_not_sendable reason=<state_reason_background_idle>>", st.text())

    async def test_interactive_session_is_listed_and_cannot_take_a_command(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands([_interactive("ses-1111", "idle", name="terminal")]))
        self.assertEqual(st.refusal("ses-1111"), "not_background")
        self.assertIn("address=ses-1111", st.text())
        self.assertIn("<state_not_sendable reason=<state_reason_not_background>>", st.text())

    async def test_interactive_busy_and_waiting_give_their_reason(self):
        st = State(FakeLang())
        await _read_sessions(
            st,
            FakeCommands(
                [
                    _interactive("ses-2222", "busy", name="a"),
                    _interactive("ses-3333", "waiting", name="b", waiting="permission prompt"),
                ]
            ),
        )
        self.assertEqual(st.refusal("ses-2222"), "busy")
        self.assertEqual(st.refusal("ses-3333"), "waiting")

    async def test_address_is_the_full_session_id_of_the_host_row(self):
        # A row of `claude agents --json` as src/coordinator/__tests__ writes it: the short id is not the address.
        full = "7c5dcf5d-1111-4222-8333-444455556666"
        st = State(FakeLang())
        await _read_sessions(
            st, FakeCommands([{"id": "7c5dcf5d", "sessionId": full, "name": "alpha", "state": "done", "cwd": "/work/inne"}])
        )
        self.assertEqual([s["address"] for s in st._sessions.data], [full])
        self.assertIsNone(st.refusal(full))
        self.assertEqual(st.refusal("7c5dcf5d"), "not_listed")

    async def test_row_without_session_id_is_not_listed(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands([{"id": "7c5dcf5d", "name": "alpha", "state": "done"}]))
        self.assertEqual(st._sessions.data, [])

    async def test_unread_sessions_give_unread(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands(missing=("claude",)))
        self.assertEqual(st.refusal("t1"), "unread")

    async def test_failed_read_keeps_old_data_but_still_refuses(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands([_row("t1", name="praca", state="done")]))
        await _read_sessions(st, FakeCommands({"other": []}))
        self.assertEqual(st.refusal("t1"), "unread")

    async def test_unknown_state_gives_unknown(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands([_row("t1", name="praca", state="running")]))
        self.assertEqual(st.refusal("t1"), "unknown")


class RepoTest(unittest.IsolatedAsyncioTestCase):
    """The repositories are those of the listed sessions' directories, named in the snapshot."""

    def _dirs(self, count: int) -> list[str]:
        dirs = [os.path.realpath(tempfile.mkdtemp()) for _ in range(count)]
        for d in dirs:
            self.addCleanup(shutil.rmtree, d, ignore_errors=True)
        return dirs

    async def test_the_first_three_session_directories_are_asked_for_their_repository(self):
        dirs = self._dirs(4)
        rows = [_row(f"s{i}", name=f"n{i}", cwd=d, state="done") for i, d in enumerate(dirs)]
        commands = FakeCommands(rows, pr=_gh_answer("moj", [], "2000-01-01T00:00:00Z"))
        st = State(FakeLang())
        await _read_pr(st, commands)
        asked = [cwd for argv, cwd in zip(commands.calls, commands.cwds) if argv[:3] == ("gh", "repo", "view")]
        self.assertEqual(asked, dirs[:3])

    async def test_repository_is_named_and_not_the_one_of_omc(self):
        commands = FakeCommands(pr=_gh_answer("moj", [], "2000-01-01T00:00:00Z"), repo="moj/projekt")
        st = State(FakeLang())
        await _read_pr(st, commands)
        text = st.text()
        self.assertIn("repo=moj/projekt", text)
        self.assertNotIn("Yeachan-Heo", text)
        self.assertTrue(any(c[:3] == ("gh", "api", "graphql") for c in commands.calls))

    async def test_no_session_in_a_repository_means_no_section(self):
        commands = FakeCommands(
            [_row("s1", name="n", cwd="/nie/ma/takiego/katalogu", state="done")],
            pr=_gh_answer("moj", [], "2000-01-01T00:00:00Z"),
        )
        st = State(FakeLang())
        await _read_pr(st, commands)
        self.assertEqual(st._pr.data, [])
        self.assertNotIn("state_pr_head", st.text())
        self.assertFalse(any(c[:3] == ("gh", "api", "graphql") for c in commands.calls))

    async def test_directory_that_is_not_a_git_repository_is_skipped_without_asking_gh(self):
        dirs = self._dirs(1)
        commands = FakeCommands(
            [_row("s1", name="n", cwd=dirs[0], state="done")],
            pr=_gh_answer("moj", [], "2000-01-01T00:00:00Z"),
            remotes=None,
        )
        st = State(FakeLang())
        await _read_pr(st, commands)
        self.assertFalse(st._pr.failed)
        self.assertEqual(st._pr.data, [])
        self.assertFalse(any(c[:3] == ("gh", "repo", "view") for c in commands.calls))

    async def test_directory_without_any_remote_is_skipped_without_asking_gh(self):
        dirs = self._dirs(1)
        commands = FakeCommands(
            [_row("s1", name="n", cwd=dirs[0], state="done")],
            pr=_gh_answer("moj", [], "2000-01-01T00:00:00Z"),
            remotes="",
        )
        st = State(FakeLang())
        await _read_pr(st, commands)
        self.assertFalse(st._pr.failed)
        self.assertEqual(st._pr.data, [])
        self.assertFalse(any(c[:3] == ("gh", "repo", "view") for c in commands.calls))

    async def test_directory_that_cannot_be_entered_does_not_stop_the_others(self):
        dirs = self._dirs(2)
        rows = [_row(f"s{i}", name=f"n{i}", cwd=d, state="done") for i, d in enumerate(dirs)]
        commands = FakeCommands(rows, pr=_gh_answer("moj", [], "2000-01-01T00:00:00Z"))
        st = State(FakeLang())

        async def polecenie(*argv: str, **kwargs: object) -> str:
            if kwargs.get("cwd") == dirs[0]:
                raise PermissionError(13, "Permission denied")
            return await commands(*argv, **kwargs)

        with mock.patch.object(state_mod, "_run", side_effect=polecenie):
            await st._refresh(st._sessions, partial(state_mod._read_sessions, st._lang))
            await st._refresh(st._pr, st._fetch_prs)
        self.assertFalse(st._pr.failed)
        self.assertEqual([d["repo"] for d in st._pr.data], [PR_REPO, None])

    async def test_enterprise_remote_is_asked_and_its_repository_is_read(self):
        dirs = self._dirs(1)
        commands = FakeCommands(
            [_row("s1", name="n", cwd=dirs[0], state="done")],
            pr=_gh_answer("moj", [], "2000-01-01T00:00:00Z"),
            repo="moj/projekt",
            host="ghe.firma.pl",
            remotes="origin\thttps://ghe.firma.pl/moj/projekt.git (fetch)\n",
        )
        st = State(FakeLang())
        await _read_pr(st, commands)
        self.assertFalse(st._pr.failed)
        self.assertEqual([d["repo"] for d in st._pr.data], ["moj/projekt"])
        asked = [cwd for argv, cwd in zip(commands.calls, commands.cwds) if argv[:3] == ("gh", "repo", "view")]
        self.assertEqual(asked, [dirs[0]])
        argv = next(call for call in commands.calls if call[:3] == ("gh", "api", "graphql"))
        self.assertEqual(argv[3:5], ("--hostname", "ghe.firma.pl"))

    async def test_gitlab_remote_is_asked_and_its_failure_skips_the_directory(self):
        dirs = self._dirs(1)
        commands = FakeCommands(
            [_row("s1", name="n", cwd=dirs[0], state="done")],
            pr=_gh_answer("moj", [], "2000-01-01T00:00:00Z"),
            repo=None,
            remotes="origin\thttps://gitlab.com/moj/projekt.git (fetch)\n",
        )
        st = State(FakeLang())
        await _read_pr(st, commands)
        self.assertFalse(st._pr.failed)
        self.assertEqual(st._pr.data, [])
        asked = [cwd for argv, cwd in zip(commands.calls, commands.cwds) if argv[:3] == ("gh", "repo", "view")]
        self.assertEqual(asked, [dirs[0]])
        self.assertFalse(any(c[:3] == ("gh", "api", "graphql") for c in commands.calls))

    async def test_host_comes_from_the_remote_address_not_from_its_path(self):
        dirs = self._dirs(1)
        commands = FakeCommands(
            [_row("s1", name="n", cwd=dirs[0], state="done")],
            pr=_gh_answer("moj", [], "2000-01-01T00:00:00Z"),
            repo=None,
            remotes="origin\thttps://example.org/github.com/moj/projekt.git (fetch)\n",
        )
        st = State(FakeLang())
        await _read_pr(st, commands)
        self.assertFalse(st._pr.failed)
        self.assertEqual(st._pr.data, [])

    async def test_ssh_github_remote_is_a_github_repository(self):
        commands = FakeCommands(
            pr=_gh_answer("moj", [], "2000-01-01T00:00:00Z"),
            remotes=f"origin\tgit@github.com:{PR_REPO}.git (fetch)\n",
        )
        st = State(FakeLang())
        await _read_pr(st, commands)
        self.assertEqual([d["repo"] for d in st._pr.data], [PR_REPO])

    async def test_gh_failure_on_a_github_remote_keeps_the_last_data_and_says_so(self):
        st = State(FakeLang())
        await _read_pr(st, FakeCommands(pr=_gh_answer("moj", [], "2000-01-01T00:00:00Z")))
        self.assertEqual([d["failed"] for d in st._pr.data], [False])
        await _read_pr(st, FakeCommands(pr=_gh_answer("moj", [], "2000-01-01T00:00:00Z"), repo=None))
        self.assertEqual([(d["repo"], d["failed"]) for d in st._pr.data], [(PR_REPO, True)])
        self.assertIn("<state_read_failed seconds=", st.text())

    async def test_a_failing_directory_does_not_stop_the_other_repository(self):
        bad, good = self._dirs(2)
        commands = FakeCommands(
            [_row("s1", name="a", cwd=bad, state="done"), _row("s2", name="b", cwd=good, state="done")],
            pr=_gh_answer("moj", [], "2000-01-01T00:00:00Z"),
            repo_by_dir={bad: None, good: "moj/dobry"},
        )
        st = State(FakeLang())
        await _read_pr(st, commands)
        self.assertEqual([d["repo"] for d in st._pr.data if d["repo"]], ["moj/dobry"])
        self.assertEqual([d["directory"] for d in st._pr.data if d["repo"] is None], [os.path.basename(bad)])
        self.assertIn(f"<state_pr_unread directory={os.path.basename(bad)}>", st.text())
        self.assertIn("repo=moj/dobry", st.text())

    async def test_a_failing_repository_does_not_stop_the_other_one(self):
        first, second = self._dirs(2)
        commands = FakeCommands(
            [_row("s1", name="a", cwd=first, state="done"), _row("s2", name="b", cwd=second, state="done")],
            pr=_gh_answer("moj", [], "2000-01-01T00:00:00Z"),
            repo_by_dir={first: "moj/zly", second: "moj/dobry"},
            failing_repos=("moj/zly",),
        )
        st = State(FakeLang())
        await _read_pr(st, commands)
        self.assertEqual([d["repo"] for d in st._pr.data if d["repo"]], ["moj/dobry"])
        self.assertEqual([d["directory"] for d in st._pr.data if d["repo"] is None], [os.path.basename(first)])

    async def test_transient_enterprise_error_keeps_the_last_data_of_the_repository(self):
        dirs = self._dirs(1)
        rows = [_row("s1", name="n", cwd=dirs[0], state="done")]
        remotes = "origin\thttps://ghe.firma.pl/moj/projekt.git (fetch)\n"
        pr = _gh_answer("moj", [_pr_node(1, "moj")], "2000-01-01T00:00:00Z")
        st = State(FakeLang())
        await _read_pr(st, FakeCommands(rows, pr=pr, repo="moj/projekt", host="ghe.firma.pl", remotes=remotes))
        self.assertEqual([(d["repo"], d["failed"]) for d in st._pr.data], [("moj/projekt", False)])
        second = FakeCommands(rows, pr=pr, repo=None, host="ghe.firma.pl", remotes=remotes)
        await _read_pr(st, second)
        self.assertEqual([(d["repo"], d["failed"], d["open"]) for d in st._pr.data], [("moj/projekt", True, 1)])
        self.assertFalse(any(c[:3] == ("gh", "api", "graphql") for c in second.calls))
        self.assertIn("<state_read_failed seconds=", st.text())

    async def test_ssh_alias_of_a_github_repository_is_read_from_github(self):
        commands = FakeCommands(
            pr=_gh_answer("moj", [], "2000-01-01T00:00:00Z"),
            remotes=f"origin\tgithub-praca:{PR_REPO}.git (fetch)\n",
        )
        st = State(FakeLang())
        await _read_pr(st, commands)
        self.assertEqual([d["repo"] for d in st._pr.data], [PR_REPO])
        argv = next(call for call in commands.calls if call[:3] == ("gh", "api", "graphql"))
        self.assertNotIn("--hostname", argv)

    async def test_pull_requests_say_so_when_the_sessions_were_not_read(self):
        st = State(FakeLang())
        await _read_pr(st, FakeCommands(missing=("claude",)))
        self.assertIn("<state_section_nodata section=<state_pr_section> status=<state_read_error>>", st.text())


class SentenceSpacingTest(unittest.IsolatedAsyncioTestCase):
    """The sentence on whether a command can be sent follows the state word after a full stop and one space, in both packs."""

    async def test_sentence_about_the_state_follows_it_after_a_full_stop(self):
        cases = (
            ("pl-PL", "done", "pracować. Polecenie można wysłać."),
            ("en-US", "done", "may be working. A command can be sent."),
            ("pl-PL", "blocked", "zablokowana. Polecenia nie można wysłać: sesja czeka na odpowiedź przy komputerze."),
            ("en-US", "blocked", "blocked. A command cannot be sent: the session waits for an answer at the computer."),
            ("pl-PL", "stopped", "stopped. Polecenia nie można wysłać: sesja nie działa, więc nie przyjmuje poleceń."),
            ("en-US", "stopped", "stopped. A command cannot be sent: the session is not running, so it takes no commands."),
        )
        for code, state, expected in cases:
            with self.subTest(language=code, state=state):
                st = State(lang_mod.load(code))
                await _read_sessions(st, FakeCommands([_row("t1", name="praca", state=state, since_s=None)]))
                text = st.text()
                self.assertIn(expected, text)
                self.assertNotIn("..", text)


@unittest.skipUnless(shutil.which("node"), "node runs redact.cjs")
class WaitingAndJournalMaskTest(unittest.IsolatedAsyncioTestCase):
    """The waiting text of a session and the journal go to the model, so they are masked before they are kept."""

    async def test_waiting_text_is_masked(self):
        st = State(FakeLang())
        await _read_sessions(st, FakeCommands([_row("t1", name="praca", state="blocked", message="api_key=sekret-0007")]))
        self.assertNotIn("sekret-0007", st.text())

    async def test_journal_entry_is_masked(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        path = os.path.join(os.path.realpath(tmp.name), "dziennik.md")
        with open(path, "w", encoding="utf-8") as f:
            f.write("zwykla linia\napi_key=sekret-0008 w dzienniku\n")
        st = State(FakeLang(), journal=path)
        await st._refresh(st._journal_reading, partial(state_mod._read_journal_file, path))
        text = st.text()
        self.assertNotIn("sekret-0008", text)
        self.assertIn("w dzienniku", text)

    async def test_without_node_the_waiting_text_is_left_out_and_the_sessions_stay(self):
        real_which = shutil.which

        def which_without_node(name: str, *args: object, **kwargs: object) -> str | None:
            return None if name == "node" else real_which(name, *args, **kwargs)

        st = State(FakeLang())
        with mock.patch.object(state_mod.shutil, "which", side_effect=which_without_node):
            await _read_sessions(st, FakeCommands([_row("t1", name="praca", state="blocked", message="api_key=sekret-0009")]))
        self.assertFalse(st._sessions.failed)
        self.assertIn("address=t1", st.text())
        self.assertNotIn("sekret-0009", st.text())
        self.assertNotIn("state_message", st.text())


if __name__ == "__main__":
    unittest.main()
