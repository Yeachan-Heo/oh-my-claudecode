import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { evaluateFinalize } from '../../../scripts/lib/finalize-verdict.mjs';
import { isDaemonRunning } from '../../features/rate-limit-wait/daemon.js';
import {
  capturePaneContent,
  isPaneAlive,
  paneLiveness,
  paneProviderIdentity,
  providerRunningInPane,
  sendResumeSequence,
  sendToPaneOutcome,
} from '../../features/rate-limit-wait/tmux-detector.js';
import { tmuxExec } from '../../cli/tmux-utils.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { operateStop } from '../../cli/commands/operate.js';
import { REPAIR_PROMPTS, finalizeRepairPrompt, paneLockPath, runOperate, startPrompt } from '../loop.js';
import { defaultTmuxSocket } from '../session-link.js';
import { createOperateState, readOperateState, resumeOperateState, saveOperateState, type OperateState } from '../state.js';
import {
  ASSISTANT_TEXT_LINE,
  TOOL_RESULT_LINE,
  fakeClock,
  makeRepo,
  TEST_TMUX_SOCKET,
  writeMarker,
  writeTranscript,
} from './helpers.js';

vi.mock('../../features/rate-limit-wait/tmux-detector.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../features/rate-limit-wait/tmux-detector.js')>()),
  isPaneAlive: vi.fn(() => true),
  capturePaneContent: vi.fn(() => ''),
  sendToPaneOutcome: vi.fn(() => 'delivered'),
  sendResumeSequence: vi.fn(() => true),
  providerRunningInPane: vi.fn(() => true),
  paneLiveness: vi.fn(() => 'dead'),
  paneProviderIdentity: vi.fn(() => null),
}));

vi.mock('../../features/rate-limit-wait/daemon.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../features/rate-limit-wait/daemon.js')>()),
  isDaemonRunning: vi.fn(() => false),
}));

vi.mock('../../../scripts/lib/finalize-verdict.mjs', () => ({
  evaluateFinalize: vi.fn(() => ({ verdict: 'COMPLETE', reasons: [], missing: [] })),
}));

vi.mock('../../cli/tmux-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cli/tmux-utils.js')>();
  return {
    ...actual,
    tmuxExec: vi.fn((args: string[]) => (args.includes('display-message') ? '4242\n' : '')),
  };
});

const KEYWORD_DETECTOR = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..', 'scripts', 'keyword-detector.mjs');

const IDLE_SCREEN = 'Claude Code\n⏺ Bash(npm test)\n❯ \n';
// The live limit menu is the first option of the screen: the classifier reads a limit only with it.
const RATE_LIMIT_SCREEN = "Claude Code\nYou've hit your limit · resets 5pm\n❯ 1. Stop and wait for limit to reset\n";
const CONFIG = { commands: [{ name: 'unit', run: 'npm test' }], requirePr: false, requireReview: false };
// The row the provider writes when the usage limit is reached; the screen then has no live menu.
const USAGE_LIMIT_LINE = JSON.stringify({
  type: 'assistant',
  isApiErrorMessage: true,
  apiError: 'usage_limit_reached',
  message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: "You've hit your limit · resets 5pm" }] },
});

interface Frame {
  content: string;
  /** Lines written to the transcript when this frame is observed. */
  transcript?: string[];
}

interface Context {
  repo: string;
  omcRoot: string;
  transcript: string;
}

let ctx: Context;

beforeEach(() => {
  const repo = makeRepo('loop');
  const omcRoot = getOmcRoot(repo);
  const transcript = join(repo, 'transcript.jsonl');
  ctx = { repo, omcRoot, transcript };
  writeMarker(omcRoot, 'sess-loop', { tmux_pane: '%7', transcript_path: transcript });

  vi.mocked(isPaneAlive).mockReset().mockReturnValue(true);
  vi.mocked(capturePaneContent).mockReset();
  vi.mocked(sendToPaneOutcome).mockReset().mockReturnValue('delivered');
  vi.mocked(sendResumeSequence).mockReset().mockReturnValue(true);
  vi.mocked(providerRunningInPane).mockReset().mockReturnValue(true);
  vi.mocked(isDaemonRunning).mockReset().mockReturnValue(false);
  vi.mocked(paneLiveness).mockReset().mockReturnValue('dead');
  vi.mocked(evaluateFinalize)
    .mockReset()
    .mockReturnValue({ verdict: 'COMPLETE', reasons: [], missing: [] });
  vi.mocked(tmuxExec)
    .mockReset()
    .mockImplementation((args: string[]) => (args.includes('display-message') ? '4242\n' : ''));
});

afterEach(() => {
  rmSync(ctx.repo, { recursive: true, force: true });
});

/**
 * Captured panes come from `frames`, one per capture; the last frame repeats. A frame's transcript is written on its
 * first use only: rewriting it would move the transcript mtime and restart its quiet window.
 */
function scriptPanes(frames: Frame[]): void {
  let next = 0;
  vi.mocked(capturePaneContent).mockImplementation(() => {
    const frame = frames[Math.min(next, frames.length - 1)];
    if (frame.transcript && next < frames.length) writeTranscript(ctx.transcript, frame.transcript);
    next += 1;
    return frame.content;
  });
}

