"""One-request adapter for the official GitHub Copilot SDK, used by scripts/provider/provider-copilot.mjs.

Ported from src/freehand/copilot_bridge.py of FreeHand (MIT). The source's runtime imports are replaced by
CopilotError, INSTALL and sdk_dir() below. Requests and answers use OpenAI Chat Completions messages and tool
declarations. No tool runs here: each tool call is returned to the caller, then the SDK session is aborted and deleted.

Protocol: one JSON object per line on stdin, then answer lines on stdout. While a turn runs the adapter prints
{"delta": text} lines; during a device sign-in it prints {"login": {"url": ..., "code": ...}}; it ends with
{"result": ...} or {"error": text, "status": number}. SDK diagnostics go to os.devnull, so they never share stdout.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import os
import sys
from typing import Any, Callable

INSTALL = ("The GitHub Copilot SDK is not installed for the interpreter in OMC_COPILOT_PYTHON. "
           "Install microsoft-copilot-sdk==2.0.6 into it.")
LOGIN_URL = "https://github.com/login/device"


# Status contract, passed on unchanged by the gateway: 400 for a missing SDK, a bad configuration or a request that cannot
# be answered as sent; 502 for a Copilot-side failure that a retry may fix. A permanent failure must not be 5xx, or the
# proxy retries it.
class CopilotError(Exception):
    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


def sdk_dir() -> str:
    path = os.environ.get("OMC_COPILOT_SDK_DIR", "")
    if not path:
        raise CopilotError("OMC_COPILOT_SDK_DIR is not set; the gateway sets it.")
    return path


def text_of(content: Any) -> str:
    if content is None:
        return ""
    if isinstance(content, list):
        return "".join(part.get("text", "") for part in content if part.get("type") == "text")
    return str(content)


def system_text(items: list[dict]) -> str:
    return "".join(text_of(item.get("content")) for item in items if item.get("role") == "system")


def history(items: list[dict]) -> list[dict]:
    events = []
    for index, item in enumerate(items):
        role = item.get("role")
        if role == "system":
            continue
        content = text_of(item.get("content"))
        attachments = []
        if isinstance(item.get("content"), list):
            for part in item["content"]:
                if part.get("type") == "image_url":
                    url = (part.get("image_url") or {}).get("url", "")
                    if not url.startswith("data:") or ";base64," not in url:
                        raise CopilotError("Copilot image inputs must be inline data URLs, not remote URLs or paths.")
                    head, data = url.split(";base64,", 1)
                    attachments.append({"type": "blob", "mimeType": head[5:], "data": data, "displayName": "image"})
                elif part.get("type") != "text":
                    raise CopilotError("Unsupported Copilot message content; use text or inline images.")
        if role == "user":
            events.append({"type": "user.message", "data": {"content": content, "attachments": attachments}})
        elif role == "assistant":
            calls = [{"toolCallId": c["id"], "name": c["function"]["name"],
                      "arguments": json.loads(c["function"].get("arguments") or "{}")}
                     for c in item.get("tool_calls") or []]
            events.append({"type": "assistant.message", "data": {"messageId": f"history-{index}",
                           "content": content, "toolRequests": calls}})
            events.extend({"type": "tool.execution_start", "data": {"toolCallId": c["toolCallId"],
                           "toolName": c["name"], "arguments": c["arguments"]}} for c in calls)
        elif role == "tool":
            events.append({"type": "tool.execution_complete", "data": {"toolCallId": item["tool_call_id"],
                           "success": True, "result": {"content": content}}})
        else:
            raise CopilotError("Unsupported Copilot transcript role; expected system, user, assistant or tool.")
    return events


def check_policy(snapshot: Any) -> None:
    data = snapshot if isinstance(snapshot, dict) else snapshot.to_dict() if snapshot is not None else None
    if (not data or data.get("failClosed", True) or data.get("managedKeys")
            or data.get("bypassPermissionsDisabled") or data.get("policyHelperFailure")
            or data.get("sandboxEnabledByUndeterminedPolicy")):
        raise CopilotError("This Copilot connection has managed settings or unresolved policy. "
                           "The gateway's tool loop cannot enforce those controls; use an approved Copilot client.", 403)


class Turn:
    def __init__(self, emit: Callable[[dict], Any]) -> None:
        self.emit = emit
        self.done = asyncio.Event()
        self.messages: list[dict] = []
        self.usage: dict = {"input_tokens": 0, "output_tokens": 0}
        self.usage_seen = False
        self.window: int | None = None
        self.error: CopilotError | None = None
        self.finish = ""
        self.refusal = False
        self.active = False

    def event(self, event: Any) -> None:
        event = event if isinstance(event, dict) else event.to_dict()
        kind, data = event.get("type"), event.get("data") or {}
        if event.get("agentId") or data.get("agentId"):
            return
        if kind == "session.usage_info":
            # This event can precede turn_start. Ignore invalid samples, not a previously valid limit.
            limit = data.get("tokenLimit")
            if type(limit) is int and limit > 0:
                self.window = min(self.window, limit) if self.window else limit
        if kind == "assistant.turn_start":
            self.active = True
        if kind == "session.managed_settings_resolved":
            try:
                check_policy(data)
            except CopilotError as exc:
                self.error = exc
                self.done.set()
        if not self.active and kind != "session.error":
            return
        if kind == "assistant.message_delta":
            self.emit({"delta": data.get("deltaContent", "")})
        elif kind == "assistant.message":
            self.messages.append(data)
        elif kind == "assistant.usage":
            self.usage = {"input_tokens": data.get("inputTokens") or 0, "output_tokens": data.get("outputTokens") or 0}
            self.usage_seen = True
            self.finish = data.get("finishReason") or ""
            self.refusal = bool(data.get("contentFilterTriggered")) or self.finish == "content_filter"
        elif kind == "session.error":
            # The one-turn SDK limit is the hand-off to the caller, not a failed model response.
            if data.get("errorType") == "max_tool_turns" and self.messages:
                return
            # Service exceptions can carry headers, URLs or tokens. Only a fixed explanation crosses the pipe.
            self.error = CopilotError("Copilot could not complete the request. Check the selected model, "
                                      "subscription, organization policies and network.", data.get("statusCode") or 502)
            self.done.set()
        elif kind == "session.idle":
            self.done.set()
        # The turn is complete when the last message chunk and the usage have both arrived; session.idle ends it otherwise.
        if self.messages and self.usage_seen:
            last = self.messages[-1]
            if (last.get("chunkIndex") or 0) + 1 >= (last.get("chunkCount") or 1):
                self.done.set()

    def result(self) -> dict:
        if self.error:
            raise self.error
        if self.refusal:
            return {"text": "", "tool_calls": [], "usage": self.usage, "finish": "content_filter", "context_window": self.window}
        if not self.messages:
            raise CopilotError("Copilot ended the request without an assistant response.", 502)
        calls, seen = [], set()
        for message in self.messages:
            for call in message.get("toolRequests") or []:
                if call["toolCallId"] not in seen:
                    seen.add(call["toolCallId"])
                    calls.append({"id": call["toolCallId"], "name": call["name"], "arguments": call.get("arguments") or {}})
        text = "".join(m.get("content") or "" for m in self.messages)
        finish = "length" if self.finish in ("length", "max_tokens") else "stop"
        return {"text": text, "tool_calls": calls, "usage": self.usage, "finish": finish, "context_window": self.window}


def options() -> dict:
    # No ambient instruction, hook, skill or memory discovery: the caller's messages and tool declarations are authoritative.
    return {"enable_config_discovery": False, "instructions": {"skip_custom_instructions": True},
            "hooks": {"enable_repository_hooks": False, "enable_host_hooks": False},
            "state": {"infinite_sessions": {"enabled": False}, "memory": {"enabled": False},
                      "enable_cross_session_store": False, "skip_embedding_retrieval": True},
            "skills": {"enabled": False}, "execution": {"max_tool_turns": 1,
            "autopilot": {"continuation_enabled": False, "max_continues": 0}},
            "github": {"fetch_managed_settings": True}, "events": {"streaming": True}}


async def call(client: Any, sdk: Any, request: dict, emit: Callable[[dict], Any]) -> dict:
    from copilot.tools import Tool
    turn = Turn(emit)
    params = options()
    params["model"] = request["model"]
    system = system_text(request["items"])
    if system:
        params["system_message"] = {"mode": "replace", "content": system}
    tools = request.get("tools") or []
    params["tools"] = {"definitions": [Tool(name=t["name"], description=t["description"], parameters=t["parameters"],
                                            handler=None, defer="never", overrides_built_in_tool=True) for t in tools],
                       "available_tools": [f"custom:{t['name']}" for t in tools]}
    session = await client.create_session(**params)
    unsubscribe = session.on(turn.event)
    try:
        check_policy(await session.rpc.managed_settings.get())
        imported = sdk.SessionHistoryImportConversationRequest.from_dict({"events": history(request["items"])})
        await session.rpc.history.import_conversation(imported)
        # The imported history is what the next request sends again, so its prompt limit is the measured window.
        # This experimental RPC may be missing from the pinned SDK; then no window is reported.
        with contextlib.suppress(Exception):
            info = (await session.rpc.metadata.get_context_attribution(timeout=1)).context_attribution
            if info and type(info.prompt_token_limit) is int and info.prompt_token_limit > 0:
                turn.window = info.prompt_token_limit
        await session.rpc.send_messages(sdk.SendMessagesRequest(messages=[], max_tool_turns=1))
        await turn.done.wait()
        check_policy(await session.rpc.managed_settings.get())
        return turn.result()
    finally:
        unsubscribe()
        # A declaration-only tool has no handler. Abort the session rather than submit a made-up tool result.
        with contextlib.suppress(Exception):
            await asyncio.wait_for(session.abort(), 5)
        with contextlib.suppress(Exception):
            await asyncio.wait_for(client.delete_session(session.session_id), 5)


async def status(client: Any) -> dict:
    info = await client.get_auth_status()
    return {"authenticated": info.is_authenticated, "login": info.login or ""}


def storage_decision(request: dict) -> bool:
    # Only an explicit true is consent to keep the sign-in in a credential file under sdk_dir().
    return request.get("allow_plaintext") is True


async def login(client: Any, sdk: Any, internal: Any, emit: Callable[[dict], Any], allow_plaintext: bool) -> dict:
    # mode="empty" turns the runtime's keychain off, so a device login always ends by asking whether the sign-in may be
    # kept in a file. The session-scoped login API has no field for that answer; this server-scoped one does.
    # `internal` is its entry point, which the SDK does not export. The contract test checks the imported names and the
    # client entry point, not the members of this flow: a pin change needs a real device sign-in to be verified.
    api = internal(await client._started_client()).account.device_code_login
    flow, answered = None, False
    try:
        flow = await api._begin(sdk.AccountDeviceCodeLoginBeginRequest(host="https://github.com"))
        step = flow.step
        while True:
            data = step.to_dict()
            kind, outcome = data.get("kind"), (data.get("result") or {}).get("status")
            if kind == "completed" and outcome == "completed":
                flow = None  # the runtime has closed it; cancelling now is a failed request
                return await status(client)
            decision = None
            if outcome == "needs-plaintext-consent":
                if not allow_plaintext or answered:
                    raise CopilotError("GitHub authorized the sign-in, but it was not saved. The sign-in can only be kept "
                                       f"in a file under {sdk_dir()}, and that needs your agreement. Run login again and agree.")
                decision = answered = True
            elif kind == "device-code":
                if str(data.get("verificationUri") or "").rstrip("/") != LOGIN_URL:
                    raise CopilotError("Copilot returned an unexpected GitHub verification address.")
                emit({"login": {"url": data["verificationUri"], "code": data["userCode"]}})
            elif kind != "awaiting":
                if kind == "error":
                    raise CopilotError("GitHub authorization failed or expired. Run login again.")
                if outcome == "declined":
                    raise CopilotError("The GitHub sign-in was declined; nothing was saved.")
                if outcome == "needs-account-selection":
                    raise CopilotError("Copilot found several GitHub accounts and cannot choose between them.")
                raise CopilotError("Copilot sign-in stopped at a step the gateway cannot answer.")
            try:
                step = await api._advance(sdk.AccountDeviceCodeLoginAdvanceRequest(flow_id=flow.flow_id, allow_plaintext=decision))
            except Exception as exc:
                # The runtime reports an expired code by failing the request. Its text only selects the message here.
                if decision is None and "expired" in str(exc).lower():
                    raise CopilotError("The GitHub device code expired before it was authorized. Run login again.") from None
                raise
    finally:
        if flow:
            with contextlib.suppress(Exception):
                await api._cancel(sdk.AccountDeviceCodeLoginRequest(flow_id=flow.flow_id))


async def serve(emit: Callable[[dict], Any]) -> None:
    try:
        from copilot import CopilotClient, RuntimeConnection
        import copilot.rpc as sdk
        from copilot._generated.rpc import _InternalServerRpc
    except (ImportError, SyntaxError):
        emit({"error": INSTALL, "status": 400})
        return
    try:
        base = sdk_dir()
    except CopilotError as exc:
        emit({"error": str(exc), "status": exc.status})
        return
    client = CopilotClient(mode="empty", runtime=RuntimeConnection.for_inprocess(base_directory=base))
    try:
        while line := await asyncio.to_thread(sys.stdin.readline):
            try:
                request = json.loads(line)
                operation = request["operation"]
                if operation == "login":
                    result = await login(client, sdk, _InternalServerRpc, emit, storage_decision(request))
                elif operation == "logout":
                    await client.start()
                    await client.rpc.account.logout_current()
                    result = await status(client)
                elif operation == "status":
                    result = await status(client)
                else:
                    info = await status(client)
                    if not info["authenticated"]:
                        raise CopilotError("Not signed in with GitHub Copilot. Run login first.", 401)
                    if operation == "models":
                        result = {"status": info, "models": [{"slug": m.id, "name": m.name} for m in await client.list_models()]}
                    elif operation == "call":
                        result = await call(client, sdk, request, emit)
                    else:
                        raise CopilotError("Unknown Copilot adapter operation.")
                emit({"result": result})
            except CopilotError as exc:
                emit({"error": str(exc), "status": exc.status})
            except Exception:
                emit({"error": "The Copilot SDK could not complete this operation. Check its runtime installation, "
                      "sign-in, model access and network.", "status": 502})
    finally:
        await client.stop()


def main() -> None:
    # The gateway sends and reads UTF-8 on every platform. Python takes the code page of the console or locale instead
    # (cp1252 on Windows), which mangles non-ASCII prompts and can end the loop on an undefined byte. Set before any read.
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    output = sys.stdout

    def emit(message: dict) -> None:
        output.write(json.dumps(message) + "\n")
        output.flush()

    # SDK diagnostics must not share the protocol stream, and may carry service details.
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink):
        asyncio.run(serve(emit))


if __name__ == "__main__":
    main()
