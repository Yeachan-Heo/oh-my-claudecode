import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type AgentEvent, AgentSession } from '../engine.js';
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

describe('AgentSession turns (06.6)', () => {
  it('each prompt is a turn of its own: it ends at its result, and the next prompt starts a new turn', async () => {
    const session = new AgentSession({ cwd: mkdtempSync(join(tmpdir(), 'omc-engine-')) });
    const texts: string[] = [];
    const handlers = {
      onEvent: (event: AgentEvent) => {
        if (event.type === 'text') texts.push(event.text);
      },
      onPermission: async () => false,
    };
    await expect(session.prompt('first', handlers)).resolves.toBe('end_turn');
    await expect(session.prompt('second', handlers)).resolves.toBe('end_turn');
    expect(texts).toEqual(['one', 'two']);
    session.close();
  });
});
