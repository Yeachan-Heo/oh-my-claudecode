"""Twilio Elastic SIP trunk and the LiveKit outbound trunk that uses it.

ensure() sets up: a Twilio credential list with one credential, a Twilio trunk with that list
attached, and the LiveKit outbound trunk that dials through the Twilio trunk's domain.
remove() deletes the same resources. Only the names below are touched: a resource with another
name in Twilio or LiveKit is never read for change and never deleted.

The Twilio password goes only into the form body of one request (_http). It never appears in an
error, a log or a command line. Twilio's auth token is read from OMC_TWILIO_AUTH_TOKEN.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import secrets
import sys
import urllib.error
import urllib.parse
import urllib.request
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from config import PhoneConfig

NAME = "omc-phone"  # Twilio trunk, its credential list and the username in that list
LIVEKIT_NAME = "omc-phone-twilio"  # LiveKit outbound trunk
TRUNKS_URL = "https://trunking.twilio.com/v1/Trunks"
TOKEN_ENV = "OMC_TWILIO_AUTH_TOKEN"
TIMEOUT_S = 20
MAX_PAGES = 100  # a list with more pages than this is refused, not read in part


class TrunkError(Exception):
    """Message for the operator. It never carries the password, the token or a number."""


def new_password() -> str:
    # Twilio requires a lower-case letter, an upper-case letter and a digit in a credential.
    return secrets.token_urlsafe(24) + "aA1"


def _http_hint(code: int) -> str:
    if code == 403:
        return (
            "Twilio refused the request (HTTP 403). Check that the destination country is enabled "
            "in Geo permissions, and whether the account is a trial account."
        )
    return f"Twilio returned HTTP {code}."


def _http(sid: str, method: str, url: str, fields: dict[str, str] | None = None) -> Any:
    """The one function that talks to Twilio. Tests replace it. Returns the parsed JSON reply."""
    token = os.environ.get(TOKEN_ENV, "")
    if not token:
        raise TrunkError(f"missing environment setting {TOKEN_ENV}")
    auth = "Basic " + base64.b64encode(f"{sid}:{token}".encode()).decode()
    data = urllib.parse.urlencode(fields).encode() if fields is not None else None
    request = urllib.request.Request(
        url, data=data, method=method, headers={"Authorization": auth}
    )
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_S) as response:
            body = response.read()
    except urllib.error.HTTPError as exc:
        # The reply body is left out: it could echo what was sent.
        raise TrunkError(_http_hint(exc.code)) from None
    except OSError:
        raise TrunkError("Twilio is unreachable") from None
    if not body:
        return {}
    try:
        return json.loads(body)
    except ValueError:
        raise TrunkError("Twilio returned an unreadable reply") from None


def _list_all(sid: str, url: str, key: str) -> list[Any]:
    """Reads every page of a Twilio list. The 2010 API names the next page in next_page_uri, Trunking in meta.next_page_url.

    The auth token goes with every request, so a link that leaves the host of the first page, or is not https, is refused.
    """
    host = urllib.parse.urlsplit(url).netloc
    items: list[Any] = []
    for _ in range(MAX_PAGES):
        reply = _http(sid, "GET", url)
        items.extend(reply[key])
        following = reply.get("next_page_uri") or (reply.get("meta") or {}).get("next_page_url")
        if not following:
            return items
        if not isinstance(following, str):
            raise TrunkError("Twilio returned an unreadable reply")
        url = urllib.parse.urljoin(url, following)
        parts = urllib.parse.urlsplit(url)
        if parts.scheme != "https" or parts.netloc != host:
            raise TrunkError("Twilio returned a page address outside Twilio")
    raise TrunkError(f"Twilio has more than {MAX_PAGES} pages of {key}")


def _livekit_api() -> Any:
    # Imported here, so the module loads, and its tests run, without livekit installed.
    try:
        from livekit import api
    except ImportError:
        raise TrunkError("livekit is not installed; run omc phone setup") from None
    return api


def _livekit_client(api: Any, config: PhoneConfig) -> Any:
    return api.LiveKitAPI(
        url=config.livekit_url,
        api_key=config.livekit_api_key,
        api_secret=config.livekit_api_secret,
    )


async def _delete_own_livekit_trunks(api: Any, lk: Any, keep: str | None = None) -> None:
    """Deletes the LiveKit trunks named LIVEKIT_NAME, except the one whose id is keep."""
    listed = await lk.sip.list_outbound_trunk(api.ListSIPOutboundTrunkRequest())
    for trunk in listed.items:
        if trunk.name == LIVEKIT_NAME and trunk.sip_trunk_id != keep:
            await lk.sip.delete_trunk(api.DeleteSIPTrunkRequest(sip_trunk_id=trunk.sip_trunk_id))


def _account(config: PhoneConfig) -> str:
    return f"https://api.twilio.com/2010-04-01/Accounts/{config.account_id}"


def _setup_twilio(config: PhoneConfig, password: str) -> tuple[str, str]:
    """Sets up the Twilio side. Returns the trunk's domain and the number to dial from."""
    sid = config.account_id
    account = _account(config)
    numbers = _list_all(sid, f"{account}/IncomingPhoneNumbers.json", "incoming_phone_numbers")
    number = next((n["phone_number"] for n in numbers if n["phone_number"] == config.from_), None)
    if number is None:
        raise TrunkError("No Twilio number on the account matches setting from")

    lists = _list_all(sid, f"{account}/SIP/CredentialLists.json", "credential_lists")
    cred_list = next((x for x in lists if x["friendly_name"] == NAME), None)
    if cred_list is None:
        cred_list = _http(
            sid, "POST", f"{account}/SIP/CredentialLists.json", {"FriendlyName": NAME}
        )
    credentials = f"{account}/SIP/CredentialLists/{cred_list['sid']}/Credentials"
    stored = _list_all(sid, f"{credentials}.json", "credentials")
    entry = next((x for x in stored if x["username"] == NAME), None)
    if entry is None:
        _http(sid, "POST", f"{credentials}.json", {"Username": NAME, "Password": password})
    else:
        _http(sid, "POST", f"{credentials}/{entry['sid']}.json", {"Password": password})

    trunks = _list_all(sid, TRUNKS_URL, "trunks")
    trunk = next((x for x in trunks if x["friendly_name"] == NAME), None)
    if trunk is None:
        domain = f"omc-phone-{secrets.token_hex(6)}.pstn.twilio.com"
        trunk = _http(sid, "POST", TRUNKS_URL, {"FriendlyName": NAME, "DomainName": domain})
    attached_url = f"{TRUNKS_URL}/{trunk['sid']}/CredentialLists"
    attached = _list_all(sid, attached_url, "credential_lists")
    if not any(x["sid"] == cred_list["sid"] for x in attached):
        _http(sid, "POST", attached_url, {"CredentialListSid": cred_list["sid"]})

    domain = trunk["domain_name"]
    if config.twilio_edge:
        domain = domain.replace(".pstn.", f".pstn.{config.twilio_edge}.")
    return domain, number


