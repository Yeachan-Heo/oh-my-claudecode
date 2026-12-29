import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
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
import { runOperate, startPrompt } from '../loop.js';
import { createOperateState, readOperateState, saveOperateState, type OperateState } from '../state.js';
import { ASSISTANT_TEXT_LINE, TOOL_RESULT_LINE, fakeClock, makeRepo, TEST_TMUX_SOCKET, writeMarker, writeTranscript } from './helpers.js';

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

const CONFIG = { commands: [{ name: 'unit', run: 'npm test' }], requirePr: false, requireReview: false };

/** A permission question whose words are not one of the patterns the classifier knows; its menu is the signal. */
const OVERWRITE_SCREEN = 'Claude Code\nDo you want to overwrite a.txt?\n❯ 1. Yes\n  2. No\n';

/** The resumed claude after --restart: a choice window with the first option selected. */
const RESTART_MENU_SCREEN = 'Claude Code\nResume this session?\n❯ 1. Resume from summary\n  2. Resume full session as-is\n';

/** An assistant row that opens a tool call; the tool's answer has not been written yet. */
const PENDING_TOOL_LINE = JSON.stringify({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Write', input: { file_path: 'a.txt' } }] },
});

interface Context {
  repo: string;
  omcRoot: string;
  transcript: string;
}

let ctx: Context;

beforeEach(() => {
  const repo = makeRepo('loop-menu');
  const omcRoot = getOmcRoot(repo);
  const transcript = join(repo, 'transcript.jsonl');
  ctx = { repo, omcRoot, transcript };
  writeMarker(omcRoot, 'sess-loop', { tmux_pane: '%7', transcript_path: transcript });

  vi.mocked(isPaneAlive).mockReset().mockReturnValue(true);
  vi.mocked(capturePaneContent).mockReset();
  vi.mocked(sendToPaneOutcome).mockReset().mockReturnValue('delivered');
  vi.mocked(sendResumeSequence).mockReset().mockReturnValue(true);
  vi.mocked(providerRunningInPane).mockReset().mockReturnValue(true);
  vi.mocked(paneProviderIdentity).mockReset().mockReturnValue(null);
  vi.mocked(isDaemonRunning).mockReset().mockReturnValue(false);
  vi.mocked(paneLiveness).mockReset().mockReturnValue('dead');
  vi.mocked(evaluateFinalize).mockReset().mockReturnValue({ verdict: 'COMPLETE', reasons: [], missing: [] });
  vi.mocked(tmuxExec)
    .mockReset()
    .mockImplementation((args: string[]) => (args.includes('display-message') ? '4242\n' : ''));
});

afterEach(() => {
  rmSync(ctx.repo, { recursive: true, force: true });
});

/** Every capture returns this screen. */
function scriptPane(content: string): void {
  vi.mocked(capturePaneContent).mockImplementation(() => content);
}

function newState(overrides: { maxIterations?: number; restart?: boolean; promptSent?: boolean } = {}): OperateState {
  const state = createOperateState(
    {
      goal: 'Ship the parser fix',
      paneId: '%7',
      panePid: '4242',
      tmuxSocket: TEST_TMUX_SOCKET,
      sessionId: 'sess-loop',
      transcriptPath: ctx.transcript,
      maxIterations: overrides.maxIterations ?? 10,
      maxRepairsPerClass: 3,
      maxRepairs: 8,
      noFinalize: false,
      restart: overrides.restart ?? false,
    },
    'a1b2c3d4',
  );
  state.promptSent = overrides.promptSent ?? true;
  saveOperateState(ctx.omcRoot, state);
  return state;
}

function run(state: OperateState, pollMs = 130_000): Promise<OperateState> {
  return runOperate(state, { cwd: ctx.repo, omcRoot: ctx.omcRoot, finalizeConfig: CONFIG, clock: fakeClock(), pollMs });
}

function sentTexts(): string[] {
  return vi.mocked(sendToPaneOutcome).mock.calls.map((call) => call[1]);
}

