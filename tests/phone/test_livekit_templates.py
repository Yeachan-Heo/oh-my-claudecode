"""Tests for the self-hosted LiveKit templates in scripts/phone/livekit.

The files are read as plain text; no YAML or Docker parser is used.
Run from the repository root: python3 -m unittest discover tests/phone
"""

from __future__ import annotations

import os
import re
import unittest

LIVEKIT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "scripts", "phone", "livekit")

COMPOSE = "compose.yaml"
LIVEKIT_TPL = "livekit.yaml.tpl"
SIP_TPL = "sip.yaml.tpl"
REDIS_TPL = "redis.conf.tpl"

ALL_FILES = (COMPOSE, LIVEKIT_TPL, SIP_TPL, REDIS_TPL)
EXPECTED_SYMBOLS = {
    COMPOSE: set(),
    LIVEKIT_TPL: {"API_KEY", "API_SECRET", "REDIS_PASSWORD"},
    SIP_TPL: {"API_KEY", "API_SECRET", "REDIS_PASSWORD"},
    REDIS_TPL: {"REDIS_PASSWORD"},
}
SERVICE_IMAGES = {
    "omc-phone-redis": "redis:",
    "omc-phone-livekit": "livekit/livekit-server:",
    "omc-phone-sip": "livekit/sip:",
}
PINNED_TAG = re.compile(r"^v?\d+\.\d+\.\d+(-alpine)?$")
PLACEHOLDER = re.compile(r"\{\{(.*?)\}\}")
# The only variables compose may use; src/phone/livekit.ts sets them to the owner of the files.
OWNER_VARIABLES = {"OMC_PHONE_UID", "OMC_PHONE_GID"}


def read(name):
    with open(os.path.join(LIVEKIT_DIR, name), encoding="utf-8") as handle:
        return handle.read()


def uncommented(text):
    """The text without its comment lines: a comment may say what the rendered files are called."""
    return "\n".join(line for line in text.splitlines() if not line.lstrip().startswith("#"))


def service_blocks(compose_text):
    """Map each service name to its block text, using the two-space indentation of compose."""
    blocks = {}
    current = None
    in_services = False
    for line in compose_text.splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        if line == "services:":
            in_services = True
            continue
        if not line.startswith(" "):
            in_services = False
            current = None
            continue
        if in_services:
            match = re.match(r"^  ([A-Za-z0-9_.-]+):$", line)
            if match:
                current = match.group(1)
                blocks[current] = []
                continue
        if current is not None:
            blocks[current].append(line)
    return {name: "\n".join(lines) for name, lines in blocks.items()}


def value_of(text, key):
    """Return the scalar value of a `key: value` line, with surrounding quotes removed."""
    match = re.search(r"^\s*" + re.escape(key) + r":\s*(.+?)\s*$", text, re.MULTILINE)
    if match is None:
        return None
    return match.group(1).strip('"')


class ComposeTest(unittest.TestCase):
    def setUp(self):
        self.compose = read(COMPOSE)
        self.services = service_blocks(self.compose)

    def test_no_floating_latest_tag_anywhere(self):
        for name in ALL_FILES:
            with self.subTest(file=name):
                self.assertIsNone(re.search(r"\blatest\b", read(name), re.IGNORECASE))

    def test_exactly_the_three_services(self):
        self.assertEqual(set(self.services), set(SERVICE_IMAGES))

    def test_images_are_pinned_to_the_expected_repository(self):
        for name, repository in SERVICE_IMAGES.items():
            with self.subTest(service=name):
                image = value_of(self.services[name], "image")
                self.assertTrue(image.startswith(repository), image)
                tag, _, digest = image[len(repository):].partition("@")
                self.assertRegex(tag, PINNED_TAG)
                self.assertRegex(digest, r"^sha256:[0-9a-f]{64}$")

    def test_host_network_in_every_service(self):
        for name in SERVICE_IMAGES:
            with self.subTest(service=name):
                self.assertEqual(value_of(self.services[name], "network_mode"), "host")

    def test_restart_unless_stopped_in_every_service(self):
        for name in SERVICE_IMAGES:
            with self.subTest(service=name):
                self.assertEqual(value_of(self.services[name], "restart"), "unless-stopped")

    def test_container_names(self):
        for name in SERVICE_IMAGES:
            with self.subTest(service=name):
                self.assertEqual(value_of(self.services[name], "container_name"), name)

    def test_no_published_ports_with_host_network(self):
        self.assertIsNone(re.search(r"^\s*ports:", self.compose, re.MULTILINE))

    def test_config_mounts_are_read_only_and_use_rendered_names(self):
        mounts = {
            "omc-phone-redis": "./redis.conf:/usr/local/etc/redis/redis.conf:ro",
            "omc-phone-livekit": "./livekit.yaml:/etc/livekit.yaml:ro",
            "omc-phone-sip": "./sip.yaml:/etc/sip.yaml:ro",
        }
        for name, mount in mounts.items():
            with self.subTest(service=name):
                self.assertIn("- " + mount, self.services[name])

    def test_only_the_redis_data_folder_is_writable(self):
        binds = [line.strip() for line in self.compose.splitlines() if re.match(r"^\s+- \./", line)]
        self.assertEqual(len(binds), 4)
        self.assertEqual([bind for bind in binds if not bind.endswith(":ro")], ["- ./redis-data:/data"])

    def test_compose_reads_only_the_owner_ids(self):
        self.assertEqual(set(re.findall(r"\$\{(\w+)", self.compose)), OWNER_VARIABLES)
        self.assertIsNone(re.search(r"\$(?!\{)", self.compose))

    def test_every_owner_id_is_required_with_a_message(self):
        required = re.findall(r"\$\{\w+:\?[^}]+\}", self.compose)
        self.assertEqual(len(required), len(re.findall(r"\$\{", self.compose)))

    def test_every_service_runs_as_the_owner(self):
        user = r'(?m)^    user: "\$\{OMC_PHONE_UID:\?[^}]+\}:\$\{OMC_PHONE_GID:\?[^}]+\}"$'
        for name in SERVICE_IMAGES:
            with self.subTest(service=name):
                self.assertRegex(self.services[name], user)

    def test_password_never_in_command_arguments(self):
        for name in SERVICE_IMAGES:
            with self.subTest(service=name):
                block = self.services[name]
                command = [line for line in block.splitlines() if "command:" in line]
                for line in command:
                    self.assertNotRegex(line, r"(?i)password|requirepass|\{\{")

    def test_redis_data_is_a_host_folder_not_a_named_volume(self):
        self.assertIn("- ./redis-data:/data", self.services["omc-phone-redis"])
        self.assertIsNone(re.search(r"(?m)^volumes:", self.compose))


