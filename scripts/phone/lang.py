"""Language packs: every sentence the phone says, its word lists and its pronunciation map.

A pack is `lang/<code>.json`, where `<code>` is the language part of the BCP 47 tag
(`pl-PL` -> `pl`). Top-level keys of a pack:

- `verified`: false until a native speaker has listened to the sentences.
- `texts`: sentence key -> sentence. A sentence may hold `{field}` placeholders, filled
  by `Language.text(key, **fields)`. Only the placeholders are data; the rest is verbatim.
  `{field:unit}` takes an int and prints it followed by the noun of `unit` for that count.
- `plural`: non-empty list of rules that pick a form for a count. The first rule whose conditions
  hold wins, so the last rule has no conditions. Conditions: `equals` (the count is in the list),
  `mod10` (the count's last digit is in the list), `mod100_not` (the count's last two digits are not
  in the list). A language without plural forms has one rule: `{"form": "other"}`.
- `units`: unit name -> {form: noun}. Each unit has a noun for every form of `plural`.
- `voicemail_phrases`, `greeting_words`, `stop_words`: whole-word phrases, matched
  case-insensitively by the agent.
- `keywords`: default words for the transcriber hint; `phone.keywords` replaces them.
- `consent_words`, `consent_addons`: non-empty lists of non-blank words. Consent is decided from them,
  so a pack without them is a load error, never a default.
- `pronunciation`: whole-word key -> spoken form. The voice process does the matching; the pack
  lists the spellings it must catch. `phone.pronunciation` adds to it and overrides it.

Both packs must have the same top-level keys, the same `texts` keys, the same placeholders
per text key, the same unit names and the same `pronunciation` keys. tests/phone/test_config_lang.py
checks it.
"""

from __future__ import annotations

import json
import string
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from types import MappingProxyType
from typing import Any, Mapping

PACK_DIR = Path(__file__).resolve().parent / "lang"
SUPPORTED = tuple(sorted(path.stem for path in PACK_DIR.glob("*.json")))


@dataclass(frozen=True)
class PluralRule:
    """One row of a pack's `plural`: the form it names and the counts it matches."""

    form: str
    equals: frozenset[int] | None
    mod10: frozenset[int] | None
    mod100_not: frozenset[int] | None

    def matches(self, count: int) -> bool:
        if self.equals is not None and count not in self.equals:
            return False
        if self.mod10 is not None and count % 10 not in self.mod10:
            return False
        return self.mod100_not is None or count % 100 not in self.mod100_not


class _Filler(string.Formatter):
    """`str.format` plus `{field:unit}`: prints the int, then its noun in the form the count takes."""

    def __init__(self, plural: tuple[PluralRule, ...], units: Mapping[str, Mapping[str, str]]) -> None:
        super().__init__()
        self._plural = plural
        self._units = units

    def format_field(self, value: Any, format_spec: str) -> str:
        if not format_spec:
            return super().format_field(value, format_spec)
        if isinstance(value, bool) or not isinstance(value, int):
            raise TypeError(f"unit {format_spec!r} needs an int, got {type(value).__name__}")
        form = next(rule.form for rule in self._plural if rule.matches(abs(value)))
        return f"{value} {self._units[format_spec][form]}"


@dataclass(frozen=True)
class Language:
    code: str
    verified: bool
    texts: Mapping[str, str]
    voicemail_phrases: tuple[str, ...]
    greeting_words: tuple[str, ...]
    stop_words: tuple[str, ...]
    keywords: tuple[str, ...]
    consent_words: tuple[str, ...]
    consent_addons: tuple[str, ...]
    pronunciation: Mapping[str, str]
    plural: tuple[PluralRule, ...]
    units: Mapping[str, Mapping[str, str]]

    def text(self, key: str, **fields: str) -> str:
        """Returns sentence `key` with its placeholders filled from `fields`.

        `{field:unit}` takes an int and renders it with the noun of `unit` for that count.
        KeyError names the key when it is unknown, and the field when a placeholder has no value.
        """
        if key not in self.texts:
            raise KeyError(f"no text {key!r} in pack {self.code!r}")
        try:
            return _Filler(self.plural, self.units).format(self.texts[key], **fields)
        except KeyError as exc:
            raise KeyError(f"text {key!r} needs field {exc.args[0]!r}") from None


