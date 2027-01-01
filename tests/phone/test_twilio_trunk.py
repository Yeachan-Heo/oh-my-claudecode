"""Tests for twilio_trunk.py. Run from the repository root: python3 -m unittest discover tests/phone"""

from __future__ import annotations

import base64
import dataclasses
import os
import re
import sys
import unittest
import urllib.error
import urllib.parse
import urllib.request
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "scripts", "phone"))

import config  # noqa: E402
import twilio_trunk  # noqa: E402

OWNER = "+48500100200"
STRANGER = "+48600300400"
OTHER = "+48700500600"
SID = "AC-test-account"
PASSWORD = "Test-password-1aA1"
ACCOUNT = f"https://api.twilio.com/2010-04-01/Accounts/{SID}"
TRUNKS = twilio_trunk.TRUNKS_URL
# Captured before any test patches them: the tests that exercise the real HTTP and import code.
REAL_HTTP = twilio_trunk._http
REAL_LIVEKIT_API = twilio_trunk._livekit_api


def make_config(**changes) -> config.PhoneConfig:
    base = config.PhoneConfig(
        account_id=SID,
        from_=STRANGER,
        owner_number=OWNER,
        fish_voice_id="test-voice-id",
        language="pl-PL",
        livekit_url="wss://livekit.test.example",
        port=8092,
        model="agent",
        session_model="test-model",
        session_effort="low",
        directories=("projects/test",),
        store_text=True,
        missed_call=False,
        keywords=("OMC",),
        pronunciation={},
        livekit_api_key="test-livekit-key",
        livekit_api_secret="test-livekit-secret",
        openai_api_key="test-openai-key",
        fish_api_key="test-fish-key",
    )
    return dataclasses.replace(base, **changes)


PAGE_SIZE = 2  # small, so that a few resources already fill more than one page


def _find(items: list[dict], sid: str) -> dict:
    return next(item for item in items if item["sid"] == sid)


class FakeTwilio:
    """Keeps Twilio's resources in memory and answers the URLs that twilio_trunk builds."""

    def __init__(self, numbers=(STRANGER,)) -> None:
        self.numbers = [{"phone_number": number} for number in numbers]
        self.lists: list[dict] = []  # sid, friendly_name
        self.credentials: list[dict] = []  # sid, list, username, password
        self.trunks: list[dict] = []  # sid, friendly_name, domain_name, lists
        self.calls: list[tuple[str, str]] = []  # (method, url), for checks that no secret is in a URL
        self.seq = 0

    def _new(self, prefix: str) -> str:
        self.seq += 1
        return f"{prefix}{self.seq}"

    def __call__(self, sid: str, method: str, url: str, fields: dict | None = None) -> dict:
        assert sid == SID
        self.calls.append((method, url))
        fields = fields or {}
        path, _, query = url.partition("?")
        params = dict(urllib.parse.parse_qsl(query))
        if path.startswith(TRUNKS):
            return self._trunking(method, path[len(TRUNKS) :], fields, params)
        assert path.startswith(ACCOUNT), path
        return self._account(method, path[len(ACCOUNT) :], fields, params)

    def _page(self, items: list[dict], key: str, path: str, trunking: bool, params: dict) -> dict:
        """One page of a list, with a link to the next page in the form that API uses."""
        number = int(params.get("Page", "0"))
        start = number * PAGE_SIZE
        reply: dict = {key: items[start : start + PAGE_SIZE]}
        if start + PAGE_SIZE < len(items):
            query = f"?PageSize={PAGE_SIZE}&Page={number + 1}"
            if trunking:
                reply["meta"] = {"next_page_url": f"{TRUNKS}{path}{query}"}
            else:
                reply["next_page_uri"] = f"/2010-04-01/Accounts/{SID}{path}{query}"
        return reply

    def _account(self, method: str, path: str, fields: dict, params: dict) -> dict:
        if path == "/IncomingPhoneNumbers.json":
            return self._page(self.numbers, "incoming_phone_numbers", path, False, params)
        if path == "/SIP/CredentialLists.json":
            if method == "POST":
                item = {"sid": self._new("CL"), "friendly_name": fields["FriendlyName"]}
                self.lists.append(item)
                return item
            return self._page(self.lists, "credential_lists", path, False, params)
        match = re.fullmatch(r"/SIP/CredentialLists/(\w+)\.json", path)
        if match and method == "DELETE":
            self.lists = [x for x in self.lists if x["sid"] != match.group(1)]
            self.credentials = [c for c in self.credentials if c["list"] != match.group(1)]
            return {}
        match = re.fullmatch(r"/SIP/CredentialLists/(\w+)/Credentials\.json", path)
        if match:
            list_sid = match.group(1)
            if method == "POST":
                item = {
                    "sid": self._new("CR"),
                    "list": list_sid,
                    "username": fields["Username"],
                    "password": fields["Password"],
                }
                self.credentials.append(item)
                return item
            listed = [c for c in self.credentials if c["list"] == list_sid]
            return self._page(listed, "credentials", path, False, params)
        match = re.fullmatch(r"/SIP/CredentialLists/(\w+)/Credentials/(\w+)\.json", path)
        if match:
            entry = _find(self.credentials, match.group(2))
            if method == "POST":
                entry["password"] = fields["Password"]
                return entry
            if method == "DELETE":
                self.credentials.remove(entry)
                return {}
        raise AssertionError(f"unexpected {method} {path}")

    def _trunking(self, method: str, path: str, fields: dict, params: dict) -> dict:
        if path == "":
            if method == "POST":
                item = {
                    "sid": self._new("TK"),
                    "friendly_name": fields["FriendlyName"],
                    "domain_name": fields["DomainName"],
                    "lists": [],
                }
                self.trunks.append(item)
                return item
            return self._page(self.trunks, "trunks", path, True, params)
        match = re.fullmatch(r"/(\w+)", path)
        if match and method == "DELETE":
            self.trunks = [t for t in self.trunks if t["sid"] != match.group(1)]
            return {}
        match = re.fullmatch(r"/(\w+)/CredentialLists", path)
        if match:
            trunk = _find(self.trunks, match.group(1))
            if method == "POST":
                trunk["lists"].append(fields["CredentialListSid"])
                return {}
            attached = [x for x in self.lists if x["sid"] in trunk["lists"]]
            return self._page(attached, "credential_lists", path, True, params)
        raise AssertionError(f"unexpected {method} {path}")


