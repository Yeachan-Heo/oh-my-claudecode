#!/usr/bin/env python3
# Adapted from qwen-code (Apache-2.0), see NOTICE-qwen-code.md.
# Source: .qwen/skills/agent-reproduce-align/scripts/normalize_trace.py
#
# Licensed under the Apache License, Version 2.0 (the "License"); you may not
# use this file except in compliance with the License. You may obtain a copy of
# the License at http://www.apache.org/licenses/LICENSE-2.0
"""Normalize mitm JSONL traces into a stable comparison format."""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path
from typing import Any
from urllib.parse import urlparse


def content_hash(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:16]


def json_body(record: dict[str, Any]) -> tuple[Any, dict[str, Any] | None]:
    # The parsed body. A body that is not JSON is compared by a digest: a body that is not UTF-8 by its base64 text, a
    # body cut at the capture limit by the digest of the whole body that llm_dump keeps, and any other text by its hash.
    body = record.get("body") or {}
    if body.get("json") is not None:
        return body["json"], None
    if body.get("kind") == "base64":
        base64 = body.get("base64") or ""
        return None, {"base64_hash": content_hash(base64), "base64_len": len(base64)}
    text = body.get("text")
    if not text:
        return None, None
    try:
        return json.loads(text), None
    except json.JSONDecodeError:
        if body.get("truncated") and "sha256" in body:
            return None, {"sha256": body["sha256"], "length": body["length"]}
        return None, {"text_hash": content_hash(text), "text_len": len(text)}


SCHEMA_KEYS = (
    "type",
    "enum",
    "const",
    "items",
    "properties",
    "required",
    "anyOf",
    "allOf",
    "oneOf",
    "additionalProperties",
    "description",
    "default",
    "examples",
    "format",
    "minimum",
    "maximum",
    "minLength",
    "maxLength",
    "pattern",
    "$ref",
    "minItems",
    "maxItems",
    "uniqueItems",
    "nullable",
    "$defs",
    "definitions",
)

# Ids that change on every run: the item ids of Responses items, the tool call ids of Chat Completions messages and the
# tool_use / tool_result ids of Anthropic content blocks. They are dropped wherever they occur before a message is hashed.
VOLATILE_ID_KEYS = frozenset({"id", "call_id", "tool_call_id", "tool_use_id"})

PARITY_BODY_VALUE_KEYS = (
    "model",
    "stream",
    "temperature",
    "max_tokens",
    "max_completion_tokens",
    "tool_choice",
    "top_p",
    "top_k",
    "n",
    "stop",
    "response_format",
    "seed",
    "reasoning_effort",
    "reasoning",
    "parallel_tool_calls",
    "thinking",
    "max_output_tokens",
    "stop_sequences",
    "text",
    "output_config",
)


def normalize_schema(value: Any) -> Any:
    if isinstance(value, dict):
        normalized: dict[str, Any] = {}
        for key in SCHEMA_KEYS:
            if key not in value:
                continue
            child = value[key]
            if key == "required" and isinstance(child, list):
                normalized[key] = sorted(str(item) for item in child)
            elif key in {"properties", "$defs", "definitions"} and isinstance(child, dict):
                normalized[key] = {
                    str(name): normalize_schema(schema)
                    for name, schema in sorted(child.items())
                }
            elif key in {"anyOf", "allOf", "oneOf"} and isinstance(child, list):
                normalized[key] = [normalize_schema(item) for item in child]
            else:
                normalized[key] = normalize_schema(child)
        return normalized
    if isinstance(value, list):
        return [normalize_schema(item) for item in value]
    return value


def walk_tools(value: Any) -> list[dict[str, Any]]:
    tools: list[dict[str, Any]] = []
    if isinstance(value, dict):
        if "tools" in value and isinstance(value["tools"], list):
            for tool in value["tools"]:
                # Gemini groups its function declarations under one tool entry.
                if isinstance(tool, dict) and isinstance(tool.get("functionDeclarations"), list):
                    tools.extend(summarize_tool(declaration) for declaration in tool["functionDeclarations"])
                else:
                    tools.append(summarize_tool(tool))
        if "functions" in value and isinstance(value["functions"], list):
            for fn in value["functions"]:
                tools.append(summarize_tool({"type": "function", "function": fn}))
    return tools


# The keys that summarize_tool reads itself. Any other key of a tool definition goes into extra_hash.
TOOL_KEYS = frozenset({"type", "name", "description", "parameters", "input_schema", "function"})
FUNCTION_KEYS = frozenset({"name", "description", "parameters", "input_schema"})


def summarize_tool(tool: Any) -> dict[str, Any]:
    if not isinstance(tool, dict):
        return {"raw_type": type(tool).__name__}
    fn = tool.get("function") if isinstance(tool.get("function"), dict) else tool
    params = None
    if isinstance(fn, dict):
        params = fn.get("parameters") or fn.get("input_schema")
    schema = normalize_schema(params) if isinstance(params, dict) else {}
    # What else the definition carries (format, strict, nested tools) is hashed, so a change there is a difference.
    extra = {
        "tool": {key: value for key, value in tool.items() if key not in TOOL_KEYS},
        "function": {key: value for key, value in fn.items() if key not in FUNCTION_KEYS} if isinstance(fn, dict) else None,
    }
    return {
        "type": tool.get("type"),
        "name": fn.get("name") if isinstance(fn, dict) else None,
        "description_hash": content_hash(fn.get("description", ""))
        if isinstance(fn, dict) and isinstance(fn.get("description"), str)
        else None,
        "required": sorted(params.get("required", []))
        if isinstance(params, dict) and isinstance(params.get("required"), list)
        else [],
        "properties": sorted(params.get("properties", {}).keys())
        if isinstance(params, dict) and isinstance(params.get("properties"), dict)
        else [],
        "schema": schema,
        "extra_hash": content_hash(json.dumps(extra, ensure_ascii=False, sort_keys=True)),
    }