function newState(overrides: { maxIterations?: number; maxRepairs?: number; noFinalize?: boolean; restart?: boolean; promptSent?: boolean; transcriptPath?: string | null; cwd?: string | null } = {}): OperateState {
  const state = createOperateState(
    {
      goal: 'Ship the parser fix',
      paneId: '%7',
      panePid: '4242',
      tmuxSocket: TEST_TMUX_SOCKET,
      sessionId: 'sess-loop',
      transcriptPath: overrides.transcriptPath === undefined ? ctx.transcript : overrides.transcriptPath,
      cwd: overrides.cwd,
      maxIterations: overrides.maxIterations ?? 10,
      maxRepairsPerClass: 3,
      maxRepairs: overrides.maxRepairs ?? 8,
      noFinalize: overrides.noFinalize ?? false,
      restart: overrides.restart ?? false,
    },
    'a1b2c3d4',
  );
  state.promptSent = overrides.promptSent ?? true;
  saveOperateState(ctx.omcRoot, state);
  return state;
}

function run(state: OperateState, clock = fakeClock(), pollMs = 130_000): Promise<OperateState> {
  return runOperate(state, { cwd: ctx.repo, omcRoot: ctx.omcRoot, finalizeConfig: CONFIG, clock, pollMs });
}

function sentTexts(): string[] {
  return vi.mocked(sendToPaneOutcome).mock.calls.map((call) => call[1]);
}

