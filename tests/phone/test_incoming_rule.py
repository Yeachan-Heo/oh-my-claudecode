"""Tests for incoming_rule.py. Run from the repository root: python3 -m unittest discover tests/phone"""

from __future__ import annotations

import os
import re
import sys
import unittest
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "scripts", "phone"))

import dial  # noqa: E402
import incoming_rule  # noqa: E402
from phone_numbers import variants  # noqa: E402

OWNER = "+48500100200"
STRANGER = "+48600300400"
FOREIGN_NUMBER = "+48700500600"
CONFIG = SimpleNamespace(livekit_url="wss://livekit.test.example", livekit_api_key="test-key", livekit_api_secret="test-secret")
TS_LIVEKIT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "src", "phone", "livekit.ts")


def record(**fields) -> SimpleNamespace:
    return SimpleNamespace(**fields)


class FakeLiveKit:
    """Inbound trunks and dispatch rules in memory. Each change is logged, and fail_on names a call that raises first."""

    def __init__(self) -> None:
        self.trunks: list[SimpleNamespace] = []
        self.rules: list[SimpleNamespace] = []
        self.mutations: list[str] = []
        self.fail_on: str | None = None
        self.seq = 0

    def _check(self, name: str) -> None:
        if self.fail_on == name:
            raise RuntimeError("secret-value-in-the-error")

    def _new_id(self, prefix: str) -> str:
        self.seq += 1
        return f"{prefix}{self.seq}"

    async def list_sip_inbound_trunk(self, _request) -> SimpleNamespace:
        self._check("list_sip_inbound_trunk")
        return record(items=list(self.trunks))

    async def list_sip_dispatch_rule(self, _request) -> SimpleNamespace:
        self._check("list_sip_dispatch_rule")
        return record(items=list(self.rules))

    async def create_sip_inbound_trunk(self, request) -> SimpleNamespace:
        self._check("create_sip_inbound_trunk")
        trunk = request.trunk
        created = record(
            sip_trunk_id=self._new_id("TK"),
            name=trunk.name,
            numbers=list(trunk.numbers),
            allowed_addresses=list(trunk.allowed_addresses),
            allowed_numbers=list(trunk.allowed_numbers),
        )
        self.trunks.append(created)
        self.mutations.append("create_trunk")
        return created

    async def create_sip_dispatch_rule(self, request) -> SimpleNamespace:
        self._check("create_sip_dispatch_rule")
        created = record(
            sip_dispatch_rule_id=self._new_id("DR"),
            name=request.name,
            trunk_ids=list(request.trunk_ids),
            room_prefix=request.rule.dispatch_rule_individual.room_prefix,
            agent=request.room_config.agents[0].agent_name,
            hide_phone_number=request.hide_phone_number,
        )
        self.rules.append(created)
        self.mutations.append("create_rule")
        return created

    async def delete_dispatch_rule(self, request) -> None:
        self._check("delete_dispatch_rule")
        self.rules = [r for r in self.rules if r.sip_dispatch_rule_id != request.sip_dispatch_rule_id]
        self.mutations.append("delete_rule")

    async def delete_trunk(self, request) -> None:
        self._check("delete_trunk")
        self.trunks = [t for t in self.trunks if t.sip_trunk_id != request.sip_trunk_id]
        self.mutations.append("delete_trunk")


def fake_api() -> SimpleNamespace:
    return SimpleNamespace(
        ListSIPInboundTrunkRequest=lambda: record(),
        ListSIPDispatchRuleRequest=lambda: record(),
        CreateSIPInboundTrunkRequest=lambda **fields: record(**fields),
        CreateSIPDispatchRuleRequest=lambda **fields: record(**fields),
        DeleteSIPDispatchRuleRequest=lambda **fields: record(**fields),
        DeleteSIPTrunkRequest=lambda **fields: record(**fields),
    )


def fake_protocol() -> tuple[SimpleNamespace, SimpleNamespace, SimpleNamespace]:
    def make(**fields):
        return record(**fields)

    agent_dispatch = SimpleNamespace(RoomAgentDispatch=make)
    room = SimpleNamespace(RoomConfiguration=make)
    sip = SimpleNamespace(
        SIPInboundTrunkInfo=make,
        SIPDispatchRule=make,
        SIPDispatchRuleIndividual=make,
    )
    return agent_dispatch, room, sip


