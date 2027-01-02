"""Phone settings for the voice process.

Two sources, read once by load():
- the runtime file named by OMC_PHONE_RUNTIME, written by the TypeScript side (camelCase keys,
  snake_case attributes here; `from` is `from_` because it is a Python keyword);
- secrets from the environment, which the supervisor fills from secrets.env.

A missing or invalid setting stops the start with SystemExit. The message names the setting
and never carries its value. Secrets are excluded from repr().
"""

from __future__ import annotations

import json
import os
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from types import MappingProxyType
from typing import NoReturn

import lang

RUNTIME_ENV = "OMC_PHONE_RUNTIME"
SECRET_ENV = ("LIVEKIT_API_KEY", "LIVEKIT_API_SECRET", "OPENAI_API_KEY", "FISH_API_KEY")
SIP_PASSWORD_ENV = "OMC_PHONE_SIP_PASSWORD"  # optional: only trunk setup needs it


@dataclass(frozen=True, kw_only=True)
class PhoneConfig:
    account_id: str
    from_: str
    owner_number: str
    fish_voice_id: str
    language: str
    livekit_url: str
    port: int
    model: str
    session_model: str
    session_effort: str
    directories: tuple[str, ...]
    store_text: bool
    missed_call: bool
    incoming_call: bool = False
    keywords: tuple[str, ...]
    pronunciation: Mapping[str, str]
    trunk_id: str | None = None
    journal: str | None = None
    owner_name: str | None = None
    greeting: str | None = None
    address_form: str | None = None
    twilio_edge: str | None = None
    destination_country: str | None = None
    # Model settings of the phone.openaiModel, phone.openaiEffort, phone.claudeModel and phone.claudeEffort keys.
    # None means the model's default, which models.py names.
    openai_model: str | None = None
    openai_effort: str | None = None
    claude_model: str | None = None
    claude_effort: str | None = None
    livekit_api_key: str = field(repr=False)
    livekit_api_secret: str = field(repr=False)
    openai_api_key: str = field(repr=False)
    fish_api_key: str = field(repr=False)
    # Read only when the model is claude-api; None for every other model.
    anthropic_api_key: str | None = field(default=None, repr=False)
    sip_password: str | None = field(default=None, repr=False)


def _stop(problem: str, name: str) -> NoReturn:
    raise SystemExit(f"{problem} setting {name}")


def _key(parent: str, key: str) -> str:
    return f"{parent}.{key}" if parent else key


def _value(data: Mapping, key: str, parent: str = "") -> object:
    value = data.get(key)
    if value is None:
        _stop("missing", _key(parent, key))
    return value


def _str(data: Mapping, key: str, parent: str = "") -> str:
    value = _value(data, key, parent)
    if not isinstance(value, str) or not value.strip():
        _stop("invalid", _key(parent, key))
    return value


def _opt_str(data: Mapping, key: str) -> str | None:
    value = data.get(key)
    if value is None:
        return None
    if not isinstance(value, str) or not value.strip():
        _stop("invalid", key)
    return value


def _bool(data: Mapping, key: str) -> bool:
    value = _value(data, key)
    if not isinstance(value, bool):
        _stop("invalid", key)
    return value


def _flag(data: Mapping, key: str) -> bool:
    """A flag the runtime file may leave out: absent means False, as the TypeScript side reads it."""
    if key not in data:
        return False
    return _bool(data, key)


def _port(data: Mapping, key: str) -> int:
    value = _value(data, key)
    if not isinstance(value, int) or isinstance(value, bool) or not 1 <= value <= 65535:
        _stop("invalid", key)
    return value


def _str_list(data: Mapping, key: str) -> tuple[str, ...]:
    value = _value(data, key)
    if not isinstance(value, list) or not all(isinstance(item, str) and item.strip() for item in value):
        _stop("invalid", key)
    return tuple(value)


def _opt_str_list(data: Mapping, key: str) -> tuple[str, ...] | None:
    if data.get(key) is None:
        return None
    return _str_list(data, key)