describe('operate loop with a fake pane', () => {
  it('stall, stall, then completion: two continuation prompts and COMPLETE', async () => {
    scriptPanes([
      { content: IDLE_SCREEN, transcript: [TOOL_RESULT_LINE] },
      // Each continuation reads the pane twice: the iteration's observation, then the control read before the send.
      { content: IDLE_SCREEN },
      { content: IDLE_SCREEN },
      { content: IDLE_SCREEN },
      { content: IDLE_SCREEN },
      { content: IDLE_SCREEN, transcript: [ASSISTANT_TEXT_LINE] },
      { content: IDLE_SCREEN },
    ]);
    const done = await run(newState());
    expect(done.status).toBe('complete');
    expect(done.iteration).toBe(5);
    expect(done.repairs).toEqual({ total: 2, byClass: { stalled: 2 } });
    expect(sentTexts()).toEqual([REPAIR_PROMPTS.stalled, REPAIR_PROMPTS.stalled]);
    expect(vi.mocked(evaluateFinalize)).toHaveBeenCalledTimes(1);
  });

  it('a limit menu that shows only in the control read before a repair gets the limit handling, and no text is typed', async () => {
    const limitScreen = "Claude Code\nYou've hit your limit · resets 5pm\n❯ 1. Stop and wait for limit to reset\n";
    scriptPanes([
      { content: IDLE_SCREEN, transcript: [TOOL_RESULT_LINE] },
      { content: IDLE_SCREEN },
      // The limit menu is drawn after the stall was seen and before the repair is typed.
      { content: limitScreen },
    ]);
    const done = await run(newState({ maxIterations: 4 }));
    expect(done.status).toBe('window_closed');
    expect(vi.mocked(sendResumeSequence)).toHaveBeenCalled();
    expect(sentTexts()).toEqual([]);
  });

  it('four stalls: the loop ends after 3 repairs with budget_exhausted', async () => {
    scriptPanes([
      { content: IDLE_SCREEN, transcript: [TOOL_RESULT_LINE] },
      { content: IDLE_SCREEN },
    ]);
    const done = await run(newState());
    expect(done.status).toBe('budget_exhausted');
    expect(done.repairs).toEqual({ total: 3, byClass: { stalled: 3 } });
    expect(done.iteration).toBe(5);
    expect(sentTexts()).toEqual([REPAIR_PROMPTS.stalled, REPAIR_PROMPTS.stalled, REPAIR_PROMPTS.stalled]);
  });

  it('an owner confirmation from the gate stops the loop', async () => {
    vi.mocked(evaluateFinalize).mockReturnValueOnce({
      verdict: 'OWNER_CONFIRMATION_REQUIRED',
      reasons: ['the review asks for an owner decision'],
      missing: [],
    });
    scriptPanes([{ content: IDLE_SCREEN, transcript: [ASSISTANT_TEXT_LINE] }, { content: IDLE_SCREEN }]);
    const done = await run(newState());
    expect(done.status).toBe('owner_confirmation_required');
    expect(done.iteration).toBe(2);
    expect(sentTexts()).toEqual([]);
  });

  it('a completion without receipts sends the missing checks, never COMPLETE', async () => {
    vi.mocked(evaluateFinalize).mockReturnValue({
      verdict: 'BLOCKED',
      reasons: ['command unit has no valid receipt for HEAD'],
      missing: ['unit'],
    });
    scriptPanes([{ content: IDLE_SCREEN, transcript: [ASSISTANT_TEXT_LINE] }]);
    const done = await run(newState());
    expect(done.status).toBe('budget_exhausted');
    expect(done.repairs.byClass.completed).toBe(3);
    const texts = sentTexts();
    expect(texts.length).toBe(3);
    for (const text of texts) expect(text).toContain('unit');
  });

  it('without finalize (--no-finalize) a completion is completed_unverified and the gate is not run', async () => {
    scriptPanes([{ content: IDLE_SCREEN, transcript: [ASSISTANT_TEXT_LINE] }, { content: IDLE_SCREEN }]);
    const done = await run(newState({ noFinalize: true }));
    expect(done.status).toBe('completed_unverified');
    expect(vi.mocked(evaluateFinalize)).not.toHaveBeenCalled();
  });

  it('sends the start prompt once; resuming with the same id does not send it again', async () => {
    scriptPanes([{ content: IDLE_SCREEN, transcript: [ASSISTANT_TEXT_LINE] }]);
    const clock = fakeClock();
    const first = await run(newState({ maxIterations: 1, promptSent: false, noFinalize: true }), clock);
    expect(first.status).toBe('window_closed');
    expect(sentTexts()).toEqual([startPrompt('Ship the parser fix')]);

    scriptPanes([{ content: IDLE_SCREEN }]);
    const resumed = readOperateState(ctx.omcRoot, 'a1b2c3d4');
    expect(resumed?.promptSent).toBe(true);
    if (!resumed) throw new Error('the first run did not save its state');
    // The path `omc operate resume` takes: the state comes from disk and is resumed as it is.
    resumeOperateState(ctx.omcRoot, resumed);
    const second = await run(resumed, clock);
    expect(second.status).toBe('completed_unverified');
    expect(second.iteration).toBe(1);
    expect(sentTexts()).toEqual([startPrompt('Ship the parser fix')]);
  });

  it('a repair the pane did not take is not counted; an unconfirmed one stops the loop', async () => {
    vi.mocked(sendToPaneOutcome).mockReturnValueOnce('not_attempted');
    scriptPanes([{ content: IDLE_SCREEN, transcript: [TOOL_RESULT_LINE] }, { content: IDLE_SCREEN }]);
    const notTaken = await run(newState({ maxIterations: 3 }));
    expect(notTaken.status).toBe('window_closed');
    expect(notTaken.repairs).toEqual({ total: 1, byClass: { stalled: 1 } });
    expect(notTaken.lastSend).toBe('delivered');

    vi.mocked(sendToPaneOutcome).mockReturnValueOnce('unconfirmed');
    scriptPanes([{ content: IDLE_SCREEN, transcript: [TOOL_RESULT_LINE] }, { content: IDLE_SCREEN }]);
    const unconfirmed = await run(newState({ promptSent: true }));
    expect(unconfirmed.status).toBe('blocked');
    expect(unconfirmed.repairs.total).toBe(0);
  });

  it('a rate limit with the omc wait daemon running is only observed: no keys from the loop', async () => {
    vi.mocked(isDaemonRunning).mockReturnValue(true);
    // The daemon resumes the panes of the default tmux server, so this run's pane is on that server.
    writeMarker(ctx.omcRoot, 'sess-loop', { tmux_pane: '%7', tmux_socket: defaultTmuxSocket(), transcript_path: ctx.transcript });
    scriptPanes([{ content: RATE_LIMIT_SCREEN }]);
    const state = newState({ maxIterations: 1 });
    state.tmuxSocket = defaultTmuxSocket();
    saveOperateState(ctx.omcRoot, state);
    const done = await run(state);
    expect(done.status).toBe('window_closed');
    expect(done.resumedBy).toBe('daemon');
    expect(sentTexts()).toEqual([]);
    expect(vi.mocked(sendResumeSequence)).not.toHaveBeenCalled();
  });

  it('a rate limit with the omc wait daemon running on another tmux server is answered by the loop', async () => {
    vi.mocked(isDaemonRunning).mockReturnValue(true);
    // The daemon resumes only the default server, so the pane on this other server is the loop's own to answer.
    const otherSocket = '/tmp/tmux-1000/work';
    writeMarker(ctx.omcRoot, 'sess-loop', { tmux_pane: '%7', tmux_socket: otherSocket, transcript_path: ctx.transcript });
    scriptPanes([{ content: RATE_LIMIT_SCREEN }]);
    const state = newState({ maxIterations: 1 });
    state.tmuxSocket = otherSocket;
    saveOperateState(ctx.omcRoot, state);
    const done = await run(state);
    expect(done.status).toBe('window_closed');
    expect(done.resumedBy).toBe('operate');
    expect(vi.mocked(sendResumeSequence)).toHaveBeenCalledWith('%7', otherSocket);
  });

  it('a rate limit without the daemon resumes the pane with sendResumeSequence', async () => {
    vi.mocked(isDaemonRunning).mockReturnValue(false);
    scriptPanes([{ content: RATE_LIMIT_SCREEN }]);
    const done = await run(newState({ maxIterations: 1 }));
    expect(done.resumedBy).toBe('operate');
    expect(vi.mocked(sendResumeSequence).mock.calls[0]?.[0]).toBe('%7');
  });

  it('a dead pane without --restart ends the loop with pane_dead and sends nothing', async () => {
    vi.mocked(isPaneAlive).mockReturnValue(false);
    scriptPanes([{ content: '' }]);
    const done = await run(newState());
    expect(done.status).toBe('pane_dead');
    expect(sentTexts()).toEqual([]);
  });

  it('a pane whose start marker now names another session is blocked before any send', async () => {
    writeMarker(ctx.omcRoot, 'sess-other', { tmux_pane: '%7', started_at: '2099-01-01T00:00:00.000Z' });
    scriptPanes([{ content: IDLE_SCREEN, transcript: [TOOL_RESULT_LINE] }]);
    const done = await run(newState());
    expect(done.status).toBe('blocked');
    expect(done.reason).toContain('sess-other');
    expect(sentTexts()).toEqual([]);
  });

  it('a stop request ends the loop before the next observation', async () => {
    const state = newState();
    operateStop({ cwd: ctx.repo, id: state.id, out: () => undefined });
    scriptPanes([{ content: IDLE_SCREEN }]);
    const done = await run(state);
    expect(done.status).toBe('stopped');
    expect(vi.mocked(capturePaneContent)).not.toHaveBeenCalled();
  });
});

