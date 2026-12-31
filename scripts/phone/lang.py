"""Language packs: every sentence the phone says, its word lists and its pronunciation map.

A pack is `lang/<code>.json`, where `<code>` is the language part of the BCP 47 tag
(`pl-PL` -> `pl`). Top-level keys of a pack:

- `verified`: false until a native speaker has listened to the sentences.
- `texts`: sentence key -> sentence. A sentence may hold `{field}` placeholders, filled
  by `Language.text(key, **fields)`. Only the placeholders are data; the rest is verbatim.
- `voicemail_phrases`, `greeting_words`, `stop_words`: whole-word phrases, matched
  case-insensitively by the agent.
- `keywords`: default words for the transcriber hint; `phone.keywords` replaces them.
- `pronunciation`: whole-word key -> spoken form. The voice process does the matching; the pack
  lists the spellings it must catch. `phone.pronunciation` adds to it and overrides it.

Both packs must have the same top-level keys, the same `texts` keys, the same placeholders
per text key and the same `pronunciation` keys. tests/phone/test_config_lang.py checks it.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from types import MappingProxyType
from typing import Mapping

PACK_DIR = Path(__file__).resolve().parent / "lang"
SUPPORTED = tuple(sorted(path.stem for path in PACK_DIR.glob("*.json")))


@dataclass(frozen=True)
class Language:
    code: str
    verified: bool
    texts: Mapping[str, str]
    voicemail_phrases: tuple[str, ...]
    greeting_words: tuple[str, ...]
    stop_words: tuple[str, ...]
    keywords: tuple[str, ...]
    pronunciation: Mapping[str, str]

    def text(self, key: str, **fields: str) -> str:
        """Returns sentence `key` with its placeholders filled from `fields`.

        KeyError names the key when it is unknown, and the field when a placeholder has no value.
        """
        if key not in self.texts:
            raise KeyError(f"no text {key!r} in pack {self.code!r}")
        try:
            return self.texts[key].format(**fields)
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
    return Language(
        code=code,
        verified=bool(data["verified"]),
        texts=MappingProxyType(dict(data["texts"])),
        voicemail_phrases=tuple(data["voicemail_phrases"]),
        greeting_words=tuple(data["greeting_words"]),
        stop_words=tuple(data["stop_words"]),
        keywords=tuple(data["keywords"]),
        pronunciation=MappingProxyType(dict(data["pronunciation"])),
    )