def strip_block(value: Any) -> Any:
    # Drop the id keys of one content block or tool call. Its other keys, such as an input or arguments object, stay.
    if isinstance(value, dict):
        return {key: child for key, child in value.items() if key not in VOLATILE_ID_KEYS}
    return value


def strip_volatile_ids(item: dict[str, Any]) -> dict[str, Any]:
    # Drop the ids of a message or Responses item where the APIs put them: the item's own id keys, each Chat Completions
    # tool call and each content block. Tool inputs and arguments are never searched, so an argument named id still
    # reaches the hash.
    stripped = strip_block(item)
    if isinstance(stripped.get("tool_calls"), list):
        stripped["tool_calls"] = [strip_block(call) for call in stripped["tool_calls"]]
    if isinstance(stripped.get("content"), list):
        stripped["content"] = [strip_block(block) for block in stripped["content"]]
    return stripped


def summarize_messages(value: Any) -> list[dict[str, Any]]:
    messages = None
    system_messages: list[Any] = []
    if isinstance(value, dict):
        # Provider conventions for the system prompt:
        # - Anthropic Messages API: top-level "system"
        # - OpenAI Responses API: top-level "instructions"
        # - Gemini: top-level "systemInstruction" (camelCase)
        for key in ("system", "instructions", "systemInstruction"):
            if key in value:
                system_messages.append(value[key])
        if isinstance(value.get("messages"), list):
            messages = value["messages"]
        elif isinstance(value.get("input"), list):
            messages = value["input"]
        elif isinstance(value.get("input"), str):
            # Responses API shorthand: a string input is one user message.
            messages = [{"role": "user", "content": value["input"]}]
        elif isinstance(value.get("contents"), list):
            # Gemini: contents holds the turns, each with a role and parts.
            messages = value["contents"]
    if messages is None:
        messages = []
    summary = []
    for system in system_messages:
        content = (
            system
            if isinstance(system, str)
            else json.dumps(system, ensure_ascii=False, sort_keys=True)
        )
        summary.append(
            {
                "role": "system",
                "content_hash": content_hash(content),
                "content_len": len(content),
            }
        )
    for item in messages:
        if not isinstance(item, dict):
            continue
        if "content" in item and "tool_calls" not in item:
            content = item["content"]
            if isinstance(content, list):
                content = [strip_block(block) for block in content]
        else:
            # Responses API items such as function_call and function_call_output carry their payload in other keys
            # (name, arguments, output), and a Chat Completions assistant turn with tool_calls has content null. Hash the
            # whole item, so the tool name and arguments stay visible; only the ids are left out.
            content = strip_volatile_ids(item)
        if not isinstance(content, str):
            content = json.dumps(content, ensure_ascii=False, sort_keys=True)
        summary.append(
            {
                "role": item.get("role"),
                "type": item.get("type"),
                "content_hash": content_hash(content),
                "content_len": len(content),
            }
        )
    return summary


def summarize_body_values(body: Any) -> dict[str, Any]:
    if not isinstance(body, dict):
        return {}
    return {key: body[key] for key in PARITY_BODY_VALUE_KEYS if key in body}


def normalize(path: Path) -> dict[str, Any]:
    requests = []
    for line_num, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            continue
        try:
            raw = json.loads(line)
        except json.JSONDecodeError as exc:
            print(
                f"Warning: skipping malformed line {line_num} in {path}: {exc}",
                file=sys.stderr,
            )
            continue
        # Valid JSONL lines may decode to non-objects (`[]`, `"hello"`, `42`,
        # `null`); those do not have `.get()` and would crash the entire
        # normalization with an AttributeError. Skip with a warning instead.
        if not isinstance(raw, dict):
            print(
                f"Warning: skipping non-object line {line_num} in {path}",
                file=sys.stderr,
            )
            continue
        req = raw.get("request") or {}
        resp = raw.get("response") or {}
        parsed = urlparse(req.get("url", ""))
        url_path = parsed.path
        if parsed.query:
            url_path = f"{url_path}?{parsed.query}"
        body, body_text = json_body(req)
        requests.append(
            {
                "method": req.get("method"),
                "url_path": url_path,
                "body_keys": sorted(body.keys()) if isinstance(body, dict) else [],
                "body_values": summarize_body_values(body),
                "body_text": body_text,
                "model": body.get("model") if isinstance(body, dict) else None,
                "stream": body.get("stream") if isinstance(body, dict) else None,
                "messages": summarize_messages(body),
                "tools": sorted(walk_tools(body), key=lambda item: (item.get("name") or "")),
                "response_status": resp.get("status_code") if isinstance(resp, dict) else None,
            }
        )
    return {"source": str(path), "request_count": len(requests), "requests": requests}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("trace", type=Path)
    args = parser.parse_args()
    print(json.dumps(normalize(args.trace), ensure_ascii=False, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
