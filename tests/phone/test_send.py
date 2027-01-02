"""Tests for send.py. Run from the repository root: python3 -m unittest discover tests/phone"""

from __future__ import annotations

import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "scripts", "phone"))

import commands  # noqa: E402
import send  # noqa: E402
from send import WAIT_MS, Reply, follow  # noqa: E402

SESSION = "session-one"
NAME = "Porządki"
TEXT = "Uruchom testy modułu i napisz wynik."
ON_WINDOWS = sys.platform == "win32"
REPO = Path(__file__).resolve().parents[2]
PHONE_TS = REPO / "src" / "cli" / "commands" / "phone.ts"
SESSIONS_TS = REPO / "src" / "phone" / "sessions.ts"


class FollowTest(unittest.TestCase):
    def setUp(self) -> None:
        self.root = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
        self.folder = Path(self.root) / "command-one"
        self.folder.mkdir(mode=0o700)
        send.write_private(self.folder / send.BODY_FILE, TEXT)
        send.write_private(self.folder / send.META_FILE, json.dumps({"session": SESSION, "name": NAME}))
        self.calls: list[list[str]] = []

    def run_with(self, *replies: Reply, on_call=None) -> None:
        queue = list(replies)

        def call(args: list[str]) -> Reply:
            self.calls.append(args)
            if on_call is not None:
                on_call(len(self.calls))
            return queue.pop(0)

        follow(self.folder, call=call)

    def status(self) -> dict:
        return json.loads((self.folder / send.STATUS_FILE).read_text(encoding="utf-8"))

    def write_result(self, text: str) -> None:
        send.write_private(self.folder / send.RESULT_FILE, json.dumps({"result": text}))

    def test_waits_again_until_the_turn_ends_or_a_result_comes(self):
        def write_on_third(n: int) -> None:
            if n == 3:
                self.write_result("Done.")

        self.run_with(
            Reply("working", "t-1"),
            Reply("working", "t-1"),
            Reply("done", "t-1"),
            on_call=write_on_third,
        )
        prompt = str(self.folder / send.PROMPT_FILE)
        self.assertEqual(
            self.calls,
            [
                ["--session", SESSION, "--body-file", prompt],
                ["--session", SESSION, "--turn", "t-1"],
                ["--session", SESSION, "--turn", "t-1"],
            ],
        )
        self.assertEqual(send.read_result(self.folder / send.RESULT_FILE), "Done.")
        self.assertEqual(self.status()["state"], "wyslane")

    def test_result_already_written_stops_the_waiting(self):
        def write_first(n: int) -> None:
            self.write_result("Done.")

        self.run_with(Reply("working", "t-1"), on_call=write_first)
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.status()["state"], "wyslane")

    def test_state_done_without_result_is_bez_wyniku(self):
        self.run_with(Reply("done", "t-1"))
        self.assertEqual(self.status(), {"state": "bez_wyniku"})
        self.assertEqual(len(self.calls), 1)

    def test_state_done_with_result_keeps_the_result(self):
        self.write_result("Done.")
        self.run_with(Reply("done", "t-1"))
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.status()["state"], "wyslane")
        self.assertEqual(send.read_result(self.folder / send.RESULT_FILE), "Done.")

    def test_state_blocked_is_blokada_and_stops_waiting(self):
        self.run_with(Reply("blocked", "t-1"))
        self.assertEqual(self.status(), {"state": "blokada"})
        self.assertEqual(len(self.calls), 1)

    def test_state_lost_is_utracono_and_stops_waiting(self):
        self.run_with(Reply("lost", "t-1"))
        self.assertEqual(self.status(), {"state": "utracono"})
        self.assertEqual(len(self.calls), 1)

    def test_lost_while_waiting_is_utracono(self):
        self.run_with(Reply("working", "t-1"), Reply("lost", "t-1"))
        self.assertEqual(self.status(), {"state": "utracono"})
        self.assertEqual(len(self.calls), 2)

    def test_state_working_is_waited_for_again_until_done(self):
        self.run_with(Reply("working", "t-1"), Reply("working", "t-1"), Reply("done", "t-1"))
        self.assertEqual(len(self.calls), 3)
        self.assertEqual(self.status(), {"state": "bez_wyniku"})

    def test_error_while_waiting_is_no_result(self):
        self.run_with(Reply("working", "t-1"), Reply("error", None))
        self.assertEqual(self.status(), {"state": "bez_wyniku"})
        self.assertEqual(len(self.calls), 2)

    def test_state_failed_without_turn_is_nie_wyslano(self):
        self.run_with(Reply("failed", None))
        self.assertEqual(self.status(), {"state": "nie_wyslano"})
        self.assertEqual(len(self.calls), 1)

    def test_pid_is_written_before_omc_is_called(self):
        seen: list[dict] = []

        def look(n: int) -> None:
            seen.append(self.status())

        self.run_with(Reply("done", "t-1"), on_call=look)
        self.assertEqual(seen[0], {"state": "wyslane", "pid": os.getpid()})

    def test_missing_metadata_is_not_sent_without_calling_omc(self):
        (self.folder / send.META_FILE).unlink()
        follow(self.folder, call=lambda args: self.fail("omc must not be called"))
        self.assertEqual(self.status(), {"state": "nie_wyslano"})

    def test_command_text_is_not_in_arguments_or_prompt(self):
        self.run_with(Reply("done", "t-1"))
        prompt = (self.folder / send.PROMPT_FILE).read_text(encoding="utf-8")
        self.assertNotIn(TEXT, prompt)
        self.assertIn(str(self.folder / send.BODY_FILE), prompt)
        self.assertIn(str(self.folder / send.RESULT_FILE), prompt)
        self.assertFalse(any(TEXT in arg for args in self.calls for arg in args))

    @unittest.skipIf(ON_WINDOWS, "POSIX file modes")
    def test_body_and_prompt_files_are_0600(self):
        self.run_with(Reply("done", "t-1"))
        for name in (send.BODY_FILE, send.PROMPT_FILE):
            self.assertEqual(stat.S_IMODE(os.stat(self.folder / name).st_mode), 0o600)

    def test_partial_result_file_is_not_a_result(self):
        (self.folder / send.RESULT_FILE).write_text('{"result": "cze', encoding="utf-8")
        self.assertIsNone(send.read_result(self.folder / send.RESULT_FILE))

    def test_blank_result_is_not_a_result(self):
        (self.folder / send.RESULT_FILE).write_text(json.dumps({"result": "  "}), encoding="utf-8")
        self.assertIsNone(send.read_result(self.folder / send.RESULT_FILE))

    def test_result_is_stripped(self):
        (self.folder / send.RESULT_FILE).write_text(json.dumps({"result": " Gotowe. \n"}), encoding="utf-8")
        self.assertEqual(send.read_result(self.folder / send.RESULT_FILE), "Gotowe.")