describe('pane classes and their repairs', () => {
  it('answers a provider error on a quiet pane with the retry prompt', async () => {
    scriptPanes([{ content: 'Claude Code\nAPI Error: 529 {"type":"error"}\n❯ \n', transcript: [TOOL_RESULT_LINE] }]);
    const done = await run(newState({ maxIterations: 2 }));
    expect(done.status).toBe('window_closed');
    expect(sentTexts()).toEqual([REPAIR_PROMPTS.api_error]);
    expect(done.repairs.byClass.api_error).toBe(1);
  });

  it('answers a full context with /compact typed alone, not inside a sentence', async () => {
    scriptPanes([{ content: 'Claude Code\nPrompt is too long\n❯ \n', transcript: [TOOL_RESULT_LINE] }]);
    const done = await run(newState({ maxIterations: 2 }));
    expect(done.status).toBe('window_closed');
    expect(sentTexts()).toEqual(['/compact']);
  });

  it('stops at a question on the pane and sends nothing', async () => {
    scriptPanes([
      {
        content: 'Claude Code\nDo you want to make this edit to parser.ts?\n❯ 1. Yes\n  2. No\n',
        transcript: [TOOL_RESULT_LINE],
      },
    ]);
    const done = await run(newState({ maxIterations: 5 }));
    expect(done.status).toBe('awaiting_input');
    expect(done.iteration).toBe(2);
    expect(sentTexts()).toEqual([]);
  });

  it('ends with budget_exhausted when the total repair budget is spent, whatever the class', async () => {
    scriptPanes([
      { content: IDLE_SCREEN, transcript: [TOOL_RESULT_LINE] },
      { content: IDLE_SCREEN },
    ]);
    const done = await run(newState({ maxRepairs: 2 }));
    expect(done.status).toBe('budget_exhausted');
    expect(done.repairs).toEqual({ total: 2, byClass: { stalled: 2 } });
    expect(sentTexts()).toEqual([REPAIR_PROMPTS.stalled, REPAIR_PROMPTS.stalled]);
  });

  it('restarts a pane that keeps exiting three times, then ends with budget_exhausted', async () => {
    writeTranscript(ctx.transcript, [TOOL_RESULT_LINE]);
    vi.mocked(isPaneAlive).mockReturnValue(false);
    scriptPanes([{ content: IDLE_SCREEN }]);
    const done = await run(newState({ restart: true }));
    expect(done.status).toBe('budget_exhausted');
    expect(done.repairs.byClass.pane_dead).toBe(3);
    expect(sentTexts()).toEqual([REPAIR_PROMPTS.pane_dead, REPAIR_PROMPTS.pane_dead, REPAIR_PROMPTS.pane_dead]);
  });

  it('sends the resume sequence once for one limit screen, not on every observation', async () => {
    scriptPanes([{ content: RATE_LIMIT_SCREEN }]);
    const done = await run(newState({ maxIterations: 3 }));
    expect(done.status).toBe('window_closed');
    expect(vi.mocked(sendResumeSequence)).toHaveBeenCalledTimes(1);
  });

  it('blocks a rate-limited pane whose marker now names another session, and sends no resume', async () => {
    writeMarker(ctx.omcRoot, 'sess-other', { tmux_pane: '%7', started_at: '2099-01-01T00:00:00.000Z' });
    scriptPanes([{ content: RATE_LIMIT_SCREEN }]);
    const done = await run(newState());
    expect(done.status).toBe('blocked');
    expect(vi.mocked(sendResumeSequence)).not.toHaveBeenCalled();
  });

  it('blocks a dead pane whose marker now names another session, and respawns nothing', async () => {
    writeTranscript(ctx.transcript, [TOOL_RESULT_LINE]);
    writeMarker(ctx.omcRoot, 'sess-other', { tmux_pane: '%7', started_at: '2099-01-01T00:00:00.000Z' });
    vi.mocked(isPaneAlive).mockReturnValue(false);
    scriptPanes([{ content: '' }]);
    const done = await run(newState({ restart: true, maxIterations: 2 }));
    expect(done.status).toBe('blocked');
    expect(vi.mocked(tmuxExec).mock.calls.some((call) => call[0].includes('respawn-pane'))).toBe(false);
  });

  it('writes the restart receipt before the pane is respawned', async () => {
    writeTranscript(ctx.transcript, [TOOL_RESULT_LINE]);
    const receiptsDir = join(ctx.omcRoot, 'state', 'operate', 'receipts');
    let receiptWhenRespawned = false;
    vi.mocked(tmuxExec).mockImplementation((args: string[]) => {
      if (args.includes('respawn-pane')) receiptWhenRespawned = readdirSync(receiptsDir).length > 0;
      if (args.includes('display-message')) return '4242\n';
      return '';
    });
    vi.mocked(isPaneAlive).mockReturnValueOnce(false).mockReturnValue(true);
    scriptPanes([{ content: IDLE_SCREEN }]);
    await run(newState({ maxIterations: 2, restart: true }));
    expect(receiptWhenRespawned).toBe(true);
  });

  it('does not send the continuation to a respawned pane whose claude is not running', async () => {
    writeTranscript(ctx.transcript, [TOOL_RESULT_LINE]);
    vi.mocked(isPaneAlive).mockReturnValueOnce(false).mockReturnValue(true);
    vi.mocked(providerRunningInPane).mockReturnValue(false);
    scriptPanes([{ content: IDLE_SCREEN }]);
    const done = await run(newState({ maxIterations: 2, restart: true }));
    expect(done.status).toBe('blocked');
    expect(done.reason).toContain('not running');
    expect(sentTexts()).toEqual([]);
  });

  it('blocks a restart when the transcript cannot be fingerprinted, since the receipt would prove nothing', async () => {
    vi.mocked(isPaneAlive).mockReturnValue(false);
    scriptPanes([{ content: '' }]);
    const done = await run(newState({ maxIterations: 2, restart: true, transcriptPath: null }));
    expect(done.status).toBe('blocked');
    expect(done.reason).toContain('transcript');
    expect(vi.mocked(tmuxExec).mock.calls.some((call) => call[0].includes('respawn-pane'))).toBe(false);
  });

  it('blocks a quiet pane with no transcript instead of repairing a session it cannot read', async () => {
    scriptPanes([{ content: IDLE_SCREEN }]);
    const done = await run(newState({ transcriptPath: null }));
    expect(done.status).toBe('blocked');
    expect(done.reason).toContain('transcript');
    expect(sentTexts()).toEqual([]);
  });

  it('sends nothing when claude is no longer running in the pane (the pane shows its shell)', async () => {
    vi.mocked(providerRunningInPane).mockReturnValue(false);
    scriptPanes([{ content: IDLE_SCREEN, transcript: [TOOL_RESULT_LINE] }, { content: IDLE_SCREEN }]);
    const done = await run(newState());
    expect(done.status).toBe('blocked');
    expect(done.reason).toContain('not running');
    expect(sentTexts()).toEqual([]);
  });

  it('does not type the start prompt into a pane whose claude has exited', async () => {
    vi.mocked(providerRunningInPane).mockReturnValue(false);
    scriptPanes([{ content: IDLE_SCREEN }]);
    const done = await run(newState({ promptSent: false, maxIterations: 1, noFinalize: true }));
    expect(done.status).toBe('blocked');
    expect(sentTexts()).toEqual([]);
  });

  it('hands the finalize gate the repository, the state root, the config and network access', async () => {
    scriptPanes([{ content: IDLE_SCREEN, transcript: [ASSISTANT_TEXT_LINE] }]);
    const done = await run(newState());
    expect(done.status).toBe('complete');
    expect(vi.mocked(evaluateFinalize)).toHaveBeenCalledWith(ctx.repo, { omcRoot: ctx.omcRoot, config: CONFIG, network: true });
  });
});

