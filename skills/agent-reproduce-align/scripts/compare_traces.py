#!/usr/bin/env python3
# Adapted from qwen-code (Apache-2.0), see NOTICE-qwen-code.md.
# Source: .qwen/skills/agent-reproduce-align/scripts/compare_traces.py
#
# Licensed under the Apache License, Version 2.0 (the "License"); you may not
# use this file except in compliance with the License. You may obtain a copy of
# the License at http://www.apache.org/licenses/LICENSE-2.0
"""Compare normalized reproduction traces and print actionable differences."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any


def load(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def request_key(request: dict[str, Any]) -> tuple[Any, Any, Any, frozenset[str]]:
    # The exact key: the same method, endpoint, model and tool names. Tool schemas are then compared on the pair.
    return (
        request.get("method"),
        request.get("url_path"),
        request.get("model"),
        frozenset(tool_name_counts(request)),
    )


def endpoint_key(request: dict[str, Any]) -> tuple[Any, Any, Any, bool]:
    # Same method, endpoint and model, and the same tools present or absent. A request without tools never takes a
    # partner that has tools, so an auxiliary call without tools cannot shift the pairs of the main calls.
    return (request.get("method"), request.get("url_path"), request.get("model"), bool(request.get("tools")))


def tool_names_key(request: dict[str, Any]) -> tuple[Any, frozenset[str]] | None:
    # A request without tools has no tool names to pair on; left unpaired, it is reported on its own side.
    names = frozenset(tool_name_counts(request))
    return (request.get("method"), names) if names else None


def pair_requests(
    left: list[dict[str, Any]], right: list[dict[str, Any]]
) -> tuple[list[tuple[int, int]], list[int], list[int]]:
    """Pair the requests of two traces in passes, each in order within its group.

    Pass 1 pairs by (method, url_path, model, tool names). Pass 2 pairs the leftovers by (method, url_path, model, has
    tools). Pass 3 pairs the leftovers by (method, tool names), for a target that sends another model or endpoint with
    the same tools. Pass 4 pairs the leftover requests that have tools by the most shared tool names, so a target that
    changed its model, endpoint and one tool still pairs with its reference. compare_request reports a different
    url_path or model on such a pair as a difference.
    Position alone is not a pairing: an extra auxiliary call on one side, such as a title or quota call, would shift
    every later request onto the wrong partner. A request with no partner in any pass is reported on its own side.
    Returns the (left, right) index pairs, the unpaired left indexes and the unpaired right indexes.
    """
    pairs: list[tuple[int, int]] = []
    left_rest = list(range(len(left)))
    right_rest = list(range(len(right)))
    for key in (request_key, endpoint_key, tool_names_key):
        waiting: dict[Any, list[int]] = {}
        for idx in right_rest:
            right_key = key(right[idx])
            if right_key is not None:
                waiting.setdefault(right_key, []).append(idx)
        next_left: list[int] = []
        for idx in left_rest:
            left_key = key(left[idx])
            candidates = waiting.get(left_key) if left_key is not None else None
            if candidates:
                pairs.append((idx, candidates.pop(0)))
            else:
                next_left.append(idx)
        paired_right = {right_idx for _, right_idx in pairs}
        right_rest = [idx for idx in right_rest if idx not in paired_right]
        left_rest = next_left
    for idx in list(left_rest):
        names = frozenset(tool_name_counts(left[idx]))
        if not names:
            continue
        best: int | None = None
        best_shared = 0
        for right_idx in right_rest:
            if right[right_idx].get("method") != left[idx].get("method"):
                continue
            shared = len(names & frozenset(tool_name_counts(right[right_idx])))
            if shared > best_shared:
                best, best_shared = right_idx, shared
        if best is not None:
            pairs.append((idx, best))
            left_rest.remove(idx)
            right_rest.remove(best)
    pairs.sort()
    return pairs, left_rest, right_rest


def tool_index(request: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {
        tool.get("name") or f"<unnamed-{idx}>": tool
        for idx, tool in enumerate(request.get("tools") or [])
    }


def tool_name_counts(request: dict[str, Any]) -> dict[str, int]:
    counts: dict[str, int] = {}
    for idx, tool in enumerate(request.get("tools") or []):
        name = tool.get("name") or f"<unnamed-{idx}>"
        counts[name] = counts.get(name, 0) + 1
    return counts


def compare_request(idx: int, left: dict[str, Any], right: dict[str, Any]) -> list[str]:
    diffs: list[str] = []
    prefix = f"request[{idx}]"
    for key in (
        "method",
        "url_path",
        "body_keys",
        "body_values",
        "body_text",
        "model",
        "stream",
        "response_status",
    ):
        if left.get(key) != right.get(key):
            diffs.append(f"{prefix}.{key}: {left.get(key)!r} != {right.get(key)!r}")

    left_messages = left.get("messages") or []
    right_messages = right.get("messages") or []
    left_roles = [item.get("role") for item in left_messages]
    right_roles = [item.get("role") for item in right_messages]
    if left_roles != right_roles:
        diffs.append(f"{prefix}.message_roles: {left_roles!r} != {right_roles!r}")
    # Surface count mismatches explicitly. zip() below silently truncates to the
    # shorter list, so without this diagnostic an extra trailing message
    # carrying the feature-relevant prompt / tool result would never be
    # reported (the message_roles diff alone hides which side is longer and by
    # how much, and only fires when the *prefix* roles differ at some index).
    if len(left_messages) != len(right_messages):
        diffs.append(
            f"{prefix}.message_count: {len(left_messages)} != {len(right_messages)}"
        )
    for msg_idx, (left_msg, right_msg) in enumerate(zip(left_messages, right_messages)):
        if left_msg.get("content_hash") != right_msg.get("content_hash"):
            diffs.append(
                f"{prefix}.messages[{msg_idx}].content_hash: "
                f"{left_msg.get('content_hash')!r} != "
                f"{right_msg.get('content_hash')!r}"
            )
    # Mirror the request-level missing/extra handling so the user sees the
    # actual content of trailing messages that fell off the zip().
    if len(left_messages) > len(right_messages):
        for msg_idx, message in enumerate(
            left_messages[len(right_messages) :], len(right_messages)
        ):
            diffs.append(f"{prefix}.messages[{msg_idx}].missing_in_right: {message!r}")
    elif len(right_messages) > len(left_messages):
        for msg_idx, message in enumerate(
            right_messages[len(left_messages) :], len(left_messages)
        ):
            diffs.append(f"{prefix}.messages[{msg_idx}].extra_in_right: {message!r}")

    left_tool_list = left.get("tools") or []
    right_tool_list = right.get("tools") or []
    if len(left_tool_list) != len(right_tool_list):
        diffs.append(
            f"{prefix}.tools_count: {len(left_tool_list)} != {len(right_tool_list)}"
        )
    if tool_name_counts(left) != tool_name_counts(right):
        diffs.append(
            f"{prefix}.tool_name_counts: "
            f"{tool_name_counts(left)!r} != {tool_name_counts(right)!r}"
        )
    left_tools = tool_index(left)
    right_tools = tool_index(right)
    missing = sorted(set(left_tools) - set(right_tools))
    extra = sorted(set(right_tools) - set(left_tools))
    if missing:
        diffs.append(f"{prefix}.tools_missing_in_right: {missing}")
    if extra:
        diffs.append(f"{prefix}.tools_extra_in_right: {extra}")

    for name in sorted(set(left_tools) & set(right_tools)):
        for key in ("type", "description_hash", "required", "properties", "schema", "extra_hash"):
            if left_tools[name].get(key) != right_tools[name].get(key):
                diffs.append(
                    f"{prefix}.tool[{name}].{key}: "
                    f"{left_tools[name].get(key)!r} != {right_tools[name].get(key)!r}"
                )
    return diffs


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("left", type=Path, help="Reference normalized trace")
    parser.add_argument("right", type=Path, help="Target normalized trace, from the project under test")
    args = parser.parse_args()

    try:
        left = load(args.left)
        right = load(args.right)
    except (OSError, json.JSONDecodeError) as exc:
        print(f"Failed to load normalized trace: {exc}", file=sys.stderr)
        return 2

    if not left.get("requests") or not right.get("requests"):
        # An empty side is a capture that missed its traffic, so the two sides cannot be called the same.
        print("compare_traces: a trace has no requests, so nothing was compared.", file=sys.stderr)
        return 2

    diffs: list[str] = []

    if left.get("request_count") != right.get("request_count"):
        diffs.append(
            f"request_count: {left.get('request_count')!r} != {right.get('request_count')!r}"
        )

    left_requests = left.get("requests") or []
    right_requests = right.get("requests") or []
    pairs, left_only, right_only = pair_requests(left_requests, right_requests)
    for left_idx, right_idx in pairs:
        diffs.extend(compare_request(left_idx, left_requests[left_idx], right_requests[right_idx]))
    for idx in left_only:
        diffs.append(f"request[{idx}].missing_in_right: {left_requests[idx]!r}")
    for idx in right_only:
        diffs.append(f"request[{idx}].extra_in_right: {right_requests[idx]!r}")

    if not diffs:
        print("No normalized trace differences found.")
        return 0

    print("Normalized trace differences:")
    for diff in diffs:
        print(f"- {diff}")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