class OmcCallTest(unittest.TestCase):
    def test_omc_call_waits_900_seconds_with_the_turn(self):
        completed = subprocess.CompletedProcess(
            args=[], returncode=0, stdout=b'{"state":"working","turn":"t-1"}\n'
        )
        with (
            mock.patch.object(send.shutil, "which", return_value="/usr/bin/omc"),
            mock.patch.object(send.subprocess, "run", return_value=completed) as run,
        ):
            reply = send._omc_prompt(["--session", SESSION, "--turn", "t-1"])
        self.assertEqual(reply, Reply("working", "t-1"))
        self.assertEqual(
            run.call_args.args[0],
            ["/usr/bin/omc", "phone", "prompt", "--session", SESSION, "--turn", "t-1", "--wait-ms", str(WAIT_MS)],
        )
        self.assertEqual(WAIT_MS, 900_000)

    def test_omc_without_a_program_is_an_error(self):
        with mock.patch.object(send.shutil, "which", return_value=None):
            self.assertEqual(send._omc_prompt([]), Reply("error", None))

    def test_bad_answers_are_errors(self):
        cases = [
            (1, b'{"state":"done","turn":"t-1"}\n'),  # exit code 1 is a failure even with JSON
            (3, b'{"state":"working","turn":"t-1"}\n'),  # exit code 3 is a refusal even with JSON
            (0, b"not json\n"),
            (0, b'{"state":"ended","turn":"t-1"}\n'),  # an old name, not a state of omc
            (0, b"[]\n"),
        ]
        for code, output in cases:
            with self.subTest(code=code, output=output):
                completed = subprocess.CompletedProcess(args=[], returncode=code, stdout=output)
                with (
                    mock.patch.object(send.shutil, "which", return_value="/usr/bin/omc"),
                    mock.patch.object(send.subprocess, "run", return_value=completed),
                ):
                    self.assertEqual(send._omc_prompt([]), Reply("error", None))

    def test_each_state_of_omc_is_read(self):
        cases = [
            (b'{"state":"done","turn":"t-1","text":"Gotowe."}\n', Reply("done", "t-1")),
            (b'{"state":"working","turn":"t-1","text":""}\n', Reply("working", "t-1")),
            (b'{"state":"blocked","turn":"t-1","text":""}\n', Reply("blocked", "t-1")),
            (b'{"state":"lost","turn":"t-1","text":""}\n', Reply("lost", "t-1")),
            (b'{"state":"failed","turn":null,"text":""}\n', Reply("failed", None)),
        ]
        for output, expected in cases:
            with self.subTest(output=output):
                completed = subprocess.CompletedProcess(args=[], returncode=0, stdout=output)
                with (
                    mock.patch.object(send.shutil, "which", return_value="/usr/bin/omc"),
                    mock.patch.object(send.subprocess, "run", return_value=completed),
                ):
                    self.assertEqual(send._omc_prompt([]), expected)


