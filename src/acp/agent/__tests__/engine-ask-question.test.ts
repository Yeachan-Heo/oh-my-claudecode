import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentSession } from '../engine.js';
import { type Message, makeQuery, type QueryControl, resultMessage } from './helpers/agent-harness.js';

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()),
  query: vi.fn(),
}));

beforeEach(() => {
  vi.stubEnv('HOME', mkdtempSync(join(tmpdir(), 'omc-engine-ask-home-')));
  vi.stubEnv('OMC_HOME', mkdtempSync(join(tmpdir(), 'omc-engine-ask-omc-')));
  vi.stubEnv('OMC_STATE_DIR', mkdtempSync(join(tmpdir(), 'omc-engine-ask-state-')));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('AgentSession and AskUserQuestion', () => {
  it('denies AskUserQuestion without offering the editor an allow, and tells the model to ask in plain text', async () => {
    const decisions: Message[] = [];
    vi.mocked(query).mockImplementationOnce(((params: Parameters<typeof query>[0]) =>
      makeQuery(params as never, async function* (_text: string, control: QueryControl) {
        decisions.push(await control.canUseTool('AskUserQuestion', { questions: [] }, 'tool-ask'));
        yield resultMessage('s');
      })) as typeof query);
    const session = await AgentSession.start({ cwd: mkdtempSync(join(tmpdir(), 'omc-engine-ask-')) });
    const onPermission = vi.fn(async () => true);

    await expect(session.prompt('ask me', { onEvent: () => undefined, onPermission })).resolves.toBe('end_turn');
    expect(onPermission).not.toHaveBeenCalled();
    expect(decisions).toEqual([
      expect.objectContaining({ behavior: 'deny', message: expect.stringMatching(/plain text/) }),
    ]);
    session.close();
  });

  it('tells the model to end its turn after the question and not to ask again', async () => {
    const decisions: Message[] = [];
    vi.mocked(query).mockImplementationOnce(((params: Parameters<typeof query>[0]) =>
      makeQuery(params as never, async function* (_text: string, control: QueryControl) {
        decisions.push(await control.canUseTool('AskUserQuestion', { questions: [] }, 'tool-ask'));
        yield resultMessage('s');
      })) as typeof query);
    const session = await AgentSession.start({ cwd: mkdtempSync(join(tmpdir(), 'omc-engine-ask-')) });

    await session.prompt('ask me', { onEvent: () => undefined, onPermission: async () => true });
    expect(decisions).toEqual([
      expect.objectContaining({
        behavior: 'deny',
        message: expect.stringMatching(/then end your turn and wait for the user to answer\. Do not call AskUserQuestion again\./),
      }),
    ]);
    session.close();
  });

  it('denies a second AskUserQuestion in the same turn without asking the client', async () => {
    const decisions: Message[] = [];
    const onPermission = vi.fn(async () => true);
    vi.mocked(query).mockImplementationOnce(((params: Parameters<typeof query>[0]) =>
      makeQuery(params as never, async function* (_text: string, control: QueryControl) {
        decisions.push(await control.canUseTool('AskUserQuestion', { questions: [] }, 'tool-ask-1'));
        decisions.push(await control.canUseTool('AskUserQuestion', { questions: [] }, 'tool-ask-2'));
        yield resultMessage('s');
      })) as typeof query);
    const session = await AgentSession.start({ cwd: mkdtempSync(join(tmpdir(), 'omc-engine-ask-')) });

    await expect(session.prompt('ask me', { onEvent: () => undefined, onPermission })).resolves.toBe('end_turn');
    expect(onPermission).not.toHaveBeenCalled();
    expect(decisions).toEqual([
      expect.objectContaining({ behavior: 'deny' }),
      expect.objectContaining({ behavior: 'deny' }),
    ]);
    session.close();
  });
});
