/**
 * ask_later (src/tools/wish-tools.ts), its registration in the WISH group, and `omc answer` (src/cli/commands/answer.ts).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { answerCommand } from '../cli/commands/answer.js';
import { getOmcRoot, validateWorkingDirectory } from '../lib/worktree-paths.js';
import { buildAllTools, getEnabledTools } from '../mcp/tool-registry.js';
import { askAnswerText, confirmAskClaims, openAsks, sharedProjectDir, stampAskOwner, takeAskAnswers } from '../../scripts/lib/wishlist.mjs';
import { askLaterTool } from '../tools/wish-tools.js';

const KEYS = ['OMC_WISHLIST', 'OMC_STATE_DIR', 'OMC_DISABLE_TOOLS'] as const;
const SAVED: Record<string, string | undefined> = {};

let stateDir: string;

beforeEach(() => {
  for (const key of KEYS) SAVED[key] = process.env[key];
  stateDir = mkdtempSync(join(tmpdir(), 'ask-later-state-'));
  process.env.OMC_STATE_DIR = stateDir;
  process.env.OMC_WISHLIST = '1';
  delete process.env.OMC_DISABLE_TOOLS;
});

afterEach(() => {
  for (const key of KEYS) {
    if (SAVED[key] === undefined) delete process.env[key];
    else process.env[key] = SAVED[key];
  }
  rmSync(stateDir, { recursive: true, force: true });
});

type Reply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const ask = (args: Record<string, unknown>) =>
  askLaterTool.handler(args as Parameters<typeof askLaterTool.handler>[0]) as Promise<Reply>;

const toolOmcRoot = (): string => getOmcRoot(sharedProjectDir(validateWorkingDirectory()));

const askArgs = { question: 'Keep the old API?', assumption: 'Keep it; the change is additive' };

describe('ask_later registration', () => {
  it('is registered only with OMC_WISHLIST=1, in the wish category', () => {
    const on = buildAllTools({ OMC_WISHLIST: '1' });
    expect(on.find((tool) => tool.name === 'ask_later')?.category).toBe('wish');
    expect(buildAllTools({}).some((tool) => tool.name === 'ask_later')).toBe(false);
  });

  it('is hidden with the wish group, as wish_capture is', () => {
    const tools = buildAllTools({ OMC_WISHLIST: '1' });
    expect(getEnabledTools('wish', tools).some((tool) => tool.name === 'ask_later')).toBe(false);
    expect(getEnabledTools('lsp', tools).some((tool) => tool.name === 'ask_later')).toBe(true);
  });
});

describe('ask_later replies', () => {
  it('accepts the question at once, with an ask_id, and leaves it unowned until the hook stamps it', async () => {
    const reply = await ask(askArgs);
    expect(reply.isError).toBeUndefined();
    const parsed = JSON.parse(reply.content[0].text) as { status: string; ask_id: string };
    expect(parsed.status).toBe('accepted');
    expect(openAsks(toolOmcRoot())).toEqual([
      expect.objectContaining({ ask_id: parsed.ask_id, question: askArgs.question, session_id: null, agent_id: null }),
    ]);
  });

  it('refuses an ask without an assumption with isError and stores nothing', async () => {
    const reply = await ask({ question: 'Keep it?' });
    expect(reply.isError).toBe(true);
    expect(openAsks(toolOmcRoot())).toEqual([]);
  });

  it('refuses the 101st open ask with ask_list_full and isError', async () => {
    for (let index = 0; index < 100; index += 1) {
      expect((await ask({ ...askArgs, question: `q${index}` })).isError).toBeUndefined();
    }
    const reply = await ask(askArgs);
    expect(reply.isError).toBe(true);
    expect(JSON.parse(reply.content[0].text)).toEqual({ status: 'ask_list_full' });
  });
});

describe('omc answer', () => {
  // The user's terminal: no host Bash variables, whatever the test process runs under.
  const terminalEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
    for (const name of ['CLAUDECODE', 'CLAUDE_SESSION_ID', 'CLAUDECODE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID']) delete env[name];
    return env;
  };
  const cli = (args: { askId?: string; text?: string; drop?: string; fromScript?: boolean }) =>
    answerCommand(args, { cwd: validateWorkingDirectory(), env: terminalEnv(), terminal: true });

  it('is off without OMC_WISHLIST=1', async () => {
    expect((await answerCommand({}, { cwd: stateDir, env: {} })).code).toBe(1);
  });

  it('lists nothing, then the open question with its id', async () => {
    expect(await cli({})).toEqual({ code: 0, stdout: '(no open questions)' });
    const parsed = JSON.parse((await ask(askArgs)).content[0].text) as { ask_id: string };
    const listed = await cli({});
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain(parsed.ask_id);
    expect(listed.stdout).toContain(askArgs.question);
  });

  it('refuses a write outside the user terminal, and a write from an agent command, and stores nothing', async () => {
    const pending = JSON.parse((await ask(askArgs)).content[0].text) as { ask_id: string };
    const notTerminal = await answerCommand({ askId: pending.ask_id, text: 'x' }, { cwd: stateDir, env: terminalEnv(), terminal: false });
    expect(notTerminal.code).toBe(1);
    expect(openAsks(toolOmcRoot()).map((ask) => ask.ask_id)).toContain(pending.ask_id);
    expect(await answerCommand({ askId: pending.ask_id, text: 'x', drop: undefined }, { cwd: stateDir, env: terminalEnv({ CLAUDECODE: '1' }), terminal: true })).toMatchObject({ code: 1 });
  });

  it('drops an open question with --drop and hands nothing over for it', async () => {
    const parsed = JSON.parse((await ask(askArgs)).content[0].text) as { ask_id: string };
    expect((await cli({ drop: parsed.ask_id })).code).toBe(0);
    expect(openAsks(toolOmcRoot()).map((ask) => ask.ask_id)).not.toContain(parsed.ask_id);
  });

  it('refuses an answer from a command of the agent (the host sets its session variable there) and stores nothing', async () => {
    const parsed = JSON.parse((await ask(askArgs)).content[0].text) as { ask_id: string };
    stampAskOwner(toolOmcRoot(), parsed.ask_id, { session_id: 'sess-A', agent_id: null });
    const fromAgent = await answerCommand({ askId: parsed.ask_id, text: 'Keep it.' }, {
      cwd: stateDir,
      env: terminalEnv({ CLAUDE_CODE_SESSION_ID: 'sess-A' }),
      terminal: true,
    });
    expect(fromAgent.code).toBe(1);
    expect(openAsks(toolOmcRoot()).map((ask) => ask.ask_id)).toEqual([parsed.ask_id]);
    expect(takeAskAnswers(toolOmcRoot(), { sessionId: 'sess-A', agentId: null })).toEqual([]);
  });

  it('stores the answer once, and the hand-over then gives it to the session that asked', async () => {
    const parsed = JSON.parse((await ask(askArgs)).content[0].text) as { ask_id: string };
    stampAskOwner(toolOmcRoot(), parsed.ask_id, { session_id: 'sess-A', agent_id: null });

    expect((await cli({ askId: parsed.ask_id, text: 'Keep it.' })).code).toBe(0);
    expect(await cli({ askId: parsed.ask_id, text: 'Drop it.' })).toMatchObject({ code: 1 });
    expect(await cli({ askId: 'ask-0000000000000000', text: 'x' })).toMatchObject({ code: 1 });
    expect(await cli({ askId: parsed.ask_id, text: '   ' })).toMatchObject({ code: 1 });

    const due = takeAskAnswers(toolOmcRoot(), { sessionId: 'sess-A', agentId: null });
    expect(due).toHaveLength(1);
    expect(askAnswerText(due[0])).toContain('Answer from the user of this computer: Keep it.');
    confirmAskClaims();
  });
});
