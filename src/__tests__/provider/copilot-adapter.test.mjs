/* global process, URL */
// The turn state machine of scripts/provider/copilot/adapter.py, driven with SDK-shaped events. No SDK, no network.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ADAPTER_DIR = dirname(fileURLToPath(new URL('../../../scripts/provider/copilot/adapter.py', import.meta.url)));
const python = process.env.OMC_TEST_PYTHON || 'python3';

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