async def ensure(config: PhoneConfig, password: str) -> str:
    """Sets up both trunks with this password. Returns the LiveKit trunk id.

    Repeating the call reuses the Twilio resources. The new LiveKit trunk is created first; only then
    are the older LiveKit trunks with the same name deleted. A failed creation deletes nothing, and a
    failed deletion leaves an older trunk behind while the new one still counts.
    """
    domain, number = await asyncio.to_thread(_setup_twilio, config, password)
    api = _livekit_api()
    # Sent only when configured; the field is used for the LiveKit Cloud route.
    extra = {}
    if config.destination_country:
        extra["destination_country"] = config.destination_country
    try:
        async with _livekit_client(api, config) as lk:
            created = await lk.sip.create_outbound_trunk(
                api.CreateSIPOutboundTrunkRequest(
                    trunk=api.SIPOutboundTrunkInfo(
                        name=LIVEKIT_NAME,
                        address=domain,
                        transport=api.SIPTransport.SIP_TRANSPORT_TCP,
                        numbers=[number],
                        auth_username=NAME,
                        auth_password=password,
                        **extra,
                    )
                )
            )
            try:
                await _delete_own_livekit_trunks(api, lk, keep=created.sip_trunk_id)
            except Exception as exc:
                # The older trunk is left for the next setup to delete. Only the error type is printed, as below.
                print(f"could not delete an older LiveKit trunk ({type(exc).__name__})", file=sys.stderr)
    except Exception as exc:
        # The exception may hold the request, which holds the password: its text is not kept.
        raise TrunkError(f"LiveKit refused the SIP trunk ({type(exc).__name__})") from None
    return created.sip_trunk_id


async def remove(config: PhoneConfig) -> None:
    """Deletes the LiveKit trunk and the Twilio trunk and credential list named NAME."""
    api = _livekit_api()
    try:
        async with _livekit_client(api, config) as lk:
            await _delete_own_livekit_trunks(api, lk)
    except Exception as exc:
        raise TrunkError(f"LiveKit refused the request ({type(exc).__name__})") from None
    await asyncio.to_thread(_remove_twilio, config)


def _remove_twilio(config: PhoneConfig) -> None:
    sid = config.account_id
    account = _account(config)
    for trunk in _list_all(sid, TRUNKS_URL, "trunks"):
        if trunk["friendly_name"] == NAME:
            _http(sid, "DELETE", f"{TRUNKS_URL}/{trunk['sid']}")
    lists = _list_all(sid, f"{account}/SIP/CredentialLists.json", "credential_lists")
    for cred_list in lists:
        if cred_list["friendly_name"] != NAME:
            continue
        credentials = f"{account}/SIP/CredentialLists/{cred_list['sid']}/Credentials"
        for entry in _list_all(sid, f"{credentials}.json", "credentials"):
            _http(sid, "DELETE", f"{credentials}/{entry['sid']}.json")
        _http(sid, "DELETE", f"{account}/SIP/CredentialLists/{cred_list['sid']}.json")
