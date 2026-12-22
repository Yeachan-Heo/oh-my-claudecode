import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentSession } from '../engine.js';
import { assistantText, makeQuery, type QueryControl, queryControls, type Responder, resultMessage } from './helpers/agent-harness.js';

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

  it('a message steered during a tool call is not folded into that turn: it gets its own result', async () => {
    const absorbed: string[] = [];
    vi.mocked(query).mockImplementationOnce(((params: Parameters<typeof query>[0]) =>
      makeQuery(params as never, async function* (text: string, control: QueryControl) {
        if (text !== 'tool') {
          yield assistantText('s', 'two');
          yield resultMessage('s');
          return;
        }
        yield assistantText('s', 'one');
        await control.toolDone;
        await new Promise((resolve) => setTimeout(resolve, 0));
        // The SDK folds the queued messages into the running turn, and one result then answers them all.
        absorbed.push(...control.takeQueued());
        yield resultMessage('s');
      })) as typeof query);
    const session = new AgentSession({ cwd: mkdtempSync(join(tmpdir(), 'omc-engine-')) });
    const texts: string[] = [];
    const done = session.prompt('tool', {
      onEvent: (event) => {
        if (event.type === 'text') texts.push(event.text);
      },
      onPermission: async () => false,
    });
    session.steer('second');
    queryControls[queryControls.length - 1].finishTool();

    await expect(done).resolves.toBe('end_turn');
    expect(absorbed).toEqual([]);
    expect(texts).toEqual(['one', 'two']);
    session.close();
  });
});
