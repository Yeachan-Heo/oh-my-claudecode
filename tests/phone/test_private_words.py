"""Privacy check for the phone package.

Private words are kept here only as SHA-256 hashes of their lower-cased form, so this file does not reveal them. A text
is split into words (letters, digits and '-'). Each word is compared in lower case, and also at '-', '_' and camel case
boundaries. The check also looks for private paths ('/root/', '/srv/') and for 32-character hexadecimal voice ids. A
voice id is allowed only as the value of a voice key in a language file (scripts/phone/lang/*.json).

Missing scanned files are skipped. This file is not scanned: it holds the planted test words.
"""

import hashlib
import re
import tempfile
import unicodedata
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
SELF = Path(__file__).resolve()
SCANNED = (
    "scripts/phone",
    "scripts/phone-gate.mjs",
    "src/phone",
    "src/cli/commands/phone.ts",
    "tests/phone",
    "docs/PHONE.md",
)
PRIVATE_WORD_SHA256 = frozenset(
    {
        "167fdc0ba476ddfcc5f78d177915cc55ef7454ff0308c98ab4c18f8e60a56013",
        "1ea546dbd949b8ec50ac99c4e041ee6e2e2182d18f88e87b9539c46246908a07",
        "24bb6c171441849364f4d49a6fd14d2cbea62aa9c144698a573dd959f8d55cdc",
        "2ab819d8b9a45ec5e5e5e64cc11548d1c13c47b52fcb52dee13aedef74e2fc2e",
        "2c46bd113bb77cb067086d71007aa066b2cac2fa0b04ae00d7c1543fa364bcd5",
        "39c967ef901a2934ebc93ccedb62843768529dbd2e1646996948926f6a589f62",
        "46ca06fd7b44717e3b02551c4983cd58672f6a2ff3d2af4252dfb5ed41007cbd",
        "67e6e8344870dfeea7ce92ea5483cff0bfc865d3c4dfd075b140a2d9d577564c",
        "85ee1bb6fe5e74f8d5120e989788249ac3bd996df5e5a4d27411ca85f8b9b580",
        "8c77017146afafceefcca1883fb67654cb805373860a51b03e0a6d2ddb3675f1",
        "9b29d4791aab15a65cb0f0c982ab173591dd9dc8e1781f41e5df76d7ba2bda0f",
        "b6c41ddeade86d0141c7d5ad5a98a3fe24a214036a06ffca2bf1a3e7508c02bd",
        "cc54ea935078bdad1e8891379cdf5f6cd5ef06d63419323f55a5c209bd36ca94",
        "ccc68482d9e0eee0789e64c7674421076738f8836857ea89bcd0afb832bf3fc3",
        "dbd8345c78f7f554f756216a24917cd1f59e6e2c871e14cf599b59756956b613",
    }
)
PRIVATE_PATH_MARKERS = ("/root/", "/srv/")
VOICE_ID = re.compile(r"(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f])", re.IGNORECASE)
VOICE_KEY = re.compile(r'"(?:[A-Za-z]*[Vv]oice_?[Ii]d|voice)"\s*:')
LANGUAGE_DIR = "scripts/phone/lang/"
WORD_RUN = re.compile(r"[^\W_]+(?:-[^\W_]+)*")

PLANTED_WORD = "zwierzakzestestu"
PLANTED_SHA256 = "d257b28864549289bf52769664885412c30e0d3fb5d74e558c54815ab79a2c9b"
FAKE_VOICE_ID = "0123456789abcdef0123456789abcdef"


def sha256_of(word):
    return hashlib.sha256(word.encode("utf-8")).hexdigest()


def camel_parts(part):
    cuts = [0]
    for i in range(1, len(part)):
        prev, cur = part[i - 1], part[i]
        nxt = part[i + 1] if i + 1 < len(part) else ""
        if cur.isupper() and (prev.islower() or prev.isdigit() or (prev.isupper() and nxt.islower())):
            cuts.append(i)
    cuts.append(len(part))
    return [part[a:b] for a, b in zip(cuts, cuts[1:])]


def words(line):
    """Yield the lower-cased words of a line: each run of letters and digits joined by '-', then its parts."""
    for run in WORD_RUN.findall(unicodedata.normalize("NFC", line)):
        yield run.lower()
        for part in run.split("-"):
            for piece in camel_parts(part):
                yield piece.lower()


def scanned_files(root, scanned):
    for entry in scanned:
        path = root / entry
        if path.is_file():
            yield path
        elif path.is_dir():
            for child in sorted(path.rglob("*")):
                if child.is_file() and "__pycache__" not in child.relative_to(root).parts and child.suffix != ".pyc":
                    yield child


def line_findings(rel, line, hashes):
    if any(sha256_of(word) in hashes for word in words(line)):
        yield "private word"
    for marker in PRIVATE_PATH_MARKERS:
        if marker in line:
            yield f"private path {marker}"
    is_voice_setting = rel.startswith(LANGUAGE_DIR) and rel.endswith(".json") and VOICE_KEY.search(line)
    if VOICE_ID.search(line) and not is_voice_setting:
        yield "32-character hex id"


def find_findings(root, hashes=PRIVATE_WORD_SHA256, scanned=SCANNED, skip=SELF):
    findings = []
    for path in scanned_files(root, scanned):
        if skip is not None and path.resolve() == skip:
            continue
        rel = path.relative_to(root).as_posix()
        text = path.read_bytes().decode("utf-8", errors="replace")
        for number, line in enumerate(text.splitlines(), 1):
            for reason in line_findings(rel, line, hashes):
                findings.append(f"{rel}:{number}: {reason}")
    return findings


class PrivateWordsTest(unittest.TestCase):
    def test_repository_has_no_private_words_paths_or_voice_ids(self):
        self.assertEqual(find_findings(REPO), [])

    def test_words_split_at_hyphen_underscore_and_camel_case(self):
        found = set(words("Alfa-beta_gamma DeltaEpsilon HTMLParser"))
        self.assertTrue({"alfa-beta", "alfa", "beta", "gamma", "delta", "epsilon", "html", "parser"} <= found)

    def test_missing_scanned_files_are_skipped(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(find_findings(Path(tmp), skip=None), [])

    def test_planted_word_is_caught_in_plain_and_camel_case(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "scripts" / "phone").mkdir(parents=True)
            (root / "scripts" / "phone" / "planted.py").write_text(
                f"# {PLANTED_WORD}\ncamelCase{PLANTED_WORD.capitalize()}Test\n",
                encoding="utf-8",
            )
            findings = find_findings(root, hashes=PRIVATE_WORD_SHA256 | {PLANTED_SHA256}, skip=None)
            self.assertEqual(
                findings,
                ["scripts/phone/planted.py:1: private word", "scripts/phone/planted.py:2: private word"],
            )

    def test_planted_path_and_voice_id_are_caught_except_voice_key_in_language_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "scripts" / "phone" / "lang").mkdir(parents=True)
            (root / "scripts" / "phone" / "planted.py").write_text(
                f'PATH = "/root/x"\nVOICE = "{FAKE_VOICE_ID}"\n',
                encoding="utf-8",
            )
            (root / "scripts" / "phone" / "lang" / "pl.json").write_text(
                f'{{\n  "fishVoiceId": "{FAKE_VOICE_ID}"\n}}\n',
                encoding="utf-8",
            )
            findings = find_findings(root, skip=None)
            self.assertEqual(
                findings,
                [
                    "scripts/phone/planted.py:1: private path /root/",
                    "scripts/phone/planted.py:2: 32-character hex id",
                ],
            )


if __name__ == "__main__":
    unittest.main()
