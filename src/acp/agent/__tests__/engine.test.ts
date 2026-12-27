import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type AgentEvent, AgentSession } from '../engine.js';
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
    const session = await AgentSession.start({ cwd: mkdtempSync(join(tmpdir(), 'omc-engine-')) });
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
    const session = await AgentSession.start({ cwd: mkdtempSync(join(tmpdir(), 'omc-engine-')) });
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

type ToolServer = { instance: { _registeredTools: Record<string, unknown> } };

const toolNames = (server: ToolServer): string[] => Object.keys(server.instance._registeredTools).sort();

describe('AgentSession steer that the turn ends before sending', () => {
  it('a cancelled turn reports the steer it never sent as steer.dropped, before it resolves', async () => {
    vi.mocked(query).mockImplementationOnce(((params: Parameters<typeof query>[0]) =>
      makeQuery(params as never, async function* (_text: string, control: QueryControl) {
        yield assistantText('s', 'one');
        await control.interrupted;
        yield resultMessage('s', 'error_during_execution');
      })) as typeof query);
    const session = await AgentSession.start({ cwd: mkdtempSync(join(tmpdir(), 'omc-engine-')) });
    const events: AgentEvent[] = [];
    const done = session.prompt('first', {
      onEvent: (event) => {
        events.push(event);
      },
      onPermission: async () => false,
    });
    session.steer('later');
    await session.cancel();

    await expect(done).resolves.toBe('cancelled');
    expect(events).toContainEqual({ type: 'steer_dropped', text: 'later' });
    session.close();
  });

  it('a turn that hits the turn limit reports the steer it never sent as steer.dropped', async () => {
    vi.mocked(query).mockImplementationOnce(((params: Parameters<typeof query>[0]) =>
      makeQuery(params as never, async function* () {
        yield assistantText('s', 'one');
        yield resultMessage('s', 'error_max_turns');
      })) as typeof query);
    const session = await AgentSession.start({ cwd: mkdtempSync(join(tmpdir(), 'omc-engine-')) });
    const events: AgentEvent[] = [];
    const done = session.prompt('first', {
      onEvent: (event) => {
        events.push(event);
      },
      onPermission: async () => false,
    });
    session.steer('later');

    await expect(done).resolves.toBe('max_turn_requests');
    expect(events).toEqual([
      { type: 'text', text: 'one' },
      { type: 'steer_dropped', text: 'later' },
    ]);
    session.close();
  });
});

describe('AgentSession tool server', () => {
  it('gives two sessions in one directory their own tool server, with the same tools', async () => {
    vi.mocked(query).mockClear();
    const cwd = mkdtempSync(join(tmpdir(), 'omc-engine-tools-'));
    const first = await AgentSession.start({ cwd });
    const second = await AgentSession.start({ cwd });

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

describe('AgentSession turn results', () => {
  const handlers = { onEvent: () => undefined, onPermission: async () => false };

  it('a result that is not success fails the turn, although the SDK reports is_error false', async () => {
    vi.mocked(query).mockImplementationOnce(((params: Parameters<typeof query>[0]) =>
      makeQuery(params as never, async function* () {
        yield resultMessage('s', 'error_during_execution');
      })) as typeof query);
    const session = await AgentSession.start({ cwd: mkdtempSync(join(tmpdir(), 'omc-engine-')) });

    await expect(session.prompt('go', handlers)).rejects.toMatchObject({ code: 'ACP_TURN_FAILED' });
    session.close();
  });

  it('an API error fails the turn with the error text the SDK puts in result', async () => {
    vi.mocked(query).mockImplementationOnce(((params: Parameters<typeof query>[0]) =>
      makeQuery(params as never, async function* () {
        yield resultMessage('s', 'success', { is_error: true, result: 'Invalid API key' });
      })) as typeof query);
    const session = await AgentSession.start({ cwd: mkdtempSync(join(tmpdir(), 'omc-engine-')) });

    await expect(session.prompt('go', handlers)).rejects.toThrow('the turn failed: Invalid API key');
    session.close();
  });
});
