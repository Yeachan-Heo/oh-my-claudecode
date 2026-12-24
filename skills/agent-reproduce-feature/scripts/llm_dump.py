# Adapted from qwen-code (Apache-2.0), see NOTICE-qwen-code.md.
# Source: .qwen/skills/agent-reproduce-feature/scripts/llm_dump.py
#
# Licensed under the Apache License, Version 2.0 (the "License"); you may not
# use this file except in compliance with the License. You may obtain a copy of
# the License at http://www.apache.org/licenses/LICENSE-2.0
"""mitmproxy addon for local agent reproduction traces.

Writes JSONL records to REPRO_CAPTURE_OUT. Headers are redacted and bodies are
decoded when they look textual. Keep raw outputs local unless manually redacted.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import sys
import time
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

from mitmproxy import http


OUT = os.environ.get("REPRO_CAPTURE_OUT", "http.jsonl")
MAX_BODY = int(os.environ.get("REPRO_CAPTURE_MAX_BODY", "500000"))
CAPTURE_ALL = os.environ.get("REPRO_CAPTURE_ALL", "0") == "1"
SENSITIVE_HEADERS = {
    "authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "proxy-authorization",
    "api-key",
    "x-auth-token",
    "x-session-token",
    "x-refresh-token",
    "openai-organization",
    "openai-project",
}
# Header and URL query names: substring match, values are plain strings.
SENSITIVE_KEY_RE = re.compile(
    r"(?i)(api[-_]?key|authorization|cookie|password|secret|token|credential|"
    r"access[-_]?token|refresh[-_]?token|client[-_]?secret|session)"
)
# Query and form names that carry a credential whatever the value: Gemini sends its API key as ?key=, signed URLs use sig,
# and OAuth token and assertion calls send code, code_verifier or an assertion.
SENSITIVE_QUERY_NAMES = frozenset({"key", "sig", "signature", "code", "code_verifier", "assertion", "client_assertion"})
# Keys whose value is a map of named schemas (tool parameters, shared $defs), not a credential name.
SCHEMA_MAP_KEYS = frozenset({"properties", "$defs", "definitions", "patternProperties", "dependentSchemas"})
# JSON body keys, matched on the normalised name (lowercase, without _, - or . ). A key is sensitive when it names a
# credential word. Count and limit settings (max_tokens, max_tokens_per_minute, token_count) are not: the capture keeps
# them, because compare_traces reports a changed setting.
SENSITIVE_BODY_KEY_RE = re.compile(
    r"apikey|secret|password|credential|authorization|cookie|privatekey"
    r"|(?:access|refresh|id|auth|session|bearer|oauth)tokens?"
    r"|token(?!s|count|limit)"
)
# Credential shapes in free text need 16 or more token characters, so prose such as
# "token limit" or "basic formatting" is left alone.
TOKEN_PATTERNS = (
    (re.compile(r"(?i)\bbearer\s+[a-z0-9._~+/=-]{16,}"), "Bearer [REDACTED]"),
    (re.compile(r"(?i)\bbasic\s+[a-z0-9._~+/=-]{16,}"), "Basic [REDACTED]"),
    (re.compile(r"(?i)\btoken\s+[a-z0-9._~+/=-]{16,}"), "Token [REDACTED]"),
    (re.compile(r"\bsk-[A-Za-z0-9_-]{12,}\b"), "sk-[REDACTED]"),
    (re.compile(r"\bAKIA[0-9A-Z]{16}\b"), "AKIA[REDACTED]"),
    (re.compile(r"\bAIza[0-9A-Za-z_-]{20,}\b"), "AIza[REDACTED]"),
    (re.compile(r"\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9_]{20,}\b"), "gh_[REDACTED]"),
    (re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b"), "github_pat_[REDACTED]"),
    (
        re.compile(
            r"-----BEGIN\s+(?:\w+\s+)*PRIVATE\s+KEY-----.*?-----END\s+(?:\w+\s+)*PRIVATE\s+KEY-----",
            re.DOTALL,
        ),
        "-----BEGIN PRIVATE KEY-----[REDACTED]-----END PRIVATE KEY-----",
    ),
)
# A quoted "key": "value" pair in text that is not complete JSON: a body cut at MAX_BODY, or an SSE stream.
QUOTED_PAIR_RE = re.compile(r'"([^"\\]+)"(\s*:\s*)"((?:[^"\\]|\\.)*)"')
# A whole body of key=value pairs, as an application/x-www-form-urlencoded request or an OAuth token call sends.
FORM_BODY_RE = re.compile(r"[A-Za-z0-9_.%+-]+=[^&\s]*(?:&[A-Za-z0-9_.%+-]+=[^&\s]*)*")
INTERESTING_PATH_HINTS = (
    "/chat/completions",
    "/responses",
    "/v1/messages",
    "/v1beta/",
    "/generate",
    "/completions",
)


def _headers(headers: http.Headers) -> dict[str, str]:
    redacted: dict[str, str] = {}
    for key, value in headers.items():
        key_lower = key.lower()
        redacted[key] = (
            "[REDACTED]"
            if key_lower in SENSITIVE_HEADERS or SENSITIVE_KEY_RE.search(key_lower)
            else _redact_text(value)
        )
    return redacted


def _redact_text(text: str) -> str:
    for pattern, replacement in TOKEN_PATTERNS:
        text = pattern.sub(replacement, text)
    return text


def _is_sensitive_body_key(key: str) -> bool:
    return SENSITIVE_BODY_KEY_RE.search(re.sub(r"[\s_.-]", "", key.lower())) is not None


def _redact_pairs(text: str) -> str:
    # The same key rule as _redact_json: max_tokens stays, client_secret and apiKey are replaced.
    def replace(match: re.Match[str]) -> str:
        if _is_sensitive_body_key(match.group(1)):
            return f'"{match.group(1)}"{match.group(2)}"[REDACTED]"'
        return match.group(0)

    return QUOTED_PAIR_RE.sub(replace, text)


def _redact_form(text: str) -> str:
    # Form names follow the URL rules: a credential name is replaced whatever its value, and any other value passes
    # through the text rules. refresh_token and client_secret match by substring, like headers.
    pairs = parse_qsl(text, keep_blank_values=True)
    return urlencode(
        [(key, "[REDACTED]" if _is_sensitive_query(key) else _redact_text(value)) for key, value in pairs]
    )


def _redact_json(value: Any, key: str | None = None) -> Any:
    # A credential-named key replaces its whole value: a string, an object or a list. Numbers and booleans are kept,
    # since they cannot carry a credential and a capture has to show the settings.
    if key is not None and isinstance(value, (str, dict, list)) and _is_sensitive_body_key(key):
        return "[REDACTED]"
    if isinstance(value, dict):
        redacted: dict[str, Any] = {}
        for k, v in value.items():
            name = str(k)
            if name in SCHEMA_MAP_KEYS and isinstance(v, dict):
                # A JSON-Schema map of named schemas: properties names tool parameters, $defs and definitions name shared
                # types. Their keys are names the schema author chose, not credentials, so a schema (an object) is redacted
                # on its own and its name stays visible to the schema diff. A value that is not a schema keeps the key rule,
                # so a credential in that position is still replaced.
                redacted[name] = {
                    str(param): _redact_json(schema) if isinstance(schema, dict) else _redact_json(schema, str(param))
                    for param, schema in v.items()
                }
            else:
                redacted[name] = _redact_json(v, name)
        return redacted
    if isinstance(value, list):
        return [_redact_json(item) for item in value]
    if isinstance(value, str):
        return _redact_text(value)
    return value


def _is_sensitive_query(name: str) -> bool:
    return name.lower() in SENSITIVE_QUERY_NAMES or SENSITIVE_KEY_RE.search(name) is not None


def _redact_url(url: str) -> str:
    # The path and every query value pass through the text rules, so a credential-shaped value is caught under any name.
    # A credential-named query, and the names in SENSITIVE_QUERY_NAMES, are replaced whatever the value.
    parsed = urlparse(url)
    query = []
    for key, value in parse_qsl(parsed.query, keep_blank_values=True):
        if _is_sensitive_query(key):
            query.append((key, "[REDACTED]"))
        else:
            query.append((key, _redact_text(value)))
    return urlunparse(parsed._replace(path=_redact_text(parsed.path), query=urlencode(query, doseq=True)))


def _decode(content: bytes | None) -> dict[str, Any]:
    if not content:
        return {"kind": "empty", "text": ""}
    truncated = len(content) > MAX_BODY
    content_sample = content[:MAX_BODY]
    try:
        text = content_sample.decode("utf-8")
    except UnicodeDecodeError:
        if truncated:
            text = content_sample.decode("utf-8", errors="ignore")
        else:
            return {
                "kind": "base64",
                "base64": base64.b64encode(content_sample).decode("ascii"),
                "truncated": truncated,
            }
    parsed: Any = None
    try:
        parsed = _redact_json(json.loads(text))
        redacted_text = json.dumps(parsed, ensure_ascii=False, sort_keys=True)
    except json.JSONDecodeError:
        # Not complete JSON: a form body, a truncated body or an SSE stream. Key rules still apply.
        if FORM_BODY_RE.fullmatch(text):
            redacted_text = _redact_form(text)
        else:
            redacted_text = _redact_text(_redact_pairs(text))
    record: dict[str, Any] = {
        "kind": "text",
        "text": redacted_text,
        "json": parsed,
        "truncated": truncated,
    }
    if truncated:
        # The text stops at MAX_BODY. The digest and length of the whole body let normalize_trace see a change past the cut.
        record["sha256"] = hashlib.sha256(content).hexdigest()
        record["length"] = len(content)
    return record


def _write_record(record: dict[str, Any]) -> None:
    try:
        os.makedirs(os.path.dirname(os.path.abspath(OUT)), exist_ok=True)
        with open(OUT, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(record, ensure_ascii=False, sort_keys=True) + "\n")
        os.chmod(os.path.abspath(OUT), 0o600)
    except Exception as exc:
        print(f"[llm_dump] FAILED to write record: {exc}", file=sys.stderr)


def _interesting(flow: http.HTTPFlow) -> bool:
    if CAPTURE_ALL:
        return True
    url = flow.request.pretty_url.lower()
    request_ctype = flow.request.headers.get("content-type", "").lower()
    response_ctype = ""
    if flow.response is not None:
        response_ctype = flow.response.headers.get("content-type", "").lower()
    return (
        any(hint in url for hint in INTERESTING_PATH_HINTS)
        or "application/json" in request_ctype
        or "application/json" in response_ctype
        or "text/event-stream" in request_ctype
        or "text/event-stream" in response_ctype
    )


def _record(flow: http.HTTPFlow) -> dict[str, Any]:
    record = {
        "ts": time.time(),
        "request": {
            "method": flow.request.method,
            "url": _redact_url(flow.request.pretty_url),
            "headers": _headers(flow.request.headers),
            "body": _decode(flow.request.content),
        },
        "response": None,
    }
    if flow.response is not None:
        record["response"] = {
            "status_code": flow.response.status_code,
            "headers": _headers(flow.response.headers),
            "body": _decode(flow.response.content),
        }
    return record


def response(flow: http.HTTPFlow) -> None:
    if not _interesting(flow):
        return
    _write_record(_record(flow))


def error(flow: http.HTTPFlow) -> None:
    # A flow that failed before its response completed (connection error, client abort, CLI closed mid-stream). The request
    # is kept with response null and the error text, so the trace still shows what was sent.
    if not _interesting(flow):
        return
    record = _record(flow)
    record["error"] = flow.error.msg if flow.error is not None else None
    _write_record(record)