def _str_map(data: Mapping, key: str) -> dict[str, str]:
    value = data.get(key)
    if value is None:
        return {}
    if not isinstance(value, dict) or not all(
        isinstance(k, str) and k and isinstance(v, str) and v for k, v in value.items()
    ):
        _stop("invalid", key)
    return dict(value)


def _read_runtime(env: Mapping[str, str]) -> dict:
    path = env.get(RUNTIME_ENV, "").strip()
    if not path:
        raise SystemExit(f"missing environment setting {RUNTIME_ENV}")
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        # Raised without the cause: the path and the file's text stay out of the message.
        raise SystemExit(f"unreadable file named by {RUNTIME_ENV}") from None
    if not isinstance(data, dict):
        raise SystemExit(f"invalid file named by {RUNTIME_ENV}")
    return data


def _secret(env: Mapping[str, str], name: str) -> str:
    value = env.get(name, "")
    if not value.strip():
        raise SystemExit(f"missing environment setting {name}")
    return value


def load(env: Mapping[str, str] = os.environ) -> PhoneConfig:
    runtime = _read_runtime(env)
    model = _str(runtime, "model")
    language = _str(runtime, "language")
    try:
        pack = lang.load(language)
    except ValueError as exc:
        raise SystemExit(f"invalid setting language: {exc}") from None
    session = _value(runtime, "session")
    if not isinstance(session, dict):
        _stop("invalid", "session")

    # Keywords replace the pack's defaults when the file has them; pronunciation adds to the pack's map.
    keywords = _opt_str_list(runtime, "keywords")
    pronunciation = dict(pack.pronunciation)
    pronunciation.update(_str_map(runtime, "pronunciation"))

    missed_call = _bool(runtime, "missedCall")
    incoming_call = _flag(runtime, "incomingCall")
    if incoming_call and missed_call:
        raise SystemExit("settings incomingCall and missedCall cannot both be on")

    sip_password = env.get(SIP_PASSWORD_ENV, "")
    return PhoneConfig(
        account_id=_str(runtime, "accountId"),
        from_=_str(runtime, "from"),
        owner_number=_str(runtime, "ownerNumber"),
        fish_voice_id=_str(runtime, "fishVoiceId"),
        language=language,
        livekit_url=_str(runtime, "livekitUrl"),
        port=_port(runtime, "port"),
        model=model,
        session_model=_str(session, "model", "session"),
        session_effort=_str(session, "effort", "session"),
        directories=_str_list(runtime, "directories"),
        store_text=_bool(runtime, "storeText"),
        missed_call=missed_call,
        incoming_call=incoming_call,
        keywords=keywords if keywords is not None else pack.keywords,
        pronunciation=MappingProxyType(pronunciation),
        trunk_id=_opt_str(runtime, "trunkId"),
        journal=_opt_str(runtime, "journal"),
        owner_name=_opt_str(runtime, "ownerName"),
        greeting=_opt_str(runtime, "greeting"),
        address_form=_opt_str(runtime, "addressForm"),
        twilio_edge=_opt_str(runtime, "twilioEdge"),
        destination_country=_opt_str(runtime, "destinationCountry"),
        openai_model=_opt_str(runtime, "openaiModel"),
        openai_effort=_opt_str(runtime, "openaiEffort"),
        claude_model=_opt_str(runtime, "claudeModel"),
        claude_effort=_opt_str(runtime, "claudeEffort"),
        livekit_api_key=_secret(env, "LIVEKIT_API_KEY"),
        livekit_api_secret=_secret(env, "LIVEKIT_API_SECRET"),
        openai_api_key=_secret(env, "OPENAI_API_KEY"),
        fish_api_key=_secret(env, "FISH_API_KEY"),
        anthropic_api_key=_secret(env, "ANTHROPIC_API_KEY") if model == "claude-api" else None,
        sip_password=sip_password or None,
    )