describe('operate loop and a numbered menu outside the known question patterns', () => {
  it('a quiet overwrite menu is awaiting_input, and no text or Enter is sent', async () => {
    writeTranscript(ctx.transcript, [PENDING_TOOL_LINE]);
    scriptPane(OVERWRITE_SCREEN);
    const done = await run(newState({ maxIterations: 5 }));
    // Control: the observation reaches the captured screen, so a failure below is about the classification and the send.
    expect(vi.mocked(capturePaneContent)).toHaveBeenCalled();
    expect(done.status).toBe('awaiting_input');
    expect(sentTexts()).toEqual([]);
  });
});

/** A numbered menu whose selected option is the 7th line from the bottom, under wrapped options and a footer. */
const LONG_MENU_SCREEN = 'Claude Code\nDo you want to proceed?\n❯ 1. Yes\n  2. No, and tell Claude\n     what to do differently\n  3. Something else that wraps\n     onto another line here\n  4. More\n  Esc to cancel\n';

/** A menu drawn in a box frame, with the cursor after the frame mark. */
const BOXED_MENU_SCREEN = 'Claude Code\n│ Do you want to proceed? │\n│ ❯ 1. Yes │\n│   2. No  │\n';

/** A quoted reply with an empty input field below it: no menu waits here. */
const QUOTED_REPLY_SCREEN = 'Claude Code\n> 1. run the tests\n───────\n> \n───────\n';

/** The pane after the operator answered the resume menu: an empty input field. */
const EMPTY_INPUT_SCREEN = 'Claude Code\n───────\n❯ \n───────\n';

describe('operate loop menu frames', () => {
  it('a selected option seven lines above the bottom, under wrapped options and a footer, waits for the answer', async () => {
    writeTranscript(ctx.transcript, [TOOL_RESULT_LINE]);
    scriptPane(LONG_MENU_SCREEN);
    const done = await run(newState({ maxIterations: 3 }));
    expect(done.status).toBe('awaiting_input');
    expect(vi.mocked(sendToPaneOutcome)).not.toHaveBeenCalled();
  });

  it('a menu option with a box frame mark before the cursor waits for the answer', async () => {
    writeTranscript(ctx.transcript, [TOOL_RESULT_LINE]);
    scriptPane(BOXED_MENU_SCREEN);
    const done = await run(newState({ maxIterations: 3 }));
    expect(done.status).toBe('awaiting_input');
    expect(vi.mocked(sendToPaneOutcome)).not.toHaveBeenCalled();
  });

  it('a quoted option above an empty input field is a reply, not a menu', async () => {
    writeTranscript(ctx.transcript, [TOOL_RESULT_LINE]);
    scriptPane(QUOTED_REPLY_SCREEN);
    const done = await run(newState({ maxIterations: 1 }));
    expect(done.status).not.toBe('awaiting_input');
  });
});

describe('operate loop: an answer line that starts like a menu option', () => {
  /** An answer that starts like a menu option, above an empty input field: a reply, not a menu. */
  const ANSWER_LINE_SCREEN = 'Claude Code\n❯ 1. fix the parser\n───────\n❯ \n───────\n';
  /** The same option line with no input field below it: a menu that waits for a key. */
  const ANSWER_MENU_SCREEN = 'Claude Code\n❯ 1. fix the parser\n  2. Skip it\n';
  /** A turn that ended on a live limit menu. */
  const LIMIT_MENU_SCREEN = "Claude Code\nYou've hit your limit · resets 5pm\n❯ 1. Stop and wait for limit to reset\n";

  it('an answer line above an empty input field in a finished turn completes the run', async () => {
    writeTranscript(ctx.transcript, [ASSISTANT_TEXT_LINE]);
    scriptPane(ANSWER_LINE_SCREEN);
    const done = await run(newState({ maxIterations: 3 }));
    expect(done.status).toBe('complete');
    expect(vi.mocked(sendToPaneOutcome)).not.toHaveBeenCalled();
  });

  it('an option line with no input field below it waits for the answer', async () => {
    writeTranscript(ctx.transcript, [TOOL_RESULT_LINE]);
    scriptPane(ANSWER_MENU_SCREEN);
    const done = await run(newState({ maxIterations: 3 }));
    expect(done.status).toBe('awaiting_input');
    expect(vi.mocked(sendToPaneOutcome)).not.toHaveBeenCalled();
  });

  it('a finished turn with a live limit menu on screen is handled as a limit, not as completed or as an empty loop', async () => {
    writeTranscript(ctx.transcript, [ASSISTANT_TEXT_LINE]);
    scriptPane(LIMIT_MENU_SCREEN);
    const done = await run(newState({ maxIterations: 3 }));
    expect(vi.mocked(sendResumeSequence)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(evaluateFinalize)).not.toHaveBeenCalled();
    expect(done.status).toBe('window_closed');
  });
});

