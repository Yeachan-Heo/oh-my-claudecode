import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STUB, adapterPid, isAlive } from '../../acp/__tests__/support.js';
import { runAcpWorker, type AcpWorkerProvider } from '../acp-worker.js';
import { paneHasActiveTask, paneLooksReady } from '../pane-readiness.js';
import { writeProviderStateSync, type ProviderStateRecord } from '../provider-state.js';
import { parseAcpWorkerArgs, selectRuntimeCliMode } from '../runtime-cli.js';
import { absPath, TeamPaths } from '../state-paths.js';

vi.mock('../provider-state.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../provider-state.js')>();
  return { ...actual, writeProviderStateSync: vi.fn(actual.writeProviderStateSync) };
});

interface StartOptions {
  provider: AcpWorkerProvider;
  stub?: string[];
  origin?: 'default' | 'user';
  cancelGraceMs?: number;
}

interface Run {
  done: Promise<number>;
  input: PassThrough;
  log: string;
  proj: string;
  home: string;
  raw: () => string;
  screen: () => string;
  states: () => string[];
}

const dirs: string[] = [];
let savedStateDir: string | undefined;

beforeEach(() => {
  vi.mocked(writeProviderStateSync).mockClear();
  savedStateDir = process.env.OMC_STATE_DIR;
  process.env.OMC_STATE_DIR = mkdtempSync(join(tmpdir(), 'omc-acpw-state-'));
  dirs.push(process.env.OMC_STATE_DIR);
});

