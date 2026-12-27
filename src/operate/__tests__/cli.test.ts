import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { operateObserve, operateResume, operateStart, operateStatus, operateStop } from '../../cli/commands/operate.js';
import { tmuxExec } from '../../cli/tmux-utils.js';
import { capturePaneContent, isPaneAlive, paneLiveness, providerRunningInPane, sendResumeSequence, sendToPaneOutcome } from '../../features/rate-limit-wait/tmux-detector.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { createOperateState, listOperateStates, readOperateState, saveOperateState, type OperateState } from '../state.js';
import { paneLockPath } from '../loop.js';
import { ASSISTANT_TEXT_LINE, TEST_TMUX_SOCKET, makeRepo, writeMarker, writeTranscript } from './helpers.js';
import { callerTmuxSocket } from '../session-link.js';

vi.mock('../../features/rate-limit-wait/tmux-detector.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../features/rate-limit-wait/tmux-detector.js')>()),
  isPaneAlive: vi.fn(() => true),
  paneLiveness: vi.fn(() => 'dead'),
  capturePaneContent: vi.fn(() => 'Claude Code\n❯ \n'),
  sendToPaneOutcome: vi.fn(() => 'delivered'),
  sendResumeSequence: vi.fn(() => true),
  providerRunningInPane: vi.fn(() => true),
}));

vi.mock('../../cli/tmux-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../cli/tmux-utils.js')>()),
  tmuxExec: vi.fn(() => '4242\n'),
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}));

let repo: string;
let omcRoot: string;

/** A pid that no process has: a loop that is gone. */
const DEAD_PID = '2147483646';

function runState(id: string, sessionId: string, overrides: Partial<OperateState> = {}): OperateState {
  const state = createOperateState(
    {
      goal: 'Ship the parser fix',
      paneId: '%7',
      panePid: '4242',
      tmuxSocket: TEST_TMUX_SOCKET,
      sessionId,
      transcriptPath: null,
      maxIterations: 10,
      maxRepairsPerClass: 3,
      maxRepairs: 8,
      noFinalize: false,
      restart: false,
    },
    id,
  );
  Object.assign(state, overrides);
  saveOperateState(omcRoot, state);
  return state;
}

function fakeChild(pid: number): EventEmitter & { pid: number; unref: () => void } {
  const child = new EventEmitter() as EventEmitter & { pid: number; unref: () => void };
  child.pid = pid;
  child.unref = vi.fn();
  return child;
}

