import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentSession } from '../engine.js';
import { assistantText, makeQuery, type Responder, resultMessage } from './helpers/agent-harness.js';

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()),
  query: vi.fn(),
}));

/** The SDK answers each user message with its own result. */
const respond: Responder = async function* (text: string) {
  yield assistantText('s', text === 'first' ? 'one' : 'two');
  yield resultMessage('s');
};

beforeEach(() => {
  vi.mocked(query).mockImplementation(((params: Parameters<typeof query>[0]) =>
    makeQuery(params as never, respond)) as typeof query);
});

describe('AgentSession steer (06.6)', () => {
  it('a steered message belongs to the running turn, which ends at the result of the last message', async () => {
    const session = new AgentSession({ cwd: mkdtempSync(join(tmpdir(), 'omc-engine-')) });
    const texts: string[] = [];
    const done = session.prompt('first', {
      onEvent: (event) => {
        if (event.type === 'text') texts.push(event.text);
      },
      onPermission: async () => false,
    });
    session.steer('second');

    await expect(done).resolves.toBe('end_turn');
    expect(texts).toEqual(['one', 'two']);
    session.close();
  });
});

type ToolServer = { instance: { _registeredTools: Record<string, unknown> } };

const toolNames = (server: ToolServer): string[] => Object.keys(server.instance._registeredTools).sort();

describe('AgentSession tool server', () => {
  it('gives two sessions in one directory their own tool server, with the same tools', () => {
    vi.mocked(query).mockClear();
    const cwd = mkdtempSync(join(tmpdir(), 'omc-engine-tools-'));
    const first = new AgentSession({ cwd });
    const second = new AgentSession({ cwd });

    const [firstServer, secondServer] = vi.mocked(query).mock.calls.map(
      ([params]) => (params.options?.mcpServers as unknown as Record<string, ToolServer>).t,
    );
    expect(firstServer).not.toBe(secondServer);
    expect(toolNames(firstServer).length).toBeGreaterThan(0);
    expect(toolNames(secondServer)).toEqual(toolNames(firstServer));
    first.close();
    second.close();
  });
});
