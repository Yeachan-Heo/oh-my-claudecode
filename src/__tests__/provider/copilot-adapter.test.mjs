/* global process, URL */
// The turn state machine and the request loop of scripts/provider/copilot/adapter.py, with no network. The SDK is replaced
// by stub modules, so the request loop cases run the path the gateway uses: one JSON request on stdin, answer lines on stdout.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ADAPTER_DIR = dirname(fileURLToPath(new URL('../../../scripts/provider/copilot/adapter.py', import.meta.url)));
const python = process.env.OMC_TEST_PYTHON || 'python3';
const SYSTEM = 'Zażółć gęślą jaźń: ”cytat” i “drugi”';

// The assistant message comes before its usage, as the SDK emits them. The turn must not be done at the message.
const DRIVER = `
import asyncio, json, sys
sys.path.insert(0, sys.argv[1])
import adapter

async def main():
    turn = adapter.Turn(lambda message: None)
    turn.event({"type": "assistant.turn_start", "data": {}})
    turn.event({"type": "assistant.message", "data": {"messageId": "m1", "content": "hi"}})
    early = turn.done.is_set()
    turn.event({"type": "assistant.usage", "data": {"inputTokens": 12, "outputTokens": 3, "finishReason": "stop"}})
    result = turn.result()
    print(json.dumps({"early": early, "late": turn.done.is_set(), "text": result["text"],
                      "usage": result["usage"], "finish": result["finish"]}))

asyncio.run(main())
`;

// Request loop driver: stub SDK modules, adapter.main() on stdin, then the recorded SDK calls as one JSON line (ASCII).
const LOOP_DRIVER = String.raw`
import asyncio, json, sys, types
sys.path.insert(0, sys.argv[1])
import adapter

CASE = sys.argv[2]
RECORD = {}
EVENTS = {
    "text": [
        {"type": "assistant.turn_start", "data": {}},
        {"type": "assistant.message", "data": {"messageId": "m1", "content": "ok"}},
        {"type": "assistant.usage", "data": {"inputTokens": 3, "outputTokens": 1, "finishReason": "stop"}},
    ],
    "tool": [
        {"type": "assistant.turn_start", "data": {}},
        {"type": "assistant.message", "data": {"messageId": "m2", "content": "", "toolRequests": [
            {"toolCallId": "call_2", "name": "write_file", "arguments": {"path": "b.txt", "content": "x"}}]}},
        {"type": "assistant.usage", "data": {"inputTokens": 5, "outputTokens": 2, "finishReason": "tool_calls"}},
    ],
    "session-error": [
        {"type": "assistant.turn_start", "data": {}},
        {"type": "session.error", "data": {"errorType": "upstream"}},
    ],
    "idle": [
        {"type": "assistant.turn_start", "data": {}},
        {"type": "session.idle", "data": {}},
    ],
}

class Info:
    is_authenticated = True
    login = "octocat"

class Session:
    session_id = "session-1"

    def __init__(self, events):
        self.events = events
        self.handler = None
        self.rpc = types.SimpleNamespace(
            managed_settings=types.SimpleNamespace(get=self.get_managed_settings),
            history=types.SimpleNamespace(import_conversation=self.import_conversation),
            send_messages=self.send_messages,
        )

    def on(self, handler):
        self.handler = handler
        return lambda: None

    async def get_managed_settings(self):
        return {"failClosed": False}

    async def import_conversation(self, request):
        RECORD["imported"] = request["events"]

    async def send_messages(self, request):
        for event in self.events:
            self.handler(event)

    async def abort(self):
        return None

class Client:
    def __init__(self, mode, runtime):
        pass

    async def get_auth_status(self):
        if CASE == "boom":
            raise RuntimeError("token sk-secret-1")
        return Info()

    async def list_models(self):
        return []

    async def create_session(self, **params):
        RECORD["model"] = params["model"]
        RECORD["system"] = params.get("system_message")
        return Session(EVENTS[CASE])

    async def delete_session(self, session_id):
        RECORD["deleted"] = session_id

    async def stop(self):
        return None

def install():
    copilot = types.ModuleType("copilot")
    copilot.__path__ = []
    copilot.CopilotClient = Client
    copilot.RuntimeConnection = types.SimpleNamespace(for_inprocess=lambda base_directory: None)
    rpc = types.ModuleType("copilot.rpc")
    rpc.SendMessagesRequest = lambda **kwargs: kwargs
    rpc.SessionHistoryImportConversationRequest = types.SimpleNamespace(from_dict=lambda data: data)
    tools = types.ModuleType("copilot.tools")
    tools.Tool = lambda **kwargs: kwargs
    generated_package = types.ModuleType("copilot._generated")
    generated_package.__path__ = []
    generated = types.ModuleType("copilot._generated.rpc")
    generated._InternalServerRpc = object
    copilot.rpc = rpc
    copilot.tools = tools
    copilot._generated = generated_package
    sys.modules.update({"copilot": copilot, "copilot.rpc": rpc, "copilot.tools": tools,
                        "copilot._generated": generated_package, "copilot._generated.rpc": generated})

if CASE == "no-sdk":
    sys.modules["copilot"] = None
else:
    install()
adapter.main()
print(json.dumps({"record": RECORD}))
`;