class FakeSip:
    """Stands in for the LiveKit SIP service. Trunks are kept as the SDK objects would be."""

    def __init__(self) -> None:
        self.trunks: list[SimpleNamespace] = []
        self.client_args: dict = {}
        self.fail_create = False
        self.fail_delete = False
        self.log: list[str] = []  # "create" and "delete <id>", in the order they were asked
        self.seq = 0

    async def list_outbound_trunk(self, request) -> SimpleNamespace:
        return SimpleNamespace(items=list(self.trunks))

    async def delete_trunk(self, request) -> None:
        self.log.append(f"delete {request.sip_trunk_id}")
        if self.fail_delete:
            raise RuntimeError(f"refused {PASSWORD}")
        self.trunks = [t for t in self.trunks if t.sip_trunk_id != request.sip_trunk_id]

    async def create_outbound_trunk(self, request) -> SimpleNamespace:
        self.log.append("create")
        if self.fail_create:
            raise RuntimeError(f"rejected {PASSWORD}")
        self.seq += 1
        info = request.trunk
        info.sip_trunk_id = f"ST{self.seq}"
        self.trunks.append(info)
        return info


def fake_livekit_api(sip: FakeSip) -> SimpleNamespace:
    class FakeClient:
        def __init__(self, **kwargs) -> None:
            sip.client_args = kwargs

        async def __aenter__(self) -> SimpleNamespace:
            return SimpleNamespace(sip=sip)

        async def __aexit__(self, *exc) -> None:
            return None

    def request(**kwargs) -> SimpleNamespace:
        return SimpleNamespace(**kwargs)

    return SimpleNamespace(
        LiveKitAPI=FakeClient,
        ListSIPOutboundTrunkRequest=request,
        DeleteSIPTrunkRequest=request,
        CreateSIPOutboundTrunkRequest=request,
        SIPOutboundTrunkInfo=request,
        SIPTransport=SimpleNamespace(SIP_TRANSPORT_TCP="TCP"),
    )


class TrunkTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.twilio = FakeTwilio()
        self.sip = FakeSip()
        patches = (
            mock.patch.object(twilio_trunk, "_http", self.twilio),
            mock.patch.object(twilio_trunk, "_livekit_api", return_value=fake_livekit_api(self.sip)),
            mock.patch.dict(os.environ, {twilio_trunk.TOKEN_ENV: "test-token"}),
        )
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

    def seed_foreign(self) -> None:
        """Resources with other names, which ensure and remove must leave alone."""
        self.twilio.lists.append({"sid": "CLx", "friendly_name": "omc-wlasciciel"})
        self.twilio.credentials.append(
            {"sid": "CRx", "list": "CLx", "username": "other-user", "password": "other-pass"}
        )
        self.twilio.trunks.append(
            {
                "sid": "TKx",
                "friendly_name": "other",
                "domain_name": "other.pstn.twilio.com",
                "lists": ["CLx"],
            }
        )
        self.sip.trunks.append(
            SimpleNamespace(
                sip_trunk_id="STx",
                name="other-livekit",
                address="other.pstn.twilio.com",
                numbers=[],
                auth_username="other-user",
                auth_password="other-pass",
                transport="TCP",
            )
        )

    async def test_ensure_creates_both_trunks_with_the_password(self):
        trunk_id = await twilio_trunk.ensure(make_config(), PASSWORD)

        self.assertEqual(len(self.twilio.trunks), 1)
        trunk = self.twilio.trunks[0]
        self.assertEqual(trunk["friendly_name"], "omc-phone")
        self.assertEqual(len(trunk["lists"]), 1)
        self.assertEqual(_find(self.twilio.lists, trunk["lists"][0])["friendly_name"], "omc-phone")
        self.assertEqual(
            [(c["username"], c["password"]) for c in self.twilio.credentials],
            [("omc-phone", PASSWORD)],
        )

        self.assertEqual(len(self.sip.trunks), 1)
        livekit = self.sip.trunks[0]
        self.assertEqual(livekit.sip_trunk_id, trunk_id)
        self.assertEqual(livekit.name, "omc-phone-twilio")
        self.assertEqual(livekit.address, trunk["domain_name"])
        self.assertEqual(livekit.numbers, [STRANGER])
        self.assertEqual(livekit.transport, "TCP")
        self.assertEqual(livekit.auth_username, "omc-phone")
        self.assertEqual(livekit.auth_password, PASSWORD)
        self.assertEqual(
            self.sip.client_args,
            {
                "url": "wss://livekit.test.example",
                "api_key": "test-livekit-key",
                "api_secret": "test-livekit-secret",
            },
        )
        self.assertFalse(any(PASSWORD in url for _, url in self.twilio.calls))

    async def test_second_ensure_reuses_twilio_and_replaces_livekit_trunk(self):
        first = await twilio_trunk.ensure(make_config(), "first-" + PASSWORD)
        second = await twilio_trunk.ensure(make_config(), PASSWORD)

        self.assertEqual(len(self.twilio.trunks), 1)
        self.assertEqual(len(self.twilio.trunks[0]["lists"]), 1)
        self.assertEqual(len(self.twilio.lists), 1)
        self.assertEqual([c["password"] for c in self.twilio.credentials], [PASSWORD])
        self.assertEqual([t.sip_trunk_id for t in self.sip.trunks], [second])
        self.assertNotEqual(first, second)
        self.assertEqual(self.sip.trunks[0].auth_password, PASSWORD)

    async def test_new_livekit_trunk_is_created_before_the_old_one_is_deleted(self):
        first = await twilio_trunk.ensure(make_config(), "first-" + PASSWORD)
        self.sip.log.clear()

        second = await twilio_trunk.ensure(make_config(), PASSWORD)

        self.assertEqual(self.sip.log, ["create", f"delete {first}"])
        self.assertEqual([t.sip_trunk_id for t in self.sip.trunks], [second])

    async def test_failed_create_keeps_the_old_livekit_trunk(self):
        first = await twilio_trunk.ensure(make_config(), "first-" + PASSWORD)
        self.sip.fail_create = True
        self.sip.log.clear()

        with self.assertRaises(twilio_trunk.TrunkError):
            await twilio_trunk.ensure(make_config(), PASSWORD)

        self.assertEqual(self.sip.log, ["create"])
        self.assertEqual([t.sip_trunk_id for t in self.sip.trunks], [first])

    async def test_failed_delete_keeps_the_new_trunk_and_returns_its_id(self):
        first = await twilio_trunk.ensure(make_config(), "first-" + PASSWORD)
        self.sip.fail_delete = True
        self.sip.log.clear()

        second = await twilio_trunk.ensure(make_config(), PASSWORD)

        self.assertNotEqual(first, second)
        self.assertEqual(sorted(t.sip_trunk_id for t in self.sip.trunks), sorted([first, second]))
        self.assertEqual(self.sip.log, ["create", f"delete {first}"])

    async def test_other_names_survive_ensure_and_remove(self):
        self.seed_foreign()

        await twilio_trunk.ensure(make_config(), PASSWORD)
        self.assertIn("other-pass", [c["password"] for c in self.twilio.credentials])
        self.assertIn("other-livekit", [t.name for t in self.sip.trunks])

        await twilio_trunk.remove(make_config())
        self.assertEqual([x["friendly_name"] for x in self.twilio.lists], ["omc-wlasciciel"])
        self.assertEqual(
            [(c["username"], c["password"]) for c in self.twilio.credentials],
            [("other-user", "other-pass")],
        )
        self.assertEqual([t["friendly_name"] for t in self.twilio.trunks], ["other"])
        self.assertEqual(self.twilio.trunks[0]["lists"], ["CLx"])
        self.assertEqual([t.name for t in self.sip.trunks], ["other-livekit"])

    async def test_remove_deletes_own_resources(self):
        await twilio_trunk.ensure(make_config(), PASSWORD)

        await twilio_trunk.remove(make_config())

        self.assertEqual(self.twilio.trunks, [])
        self.assertEqual(self.twilio.lists, [])
        self.assertEqual(self.twilio.credentials, [])
        self.assertEqual(self.sip.trunks, [])

    async def test_resources_past_the_first_page_are_reused_and_removed(self):
        # Two resources with other names fill the first page of each list, so this phone's resources land on page 2.
        self.twilio.numbers = [{"phone_number": OWNER}, {"phone_number": OTHER}, {"phone_number": STRANGER}]
        self.twilio.lists += [
            {"sid": "CLa", "friendly_name": "other-a"},
            {"sid": "CLb", "friendly_name": "other-b"},
        ]
        self.twilio.trunks += [
            {"sid": "TKa", "friendly_name": "other-a", "domain_name": "other-a.pstn.twilio.com", "lists": []},
            {"sid": "TKb", "friendly_name": "other-b", "domain_name": "other-b.pstn.twilio.com", "lists": []},
        ]
        await twilio_trunk.ensure(make_config(), "first-" + PASSWORD)
        omc_list = next(x["sid"] for x in self.twilio.lists if x["friendly_name"] == twilio_trunk.NAME)
        omc_trunk = next(t for t in self.twilio.trunks if t["friendly_name"] == twilio_trunk.NAME)
        # This phone's credential and attached lists now come after two others, so they start on page 2 as well.
        self.twilio.credentials[:0] = [
            {"sid": "CRa", "list": omc_list, "username": "other-a", "password": "other-a-pass"},
            {"sid": "CRb", "list": omc_list, "username": "other-b", "password": "other-b-pass"},
        ]
        omc_trunk["lists"][:0] = ["CLa", "CLb"]

        await twilio_trunk.ensure(make_config(), PASSWORD)

        self.assertEqual(self.sip.trunks[0].numbers, [STRANGER])
        self.assertEqual(
            [t["friendly_name"] for t in self.twilio.trunks], ["other-a", "other-b", twilio_trunk.NAME]
        )
        self.assertEqual(
            [x["friendly_name"] for x in self.twilio.lists], ["other-a", "other-b", twilio_trunk.NAME]
        )
        self.assertEqual(
            [(c["username"], c["password"]) for c in self.twilio.credentials],
            [("other-a", "other-a-pass"), ("other-b", "other-b-pass"), (twilio_trunk.NAME, PASSWORD)],
        )
        self.assertEqual(omc_trunk["lists"].count(omc_list), 1)

        omc_cred = next(c["sid"] for c in self.twilio.credentials if c["username"] == twilio_trunk.NAME)
        await twilio_trunk.remove(make_config())

        self.assertEqual([t["friendly_name"] for t in self.twilio.trunks], ["other-a", "other-b"])
        self.assertEqual([x["friendly_name"] for x in self.twilio.lists], ["other-a", "other-b"])
        # The fake drops a list's credentials together with the list, so the credential's own DELETE is what is checked.
        self.assertIn(
            ("DELETE", f"{ACCOUNT}/SIP/CredentialLists/{omc_list}/Credentials/{omc_cred}.json"),
            self.twilio.calls,
        )

    async def test_edge_is_used_in_address_only_when_set(self):
        await twilio_trunk.ensure(make_config(twilio_edge="frankfurt"), PASSWORD)
        domain = self.twilio.trunks[0]["domain_name"]
        self.assertNotIn("frankfurt", domain)
        self.assertEqual(self.sip.trunks[0].address, domain.replace(".pstn.", ".pstn.frankfurt."))

    async def test_address_is_the_trunk_domain_without_edge(self):
        await twilio_trunk.ensure(make_config(), PASSWORD)
        self.assertEqual(self.sip.trunks[0].address, self.twilio.trunks[0]["domain_name"])
        self.assertTrue(self.sip.trunks[0].address.endswith(".pstn.twilio.com"))

    async def test_dials_from_the_number_in_setting_among_several(self):
        self.twilio.numbers = [{"phone_number": OWNER}, {"phone_number": STRANGER}]

        await twilio_trunk.ensure(make_config(), PASSWORD)

        self.assertEqual(self.sip.trunks[0].numbers, [STRANGER])

    async def test_missing_number_fails_without_creating_anything(self):
        self.twilio.numbers = [{"phone_number": OWNER}]

        with self.assertRaises(twilio_trunk.TrunkError) as cm:
            await twilio_trunk.ensure(make_config(), PASSWORD)

        self.assertNotIn(STRANGER, str(cm.exception))
        self.assertEqual(self.twilio.trunks, [])
        self.assertEqual(self.twilio.lists, [])
        self.assertEqual(self.sip.trunks, [])

    async def test_destination_country_is_passed_when_configured(self):
        await twilio_trunk.ensure(make_config(destination_country="PL"), PASSWORD)
        self.assertEqual(self.sip.trunks[0].destination_country, "PL")

    async def test_destination_country_is_absent_when_not_configured(self):
        await twilio_trunk.ensure(make_config(), PASSWORD)
        self.assertFalse(hasattr(self.sip.trunks[0], "destination_country"))

    async def test_livekit_error_keeps_password_out(self):
        self.sip.fail_create = True

        with self.assertRaises(twilio_trunk.TrunkError) as cm:
            await twilio_trunk.ensure(make_config(), PASSWORD)

        self.assertNotIn(PASSWORD, str(cm.exception))
        self.assertNotIn(PASSWORD, repr(cm.exception))
        self.assertIn("RuntimeError", str(cm.exception))
        self.assertTrue(cm.exception.__suppress_context__)