class FakeClient:
    """The LiveKitAPI stand-in: an async context manager whose sip service is the fake."""

    def __init__(self, livekit: FakeLiveKit) -> None:
        self.sip = livekit

    async def __aenter__(self) -> FakeClient:
        return self

    async def __aexit__(self, *_exc) -> None:
        return None


class IncomingRuleTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.livekit = FakeLiveKit()
        api = fake_api()
        api.LiveKitAPI = lambda **_kwargs: FakeClient(self.livekit)
        patches = [
            mock.patch.object(incoming_rule, "_livekit_api", return_value=api),
            mock.patch.object(incoming_rule, "_protocol", return_value=fake_protocol()),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

    def add_foreign_trunk(self, name: str, numbers: list[str]) -> SimpleNamespace:
        trunk = record(
            sip_trunk_id=f"FOREIGN-{name}", name=name, numbers=numbers, allowed_addresses=[], allowed_numbers=[]
        )
        self.livekit.trunks.append(trunk)
        return trunk

    def add_foreign_rule(self, name: str, trunk_ids: list[str]) -> SimpleNamespace:
        rule = record(
            sip_dispatch_rule_id=f"FOREIGN-RULE-{name}",
            name=name,
            trunk_ids=trunk_ids,
            room_prefix="omc-wlasciciel-",
            agent="omc-wlasciciel",
            hide_phone_number=False,
        )
        self.livekit.rules.append(rule)
        return rule

    async def test_ensure_takes_the_owner_only_and_names_the_phone_agent(self) -> None:
        trunk_id = await incoming_rule.ensure(CONFIG, OWNER, STRANGER)

        self.assertEqual(len(self.livekit.trunks), 1)
        trunk = self.livekit.trunks[0]
        self.assertEqual(trunk.sip_trunk_id, trunk_id)
        self.assertEqual(trunk.name, incoming_rule.NAME)
        self.assertEqual(set(trunk.numbers), set(variants(STRANGER)))
        self.assertEqual(set(trunk.allowed_numbers), set(variants(OWNER)))
        self.assertFalse(set(trunk.allowed_numbers) & set(variants(FOREIGN_NUMBER)))
        self.assertEqual(list(trunk.allowed_addresses), incoming_rule.TWILIO_SIP_ADDRESSES)

        self.assertEqual(len(self.livekit.rules), 1)
        rule = self.livekit.rules[0]
        self.assertEqual(rule.name, incoming_rule.NAME)
        self.assertEqual(rule.trunk_ids, [trunk_id])
        self.assertEqual(rule.room_prefix, dial.ROOM_PREFIX)
        self.assertEqual(rule.agent, dial.AGENT_NAME)
        self.assertFalse(rule.hide_phone_number)

    async def test_running_it_again_leaves_one_trunk_and_one_rule_pointing_at_it(self) -> None:
        await incoming_rule.ensure(CONFIG, OWNER, STRANGER)
        second = await incoming_rule.ensure(CONFIG, OWNER, STRANGER)

        self.assertEqual([t.sip_trunk_id for t in self.livekit.trunks], [second])
        self.assertEqual(len(self.livekit.rules), 1)
        self.assertEqual(self.livekit.rules[0].trunk_ids, [second])

    async def test_an_existing_trunk_without_addresses_gets_them_when_enabled_again(self) -> None:
        self.livekit.trunks.append(
            record(
                sip_trunk_id="TK-OLD",
                name=incoming_rule.NAME,
                numbers=list(variants(STRANGER)),
                allowed_addresses=[],
                allowed_numbers=list(variants(OWNER)),
            )
        )

        trunk_id = await incoming_rule.ensure(CONFIG, OWNER, STRANGER)

        self.assertEqual([t.sip_trunk_id for t in self.livekit.trunks], [trunk_id])
        self.assertEqual(list(self.livekit.trunks[0].allowed_addresses), incoming_rule.TWILIO_SIP_ADDRESSES)

    async def test_a_run_stopped_before_the_rule_is_finished_by_the_next_run(self) -> None:
        self.livekit.fail_on = "create_sip_dispatch_rule"

        with self.assertRaises(incoming_rule.IncomingRuleError):
            await incoming_rule.ensure(CONFIG, OWNER, STRANGER)
        self.assertEqual(len(self.livekit.trunks), 1)
        self.assertEqual(self.livekit.rules, [])

        self.livekit.fail_on = None
        trunk_id = await incoming_rule.ensure(CONFIG, OWNER, STRANGER)

        self.assertEqual([t.sip_trunk_id for t in self.livekit.trunks], [trunk_id])
        self.assertEqual([r.trunk_ids for r in self.livekit.rules], [[trunk_id]])

    async def test_entries_of_other_names_are_never_changed(self) -> None:
        foreign = self.add_foreign_trunk("omc-wlasciciel-wejscie", [FOREIGN_NUMBER])
        foreign_rule = self.add_foreign_rule("omc-wlasciciel", [foreign.sip_trunk_id])

        await incoming_rule.ensure(CONFIG, OWNER, STRANGER)
        await incoming_rule.remove(CONFIG)

        self.assertIn(foreign, self.livekit.trunks)
        self.assertIn(foreign_rule, self.livekit.rules)
        self.assertEqual(foreign.numbers, [FOREIGN_NUMBER])
        self.assertEqual(foreign.allowed_addresses, [])

    async def test_another_trunk_with_the_number_is_refused_and_nothing_changes(self) -> None:
        self.add_foreign_trunk("other-trunk", [STRANGER])
        before = list(self.livekit.trunks)

        with self.assertRaises(incoming_rule.IncomingRuleError):
            await incoming_rule.ensure(CONFIG, OWNER, STRANGER)

        self.assertEqual(self.livekit.mutations, [])
        self.assertEqual(self.livekit.trunks, before)

    async def test_a_rule_without_a_trunk_is_refused_and_nothing_changes(self) -> None:
        self.add_foreign_rule("catch-all", [])

        with self.assertRaises(incoming_rule.IncomingRuleError):
            await incoming_rule.ensure(CONFIG, OWNER, STRANGER)

        self.assertEqual(self.livekit.mutations, [])

    async def test_a_number_that_is_not_a_phone_number_is_refused_before_livekit_is_called(self) -> None:
        with self.assertRaises(incoming_rule.IncomingRuleError):
            await incoming_rule.ensure(CONFIG, OWNER, "not a number")
        with self.assertRaises(incoming_rule.IncomingRuleError):
            await incoming_rule.ensure(CONFIG, "owner", STRANGER)

        self.assertEqual(self.livekit.mutations, [])

    async def test_remove_deletes_the_rule_first_then_the_trunk(self) -> None:
        await incoming_rule.ensure(CONFIG, OWNER, STRANGER)
        self.livekit.mutations.clear()

        await incoming_rule.remove(CONFIG)

        self.assertEqual(self.livekit.mutations, ["delete_rule", "delete_trunk"])
        self.assertEqual(self.livekit.trunks, [])
        self.assertEqual(self.livekit.rules, [])

    async def test_remove_with_nothing_to_remove_changes_nothing(self) -> None:
        await incoming_rule.remove(CONFIG)

        self.assertEqual(self.livekit.mutations, [])

    def test_the_addresses_match_the_list_in_livekit_ts(self) -> None:
        with open(TS_LIVEKIT, encoding="utf-8") as f:
            source = f.read()
        block = re.search(r"TWILIO_SIP_ADDRESSES = \[(.*?)\] as const", source, re.DOTALL)

        self.assertIsNotNone(block)
        self.assertEqual(re.findall(r"'([^']+)'", block.group(1)), incoming_rule.TWILIO_SIP_ADDRESSES)

    async def test_a_livekit_error_names_only_its_type(self) -> None:
        self.livekit.fail_on = "list_sip_inbound_trunk"

        with self.assertRaises(incoming_rule.IncomingRuleError) as caught:
            await incoming_rule.remove(CONFIG)

        message = str(caught.exception)
        self.assertEqual(message, "LiveKit refused the request (RuntimeError)")
        self.assertNotIn("secret-value-in-the-error", message)


if __name__ == "__main__":
    unittest.main()