beforeEach(() => {
  repo = makeRepo('cli');
  omcRoot = getOmcRoot(repo);
  vi.mocked(isPaneAlive).mockReset().mockReturnValue(true);
  vi.mocked(paneLiveness).mockReset().mockReturnValue('dead');
  // Panes are read on the caller's tmux server: the markers of these tests name the test server.
  process.env.TMUX = `${TEST_TMUX_SOCKET},4242,0`;
  vi.mocked(capturePaneContent).mockReset().mockReturnValue('Claude Code\n❯ \n');
  vi.mocked(sendToPaneOutcome).mockReset().mockReturnValue('delivered');
  vi.mocked(sendResumeSequence).mockReset().mockReturnValue(true);
  vi.mocked(providerRunningInPane).mockReset().mockReturnValue(true);
  vi.mocked(tmuxExec).mockReset().mockReturnValue('4242\n');
  vi.mocked(spawn).mockReset();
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
        tmuxSocket: TEST_TMUX_SOCKET,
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
    expect(vi.mocked(isPaneAlive).mock.calls[0]?.[0]).toBe('%7');
    expect(readOperateState(omcRoot, 'd4e5f6a7')?.status).toBe('pane_dead');
    expect(code).toBe(1);
  });

  it('refuses to resume a run whose loop is still alive, so two loops never drive one pane', async () => {
    writeMarker(omcRoot, 'sess-live', { tmux_pane: '%7' });
    runState('e5f6a7b8', 'sess-live', { promptSent: true, status: 'running', loopPid: process.ppid, loopBootId: null });
    vi.mocked(isPaneAlive).mockReturnValue(false);

    const lines: string[] = [];
    const code = await operateResume({ cwd: repo, id: 'e5f6a7b8', out: (line) => lines.push(line) });

    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('already driven by loop pid');
    expect(vi.mocked(isPaneAlive)).not.toHaveBeenCalled();
    expect(readOperateState(omcRoot, 'e5f6a7b8')?.status).toBe('running');
  });

  it('resumes a run whose recorded loop pid is gone, since nothing drives it', async () => {
    writeMarker(omcRoot, 'sess-stale-loop', { tmux_pane: '%7' });
    runState('f6a7b8c9', 'sess-stale-loop', { promptSent: true, status: 'running', loopPid: Number(DEAD_PID), loopBootId: null });
    vi.mocked(isPaneAlive).mockReturnValue(false);

    const lines: string[] = [];
    const code = await operateResume({ cwd: repo, id: 'f6a7b8c9', out: (line) => lines.push(line) });

    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('pane_dead');
  });

  it('a stop request before the resume does not end the resumed run', async () => {
    writeMarker(omcRoot, 'sess-stopped', { tmux_pane: '%7' });
    runState('a7b8c9d0', 'sess-stopped', { promptSent: true, status: 'stopped', reason: 'stop requested' });
    expect(operateStop({ cwd: repo, id: 'a7b8c9d0', out: () => undefined })).toBe(0);
    vi.mocked(isPaneAlive).mockReturnValue(false);

    const lines: string[] = [];
    await operateResume({ cwd: repo, id: 'a7b8c9d0', out: (line) => lines.push(line) });

    expect(lines.join('\n')).toContain('pane_dead');
    expect(lines.join('\n')).not.toContain('stop requested');
  });

  it('does not resume a finished run and exits with its code', async () => {
    runState('b8c9d0e1', 'sess-done', { promptSent: true, status: 'complete' });
    const lines: string[] = [];
    const code = await operateResume({ cwd: repo, id: 'b8c9d0e1', out: (line) => lines.push(line) });
    expect(code).toBe(0);
    expect(lines.join('\n')).toContain('complete');
    expect(vi.mocked(isPaneAlive)).not.toHaveBeenCalled();
  });

  it('refuses an unknown id', async () => {
    const lines: string[] = [];
    const code = await operateResume({ cwd: repo, id: '0badc0de', out: (line) => lines.push(line) });
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('no run with id 0badc0de');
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

  it('refuses an empty goal and a non-positive or non-integer iteration count before linking anything', async () => {
    writeMarker(omcRoot, 'sess-args', { tmux_pane: '%7' });
    const base = { cwd: repo, pane: '%7', maxIterations: 10, noFinalize: true, restart: false, detach: false };

    const empty: string[] = [];
    expect(await operateStart({ ...base, goal: '   ', out: (line) => empty.push(line) })).toBe(1);
    expect(empty.join('\n')).toContain('--goal must say what to achieve');

    for (const maxIterations of [0, Number.NaN, 2.5]) {
      const lines: string[] = [];
      expect(await operateStart({ ...base, goal: 'Ship', maxIterations, out: (line) => lines.push(line) })).toBe(1);
      expect(lines.join('\n')).toContain('--max-iterations must be a positive whole number');
    }
    expect(vi.mocked(sendToPaneOutcome)).not.toHaveBeenCalled();
  });

  it('a restart of a pane whose marker is gone takes the session of the last run that drove that pane', async () => {
    const socket = callerTmuxSocket();
    const previous = createOperateState(
      {
        goal: 'Finish the first goal',
        paneId: '%7',
        panePid: '4242',
        tmuxSocket: socket,
        sessionId: 'sess-old',
        transcriptPath: null,
        maxIterations: 10,
        maxRepairsPerClass: 3,
        maxRepairs: 8,
        noFinalize: true,
        restart: false,
      },
      'b2c3d4e5',
    );
    previous.status = 'pane_dead';
    saveOperateState(omcRoot, previous);
    vi.mocked(spawn).mockImplementation(() => fakeChild(4325) as unknown as ChildProcess);
    const code = await operateStart({
      cwd: repo,
      goal: 'Restart with the new goal',
      pane: '%7',
      maxIterations: 10,
      noFinalize: true,
      restart: true,
      detach: true,
      out: () => undefined,
    });
    expect(code).toBe(0);
    const saved = listOperateStates(omcRoot).find((state) => state.goal === 'Restart with the new goal');
    expect(saved).toMatchObject({ paneId: '%7', sessionId: 'sess-old', tmuxSocket: socket });
  });

  it('a pane without a start marker saves a blocked run with no pane and no session, and exits 1', async () => {
    const lines: string[] = [];
    const code = await operateStart({
      cwd: repo,
      goal: 'Ship the parser fix',
      pane: '%8',
      maxIterations: 10,
      noFinalize: true,
      restart: false,
      detach: false,
      out: (line) => lines.push(line),
    });
    expect(code).toBe(1);
    const saved = listOperateStates(omcRoot).find((state) => state.goal === 'Ship the parser fix');
    expect(saved).toMatchObject({ status: 'blocked', paneId: '%8', sessionId: '', panePid: '' });
    expect(saved?.reason).toContain('no session start marker names pane %8');
    expect(vi.mocked(sendToPaneOutcome)).not.toHaveBeenCalled();
  });

  it('a start whose pane is locked by a live loop saves the new run as blocked, not running with no loop pid', async () => {
    writeMarker(omcRoot, 'sess-locked', { tmux_pane: '%7', tmux_socket: TEST_TMUX_SOCKET });
    const lockOwner = createOperateState(
      {
        goal: 'Another goal on the same pane',
        paneId: '%7',
        panePid: '4242',
        tmuxSocket: TEST_TMUX_SOCKET,
        sessionId: 'sess-locked',
        transcriptPath: null,
        maxIterations: 10,
        maxRepairsPerClass: 3,
        maxRepairs: 8,
        noFinalize: true,
        restart: false,
      },
      'd4e5f6a7',
    );
    mkdirSync(join(omcRoot, 'state', 'operate'), { recursive: true });
    writeFileSync(paneLockPath(omcRoot, lockOwner), `${process.pid} \n`);

    const lines: string[] = [];
    const code = await operateStart({
      cwd: repo,
      goal: 'Ship the locked pane fix',
      pane: '%7',
      maxIterations: 10,
      noFinalize: true,
      restart: false,
      detach: false,
      out: (line) => lines.push(line),
    });

    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('blocked');
    expect(lines.join('\n')).toContain('another loop already drives pane %7');
    const saved = listOperateStates(omcRoot).find((state) => state.goal === 'Ship the locked pane fix');
    expect(saved).toMatchObject({ status: 'blocked', loopPid: null, loopBootId: null, iteration: 0 });
    expect(saved?.reason).toContain('another loop already drives pane %7');
    expect(vi.mocked(sendToPaneOutcome)).not.toHaveBeenCalled();
  });

  it('detach starts the resume in a child process of this CLI and returns at once', async () => {
    writeMarker(omcRoot, 'sess-detach', { tmux_pane: '%7' });
    vi.mocked(spawn).mockImplementation(() => fakeChild(4321) as unknown as ChildProcess);
    const lines: string[] = [];
    const code = await operateStart({
      cwd: repo,
      goal: 'Ship the parser fix',
      pane: '%7',
      maxIterations: 10,
      noFinalize: true,
      restart: false,
      detach: true,
      out: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    const id = /operate ([a-f0-9]{8}): started detached/.exec(lines.join('\n'))?.[1];
    expect(id).toBeDefined();
    expect(vi.mocked(spawn)).toHaveBeenCalledWith(
      process.execPath,
      [process.argv[1], 'operate', 'resume', id],
      expect.objectContaining({ cwd: repo, detached: true, stdio: 'ignore' }),
    );
  });

  it('links a pane through its marker on the caller tmux server, and keeps --no-finalize', async () => {
    writeMarker(omcRoot, 'sess-path-a', { tmux_pane: '%7', tmux_socket: TEST_TMUX_SOCKET });
    vi.mocked(spawn).mockImplementation(() => fakeChild(4323) as unknown as ChildProcess);
    const code = await operateStart({
      cwd: repo,
      goal: 'Ship the socket link',
      pane: '%7',
      maxIterations: 10,
      noFinalize: true,
      restart: false,
      detach: true,
      out: () => undefined,
    });
    expect(code).toBe(0);
    const saved = listOperateStates(omcRoot).find((state) => state.goal === 'Ship the socket link');
    expect(saved).toMatchObject({
      status: 'running',
      paneId: '%7',
      panePid: '4242',
      tmuxSocket: TEST_TMUX_SOCKET,
      sessionId: 'sess-path-a',
      noFinalize: true,
    });
    expect(vi.mocked(tmuxExec)).toHaveBeenCalledWith(
      ['-S', TEST_TMUX_SOCKET, 'display-message', '-t', '%7', '-p', '#{pane_pid}'],
      expect.anything(),
    );
  });

  it('refuses a pane number whose marker names another tmux server, since that pane is not the caller\'s', async () => {
    writeMarker(omcRoot, 'sess-other-server', { tmux_pane: '%7', tmux_socket: '/tmp/tmux-1000/work' });
    vi.mocked(spawn).mockImplementation(() => fakeChild(4326) as unknown as ChildProcess);
    const code = await operateStart({
      cwd: repo,
      goal: 'Ship the foreign server',
      pane: '%7',
      maxIterations: 10,
      noFinalize: true,
      restart: false,
      detach: true,
      out: () => undefined,
    });
    expect(code).toBe(1);
    expect(vi.mocked(spawn)).not.toHaveBeenCalled();
    const saved = listOperateStates(omcRoot).find((state) => state.goal === 'Ship the foreign server');
    expect(saved).toMatchObject({ status: 'blocked', sessionId: '' });
    expect(saved?.reason).toContain(`no session start marker names pane %7 on tmux server ${TEST_TMUX_SOCKET}`);
  });

  it('detach marks the run blocked when the child exits at startup', async () => {
    writeMarker(omcRoot, 'sess-early', { tmux_pane: '%7' });
    vi.mocked(spawn).mockImplementation(() => {
      const child = fakeChild(4322);
      setImmediate(() => child.emit('exit', 1, null));
      return child as unknown as ChildProcess;
    });
    const lines: string[] = [];
    const code = await operateStart({
      cwd: repo,
      goal: 'Ship the parser fix',
      pane: '%7',
      maxIterations: 10,
      noFinalize: true,
      restart: false,
      detach: true,
      out: (line) => lines.push(line),
    });
    expect(code).toBe(1);
    const saved = listOperateStates(omcRoot).find((state) => state.sessionId === 'sess-early');
    expect(saved?.status).toBe('blocked');
    expect(saved?.reason).toContain('exited at startup');
  });

  it('status --json reports iterations, the spent budget, the last class and the session id', () => {
    const state = createOperateState(
      {
        goal: 'Ship the parser fix',
        paneId: '%7',
        panePid: '4242',
        tmuxSocket: TEST_TMUX_SOCKET,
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

  it('status marks a running run whose loop pid is gone as stale', () => {
    runState('c4d5e6f7', 'sess-gone', { promptSent: true, status: 'running', loopPid: Number(DEAD_PID), loopBootId: null });
    const lines: string[] = [];
    expect(operateStatus({ cwd: repo, id: 'c4d5e6f7', out: (line) => lines.push(line) })).toBe(0);
    expect(lines.join('\n')).toContain('stale');
  });

  it('status refuses an unknown id', () => {
    const lines: string[] = [];
    expect(operateStatus({ cwd: repo, id: '0badc0de', out: (line) => lines.push(line) })).toBe(1);
    expect(lines.join('\n')).toContain('no run with id 0badc0de');
  });
});

describe('omc operate from a subdirectory of the repository', () => {
  let sub: string;

  beforeEach(() => {
    sub = join(repo, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
  });

  it('observe reads the marker that the hook wrote at the repository root', () => {
    writeMarker(omcRoot, 'sess-sub-observe', { tmux_pane: '%7' });
    const lines: string[] = [];
    const code = operateObserve({ cwd: sub, pane: '%7', json: true, out: (line) => lines.push(line) });
    expect(code).toBe(0);
    expect(JSON.parse(lines.join('\n'))).toMatchObject({ status: 'observed', sessionId: 'sess-sub-observe' });
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });

  it('start --pane links the pane through the root marker and saves the run at the root', async () => {
    writeMarker(omcRoot, 'sess-sub-start', { tmux_pane: '%7', tmux_socket: TEST_TMUX_SOCKET });
    vi.mocked(spawn).mockImplementation(() => fakeChild(4327) as unknown as ChildProcess);
    const code = await operateStart({
      cwd: sub,
      goal: 'Ship the subdirectory link',
      pane: '%7',
      maxIterations: 10,
      noFinalize: true,
      restart: false,
      detach: true,
      out: () => undefined,
    });
    expect(code).toBe(0);
    const saved = listOperateStates(omcRoot).find((state) => state.goal === 'Ship the subdirectory link');
    expect(saved).toMatchObject({ status: 'running', paneId: '%7', sessionId: 'sess-sub-start' });
    expect(existsSync(join(sub, '.omc'))).toBe(false);
    expect(vi.mocked(spawn)).toHaveBeenCalledWith(
      process.execPath,
      [process.argv[1], 'operate', 'resume', saved?.id],
      expect.objectContaining({ cwd: sub, detached: true, stdio: 'ignore' }),
    );
  });

  it('status reads the run saved at the repository root, by id and in the list', () => {
    runState('d1e2f3a4', 'sess-sub-status', { promptSent: true, status: 'complete' });
    const lines: string[] = [];
    expect(operateStatus({ cwd: sub, id: 'd1e2f3a4', out: (line) => lines.push(line) })).toBe(0);
    expect(lines.join('\n')).toContain('operate d1e2f3a4: complete');
    const all: string[] = [];
    expect(operateStatus({ cwd: sub, out: (line) => all.push(line) })).toBe(0);
    expect(all.join('\n')).toContain('operate d1e2f3a4: complete');
  });

  it('resume reads the run saved at the repository root and exits with its code', async () => {
    runState('e2f3a4b5', 'sess-sub-resume', { promptSent: true, status: 'complete' });
    const lines: string[] = [];
    expect(await operateResume({ cwd: sub, id: 'e2f3a4b5', out: (line) => lines.push(line) })).toBe(0);
    expect(lines.join('\n')).toContain('operate e2f3a4b5: complete');
  });

  it('stop writes the request file at the repository root and nothing under the subdirectory', () => {
    runState('f3a4b5c6', 'sess-sub-stop', { promptSent: true, status: 'running', loopPid: Number(DEAD_PID), loopBootId: null });
    expect(operateStop({ cwd: sub, id: 'f3a4b5c6', out: () => undefined })).toBe(0);
    expect(existsSync(join(omcRoot, 'state', 'operate', 'f3a4b5c6.stop'))).toBe(true);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });
});

describe('omc operate in a submodule with OMC_STATE_DIR', () => {
  let stateDir: string;
  let sourceRepo: string;
  let submodule: string;
  let deep: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'operate-state-'));
    sourceRepo = makeRepo('submodule-source');
    submodule = join(repo, 'lib', 'inner');
    execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sourceRepo, 'lib/inner'], { cwd: repo });
    deep = join(submodule, 'src', 'deep');
    mkdirSync(deep, { recursive: true });
    process.env.OMC_STATE_DIR = stateDir;
  });

  afterEach(() => {
    delete process.env.OMC_STATE_DIR;
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(sourceRepo, { recursive: true, force: true });
  });

  it('status and stop from a subdirectory of the submodule use the state root of the submodule', () => {
    const submoduleOmcRoot = getOmcRoot(submodule);
    const state = createOperateState(
      {
        goal: 'Ship from the submodule',
        paneId: '%7',
        panePid: '4242',
        tmuxSocket: TEST_TMUX_SOCKET,
        sessionId: 'sess-submodule',
        transcriptPath: null,
        maxIterations: 10,
        maxRepairsPerClass: 3,
        maxRepairs: 8,
        noFinalize: false,
        restart: false,
      },
      'a9b8c7d6',
    );
    state.status = 'complete';
    saveOperateState(submoduleOmcRoot, state);

    const lines: string[] = [];
    expect(operateStatus({ cwd: deep, id: 'a9b8c7d6', out: (line) => lines.push(line) })).toBe(0);
    expect(lines.join('\n')).toContain('operate a9b8c7d6: complete');
    expect(operateStop({ cwd: deep, id: 'a9b8c7d6', out: () => undefined })).toBe(0);
    expect(existsSync(join(submoduleOmcRoot, 'state', 'operate', 'a9b8c7d6.stop'))).toBe(true);
    expect(existsSync(join(deep, '.omc'))).toBe(false);
  });
});

describe('omc operate stop', () => {
  it('leaves the run state as it is: the running loop reads the request from its own file', () => {
    const state = createOperateState(
      {
        goal: 'Ship the parser fix',
        paneId: '%7',
        panePid: '4242',
        tmuxSocket: TEST_TMUX_SOCKET,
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
    const file = join(omcRoot, 'state', 'operate', 'c3d4e5f6.json');
    const before = readFileSync(file, 'utf-8');

    expect(operateStop({ cwd: repo, id: 'c3d4e5f6', out: () => undefined })).toBe(0);

    expect(readFileSync(file, 'utf-8')).toBe(before);
    expect(existsSync(join(omcRoot, 'state', 'operate', 'c3d4e5f6.stop'))).toBe(true);
  });

  it('refuses an unknown id', () => {
    const lines: string[] = [];
    expect(operateStop({ cwd: repo, id: '0badc0de', out: (line) => lines.push(line) })).toBe(1);
    expect(lines.join('\n')).toContain('no run with id 0badc0de');
  });
});