class ListAllTest(unittest.TestCase):
    """_list_all with _http replaced: the page links it follows and the limits it keeps."""

    def test_trunking_page_link_is_followed_on_the_same_host(self):
        pages = [
            {"trunks": [{"sid": "TK1"}], "meta": {"next_page_url": f"{TRUNKS}?Page=1"}},
            {"trunks": [{"sid": "TK2"}], "meta": {"next_page_url": None}},
        ]
        http = mock.Mock(side_effect=pages)

        with mock.patch.object(twilio_trunk, "_http", http):
            items = twilio_trunk._list_all(SID, TRUNKS, "trunks")

        self.assertEqual([t["sid"] for t in items], ["TK1", "TK2"])
        self.assertEqual(http.call_args_list[1].args[2], f"{TRUNKS}?Page=1")

    def test_page_links_must_stay_on_the_host_over_https(self):
        url = f"{ACCOUNT}/IncomingPhoneNumbers.json"
        links = (
            "http://api.twilio.com/2010-04-01/Accounts/AC/IncomingPhoneNumbers.json",
            "https://evil.example.com/2010-04-01/Accounts/AC/IncomingPhoneNumbers.json",
            "https://user@api.twilio.com/2010-04-01/Accounts/AC/IncomingPhoneNumbers.json",
            "//evil.example.com/2010-04-01/Accounts/AC/IncomingPhoneNumbers.json",
        )
        for link in links:
            with self.subTest(link=link):
                http = mock.Mock(return_value={"incoming_phone_numbers": [], "next_page_uri": link})
                with mock.patch.object(twilio_trunk, "_http", http):
                    with self.assertRaises(twilio_trunk.TrunkError):
                        twilio_trunk._list_all(SID, url, "incoming_phone_numbers")
                self.assertEqual(http.call_count, 1)

    def test_non_text_page_link_is_refused(self):
        http = mock.Mock(return_value={"trunks": [], "meta": {"next_page_url": 5}})

        with mock.patch.object(twilio_trunk, "_http", http):
            with self.assertRaises(twilio_trunk.TrunkError):
                twilio_trunk._list_all(SID, TRUNKS, "trunks")

    def test_stops_with_an_error_after_max_pages(self):
        http = mock.Mock(return_value={"trunks": [], "meta": {"next_page_url": f"{TRUNKS}?Page=1"}})

        with mock.patch.object(twilio_trunk, "_http", http):
            with self.assertRaises(twilio_trunk.TrunkError):
                twilio_trunk._list_all(SID, TRUNKS, "trunks")

        self.assertEqual(http.call_count, twilio_trunk.MAX_PAGES)