describe('pane_dead restart with a receipt first', () => {
  it('writes the receipt, verifies it, respawns the pane with --resume and continues', async () => {
    writeTranscript(ctx.transcript, [TOOL_RESULT_LINE]);
    vi.mocked(isPaneAlive).mockReturnValueOnce(false).mockReturnValue(true);
    // A dead pane is not captured, so the first capture is the resumed session.
    scriptPanes([{ content: IDLE_SCREEN }]);
    const done = await run(newState({ maxIterations: 2, restart: true }));

    expect(done.status).toBe('window_closed');
    expect(done.repairs.byClass.pane_dead).toBe(1);
    expect(sentTexts()).toEqual([REPAIR_PROMPTS.pane_dead]);
    const respawn = vi.mocked(tmuxExec).mock.calls.find((call) => call[0].includes('respawn-pane'));
    expect(respawn?.[0]).toEqual(['-S', TEST_TMUX_SOCKET, 'respawn-pane', '-k', '-t', '%7', 'claude --resume sess-loop']);

    const receiptsDir = join(ctx.omcRoot, 'state', 'operate', 'receipts');
    const receipts = readdirSync(receiptsDir);
    expect(receipts).toHaveLength(1);
    const receipt = JSON.parse(readFileSync(join(receiptsDir, receipts[0]), 'utf-8')) as Record<string, unknown>;
    expect(receipt.sessionId).toBe('sess-loop');
    expect(receipt.transcriptPath).toBe(ctx.transcript);
    expect(receipt.transcriptSize).toBe(statSync(ctx.transcript).size);
    expect(receipt.transcriptTailSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('a receipt that cannot be written stops the loop as blocked and does not restart the pane', async () => {
    writeTranscript(ctx.transcript, [TOOL_RESULT_LINE]);
    const operateDir = join(ctx.omcRoot, 'state', 'operate');
    mkdirSync(operateDir, { recursive: true });
    writeFileSync(join(operateDir, 'receipts'), 'a file where the receipts directory belongs');
    vi.mocked(isPaneAlive).mockReturnValue(false);
    scriptPanes([{ content: '' }]);
    const done = await run(newState({ maxIterations: 2, restart: true }));

    expect(done.status).toBe('blocked');
    expect(done.reason).toContain('receipt');
    expect(vi.mocked(tmuxExec).mock.calls.some((call) => call[0].includes('respawn-pane'))).toBe(false);
    expect(sentTexts()).toEqual([]);
  });
});

describe('pane_dead restart keeps the link to the session', () => {
  it('checks the new pid after a respawn, so a repair after the restart is sent', async () => {
    writeTranscript(ctx.transcript, [TOOL_RESULT_LINE]);
    let respawned = false;
    vi.mocked(tmuxExec).mockImplementation((args: string[]) => {
      if (args.includes('respawn-pane')) respawned = true;
      if (args.includes('display-message')) return respawned ? '5151\n' : '4242\n';
      return '';
    });
    vi.mocked(isPaneAlive).mockReturnValueOnce(false).mockReturnValue(true);
    scriptPanes([{ content: IDLE_SCREEN }]);
    const done = await run(newState({ maxIterations: 3, restart: true }));

    expect(done.status).toBe('window_closed');
    expect(done.panePid).toBe('5151');
    expect(sentTexts()).toEqual([REPAIR_PROMPTS.pane_dead, REPAIR_PROMPTS.stalled]);
  });

  it('restarts a dead pane that tmux no longer reports by pid, since the start marker still names the session', async () => {
    writeTranscript(ctx.transcript, [TOOL_RESULT_LINE]);
    vi.mocked(tmuxExec).mockImplementation((args: string[]) => {
      if (args.includes('display-message')) throw new Error("can't find pane %7");
      return '';
    });
    vi.mocked(isPaneAlive).mockReturnValueOnce(false).mockReturnValue(true);
    scriptPanes([{ content: IDLE_SCREEN }]);
    const done = await run(newState({ maxIterations: 2, restart: true }));

    expect(done.status).toBe('window_closed');
    expect(done.repairs.byClass.pane_dead).toBe(1);
    expect(vi.mocked(tmuxExec).mock.calls.some((call) => call[0].includes('respawn-pane'))).toBe(true);
    expect(sentTexts()).toEqual([REPAIR_PROMPTS.pane_dead]);
  });
});

describe('limit, resume, restart and lock regressions', () => {
  it('a resume sequence the pane did not take is sent again at the next observation', async () => {
    vi.mocked(sendResumeSequence).mockReturnValueOnce(false).mockReturnValue(true);
    scriptPanes([{ content: RATE_LIMIT_SCREEN }]);
    const done = await run(newState({ maxIterations: 2 }));
    expect(vi.mocked(sendResumeSequence)).toHaveBeenCalledTimes(2);
    expect(done.resumedBy).toBe('operate');
    expect(done.resumeSentAt).not.toBeNull();
  });

  it('a delivered resume sequence is not repeated while the limit screen stays', async () => {
    scriptPanes([{ content: RATE_LIMIT_SCREEN }]);
    const done = await run(newState({ maxIterations: 3 }));
    expect(done.status).toBe('window_closed');
    expect(vi.mocked(sendResumeSequence)).toHaveBeenCalledTimes(1);
  });

  it('a limit screen that is gone keeps the record: a limit back within the retry window is not answered again', async () => {
    scriptPanes([
      { content: RATE_LIMIT_SCREEN },
      { content: RATE_LIMIT_SCREEN },
      { content: 'Claude Code\nworking on the parser\n' },
      { content: RATE_LIMIT_SCREEN },
    ]);
    const done = await run(newState({ maxIterations: 5 }));
    expect(vi.mocked(sendResumeSequence)).toHaveBeenCalledTimes(1);
    // The send came before the frame where the limit screen was gone.
    const captures = vi.mocked(capturePaneContent).mock.results.map((result) => result.value);
    const workingAt = captures.indexOf('Claude Code\nworking on the parser\n');
    expect(workingAt).toBeGreaterThan(-1);
    expect(vi.mocked(sendResumeSequence).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(capturePaneContent).mock.invocationCallOrder[workingAt],
    );
    expect(done.resumeSentAt).not.toBeNull();
  });

  it('a usage limit row without a live menu is waited out: no resume key and no repair prompt', async () => {
    writeTranscript(ctx.transcript, [USAGE_LIMIT_LINE]);
    scriptPanes([{ content: 'Claude Code\nYou\'ve hit your limit · resets 5pm\n❯ \n' }]);
    const done = await run(newState({ maxIterations: 2 }));
    expect(done.status).toBe('window_closed');
    expect(vi.mocked(sendResumeSequence)).not.toHaveBeenCalled();
    expect(sentTexts()).toEqual([]);
  });

  it('a resume after the window closed sends the sequence again, since the operator asked for it', async () => {
    const clock = fakeClock();
    scriptPanes([{ content: RATE_LIMIT_SCREEN }]);
    const first = await run(newState({ maxIterations: 1 }), clock);
    expect(first.status).toBe('window_closed');
    resumeOperateState(ctx.omcRoot, first);
    const second = await run(first, clock);
    expect(second.status).toBe('window_closed');
    expect(vi.mocked(sendResumeSequence)).toHaveBeenCalledTimes(2);
  });

  it('the repair budget carries over a resume: the repair after it is the last one the class allows', async () => {
    const clock = fakeClock();
    scriptPanes([{ content: IDLE_SCREEN, transcript: [TOOL_RESULT_LINE] }, { content: IDLE_SCREEN }]);
    const first = await run(newState({ maxIterations: 3 }), clock);
    expect(first.status).toBe('window_closed');
    expect(first.repairs).toEqual({ total: 2, byClass: { stalled: 2 } });

    scriptPanes([{ content: IDLE_SCREEN }]);
    resumeOperateState(ctx.omcRoot, first);
    const second = await run(first, clock);
    expect(second.status).toBe('budget_exhausted');
    expect(second.repairs).toEqual({ total: 3, byClass: { stalled: 3 } });
  });

  it('a pane changing in the 30 s polls is not repaired before its quiet window ends', async () => {
    scriptPanes([{ content: IDLE_SCREEN, transcript: [TOOL_RESULT_LINE] }]);
    const early = await run(newState({ maxIterations: 4 }), fakeClock(), 30_000);
    expect(early.repairs.total).toBe(0);
    expect(sentTexts()).toEqual([]);

    vi.mocked(sendToPaneOutcome).mockClear();
    scriptPanes([{ content: IDLE_SCREEN, transcript: [TOOL_RESULT_LINE] }]);
    const late = await run(newState({ maxIterations: 7 }), fakeClock(), 30_000);
    expect(late.repairs.total).toBeGreaterThanOrEqual(1);
    expect(sentTexts()[0]).toBe(REPAIR_PROMPTS.stalled);
  });

  it('the restart budget is the total one: with maxRepairs 2 a third restart is refused', async () => {
    writeTranscript(ctx.transcript, [TOOL_RESULT_LINE]);
    vi.mocked(isPaneAlive).mockReturnValue(false);
    scriptPanes([{ content: '' }]);
    const done = await run(newState({ maxIterations: 8, restart: true, maxRepairs: 2 }));
    expect(done.status).toBe('budget_exhausted');
    expect(done.repairs.total).toBe(2);
    expect(vi.mocked(tmuxExec).mock.calls.filter((call) => call[0].includes('respawn-pane'))).toHaveLength(2);
  });

  it('a tmux error is not a death: nothing is respawned and the run goes on observing', async () => {
    writeTranscript(ctx.transcript, [TOOL_RESULT_LINE]);
    vi.mocked(isPaneAlive).mockReturnValue(false);
    vi.mocked(paneLiveness).mockReturnValue('unknown');
    scriptPanes([{ content: '' }]);
    const restarting = await run(newState({ maxIterations: 2, restart: true }));
    expect(restarting.status).toBe('window_closed');
    expect(restarting.repairs.total).toBe(0);
    expect(vi.mocked(tmuxExec).mock.calls.some((call) => call[0].includes('respawn-pane'))).toBe(false);

    const plain = await run(newState({ maxIterations: 2 }));
    expect(plain.status).toBe('window_closed');
  });

  it('restarts a pane whose claude exited normally while the pane is alive and shows its shell', async () => {
    writeTranscript(ctx.transcript, [TOOL_RESULT_LINE]);
    vi.mocked(paneLiveness).mockReturnValue('alive');
    // Claude is not in the foreground before the respawn (two checks read it); the restarted claude runs after it (default true).
    vi.mocked(providerRunningInPane).mockReturnValueOnce(false).mockReturnValueOnce(false);
    scriptPanes([{ content: 'user@host:~/repo$ \n' }]);
    const done = await run(newState({ maxIterations: 2, restart: true }));
    expect(done.status).toBe('window_closed');
    expect(done.repairs.byClass.pane_dead).toBe(1);
    expect(vi.mocked(tmuxExec).mock.calls.some((call) => call[0].includes('respawn-pane'))).toBe(true);
    expect(sentTexts()).toEqual([REPAIR_PROMPTS.pane_dead]);
  });

  it('after a resume the pane is respawned in the directory its session ran in, with -c', async () => {
    writeTranscript(ctx.transcript, [TOOL_RESULT_LINE]);
    vi.mocked(isPaneAlive).mockReturnValueOnce(false).mockReturnValue(true);
    scriptPanes([{ content: IDLE_SCREEN }]);
    await run(newState({ maxIterations: 2, restart: true, cwd: '/work/projekt' }));
    const respawns = vi.mocked(tmuxExec).mock.calls.filter((call) => call[0].includes('respawn-pane'));
    expect(respawns).toHaveLength(1);
    expect(respawns[0][0].join(' ')).toContain('respawn-pane -k -c /work/projekt -t %7');
  });

  it('a state saved before cwd was recorded respawns without -c, as before', async () => {
    writeTranscript(ctx.transcript, [TOOL_RESULT_LINE]);
    vi.mocked(isPaneAlive).mockReturnValueOnce(false).mockReturnValue(true);
    scriptPanes([{ content: IDLE_SCREEN }]);
    const state = newState({ maxIterations: 2, restart: true });
    delete state.cwd;
    saveOperateState(ctx.omcRoot, state);
    const done = await run(state);
    expect(done.repairs.byClass.pane_dead).toBe(1);
    const respawns = vi.mocked(tmuxExec).mock.calls.filter((call) => call[0].includes('respawn-pane'));
    expect(respawns).toHaveLength(1);
    expect(respawns[0][0]).not.toContain('-c');
  });

  it('restarts a pane whose claude exited normally, when SessionEnd has removed the marker', async () => {
    writeTranscript(ctx.transcript, [TOOL_RESULT_LINE]);
    rmSync(join(ctx.omcRoot, 'state', 'sessions', 'sess-loop'), { recursive: true, force: true });
    vi.mocked(tmuxExec).mockImplementation((args: string[]) => {
      // The resumed session writes its SessionStart marker again, as the hook does.
      if (args.includes('respawn-pane')) writeMarker(ctx.omcRoot, 'sess-loop', { tmux_pane: '%7', transcript_path: ctx.transcript });
      return args.includes('display-message') ? '4242\n' : '';
    });
    vi.mocked(isPaneAlive).mockReturnValueOnce(false).mockReturnValue(true);
    scriptPanes([{ content: IDLE_SCREEN }]);
    const done = await run(newState({ maxIterations: 2, restart: true }));
    expect(done.status).toBe('window_closed');
    expect(done.repairs.byClass.pane_dead).toBe(1);
    expect(sentTexts()).toEqual([REPAIR_PROMPTS.pane_dead]);
  });

  it('a second start with --restart on a dead pane restarts it and types the new goal, since no goal reached the pane', async () => {
    writeTranscript(ctx.transcript, [TOOL_RESULT_LINE]);
    vi.mocked(isPaneAlive).mockReturnValueOnce(false).mockReturnValue(true);
    scriptPanes([{ content: IDLE_SCREEN }]);
    const done = await run(newState({ maxIterations: 2, restart: true, promptSent: false }));
    expect(sentTexts()).toEqual([startPrompt(done.goal)]);
    expect(done.promptSent).toBe(true);
  });

  it('the start prompt is not typed into a pane that shows a limit menu: the run is blocked and nothing is sent', async () => {
    scriptPanes([{ content: RATE_LIMIT_SCREEN }]);
    const done = await run(newState({ promptSent: false, maxIterations: 2 }));
    expect(done.status).toBe('blocked');
    expect(done.reason).toContain('limit');
    expect(done.promptSent).toBe(false);
    expect(sentTexts()).toEqual([]);
  });

  it('the start prompt is not typed into a pane that asks a question, though no quiet window has passed', async () => {
    scriptPanes([{ content: 'Claude Code\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n' }]);
    const done = await run(newState({ promptSent: false, maxIterations: 2 }));
    expect(done.status).toBe('awaiting_input');
    expect(done.promptSent).toBe(false);
    expect(sentTexts()).toEqual([]);
  });

  it('a second loop on a pane that a live loop drives is refused, and the refusal is stored for its run', async () => {
    const state = newState({ maxIterations: 1 });
    writeFileSync(paneLockPath(ctx.omcRoot, state), `${process.pid} \n`);
    const done = await run(state);
    expect(done.status).toBe('blocked');
    expect(done.reason).toContain('another loop already drives pane %7');
    expect(readOperateState(ctx.omcRoot, state.id)).toMatchObject({ status: 'blocked', loopPid: null });
    expect(readOperateState(ctx.omcRoot, state.id)?.reason).toContain('another loop already drives pane %7');
    expect(vi.mocked(sendResumeSequence)).not.toHaveBeenCalled();
    expect(vi.mocked(sendToPaneOutcome)).not.toHaveBeenCalled();
  });

  it('a run that recorded its foreground program sends nothing when that program cannot be read again', async () => {
    const state = newState({ maxIterations: 1 });
    state.paneIdentity = '555:Mon Jan 1 00:00:00 2026';
    saveOperateState(ctx.omcRoot, state);
    scriptPanes([{ content: RATE_LIMIT_SCREEN }]);
    const done = await run(state);
    expect(done.status).toBe('blocked');
    expect(done.reason).toContain('cannot tell which program holds pane %7');
    expect(vi.mocked(sendResumeSequence)).not.toHaveBeenCalled();
  });

  it('the repair prompt names the reasons next to the missing receipts', () => {
    const prompt = finalizeRepairPrompt(['unit'], ['command unit has no valid receipt for HEAD']);
    expect(prompt).toContain('Missing finalize receipts: unit.');
    expect(prompt).toContain('Not verified yet: command unit has no valid receipt for HEAD.');
  });
});

describe('repair prompts and keyword detection', () => {
  it('the start prompt and the constant repair prompts activate no mode', () => {
    const cwd = makeRepo('keywords');
    const prompts = [
      startPrompt('Ship the parser fix'),
      finalizeRepairPrompt(['unit'], ['command unit has no valid receipt for HEAD']),
      ...Object.values(REPAIR_PROMPTS),
    ];
    for (const prompt of prompts) {
      const raw = execFileSync(process.execPath, [KEYWORD_DETECTOR], {
        input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd, session_id: 'sess-keywords', prompt }),
        encoding: 'utf-8',
        env: { PATH: process.env.PATH ?? '', HOME: cwd },
        timeout: 30000,
      }).trim();
      const output: { hookSpecificOutput?: { additionalContext?: string } } = raw ? JSON.parse(raw) : {};
      const context = output.hookSpecificOutput?.additionalContext ?? '';
      expect(context, prompt).not.toMatch(/<[a-z-]+-mode>|MAGIC KEYWORD/);
    }
    rmSync(cwd, { recursive: true, force: true });
  });

  it('control: the same detector does name a mode for a prompt that carries a keyword', () => {
    const cwd = makeRepo('keywords-control');
    const raw = execFileSync(process.execPath, [KEYWORD_DETECTOR], {
      input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd, session_id: 'sess-keywords', prompt: 'ralph: fix the cron in src/cron.ts.\nRead the workflow docs first.' }),
      encoding: 'utf-8',
      env: { PATH: process.env.PATH ?? '', HOME: cwd },
      timeout: 30000,
    }).trim();
    const output: { hookSpecificOutput?: { additionalContext?: string } } = raw ? JSON.parse(raw) : {};
    expect(output.hookSpecificOutput?.additionalContext ?? '').toMatch(/<[a-z-]+-mode>|MAGIC KEYWORD/);
    rmSync(cwd, { recursive: true, force: true });
  });
});