def code_for(language: str) -> str:
    """'pl-PL' -> 'pl', 'en-US' -> 'en'. Raises ValueError with the allowed codes otherwise."""
    code = language.split("-", 1)[0].lower()
    if code not in SUPPORTED:
        raise ValueError(f"unsupported language; allowed: {', '.join(SUPPORTED)}")
    return code


@lru_cache(maxsize=None)
def load(language: str) -> Language:
    """Loads the pack for a language tag. Packs are read once per process."""
    code = code_for(language)
    data = json.loads((PACK_DIR / f"{code}.json").read_text(encoding="utf-8"))
    return _from_data(code, data)


def _from_data(code: str, data: Mapping[str, Any]) -> Language:
    """Builds a pack from its parsed JSON. A missing or empty consent list, a bad plural rule, a unit
    without a noun for every plural form, or a text naming an unknown unit raises ValueError."""
    plural = _plural_rules(code, data)
    units = _units(code, data, plural)
    texts = MappingProxyType(dict(data["texts"]))
    _check_text_units(code, texts, units)
    return Language(
        code=code,
        verified=bool(data["verified"]),
        texts=texts,
        plural=plural,
        units=units,
        voicemail_phrases=tuple(data["voicemail_phrases"]),
        greeting_words=tuple(data["greeting_words"]),
        stop_words=tuple(data["stop_words"]),
        keywords=tuple(data["keywords"]),
        consent_words=_word_list(code, data, "consent_words"),
        consent_addons=_word_list(code, data, "consent_addons"),
        pronunciation=MappingProxyType(dict(data["pronunciation"])),
    )


def _word_list(code: str, data: Mapping[str, Any], key: str) -> tuple[str, ...]:
    words = data.get(key)
    if not isinstance(words, list) or not words or not all(isinstance(w, str) and w.strip() for w in words):
        raise ValueError(f"pack {code!r} needs a non-empty list of non-blank words in {key!r}")
    return tuple(words)


_PLURAL_KEYS = frozenset({"form", "equals", "mod10", "mod100_not"})


def _plural_rules(code: str, data: Mapping[str, Any]) -> tuple[PluralRule, ...]:
    rows = data.get("plural")
    if not isinstance(rows, list) or not rows:
        raise ValueError(f"pack {code!r} needs a non-empty list of rules in 'plural'")
    rules = []
    for row in rows:
        form = row.get("form") if isinstance(row, dict) else None
        if not isinstance(form, str) or not form.strip() or not set(row) <= _PLURAL_KEYS:
            raise ValueError(f"pack {code!r} has a plural rule without a form or with an unknown field")
        equals, mod10, mod100_not = (_counts(code, row, key) for key in ("equals", "mod10", "mod100_not"))
        rules.append(PluralRule(form, equals, mod10, mod100_not))
    last = rules[-1]
    if last.equals is not None or last.mod10 is not None or last.mod100_not is not None:
        raise ValueError(f"pack {code!r}: the last plural rule must have no conditions")
    return tuple(rules)


def _counts(code: str, row: Mapping[str, Any], key: str) -> frozenset[int] | None:
    if key not in row:
        return None
    values = row[key]
    if not isinstance(values, list) or not values or not all(type(v) is int for v in values):
        raise ValueError(f"pack {code!r} needs a non-empty list of whole numbers in plural {key!r}")
    return frozenset(values)


def _units(code: str, data: Mapping[str, Any], plural: tuple[PluralRule, ...]) -> Mapping[str, Mapping[str, str]]:
    table = data.get("units")
    if not isinstance(table, dict) or not table:
        raise ValueError(f"pack {code!r} needs a non-empty object of units in 'units'")
    forms = {rule.form for rule in plural}
    units = {}
    for name, nouns in table.items():
        if (
            not isinstance(nouns, dict)
            or set(nouns) != forms
            or not all(isinstance(noun, str) and noun.strip() for noun in nouns.values())
        ):
            raise ValueError(f"pack {code!r} needs unit {name!r} with a non-blank noun for each plural form")
        units[name] = MappingProxyType(dict(nouns))
    return MappingProxyType(units)


def _check_text_units(code: str, texts: Mapping[str, str], units: Mapping[str, Mapping[str, str]]) -> None:
    for key, template in texts.items():
        for _, _, spec, _ in string.Formatter().parse(template):
            if spec and spec not in units:
                raise ValueError(f"text {key!r} in pack {code!r} names unknown unit {spec!r}")