class HttpTest(unittest.TestCase):
    """The real _http, with urlopen replaced."""

    def test_password_goes_in_body_and_never_in_url_or_header(self):
        seen = {}

        def fake_urlopen(request, timeout):
            seen["request"] = request
            reply = mock.MagicMock()
            reply.__enter__.return_value.read.return_value = b'{"ok": true}'
            return reply

        with (
            mock.patch.dict(os.environ, {twilio_trunk.TOKEN_ENV: "test-token"}),
            mock.patch.object(urllib.request, "urlopen", side_effect=fake_urlopen),
        ):
            result = REAL_HTTP(
                SID,
                "POST",
                f"{ACCOUNT}/SIP/CredentialLists/CL1/Credentials.json",
                {"Username": "omc-phone", "Password": PASSWORD},
            )

        request = seen["request"]
        self.assertEqual(result, {"ok": True})
        self.assertEqual(request.get_method(), "POST")
        self.assertIn(f"Password={PASSWORD}", request.data.decode())
        self.assertNotIn(PASSWORD, request.full_url)
        expected = "Basic " + base64.b64encode(f"{SID}:test-token".encode()).decode()
        self.assertEqual(request.get_header("Authorization"), expected)

    def test_403_names_geo_permissions_and_trial_without_password(self):
        error = urllib.error.HTTPError("https://api.twilio.com/x", 403, "Forbidden", {}, None)
        with (
            mock.patch.dict(os.environ, {twilio_trunk.TOKEN_ENV: "test-token"}),
            mock.patch.object(urllib.request, "urlopen", side_effect=error),
        ):
            with self.assertRaises(twilio_trunk.TrunkError) as cm:
                REAL_HTTP(SID, "POST", f"{ACCOUNT}/SIP/CredentialLists.json", {"Password": PASSWORD})

        message = str(cm.exception)
        self.assertIn("Geo permissions", message)
        self.assertIn("trial", message)
        self.assertNotIn(PASSWORD, message)

    def test_missing_token_error_names_setting_only(self):
        with mock.patch.dict(os.environ):
            os.environ.pop(twilio_trunk.TOKEN_ENV, None)
            with self.assertRaises(twilio_trunk.TrunkError) as cm:
                REAL_HTTP(SID, "GET", f"{ACCOUNT}/IncomingPhoneNumbers.json")

        self.assertEqual(str(cm.exception), "missing environment setting OMC_TWILIO_AUTH_TOKEN")

    def test_missing_livekit_is_trunk_error(self):
        with mock.patch.dict(sys.modules, {"livekit": None}):
            with self.assertRaises(twilio_trunk.TrunkError):
                REAL_LIVEKIT_API()

    def test_new_password_meets_twilio_rule(self):
        password = twilio_trunk.new_password()

        self.assertGreaterEqual(len(password), 12)
        for pattern in ("[a-z]", "[A-Z]", "[0-9]"):
            self.assertRegex(password, pattern)
        self.assertNotEqual(password, twilio_trunk.new_password())


if __name__ == "__main__":
    unittest.main()