describe('program identity of the pane, and the restart of a dead pane', () => {
  beforeEach(() => {
    vi.mocked(paneProviderIdentity).mockReset().mockImplementation(() => null);
    vi.mocked(providerRunningInPane).mockReset().mockReturnValue(true);
  });

  it('records the program of the pane only once claude runs in it: a shell in the pane records nothing', async () => {
    vi.mocked(providerRunningInPane).mockReturnValue(false);
    vi.mocked(paneProviderIdentity).mockReturnValue('900:shell');
    const state = newState({ maxIterations: 1, promptSent: false });
    const done = await run(state);
    expect(done.status).toBe('blocked');
    expect(done.reason).toContain('the pane shows its shell');
    expect(readOperateState(ctx.omcRoot, state.id)?.paneIdentity).toBeNull();
    expect(sentTexts()).toEqual([]);
  });

  it('a resume forgets the program recorded for the pane, so the next send records the one that runs now', () => {
    const state = newState({ maxIterations: 1 });
    state.paneIdentity = '555:Mon Jan 1 00:00:00 2026';
    saveOperateState(ctx.omcRoot, state);
    resumeOperateState(ctx.omcRoot, state);
    expect(readOperateState(ctx.omcRoot, state.id)?.paneIdentity).toBeNull();
  });

  it('refuses a send when the program holding the pane changed between two sends', async () => {
    vi.mocked(paneProviderIdentity).mockReturnValueOnce('100:Mon Jan 1 00:00:00 2026').mockReturnValue('200:Tue Jan 2 00:00:00 2026');
    scriptPanes([{ content: RATE_LIMIT_SCREEN }]);
    const done = await run(newState({ maxIterations: 3 }));
    expect(done.status).toBe('blocked');
    expect(done.reason).toContain('another program holds pane %7 now');
    expect(vi.mocked(sendResumeSequence)).toHaveBeenCalledTimes(1);
  });
});
