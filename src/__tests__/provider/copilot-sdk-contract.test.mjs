/* global process */
// Contract with the pinned Copilot SDK (microsoft-copilot-sdk==2.0.6): the names that scripts/provider/copilot/adapter.py
// imports must exist, and the installed version must be the pin. The device-code sign-in entry point is not part of the
// SDK's public interface, so a pin change must run this file. It is skipped unless OMC_TEST_COPILOT_RUNTIME names a Python
// interpreter that has the pinned SDK. No workflow in .github sets that variable, so this test runs only by hand.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';

const python = process.env.OMC_TEST_COPILOT_RUNTIME || '';

const CHECK = [
  'import inspect',
  'import copilot.rpc as sdk',
  'from copilot import CopilotClient, RuntimeConnection',
  'from copilot._generated.rpc import _InternalServerRpc',
  'from copilot.tools import Tool',
  'for name in ("AccountDeviceCodeLoginBeginRequest", "AccountDeviceCodeLoginAdvanceRequest",',
  '             "AccountDeviceCodeLoginRequest", "SessionHistoryImportConversationRequest", "SendMessagesRequest"):',
  '    assert hasattr(sdk, name), name',
  'assert hasattr(sdk.SessionHistoryImportConversationRequest, "from_dict"), "from_dict"',
  'assert hasattr(CopilotClient, "_started_client"), "_started_client"',
  'assert {"name", "description", "parameters", "handler", "defer", "overrides_built_in_tool"} <= set(inspect.signature(Tool).parameters), "Tool"',
  'assert callable(RuntimeConnection.for_inprocess)',
  'import importlib.metadata as metadata',
  'assert metadata.version("microsoft-copilot-sdk") == "2.0.6", metadata.version("microsoft-copilot-sdk")',
  'print("contract ok")',
].join('\n');

describe.skipIf(!python)('pinned Copilot SDK contract', () => {
  it('pins the SDK version and exposes the imports and sign-in request types the adapter uses', () => {
    const run = spawnSync(python, ['-c', CHECK], {
      encoding: 'utf8',
      timeout: 60000,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
    });
    expect(run.stderr).toBe('');
    expect(run.stdout.trim()).toBe('contract ok');
    expect(run.status).toBe(0);
  });
});
