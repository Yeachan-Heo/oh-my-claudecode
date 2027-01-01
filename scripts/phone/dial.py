"""Dials the owner: creates a LiveKit room omc-phone-<hex> and dispatches the omc-phone agent to it.

The room carries no phone number. The agent reads the owner's number from its own settings.
call() refuses while another omc-phone-* room has a participant, waits up to AGENT_WAIT_S seconds
for the agent to join, and deletes the room when the agent does not come. Connection settings
come from the LiveKit environment variables that LiveKitAPI() reads.

Command line: python3 dial.py [--notice REASON]. Prints the room name; on failure prints the
message to stderr and exits with 1.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import secrets
import sys
from typing import Any

AGENT_NAME = "omc-phone"
ROOM_PREFIX = "omc-phone-"
AGENT_IDENTITY_PREFIX = "agent-"
AGENT_WAIT_S = 10
POLL_INTERVAL_S = 1


class DialError(Exception):
    """Message for the operator. It never carries the owner's number."""


def _livekit_api() -> Any:
    # Imported here, so the module loads, and its tests run, without livekit installed.
    try:
        from livekit import api
    except ImportError:
        raise DialError("livekit is not installed; run omc phone setup") from None
    return api


async def _busy(api: Any, lk: Any) -> bool:
    """Whether any omc-phone-* room has a participant. Other rooms are not ours to judge."""
    rooms = await lk.room.list_rooms(api.ListRoomsRequest())
    for room in rooms.rooms:
        if not room.name.startswith(ROOM_PREFIX):
            continue
        people = await lk.room.list_participants(api.ListParticipantsRequest(room=room.name))
        if people.participants:
            return True
    return False


async def _agent_joined(api: Any, lk: Any, name: str) -> bool:
    """Waits up to AGENT_WAIT_S seconds for an agent-* participant in the room."""
    deadline = asyncio.get_running_loop().time() + AGENT_WAIT_S
    while True:
        people = await lk.room.list_participants(api.ListParticipantsRequest(room=name))
        if any(p.identity.startswith(AGENT_IDENTITY_PREFIX) for p in people.participants):
            return True
        if asyncio.get_running_loop().time() >= deadline:
            return False
        await asyncio.sleep(POLL_INTERVAL_S)


async def call(notice: str | None = None) -> str:
    """Starts one call and returns the room name.

    A notice reason goes to the agent's job metadata only, so the agent says it and hangs up.
    """
    api = _livekit_api()
    metadata: dict[str, object] = {"call": True}
    if notice:
        metadata["notice"] = notice
    async with api.LiveKitAPI() as lk:
        if await _busy(api, lk):
            raise DialError("Another phone call is already running. Not dialing.")
        name = f"{ROOM_PREFIX}{secrets.token_hex(6)}"
        await lk.room.create_room(api.CreateRoomRequest(name=name))
        await lk.agent_dispatch.create_dispatch(
            api.CreateAgentDispatchRequest(
                agent_name=AGENT_NAME,
                room=name,
                metadata=json.dumps(metadata),
            )
        )
        if not await _agent_joined(api, lk, name):
            await lk.room.delete_room(api.DeleteRoomRequest(room=name))
            raise DialError(
                f"The agent did not join the room within {AGENT_WAIT_S} s. Room deleted."
            )
    return name


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Dial the owner through the omc-phone agent.")
    parser.add_argument("--notice", help="reason the agent says instead of a conversation")
    args = parser.parse_args(argv)
    try:
        print(asyncio.run(call(args.notice)))
    except DialError as exc:
        print(exc, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