class StartTest(unittest.TestCase):
    def test_start_passes_the_folder_and_never_the_text(self):
        folder = Path("/tmp/command-one")
        with mock.patch.object(send.subprocess, "Popen") as popen:
            send.start(folder)
        argv = popen.call_args.args[0]
        self.assertEqual(argv[-2:], ["--dir", str(folder)])
        self.assertNotIn(TEXT, " ".join(argv))

    def test_start_on_posix_uses_a_new_session(self):
        with mock.patch.object(send.sys, "platform", "linux"), mock.patch.object(send.subprocess, "Popen") as popen:
            send.start(Path("/tmp/command-one"))
        self.assertTrue(popen.call_args.kwargs["start_new_session"])
        self.assertNotIn("creationflags", popen.call_args.kwargs)

    def test_start_on_windows_uses_a_process_group_without_console(self):
        with (
            mock.patch.object(send.sys, "platform", "win32"),
            mock.patch.object(send.subprocess, "CREATE_NEW_PROCESS_GROUP", 0x200, create=True),
            mock.patch.object(send.subprocess, "DETACHED_PROCESS", 0x8, create=True),
            mock.patch.object(send.subprocess, "Popen") as popen,
        ):
            send.start(Path("/tmp/command-one"))
        self.assertEqual(popen.call_args.kwargs["creationflags"], 0x200 | 0x8)
        self.assertNotIn("start_new_session", popen.call_args.kwargs)


def _ts_number(source: str, name: str) -> int:
    match = re.search(rf"\b{name} = ([0-9][0-9_]*);", source)
    if match is None:
        raise AssertionError(f"{name} is not declared with a number in the TypeScript source")
    return int(match.group(1).replace("_", ""))


def _ts_prompt_options(source: str) -> set[str]:
    start = source.index(".command('prompt')")
    end = source.index(".command('try')", start)
    return set(re.findall(r"\.option\(\s*'(--[a-z-]+)[ ']", source[start:end]))


def _ts_prompt_states(source: str) -> set[str]:
    match = re.search(r"export type PromptState = ([^;]+);", source)
    if match is None:
        raise AssertionError("PromptState is not declared as a union in the TypeScript source")
    return set(re.findall(r"'([a-z]+)'", match.group(1)))


