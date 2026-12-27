import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPaneAlive, paneLiveness, providerRunningInPane, sendToPaneOutcome, capturePaneContent, sendResumeSequence } from '../../features/rate-limit-wait/tmux-detector.js';
import { tmuxExec } from '../../cli/tmux-utils.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { runCheck } from '../../../scripts/lib/finalize-receipts.mjs';
import { runOperate } from '../loop.js';
import { createOperateState, readOperateState, saveOperateState, type OperateState } from '../state.js';
import { ASSISTANT_TEXT_LINE, TOOL_RESULT_LINE, TEST_TMUX_SOCKET, fakeClock, makeRepo, writeMarker, writeTranscript } from './helpers.js';

// The finalize gate is the real module here: no mock of finalize-verdict.mjs. Only the tmux layer is replaced.
vi.mock('../../features/rate-limit-wait/tmux-detector.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../features/rate-limit-wait/tmux-detector.js')>()),
  isPaneAlive: vi.fn(() => true),
  capturePaneContent: vi.fn(() => ''),
  sendToPaneOutcome: vi.fn(() => 'delivered'),
  sendResumeSequence: vi.fn(() => true),
  providerRunningInPane: vi.fn(() => true),
  paneLiveness: vi.fn(() => 'dead'),
}));

vi.mock('../../cli/tmux-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cli/tmux-utils.js')>();
  return {
    ...actual,
    tmuxExec: vi.fn((args: string[]) => (args.includes('display-message') ? '4242\n' : '')),
  };
});

const COMPLETE_SCREEN = 'Claude Code\n❯ \n';
// A receipt names the text it ran (runSha256), so the configured command and the check that writes its receipt share one text.
const UNIT_RUN = 'true';
const UNIT_ONLY = { commands: [{ name: 'unit', run: UNIT_RUN }], requirePr: false, requireReview: false };

let repo: string;
let omcRoot: string;
let transcript: string;

beforeEach(() => {
  repo = makeRepo('loop-finalize');
  omcRoot = getOmcRoot(repo);
  transcript = join(repo, 'transcript.jsonl');
  writeMarker(omcRoot, 'sess-finalize', { tmux_pane: '%7', transcript_path: transcript });
  writeTranscript(transcript, [ASSISTANT_TEXT_LINE]);
  vi.mocked(isPaneAlive).mockReset().mockReturnValue(true);
  vi.mocked(paneLiveness).mockReset().mockReturnValue('dead');
  vi.mocked(capturePaneContent).mockReset().mockReturnValue(COMPLETE_SCREEN);
  vi.mocked(sendToPaneOutcome).mockReset().mockReturnValue('delivered');
  vi.mocked(sendResumeSequence).mockReset().mockReturnValue(true);
  vi.mocked(providerRunningInPane).mockReset().mockReturnValue(true);
  vi.mocked(tmuxExec).mockReset().mockImplementation((args: string[]) => (args.includes('display-message') ? '4242\n' : ''));
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

function newState(id: string, maxIterations = 3): OperateState {
  const state = createOperateState(
    {
      goal: 'Ship the parser fix',
      paneId: '%7',
      panePid: '4242',
      tmuxSocket: TEST_TMUX_SOCKET,
      sessionId: 'sess-finalize',
      transcriptPath: transcript,
      maxIterations,
      maxRepairsPerClass: 3,
      maxRepairs: 8,
      noFinalize: false,
      restart: false,
    },
    id,
  );
  state.promptSent = true;
  saveOperateState(omcRoot, state);
  return state;
}

describe('finalize gate with the real verdict', () => {
  it('a project with no finalize commands ends the completed run as blocked, not complete', async () => {
    const state = newState('11aa22bb');
    const done = await runOperate(state, {
      cwd: repo,
      omcRoot,
      finalizeConfig: null,
      clock: fakeClock(),
      pollMs: 130_000,
    });
    expect(done.status).toBe('blocked');
    expect(done.reason).toContain('no finalize commands are configured');
    expect(readOperateState(omcRoot, '11aa22bb')?.status).toBe('blocked');
    expect(vi.mocked(sendToPaneOutcome)).not.toHaveBeenCalled();
  });

  it('a completion with a missing check sends the check by name, and never reaches complete', async () => {
    const state = newState('22bb33cc', 10);
    const done = await runOperate(state, {
      cwd: repo,
      omcRoot,
      finalizeConfig: UNIT_ONLY,
      clock: fakeClock(),
      pollMs: 130_000,
    });
    expect(done.status).toBe('budget_exhausted');
    expect(done.repairs.byClass.completed).toBe(3);
    const texts = vi.mocked(sendToPaneOutcome).mock.calls.map((call) => call[1]);
    expect(texts).toHaveLength(3);
    for (const text of texts) expect(text).toContain('unit');
  });
});

describe('finalize gate with the real verdict: outcomes', () => {
  it('a completion whose check passed on the clean commit ends complete, with nothing sent', async () => {
    // The transcript must sit outside the repository: an untracked file there would make the tree dirty.
    rmSync(transcript, { force: true });
    const outside = mkdtempSync(join(tmpdir(), 'loop-complete-'));
    try {
      const outsideTranscript = join(outside, 'transcript.jsonl');
      writeTranscript(outsideTranscript, [ASSISTANT_TEXT_LINE]);
      writeMarker(omcRoot, 'sess-finalize', { tmux_pane: '%7', transcript_path: outsideTranscript });
      await runCheck({ name: 'unit', run: UNIT_RUN }, { cwd: repo, omcRoot });
      const state = newState('44dd55ee', 10);
      state.transcriptPath = outsideTranscript;
      saveOperateState(omcRoot, state);
      const done = await runOperate(state, {
        cwd: repo,
        omcRoot,
        finalizeConfig: UNIT_ONLY,
        clock: fakeClock(),
        pollMs: 130_000,
      });
      expect(done.status).toBe('complete');
      expect(vi.mocked(sendToPaneOutcome)).not.toHaveBeenCalled();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('with --no-finalize a completed pane ends completed_unverified, and nothing is sent to the pane', async () => {
    const state = newState('55ee66ff');
    state.noFinalize = true;
    saveOperateState(omcRoot, state);
    const done = await runOperate(state, {
      cwd: repo,
      omcRoot,
      finalizeConfig: UNIT_ONLY,
      clock: fakeClock(),
      pollMs: 130_000,
    });
    expect(done.status).toBe('completed_unverified');
    expect(vi.mocked(sendToPaneOutcome)).not.toHaveBeenCalled();
  });
});

describe('restart with the real transcript', () => {
  it('goes ahead with a restart when the transcript can be fingerprinted', async () => {
    writeTranscript(transcript, [TOOL_RESULT_LINE]);
    vi.mocked(isPaneAlive).mockReturnValueOnce(false).mockReturnValue(true);
    const state = newState('33cc44dd', 2);
    state.restart = true;
    saveOperateState(omcRoot, state);
    const done = await runOperate(state, {
      cwd: repo,
      omcRoot,
      finalizeConfig: UNIT_ONLY,
      clock: fakeClock(),
      pollMs: 130_000,
    });
    expect(done.repairs.byClass.pane_dead).toBe(1);
  });
});
