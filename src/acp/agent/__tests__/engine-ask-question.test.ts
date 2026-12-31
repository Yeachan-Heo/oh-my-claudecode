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
});