class TemplatesTest(unittest.TestCase):
    def test_placeholders_are_exactly_the_expected_symbols(self):
        for name in ALL_FILES:
            with self.subTest(file=name):
                text = read(name)
                self.assertEqual(set(PLACEHOLDER.findall(text)), EXPECTED_SYMBOLS[name])

    def test_no_malformed_or_other_placeholders(self):
        for name in ALL_FILES:
            with self.subTest(file=name):
                text = read(name)
                self.assertEqual(text.count("{{"), len(PLACEHOLDER.findall(text)))
                self.assertEqual(text.count("}}"), len(PLACEHOLDER.findall(text)))
                # A single brace pair only: the {{NAME}} placeholders contain one, and are not other placeholders.
                self.assertIsNone(re.search(r"(?<!\{)\{[A-Z_]+\}(?!\})", text))
                if name != COMPOSE:
                    self.assertNotIn("${", text)

    def test_redis_listens_on_loopback_only(self):
        text = read(REDIS_TPL)
        self.assertEqual(re.findall(r"(?m)^bind\s+(.+)$", text), ["127.0.0.1"])
        self.assertIsNone(re.search(r"0\.0\.0\.0|::", text))
        self.assertRegex(text, r"(?m)^port 6379$")

    def test_livekit_and_sip_reach_redis_on_loopback(self):
        for name in (LIVEKIT_TPL, SIP_TPL):
            with self.subTest(file=name):
                self.assertEqual(value_of(read(name), "address"), "127.0.0.1:6379")

    def test_api_binds_to_loopback_only(self):
        self.assertRegex(read(LIVEKIT_TPL), r"(?m)^bind_addresses:\n  - 127\.0\.0\.1$")

    def test_redis_password_comes_from_the_config_file(self):
        self.assertRegex(read(REDIS_TPL), r'(?m)^requirepass "\{\{REDIS_PASSWORD\}\}"$')
        for name in (LIVEKIT_TPL, SIP_TPL):
            with self.subTest(file=name):
                self.assertRegex(read(name), r'(?m)^  password: "\{\{REDIS_PASSWORD\}\}"$')

    def test_redis_persists_to_the_data_directory(self):
        text = read(REDIS_TPL)
        self.assertRegex(text, r"(?m)^dir /data$")
        self.assertRegex(text, r"(?m)^appendonly yes$")

    def test_port_values_are_exactly_the_expected_set(self):
        livekit = {
            key: value_of(read(LIVEKIT_TPL), key)
            for key in ("port", "tcp_port", "port_range_start", "port_range_end")
        }
        sip = {key: value_of(read(SIP_TPL), key) for key in ("sip_port", "rtp_port")}
        self.assertEqual(
            livekit,
            {"port": "7880", "tcp_port": "7881", "port_range_start": "50000", "port_range_end": "50100"},
        )
        self.assertEqual(sip, {"sip_port": "5060", "rtp_port": "10000-10500"})

    def test_compose_names_the_rendered_files_not_templates(self):
        self.assertNotRegex(uncommented(read(COMPOSE)), r"\.tpl")
        for rendered in ("livekit.yaml", "sip.yaml", "redis.conf"):
            with self.subTest(file=rendered):
                self.assertIn("./" + rendered + ":", read(COMPOSE))


if __name__ == "__main__":
    unittest.main()