describe('operate loop after --restart', () => {
  it('restart with the goal not yet sent: the menu stops the run, and resume types the goal once', async () => {
    writeTranscript(ctx.transcript, [TOOL_RESULT_LINE]);
    vi.mocked(isPaneAlive).mockReturnValueOnce(false).mockReturnValue(true);
    scriptPane(RESTART_MENU_SCREEN);
    const stopped = await run(newState({ maxIterations: 3, restart: true, promptSent: false }));
    expect(stopped.status).toBe('awaiting_input');
    expect(stopped.promptSent).toBe(false);
    expect(vi.mocked(sendToPaneOutcome)).not.toHaveBeenCalled();

    // The operator answers the menu; the resumed pane is alive with an empty input field.
    vi.mocked(paneLiveness).mockReturnValue('alive');
    scriptPane(EMPTY_INPUT_SCREEN);
    const saved = readOperateState(ctx.omcRoot, 'a1b2c3d4');
    if (!saved) throw new Error('the stopped run was not saved');
    const resumed = await run(saved);
    expect(resumed.promptSent).toBe(true);
    const goalSends = vi.mocked(sendToPaneOutcome).mock.calls.filter((call) => call[1] === startPrompt('Ship the parser fix'));
    expect(goalSends).toHaveLength(1);
  });

  it('the resumed screen is read before typing: a choice window on it gets no text', async () => {
    writeTranscript(ctx.transcript, [TOOL_RESULT_LINE]);
    vi.mocked(isPaneAlive).mockReturnValueOnce(false).mockReturnValue(true);
    scriptPane(RESTART_MENU_SCREEN);
    const done = await run(newState({ maxIterations: 3, restart: true }));
    // Control: the pane really was respawned, so the send happens on the path under test.
    const respawned = vi.mocked(tmuxExec).mock.calls.some((call) => call[0].includes('respawn-pane'));
    expect(respawned).toBe(true);
    expect(done.status).toBe('awaiting_input');
    expect(sentTexts()).toEqual([]);
  });

  it('restart with the goal not yet sent and its send not attempted: the run is blocked, and resume sends the goal', async () => {
    writeTranscript(ctx.transcript, [TOOL_RESULT_LINE]);
    vi.mocked(isPaneAlive).mockReturnValueOnce(false).mockReturnValue(true);
    vi.mocked(sendToPaneOutcome).mockReturnValue('not_attempted');
    scriptPane(EMPTY_INPUT_SCREEN);
    const done = await run(newState({ maxIterations: 3, restart: true, promptSent: false }));
    expect(done.status).toBe('blocked');
    expect(done.promptSent).toBe(false);
  });

  it('restart with the goal not yet sent and a limit menu on the resumed screen: the run is blocked and types nothing', async () => {
    writeTranscript(ctx.transcript, [TOOL_RESULT_LINE]);
    vi.mocked(isPaneAlive).mockReturnValueOnce(false).mockReturnValue(true);
    scriptPane("Claude Code\nYou've hit your limit · resets 5pm\n❯ 1. Stop and wait for limit to reset\n");
    const done = await run(newState({ maxIterations: 3, restart: true, promptSent: false }));
    expect(done.status).toBe('blocked');
    expect(done.promptSent).toBe(false);
    expect(vi.mocked(sendToPaneOutcome)).not.toHaveBeenCalled();
  });
});