DONE = b'{"state":"done","turn":"3","text":""}\n'
WORKING = b'{"state":"working","turn":"3","text":""}\n'
BLOCKED = b'{"state":"blocked","turn":"3","text":""}\n'
LOST = b'{"state":"lost","turn":"3","text":""}\n'
FAILED = b'{"state":"failed","turn":null,"text":""}\n'


class OmcContractTest(unittest.TestCase):
    """send.py follows `omc phone prompt`, which is defined in src/. These tests read the TypeScript and compare it with send.py."""

    def setUp(self) -> None:
        self.root = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
        self.phone_ts = PHONE_TS.read_text(encoding="utf-8")
        self.sessions_ts = SESSIONS_TS.read_text(encoding="utf-8")

    def new_folder(self, name: str) -> Path:
        folder = Path(self.root) / name
        folder.mkdir(mode=0o700)
        send.write_private(folder / send.BODY_FILE, TEXT)
        send.write_private(folder / send.META_FILE, json.dumps({"session": SESSION, "name": NAME}))
        return folder

    def run_omc(self, folder: Path, *answers: tuple[int, bytes]) -> list[list[str]]:
        """Follows the command in folder with omc replaced at the process boundary. Each call gets the next answer."""
        queue = list(answers)
        argvs: list[list[str]] = []

        def run(argv, **options):
            argvs.append(argv)
            code, output = queue.pop(0)
            return subprocess.CompletedProcess(args=argv, returncode=code, stdout=output)

        with (
            mock.patch.object(send.shutil, "which", return_value="/usr/bin/omc"),
            mock.patch.object(send.subprocess, "run", side_effect=run),
        ):
            follow(folder, call=send._omc_prompt)
        return argvs

    def status(self, folder: Path) -> str:
        return json.loads((folder / send.STATUS_FILE).read_text(encoding="utf-8"))["state"]

    def test_flags_are_options_of_omc_phone_prompt(self):
        folder = self.new_folder("command-flags")
        argvs = self.run_omc(folder, (0, WORKING), (0, DONE))
        used = {arg for argv in argvs for arg in argv[3:] if arg.startswith("--")}
        self.assertLessEqual({"--session", "--body-file", "--turn", "--wait-ms"}, used)
        self.assertLessEqual(used, _ts_prompt_options(self.phone_ts))

    def test_states_are_the_states_of_omc_phone_prompt(self):
        self.assertEqual(set(send.STATES), _ts_prompt_states(self.sessions_ts))

    def test_wait_is_the_longest_wait_sessions_ts_allows(self):
        folder = self.new_folder("command-wait")
        argvs = self.run_omc(folder, (0, DONE))
        wait = int(argvs[0][argvs[0].index("--wait-ms") + 1])
        self.assertEqual(wait, WAIT_MS)
        self.assertEqual(wait, _ts_number(self.sessions_ts, "PROMPT_MAX_WAIT_MS"))

    def test_exit_codes_of_refusal_and_failure_are_the_ones_phone_ts_exits_with(self):
        self.assertIn("switched(() => promptCommand(flags), EXIT_REFUSED)", self.phone_ts)
        codes = {_ts_number(self.phone_ts, "EXIT_OTHER"), _ts_number(self.phone_ts, "EXIT_REFUSED")}
        self.assertEqual(codes, {1, 3})

    def test_refused_or_failed_first_call_is_not_sent(self):
        for code in (1, 3):
            with self.subTest(code=code):
                folder = self.new_folder(f"command-exit-{code}")
                argvs = self.run_omc(folder, (code, b""))
                self.assertEqual(len(argvs), 1)
                self.assertEqual(self.status(folder), "nie_wyslano")

    def test_refused_call_while_waiting_is_bez_wyniku_because_the_command_went_out(self):
        folder = self.new_folder("command-refused-wait")
        argvs = self.run_omc(folder, (0, WORKING), (3, b""))
        self.assertEqual(len(argvs), 2)
        self.assertEqual(self.status(folder), "bez_wyniku")

    def test_each_state_has_a_status_that_commands_understands(self):
        scenarios = [
            ("done", [(0, DONE)], "bez_wyniku"),
            ("working then done", [(0, WORKING), (0, DONE)], "bez_wyniku"),
            ("blocked", [(0, BLOCKED)], "blokada"),
            ("lost", [(0, LOST)], "utracono"),
            ("working then lost", [(0, WORKING), (0, LOST)], "utracono"),
            ("failed", [(0, FAILED)], "nie_wyslano"),
            ("exit 1", [(1, b"")], "nie_wyslano"),
            ("exit 3", [(3, b"")], "nie_wyslano"),
        ]
        for name, answers, expected in scenarios:
            with self.subTest(name):
                folder = self.new_folder(f"command-{name.replace(' ', '-')}")
                self.run_omc(folder, *answers)
                state = self.status(folder)
                self.assertEqual(state, expected)
                self.assertIn(state, commands._STATE_KEYS)


