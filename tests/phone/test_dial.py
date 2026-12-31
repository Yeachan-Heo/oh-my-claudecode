"""Tests for dial.py. Run from the repository root: python3 -m unittest discover tests/phone"""

from __future__ import annotations

import contextlib
import io
import json
import os
import sys
import unittest
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "scripts", "phone"))

import dial  # noqa: E402

OWNER = "+48500100200"
REAL_LIVEKIT_API = dial._livekit_api


class FakeLiveKit:
    """In-memory rooms for dial.call(). An agent joins the room it is dispatched to when agent_joins."""

    def __init__(self) -> None:
        self.rooms: dict[str, list[str]] = {}  # room name -> participant identities
        self.agent_joins = True
        self.dispatches: list[SimpleNamespace] = []
        self.deleted: list[str] = []
        self.room = SimpleNamespace(
            list_rooms=self.list_rooms,
            list_participants=self.list_participants,
            create_room=self.create_room,
            delete_room=self.delete_room,
        )
        self.agent_dispatch = SimpleNamespace(create_dispatch=self.create_dispatch)

    async def list_rooms(self, request) -> SimpleNamespace:
        return SimpleNamespace(rooms=[SimpleNamespace(name=name) for name in self.rooms])

    async def list_participants(self, request) -> SimpleNamespace:
        people = self.rooms.get(request.room, [])
        return SimpleNamespace(participants=[SimpleNamespace(identity=p) for p in people])

    async def create_room(self, request) -> None:
        self.rooms[request.name] = []

    async def delete_room(self, request) -> None:
        self.rooms.pop(request.room)
        self.deleted.append(request.room)

    async def create_dispatch(self, request) -> None:
        self.dispatches.append(request)
        if self.agent_joins:
            self.rooms[request.room].append("agent-AJ_1")


def fake_livekit_api(lk: FakeLiveKit) -> SimpleNamespace:
    class FakeClient:
        async def __aenter__(self) -> FakeLiveKit:
            return lk

        async def __aexit__(self, *exc) -> None:
            return None

    def request(**kwargs) -> SimpleNamespace:
        return SimpleNamespace(**kwargs)

    return SimpleNamespace(
        LiveKitAPI=FakeClient,
        ListRoomsRequest=request,
        ListParticipantsRequest=request,
        CreateRoomRequest=request,
        CreateAgentDispatchRequest=request,
        DeleteRoomRequest=request,
    )


class CallTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.lk = FakeLiveKit()
        patches = (
            mock.patch.object(dial, "_livekit_api", return_value=fake_livekit_api(self.lk)),
            mock.patch.object(dial, "AGENT_WAIT_S", 0.05),
            mock.patch.object(dial, "POLL_INTERVAL_S", 0.01),
        )
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

    async def test_creates_one_room_and_one_dispatch(self):
        name = await dial.call()

        self.assertRegex(name, r"^omc-phone-[0-9a-f]{12}$")
        self.assertEqual(len(self.lk.dispatches), 1)
        dispatch = self.lk.dispatches[0]
        self.assertEqual(dispatch.agent_name, "omc-phone")
        self.assertEqual(dispatch.room, name)
        self.assertEqual(json.loads(dispatch.metadata), {"call": True})
        self.assertEqual(self.lk.deleted, [])

    async def test_refuses_while_a_phone_room_has_a_participant(self):
        self.lk.rooms["omc-phone-old"] = ["owner"]

        with self.assertRaises(dial.DialError):
            await dial.call()

        self.assertEqual(self.lk.dispatches, [])
        self.assertEqual(list(self.lk.rooms), ["omc-phone-old"])

    async def test_ignores_other_rooms_and_an_empty_phone_room(self):
        self.lk.rooms.update(
            {"other-room": ["someone"], "omc-wlasciciel": ["someone"], "omc-phone-empty": []}
        )

        name = await dial.call()

        self.assertEqual(len(self.lk.dispatches), 1)
        self.assertEqual(self.lk.deleted, [])
        self.assertIn(name, self.lk.rooms)

    async def test_agent_that_does_not_join_gets_its_room_deleted(self):
        self.lk.agent_joins = False

        with self.assertRaises(dial.DialError) as cm:
            await dial.call()

        self.assertEqual(self.lk.deleted, [self.lk.dispatches[0].room])
        self.assertIn("did not join", str(cm.exception))

    async def test_notice_goes_into_metadata_and_no_number_anywhere(self):
        await dial.call(notice="limit")

        dispatch = self.lk.dispatches[0]
        self.assertEqual(json.loads(dispatch.metadata), {"call": True, "notice": "limit"})
        self.assertNotIn(OWNER, dispatch.metadata)
        self.assertNotIn(OWNER, dispatch.room)

    async def test_missing_livekit_is_a_dial_error(self):
        with mock.patch.object(dial, "_livekit_api", REAL_LIVEKIT_API):
            with mock.patch.dict(sys.modules, {"livekit": None}):
                with self.assertRaises(dial.DialError):
                    await dial.call()


class MainTest(unittest.TestCase):
    def test_prints_room_name_and_exits_zero(self):
        fake = mock.AsyncMock(return_value="omc-phone-000000000000")
        out = io.StringIO()
        with mock.patch.object(dial, "call", fake), contextlib.redirect_stdout(out):
            code = dial.main(["--notice", "limit"])

        self.assertEqual(code, 0)
        self.assertEqual(out.getvalue(), "omc-phone-000000000000\n")
        fake.assert_awaited_once_with("limit")

    def test_failure_prints_message_to_stderr_and_exits_one(self):
        fake = mock.AsyncMock(side_effect=dial.DialError("Another phone call is already running."))
        err = io.StringIO()
        with mock.patch.object(dial, "call", fake), contextlib.redirect_stderr(err):
            code = dial.main([])

        self.assertEqual(code, 1)
        self.assertEqual(err.getvalue(), "Another phone call is already running.\n")


if __name__ == "__main__":
    unittest.main()
