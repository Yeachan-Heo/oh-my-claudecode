"""Phone number comparison.

A number from LiveKit, metadata or config can be spelled several ways. A Polish number
(+48 and nine digits) can also be written as 48XXXXXXXXX or XXXXXXXXX. Any other country
is compared as the full E.164 number only, so a German number never matches a Polish
number by its last digits.
"""

from __future__ import annotations

import re

_SEPARATORS = re.compile(r"[\s\-()]")
_POLISH_NATIONAL = re.compile(r"[0-9]{9}")
# Country code 48 is Poland only, so it always comes with nine national digits.
_POLISH_FULL = re.compile(r"48[0-9]{9}")
_E164_DIGITS = re.compile(r"[1-9][0-9]{7,14}")


def _canonical(number: str) -> str | None:
    """Full E.164 number with '+', or None when the spelling matches no supported form."""
    compact = _SEPARATORS.sub("", number)
    if compact.startswith("+"):
        digits = compact[1:]
        if digits.startswith("48"):
            return compact if _POLISH_FULL.fullmatch(digits) else None
        return compact if _E164_DIGITS.fullmatch(digits) else None
    if _POLISH_NATIONAL.fullmatch(compact):
        return "+48" + compact
    if _POLISH_FULL.fullmatch(compact):
        return "+" + compact
    return None


def variants(number: str) -> list[str]:
    """Spellings of one number: +48, 48 and national digits for Polish; the E.164 form otherwise."""
    canonical = _canonical(number)
    if canonical is None:
        # The number itself must not reach the message, because messages can end up in logs.
        raise ValueError("number is neither E.164 nor Polish")
    if canonical.startswith("+48"):
        national = canonical[3:]
        return [canonical, f"48{national}", national]
    return [canonical]


def is_owner(number: str | None, owner: str) -> bool:
    """Whether the caller's number is the owner's number. Empty or hidden caller numbers are False."""
    owner_canonical = _canonical(owner)
    if owner_canonical is None:
        # A bad configuration is not a bad caller: never let it pass silently.
        raise ValueError("owner number: bad format")
    if not number:
        return False
    return _canonical(number) == owner_canonical
