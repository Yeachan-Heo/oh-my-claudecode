"""The LiveKit side of incoming calls: the inbound SIP trunk of the owner's number and the dispatch rule that starts the
phone agent for each call.

ensure(config, owner, number) creates both. It first deletes the rule and the trunk named NAME, and only those, so a run
that stopped in between is finished by running it again. remove(config) deletes the rule, then the trunk, and nothing else.
An inbound trunk of another name that already holds the number, or a dispatch rule without a trunk (it takes every call),
is refused and left as it is. The trunk takes calls from the owner's numbers only, and only from the Twilio signalling
addresses.

The Twilio side, the number and its trunk, is in src/phone/incoming-call.ts.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

import dial
from phone_numbers import variants

if TYPE_CHECKING:
    from config import PhoneConfig

NAME = "omc-phone-incoming"  # the inbound trunk and the dispatch rule the phone names; no other LiveKit entry is changed

# Twilio SIP signalling addresses, the same list as TWILIO_SIP_ADDRESSES in src/phone/livekit.ts. This installed copy cannot
# read that file, so tests/phone/test_incoming_rule.py checks that both lists are equal.
TWILIO_SIP_ADDRESSES = [
    "54.172.60.0/30",
    "54.244.51.0/30",
    "54.171.127.192/30",
    "35.156.191.128/30",
    "54.65.63.192/30",
    "54.169.127.128/30",
    "54.252.254.64/30",
    "177.71.206.192/30",
]


class IncomingRuleError(Exception):
    """Message for the operator. It never carries a number, a key or a secret."""


def _livekit_api() -> Any:
    # Imported here, so the module loads, and its tests run, without livekit installed.
    try:
        from livekit import api
    except ImportError:
        raise IncomingRuleError("livekit is not installed; run omc phone setup") from None
    return api


def _protocol() -> tuple[Any, Any, Any]:
    # The protocol types sit beside livekit, so they are imported here for the same reason.
    from livekit.protocol import agent_dispatch, room, sip

    return agent_dispatch, room, sip


def _client(api: Any, config: PhoneConfig) -> Any:
    return api.LiveKitAPI(
        url=config.livekit_url,
        api_key=config.livekit_api_key,
        api_secret=config.livekit_api_secret,
    )


async def _existing(api: Any, lk: Any) -> tuple[list[Any], list[Any]]:
    trunks = await lk.sip.list_sip_inbound_trunk(api.ListSIPInboundTrunkRequest())
    rules = await lk.sip.list_sip_dispatch_rule(api.ListSIPDispatchRuleRequest())
    return list(trunks.items), list(rules.items)


def _refuse_clashes(trunks: list[Any], rules: list[Any], numbers: list[str]) -> None:
    # An entry of another name would compete for these calls. It is refused, never changed or deleted.
    if any(t.name != NAME and set(t.numbers) & set(numbers) for t in trunks):
        raise IncomingRuleError("another inbound trunk already has the number; remove it first")
    if any(r.name != NAME and not r.trunk_ids for r in rules):
        raise IncomingRuleError("a dispatch rule without a trunk takes every call; remove it first")


async def _delete_own(api: Any, lk: Any, trunks: list[Any], rules: list[Any]) -> None:
    """Deletes the rules named NAME, then the trunks named NAME: a rule points at its trunk."""
    for rule in rules:
        if rule.name == NAME:
            await lk.sip.delete_dispatch_rule(
                api.DeleteSIPDispatchRuleRequest(sip_dispatch_rule_id=rule.sip_dispatch_rule_id)
            )
    for trunk in trunks:
        if trunk.name == NAME:
            await lk.sip.delete_trunk(api.DeleteSIPTrunkRequest(sip_trunk_id=trunk.sip_trunk_id))


async def ensure(config: PhoneConfig, owner: str, number: str) -> str:
    """Creates the inbound trunk and the dispatch rule for the owner's number. Returns the trunk id.

    Running it again replaces the trunk and the rule it made before. A LiveKit error is reported by its type only.
    """
    try:
        numbers, allowed = variants(number), variants(owner)
    except ValueError:
        raise IncomingRuleError("the owner number or the Twilio number is not valid") from None
    api = _livekit_api()
    ad, room, sip = _protocol()
    try:
        async with _client(api, config) as lk:
            trunks, rules = await _existing(api, lk)
            _refuse_clashes(trunks, rules, numbers)
            await _delete_own(api, lk, trunks, rules)
            trunk = await lk.sip.create_sip_inbound_trunk(
                api.CreateSIPInboundTrunkRequest(
                    trunk=sip.SIPInboundTrunkInfo(
                        name=NAME,
                        numbers=numbers,
                        allowed_addresses=list(TWILIO_SIP_ADDRESSES),
                        allowed_numbers=allowed,
                    ),
                )
            )
            await lk.sip.create_sip_dispatch_rule(
                api.CreateSIPDispatchRuleRequest(
                    name=NAME,
                    trunk_ids=[trunk.sip_trunk_id],
                    # One room per call. The prefix is the outgoing calls' one. Calls do not block each other: a question open in one is not ended by the other.
                    rule=sip.SIPDispatchRule(
                        dispatch_rule_individual=sip.SIPDispatchRuleIndividual(room_prefix=dial.ROOM_PREFIX)
                    ),
                    # FALSE: the agent reads the caller's number from sip.phoneNumber.
                    hide_phone_number=False,
                    room_config=room.RoomConfiguration(
                        agents=[ad.RoomAgentDispatch(agent_name=dial.AGENT_NAME)]
                    ),
                )
            )
            return trunk.sip_trunk_id
    except IncomingRuleError:
        raise
    except Exception as exc:
        # The exception may hold the request; only its type is kept.
        raise IncomingRuleError(f"LiveKit refused the incoming rule ({type(exc).__name__})") from None


async def remove(config: PhoneConfig) -> None:
    """Deletes the rule, then the trunk, both named NAME. Nothing else is read for change or deleted."""
    api = _livekit_api()
    try:
        async with _client(api, config) as lk:
            trunks, rules = await _existing(api, lk)
            await _delete_own(api, lk, trunks, rules)
    except Exception as exc:
        # The exception may hold the request; only its type is kept.
        raise IncomingRuleError(f"LiveKit refused the request ({type(exc).__name__})") from None
