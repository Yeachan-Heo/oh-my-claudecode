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
import { runOperate } from '../../operate/loop.js';
import { createOperateState, saveOperateState, type OperateState } from '../../operate/state.js';
import {
  TOOL_RESULT_LINE,
  fakeClock,
  makeRepo,
  TEST_TMUX_SOCKET,
  writeMarker,
  writeTranscript,
} from '../../operate/__tests__/helpers.js';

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

/** A permission question whose options are not one of the three patterns the classifier knows (proceed, allow, make this). */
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
  const repo = makeRepo('repro-operate');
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

function newState(overrides: { maxIterations?: number; restart?: boolean } = {}): OperateState {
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
  state.promptSent = true;
  saveOperateState(ctx.omcRoot, state);
  return state;
}

function run(state: OperateState, pollMs = 130_000): Promise<OperateState> {
  return runOperate(state, { cwd: ctx.repo, omcRoot: ctx.omcRoot, finalizeConfig: CONFIG, clock: fakeClock(), pollMs });
}

function sentTexts(): string[] {
  return vi.mocked(sendToPaneOutcome).mock.calls.map((call) => call[1]);
}

describe('[P02005] operate loop and a permission menu outside the known patterns', () => {
  it('[P02005] a quiet "Do you want to overwrite" menu is awaiting_input, and no text or Enter is sent', async () => {
    writeTranscript(ctx.transcript, [PENDING_TOOL_LINE]);
    scriptPane(OVERWRITE_SCREEN);
    const done = await run(newState({ maxIterations: 5 }));
    // Control: the observation reaches the captured screen, so a failure below is about the classification and the send.
    expect(vi.mocked(capturePaneContent)).toHaveBeenCalled();
    expect(done.status).toBe('awaiting_input');
    expect(sentTexts()).toEqual([]);
  });
});

describe('[P02012] operate loop after --restart', () => {
  it('[P02012] the resumed screen is read before typing: a choice window on it gets no text', async () => {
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
});