// Direct calls into the adapter's pure functions and the sign-in flow, with a fake device-login API.
const DIRECT_DRIVER = String.raw`
import asyncio, json, sys, types
sys.path.insert(0, sys.argv[1])
import adapter

SDK = types.SimpleNamespace(
    AccountDeviceCodeLoginBeginRequest=lambda **kwargs: kwargs,
    AccountDeviceCodeLoginAdvanceRequest=lambda **kwargs: kwargs,
    AccountDeviceCodeLoginRequest=lambda **kwargs: kwargs,
)
DEVICE = {"kind": "device-code", "verificationUri": "https://github.com/login/device", "userCode": "ABCD-1234"}
CONSENT = {"kind": "awaiting", "result": {"status": "needs-plaintext-consent"}}
DONE = {"kind": "completed", "result": {"status": "completed"}}

class Step:
    def __init__(self, data):
        self.data = data

    def to_dict(self):
        return self.data

class Flow:
    flow_id = "flow-1"

    def __init__(self, step):
        self.step = step

class DeviceLogin:
    def __init__(self, steps):
        self.steps = steps
        self.advance = []
        self.cancel = []

    async def _begin(self, request):
        return Flow(Step(self.steps.pop(0)))

    async def _advance(self, request):
        self.advance.append(request["allow_plaintext"])
        return Step(self.steps.pop(0))

    async def _cancel(self, request):
        self.cancel.append(request)

class Account:
    async def _started_client(self):
        return self

    async def get_auth_status(self):
        return types.SimpleNamespace(is_authenticated=True, login="octocat")

async def login_case(allow):
    api = DeviceLogin([dict(DEVICE), dict(CONSENT), dict(DONE)])
    emitted = []

    def internal(started):
        return types.SimpleNamespace(account=types.SimpleNamespace(device_code_login=api))

    try:
        outcome = {"result": await adapter.login(Account(), SDK, internal, emitted.append, allow)}
    except adapter.CopilotError as exc:
        outcome = {"error": str(exc), "status": exc.status}
    outcome.update(emitted=emitted, advance=api.advance, cancelled=len(api.cancel))
    return outcome

def policy(snapshot):
    try:
        adapter.check_policy(snapshot)
        return "ok"
    except adapter.CopilotError as exc:
        return exc.status

async def run_all():
    return {
        "storage": {
            "missing": adapter.storage_decision({}),
            "string": adapter.storage_decision({"allow_plaintext": "true"}),
            "number": adapter.storage_decision({"allow_plaintext": 1}),
            "true": adapter.storage_decision({"allow_plaintext": True}),
        },
        "policy": {
            "clean": policy({"failClosed": False}),
            "managed": policy({"failClosed": False, "managedKeys": ["key"]}),
            "unresolved": policy({"failClosed": True}),
            "missing": policy(None),
        },
        "login_refused": await login_case(False),
        "login_consented": await login_case(True),
    }

print(json.dumps(asyncio.run(run_all())))
`;

function runPython(driver, args, { input = '', env = {} } = {}) {
  const run = spawnSync(python, ['-c', driver, ADAPTER_DIR, ...args], {
    encoding: 'utf8',
    input,
    timeout: 60000,
    env: { PATH: process.env.PATH ?? '', OMC_COPILOT_SDK_DIR: 'sdk-dir', ...env },
  });
  expect(run.stderr).toBe('');
  expect(run.status).toBe(0);
  return run.stdout.trim().split('\n');
}

// One request on stdin, the same way the gateway sends it. Returns the answer lines and the recorded SDK calls.
function runAdapter(caseName, request, env) {
  const lines = runPython(LOOP_DRIVER, [caseName], { input: `${JSON.stringify(request)}\n`, env });
  const { record } = JSON.parse(lines.pop());
  return { protocol: lines.map((line) => JSON.parse(line)), record };
}

let directResults;
function direct() {
  if (!directResults) directResults = JSON.parse(runPython(DIRECT_DRIVER, [])[0]);
  return directResults;
}