afterEach(() => {
  if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = savedStateDir;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * The pane as a terminal shows it: the carriage return, the erase of a line, and the cursor moves the worker writes are applied,
 * so the lines are what a reader of the pane sees.
 */
function renderScreen(raw: string): string {
  const rows: string[][] = [[]];
  let row = 0;
  let column = 0;
  let at = 0;
  while (at < raw.length) {
    const sequence = /^\x1b\[(\d*)([AC]|2K)/.exec(raw.slice(at, at + 12));
    if (sequence) {
      const count = Number(sequence[1] || '1');
      if (sequence[2] === '2K') rows[row] = [];
      else if (sequence[2] === 'A') row = Math.max(0, row - count);
      else column += count;
      at += sequence[0].length;
      continue;
    }
    const character = raw[at] as string;
    at += 1;
    if (character === '\r') {
      column = 0;
    } else if (character === '\n') {
      row += 1;
      column = 0;
      rows[row] ??= [];
    } else {
      rows[row] ??= [];
      const cells = rows[row] as string[];
      while (cells.length < column) cells.push(' ');
      cells[column] = character;
      column += 1;
    }
  }
  return rows.map((cells) => cells.join('').trimEnd()).join('\n');
}

function start(options: StartOptions): Run {
  const proj = mkdtempSync(join(tmpdir(), 'omc-acpw-proj-'));
  const home = mkdtempSync(join(tmpdir(), 'omc-acpw-home-'));
  dirs.push(proj, home);
  const log = join(proj, 'stub.log');
  mkdirSync(dirname(absPath(proj, TeamPaths.providerState('team-a', 'w1'))), { recursive: true });
  const input = new PassThrough();
  let raw = '';
  const output = new Writable({
    write(chunk, _encoding, callback) {
      raw += String(chunk);
      callback();
    },
  });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    OMC_TEAM_WORKER: 'team-a/w1',
    OMC_WORKER_LAUNCH_ATTEMPT_ID: 'attempt-1',
    OMC_TEAM_LEADER_CWD: proj,
  };
  const done = runAcpWorker({
    provider: options.provider,
    spec: {
      command: process.execPath,
      args: [STUB, ...(options.stub ?? []), '--log', log],
      envAllow: [],
      origin: options.origin ?? 'default',
    },
    cwd: proj,
    recordCwd: proj,
    env,
    input,
    output,
    ...(options.cancelGraceMs !== undefined ? { cancelGraceMs: options.cancelGraceMs } : {}),
  });
  return {
    done,
    input,
    log,
    proj,
    home,
    raw: () => raw,
    screen: () => renderScreen(raw),
    states: () =>
      vi.mocked(writeProviderStateSync).mock.calls.map(([, record]) => {
        const state = record as ProviderStateRecord;
        return state.reason !== undefined ? `${state.state}:${state.reason}` : state.state;
      }),
  };
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const count = (values: string[], value: string): number => values.filter((entry) => entry === value).length;
const logText = (run: Run): string => (existsSync(run.log) ? readFileSync(run.log, 'utf8') : '');

describe('runAcpWorker', () => {
  it('keeps one adapter for two lines and writes idle, working, idle, working, idle', async () => {
    const run = start({ provider: 'gemini' });
    run.input.write('first\n');
    await waitFor(() => count(run.states(), 'idle') >= 2, 'the first turn to end');
    run.input.write('second\n');
    await waitFor(() => count(run.states(), 'idle') >= 3, 'the second turn to end');
    run.input.end();
    expect(await run.done).toBe(0);
    expect(run.states()).toEqual(['idle', 'working', 'idle', 'working', 'idle']);
    const log = logText(run);
    expect(log.match(/^pid /gm)).toHaveLength(1);
    expect(log.match(/^session cwd /gm)).toHaveLength(1);
    expect(log).toMatch(/^prompt first$/m);
    expect(log).toMatch(/^prompt second$/m);
  }, 20_000);

  it('starts the agent in the helper directory for user and in the home directory for default, and the session in the helper directory', async () => {
    for (const origin of ['user', 'default'] as const) {
      const run = start({ provider: 'gemini', origin });
      await waitFor(() => logText(run).includes('session cwd'), 'the session to start');
      run.input.end();
      expect(await run.done).toBe(0);
      const log = logText(run);
      const expectedStart = origin === 'user' ? run.proj : run.home;
      expect(log).toContain(`cwd ${realpathSync(expectedStart)}\n`);
      expect(log).toContain(`session cwd ${run.proj}\n`);
    }
  }, 20_000);

  it('asks the question in the pane, takes y as the answer and queues the other line as the next instruction', async () => {
    const out = join(mkdtempSync(join(tmpdir(), 'omc-acpw-out-')), 'granted.txt');
    dirs.push(dirname(out));
    const run = start({ provider: 'opencode', stub: ['--mode', 'write', '--kind', 'edit', '--out', out] });
    run.input.write('hello\n');
    await waitFor(() => run.raw().includes('Permission needed: write file. Type y or n and press Enter.'), 'the question');
    run.input.write('Continue working\n');
    await waitFor(() => run.raw().includes('Instruction received (16 characters).'), 'the queued line');
    run.input.write('y\n');
    await waitFor(() => run.raw().split('Permission needed:').length === 3, 'the question of the queued line');
    run.input.write('y\n');
    await waitFor(() => count(run.states(), 'idle') >= 3, 'both turns to end');
    run.input.end();
    expect(await run.done).toBe(0);
    expect(run.states()).toEqual([
      'idle',
      'working',
      'waiting:permission',
      'working',
      'idle',
      'working',
      'waiting:permission',
      'working',
      'idle',
    ]);
    expect(logText(run).match(/^permission \{"outcome":"selected","optionId":"allow"\}$/gm)).toHaveLength(2);
    expect(logText(run)).toMatch(/^prompt Continue working$/m);
    expect(readFileSync(out, 'utf8')).toBe('written');
  }, 20_000);

  it('keeps the worker going after a JSON-RPC error', async () => {
    const run = start({ provider: 'gemini' });
    run.input.write('break\n');
    await waitFor(() => run.states().includes('failed:provider_error'), 'the error state');
    run.input.write('ok\n');
    await waitFor(() => count(run.states(), 'idle') >= 2, 'the next turn to end');
    run.input.end();
    expect(await run.done).toBe(0);
    expect(run.states()).toEqual(['idle', 'working', 'failed:provider_error', 'working', 'idle']);
    expect(logText(run)).toMatch(/^prompt ok$/m);
  }, 20_000);

  it('closes an agent that ignores the cancel once the grace period passes, and exits 1', async () => {
    const run = start({ provider: 'gemini', stub: ['--mode', 'hang'], cancelGraceMs: 100 });
    run.input.write('hang\n');
    await waitFor(() => run.raw().includes('Working (esc to interrupt)'), 'the turn to show as working');
    run.input.write('\x03');
    expect(await run.done).toBe(1);
    expect(run.states().at(-1)).toBe('failed:cancel_timeout');
    expect(run.screen()).toContain('Stopping...');
    expect(run.screen()).toContain('The agent did not stop; closing it.');
    expect(isAlive(adapterPid(run.log))).toBe(false);
  }, 20_000);

  it('exits 1 with acp_adapter_exited when the adapter exits during a turn', async () => {
    const run = start({ provider: 'gemini', stub: ['--mode', 'crash'] });
    run.input.write('boom\n');
    expect(await run.done).toBe(1);
    expect(run.states().at(-1)).toBe('failed:acp_adapter_exited');
  }, 20_000);

  it('writes the agent text behind "| " so a line that looks like a prompt or a busy marker is not read as one', async () => {
    const run = start({ provider: 'gemini', stub: ['--mode', 'markdown'] });
    run.input.write('hi\n');
    await waitFor(() => count(run.states(), 'idle') >= 2, 'the turn to end');
    run.input.end();
    expect(await run.done).toBe(0);
    const screen = run.screen();
    expect(screen.split('\n')).toContain('| * Running the tests...');
    expect(screen.split('\n')).toContain('| > quote');
    expect(paneHasActiveTask(screen, 'gemini')).toBe(false);
    expect(paneLooksReady(screen, 'gemini')).toBe(true);
  }, 20_000);

  it('removes control characters from the agent text', async () => {
    const run = start({ provider: 'gemini', stub: ['--mode', 'control'] });
    run.input.write('hi\n');
    await waitFor(() => count(run.states(), 'idle') >= 2, 'the turn to end');
    run.input.end();
    expect(await run.done).toBe(0);
    expect(run.raw()).not.toContain('\u001b[2J');
    expect(run.screen().split('\n')).toContain('| hi there');
  }, 20_000);

  it('shows the status line during a turn and removes it afterwards', async () => {
    const run = start({ provider: 'gemini', stub: ['--delay-ms', '300'] });
    run.input.write('hi\n');
    await waitFor(() => run.raw().includes('Working (esc to interrupt)'), 'the status line');
    expect(paneHasActiveTask(run.screen(), 'gemini')).toBe(true);
    await waitFor(() => count(run.states(), 'idle') >= 2, 'the turn to end');
    expect(paneHasActiveTask(run.screen(), 'gemini')).toBe(false);
    expect(paneLooksReady(run.screen(), 'gemini')).toBe(true);
    run.input.end();
    expect(await run.done).toBe(0);
  }, 20_000);
});

describe('parseAcpWorkerArgs and the runtime mode', () => {
  it('reads the provider, origin, model and command after --', () => {
    expect(
      parseAcpWorkerArgs(['node', 'runtime-cli.cjs', '--acp-worker', '--provider', 'gemini', '--origin', 'user', '--model', 'm1', '--', 'npx', '-y', 'pkg']),
    ).toEqual({ provider: 'gemini', origin: 'user', model: 'm1', command: 'npx', args: ['-y', 'pkg'] });
  });

  it('refuses an origin other than default or user, and a missing one', () => {
    expect(() => parseAcpWorkerArgs(['--acp-worker', '--provider', 'gemini', '--origin', 'project', '--', 'x'])).toThrow(
      'Invalid --origin: use default or user',
    );
    expect(() => parseAcpWorkerArgs(['--acp-worker', '--provider', 'gemini', '--', 'x'])).toThrow(
      'Invalid --origin: use default or user',
    );
  });

  it('selects the acp-worker mode after the worker-launch and recovery-gate flags', () => {
    expect(selectRuntimeCliMode(['node', 'runtime-cli.cjs', '--acp-worker', '--provider', 'gemini', '--origin', 'user', '--', 'x'], {})).toBe(
      'acp-worker',
    );
  });
});