class CheckTest(unittest.TestCase):
    """send.check runs `omc phone check` before the owner is asked for consent; its answer is a refusal code or None."""

    SESSION = "7c5dcf5d-1111-4222-8333-444455556666"

    def _check(self, *, code: int = 0, output: bytes = b'{"ok": true, "code": null}\n', omc: str | None = "/usr/bin/omc"):
        completed = subprocess.CompletedProcess(args=[], returncode=code, stdout=output)
        with (
            mock.patch.object(send.shutil, "which", return_value=omc),
            mock.patch.object(send.subprocess, "run", return_value=completed) as run,
        ):
            reply = send.check(self.SESSION)
        return reply, run

    def test_the_check_is_omc_phone_check_with_the_full_id_and_sends_nothing(self):
        reply, run = self._check()
        self.assertIsNone(reply)
        self.assertEqual(run.call_args.args[0], ["/usr/bin/omc", "phone", "check", "--session", self.SESSION])

    def test_each_refusal_code_of_the_coordinator_is_passed_on(self):
        codes = (
            "hooks_not_enabled",
            "root_not_allowed",
            "session_not_found",
            "session_not_background",
            "session_busy",
            "waiting_for_input",
            "session_not_running",
            "session_id_invalid",
            "host_read_failed",
        )
        for code in codes:
            with self.subTest(code=code):
                reply, _ = self._check(output=json.dumps({"ok": False, "code": code}).encode() + b"\n")
                self.assertEqual(reply, code)

    def test_no_usable_answer_is_check_failed(self):
        cases = [
            (1, b"", "exit 1"),
            (3, b'{"ok": false, "code": "hooks_not_enabled"}\n', "phone off, exit 3"),
            (0, b"not json\n", "not json"),
            (0, b'{"ok": "yes"}\n', "ok is not a bool"),
            (0, b'{"ok": false}\n', "refusal without a code"),
            (0, b'{"ok": false, "code": ""}\n', "empty code"),
        ]
        for code, output, why in cases:
            with self.subTest(why=why):
                reply, _ = self._check(code=code, output=output)
                self.assertEqual(reply, send.CHECK_FAILED)

    def test_without_omc_or_a_bad_address_nothing_runs(self):
        reply, _ = self._check(omc=None)
        self.assertEqual(reply, send.CHECK_FAILED)
        with mock.patch.object(send.subprocess, "run") as run:
            self.assertEqual(send.check("-x"), send.CHECK_FAILED)
        run.assert_not_called()

    def test_a_timed_out_check_is_check_failed(self):
        with (
            mock.patch.object(send.shutil, "which", return_value="/usr/bin/omc"),
            mock.patch.object(send.subprocess, "run", side_effect=subprocess.TimeoutExpired("omc", 120)),
        ):
            self.assertEqual(send.check(self.SESSION), send.CHECK_FAILED)


if __name__ == "__main__":
    unittest.main()