function callRequest() {
  return {
    operation: 'call',
    model: 'm-1',
    tools: [],
    items: [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'read a.txt' },
    ],
  };
}

function toolRequest() {
  return {
    operation: 'call',
    model: 'm-1',
    tools: [{ name: 'write_file', description: 'Write a file', parameters: { type: 'object' } }],
    items: [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'read a.txt' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path": "a.txt"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'file text' },
    ],
  };
}

describe.skipIf(process.platform === 'win32')('Copilot adapter turn', () => {
  it('finishes a turn when assistant.usage arrives, not at the first assistant.message', () => {
    const run = spawnSync(python, ['-I', '-c', DRIVER, ADAPTER_DIR], {
      encoding: 'utf8',
      timeout: 60000,
      env: { PATH: process.env.PATH ?? '' },
    });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({
      early: false,
      late: true,
      text: 'hi',
      usage: { input_tokens: 12, output_tokens: 3 },
      finish: 'stop',
    });
  });
});

describe.skipIf(process.platform === 'win32')('Copilot adapter request loop', () => {
  it('reads the request and writes the answer as UTF-8 when the process uses cp1252', () => {
    const request = {
      operation: 'call',
      model: 'modèle-ż',
      tools: [],
      items: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: 'Hej' },
      ],
    };
    const { protocol, record } = runAdapter('text', request, { PYTHONIOENCODING: 'cp1252' });
    expect(record.model).toBe('modèle-ż');
    expect(record.system).toEqual({ mode: 'replace', content: SYSTEM });
    expect(protocol.at(-1).result.text).toBe('ok');
  });

  it('answers a missing SDK with 400, so the proxy does not retry a permanent failure', () => {
    const { protocol } = runAdapter('no-sdk', { operation: 'status' });
    expect(protocol).toEqual([{ error: expect.stringContaining('microsoft-copilot-sdk==2.0.6'), status: 400 }]);
  });

  it('answers an unexpected SDK exception with 502 and does not pass its text on', () => {
    const { protocol } = runAdapter('boom', { operation: 'status' });
    expect(protocol).toHaveLength(1);
    expect(protocol[0].status).toBe(502);
    expect(protocol[0].error).not.toContain('sk-secret-1');
  });

  it('answers a session error without a status code with 502', () => {
    const { protocol } = runAdapter('session-error', callRequest());
    expect(protocol).toEqual([{ error: expect.any(String), status: 502 }]);
  });

  it('answers a turn that ends without an assistant message with 502', () => {
    const { protocol } = runAdapter('idle', callRequest());
    expect(protocol).toEqual([{ error: expect.any(String), status: 502 }]);
  });

  it('replays tool calls and tool results into the SDK history', () => {
    const { record } = runAdapter('tool', toolRequest());
    expect(record.imported).toEqual([
      { type: 'user.message', data: { content: 'read a.txt', attachments: [] } },
      {
        type: 'assistant.message',
        data: {
          messageId: 'history-2',
          content: '',
          toolRequests: [{ toolCallId: 'call_1', name: 'read_file', arguments: { path: 'a.txt' } }],
        },
      },
      { type: 'tool.execution_start', data: { toolCallId: 'call_1', toolName: 'read_file', arguments: { path: 'a.txt' } } },
      { type: 'tool.execution_complete', data: { toolCallId: 'call_1', success: true, result: { content: 'file text' } } },
    ]);
  });

  it('returns the tool requests of a turn as tool_calls', () => {
    const { protocol } = runAdapter('tool', toolRequest());
    expect(protocol.at(-1).result).toMatchObject({
      text: '',
      finish: 'stop',
      tool_calls: [{ id: 'call_2', name: 'write_file', arguments: { path: 'b.txt', content: 'x' } }],
    });
  });

  it('lets a storage decision through only when the request says true', () => {
    expect(direct().storage).toEqual({ missing: false, string: false, number: false, true: true });
  });

  it('refuses a managed or unresolved Copilot policy and passes a clean one', () => {
    expect(direct().policy).toEqual({ clean: 'ok', managed: 403, unresolved: 403, missing: 403 });
  });

  it('does not keep the sign-in in a file without consent', () => {
    const login = direct().login_refused;
    expect(login.status).toBe(400);
    expect(login.error).toContain('was not saved');
    expect(login.advance).toEqual([null]);
    expect(login.advance).not.toContain(true);
    expect(login.cancelled).toBe(1);
  });

  it('keeps the sign-in in a file only after consent', () => {
    const login = direct().login_consented;
    expect(login.advance).toEqual([null, true]);
    expect(login.result).toEqual({ authenticated: true, login: 'octocat' });
    expect(login.cancelled).toBe(0);
  });
});
