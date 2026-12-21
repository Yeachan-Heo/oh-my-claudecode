import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { operateObserve, operateResume, operateStart, operateStatus, operateStop } from '../../cli/commands/operate.js';
import { capturePaneContent, isPaneAlive, sendResumeSequence, sendToPaneOutcome } from '../../features/rate-limit-wait/tmux-detector.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { createOperateState, readOperateState, saveOperateState } from '../state.js';
import { ASSISTANT_TEXT_LINE, makeRepo, writeMarker, writeTranscript } from './helpers.js';

vi.mock('../../features/rate-limit-wait/tmux-detector.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../features/rate-limit-wait/tmux-detector.js')>()),
  isPaneAlive: vi.fn(() => true),
  capturePaneContent: vi.fn(() => 'Claude Code\n❯ \n'),
  sendToPaneOutcome: vi.fn(() => 'delivered'),
  sendResumeSequence: vi.fn(() => true),
}));

let repo: string;
let omcRoot: string;

beforeEach(() => {
  repo = makeRepo('cli');
  omcRoot = getOmcRoot(repo);
  vi.mocked(isPaneAlive).mockReset().mockReturnValue(true);
  vi.mocked(capturePaneContent).mockReset().mockReturnValue('Claude Code\n❯ \n');
  vi.mocked(sendToPaneOutcome).mockReset().mockReturnValue('delivered');
  vi.mocked(sendResumeSequence).mockReset().mockReturnValue(true);
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe('omc operate observe', () => {
  it('reads the session of the pane from its start marker and prints the class, sends nothing', () => {
    const transcript = join(repo, 'observe.jsonl');
    writeTranscript(transcript, [ASSISTANT_TEXT_LINE]);
    writeMarker(omcRoot, 'sess-observe', { tmux_pane: '%7', transcript_path: transcript });

    const lines: string[] = [];
    const code = operateObserve({ cwd: repo, pane: '%7', json: true, out: (line) => lines.push(line) });

    expect(code).toBe(0);
    const observed = JSON.parse(lines.join('\n')) as Record<string, unknown>;
    expect(observed).toMatchObject({
      pane: '%7',
      status: 'observed',
      sessionId: 'sess-observe',
      paneAlive: true,
      paneState: 'idle',
      analysis: { isBlocked: false },
    });
    expect(typeof observed.transcriptAgeSec).toBe('number');
    expect(vi.mocked(sendToPaneOutcome)).not.toHaveBeenCalled();
    expect(vi.mocked(sendResumeSequence)).not.toHaveBeenCalled();
  });

  it('reports blocked for a pane without a start marker', () => {
    const lines: string[] = [];
    const code = operateObserve({ cwd: repo, pane: '%8', json: true, out: (line) => lines.push(line) });
    expect(code).toBe(1);
    const observed = JSON.parse(lines.join('\n')) as Record<string, unknown>;
    expect(observed).toMatchObject({ pane: '%8', status: 'blocked' });
    expect(String(observed.reason)).toContain('no session start marker');
  });
});

describe('omc operate resume', () => {
  it('opens a new observation window for a run that closed its window, and observes the pane', async () => {
    writeMarker(omcRoot, 'sess-resume', { tmux_pane: '%7' });
    const state = createOperateState(
      {
        goal: 'Ship the parser fix',
        paneId: '%7',
        panePid: '4242',
        sessionId: 'sess-resume',
        transcriptPath: null,
        maxIterations: 10,
        maxRepairsPerClass: 3,
        maxRepairs: 8,
        noFinalize: false,
        restart: false,
      },
      'd4e5f6a7',
    );
    state.promptSent = true;
    state.iteration = 10;
    state.status = 'window_closed';
    state.reason = 'the observation window ended without a completion signal; resume to continue';
    saveOperateState(omcRoot, state);
    vi.mocked(isPaneAlive).mockReturnValue(false);

    const lines: string[] = [];
    const code = await operateResume({ cwd: repo, id: 'd4e5f6a7', out: (line) => lines.push(line) });

    expect(lines.join('\n')).toContain('pane_dead');
    expect(vi.mocked(isPaneAlive)).toHaveBeenCalledWith('%7');
    expect(readOperateState(omcRoot, 'd4e5f6a7')?.status).toBe('pane_dead');
    expect(code).toBe(1);
  });
});

describe('omc operate start and status', () => {
  it('refuses to start when the project has no finalize section, and names omc finalize init', async () => {
    const lines: string[] = [];
    const code = await operateStart({
      cwd: repo,
      goal: 'Ship the parser fix',
      pane: '%7',
      maxIterations: 10,
      noFinalize: false,
      restart: false,
      detach: false,
      out: (line) => lines.push(line),
    });
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('omc finalize init');
    expect(vi.mocked(sendToPaneOutcome)).not.toHaveBeenCalled();
  });

  it('status --json reports iterations, the spent budget, the last class and the session id', () => {
    const state = createOperateState(
      {
        goal: 'Ship the parser fix',
        paneId: '%7',
        panePid: '4242',
        sessionId: 'sess-status',
        transcriptPath: null,
        maxIterations: 10,
        maxRepairsPerClass: 3,
        maxRepairs: 8,
        noFinalize: false,
        restart: false,
      },
      'b2c3d4e5',
    );
    state.iteration = 4;
    state.repairs = { total: 2, byClass: { stalled: 2 } };
    state.lastClass = 'stalled';
    saveOperateState(omcRoot, state);

    const lines: string[] = [];
    const code = operateStatus({ cwd: repo, id: 'b2c3d4e5', json: true, out: (line) => lines.push(line) });
    expect(code).toBe(0);
    expect(JSON.parse(lines.join('\n'))).toMatchObject({
      id: 'b2c3d4e5',
      status: 'running',
      iteration: 4,
      maxIterations: 10,
      repairs: { total: 2, byClass: { stalled: 2 } },
      lastClass: 'stalled',
      sessionId: 'sess-status',
    });
  });

  it('stop marks the state so the running loop ends at its next observation', () => {
    const state = createOperateState(
      {
        goal: 'Ship the parser fix',
        paneId: '%7',
        panePid: '4242',
        sessionId: 'sess-stop',
        transcriptPath: null,
        maxIterations: 10,
        maxRepairsPerClass: 3,
        maxRepairs: 8,
        noFinalize: false,
        restart: false,
      },
      'c3d4e5f6',
    );
    saveOperateState(omcRoot, state);
    expect(operateStop({ cwd: repo, id: 'c3d4e5f6', out: () => undefined })).toBe(0);
    expect(readOperateState(omcRoot, 'c3d4e5f6')?.stopRequested).toBe(true);
  });
});
