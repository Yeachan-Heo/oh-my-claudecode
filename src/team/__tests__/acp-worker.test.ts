import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STUB, adapterPid, isAlive } from '../../acp/__tests__/support.js';
import { stringWidth } from '../../utils/string-width.js';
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
  /** A test adapter given to node -e instead of the stub. */
  script?: string;
  origin?: 'default' | 'user';
  cancelGraceMs?: number;
  startTimeoutMs?: number;
  /** The input is a terminal: readline puts it in raw mode. */
  tty?: boolean;
  /** The terminal fails when readline leaves raw mode, as a terminal that has gone away does. */
  rawModeError?: boolean;
  /** The width of the pane. */
  columns?: number;
  /** The pane fails to take a write that contains this text, as a pane that has gone away does. */
  failWriteWhen?: string;
  env?: NodeJS.ProcessEnv;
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
  vi.unstubAllEnvs();
  if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = savedStateDir;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * The pane as a terminal shows it: the carriage return and the erase of a line that the worker writes are applied, so the lines are
 * what a reader of the pane sees.
 */
function renderScreen(raw: string): string {
  const rows: string[][] = [[]];
  let row = 0;
  let column = 0;
  let at = 0;
  while (at < raw.length) {
    if (raw.startsWith('\x1b[2K', at)) {
      rows[row] = [];
      at += '\x1b[2K'.length;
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
  if (options.tty) {
    Object.assign(input, {
      isTTY: true,
      setRawMode: (on: boolean) => {
        if (!on && options.rawModeError) input.emit('error', Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }));
      },
    });
  }
  let raw = '';
  const output = new Writable({
    write(chunk, _encoding, callback) {
      const text = String(chunk);
      if (options.failWriteWhen !== undefined && text.includes(options.failWriteWhen)) {
        callback(new Error('EIO: i/o error'));
        return;
      }
      raw += text;
      callback();
    },
  });
  if (options.columns !== undefined) Object.assign(output, { columns: options.columns });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    OMC_TEAM_WORKER: 'team-a/w1',
    OMC_WORKER_LAUNCH_ATTEMPT_ID: 'attempt-1',
    OMC_TEAM_LEADER_CWD: proj,
    ...options.env,
  };
  const args = options.script !== undefined ? ['-e', options.script] : [STUB, ...(options.stub ?? []), '--log', log];
  const done = runAcpWorker({
    provider: options.provider,
    spec: {
      command: process.execPath,
      args,
      envAllow: [],
      origin: options.origin ?? 'default',
    },
    cwd: proj,
    recordCwd: proj,
    env,
    input,
    output,
    ...(options.cancelGraceMs !== undefined ? { cancelGraceMs: options.cancelGraceMs } : {}),
    ...(options.startTimeoutMs !== undefined ? { startTimeoutMs: options.startTimeoutMs } : {}),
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

/** A path the test creates to let the adapter ask its question. Its directory is removed after the test. */
function askGate(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-acpw-gate-'));
  dirs.push(dir);
  return join(dir, 'ask');
}

/**
 * A test adapter for node -e. It answers the start, echoes each prompt as agent text, and for the prompt "two" asks two questions at
 * once and echoes the two outcomes. The prompt "slow" asks one question once the file named by ASK_GATE exists. With DIE_AT_REST set
 * it exits shortly after the session starts.
 */
const SCRIPT = `
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const waiting = new Map();
let nextId = 1000;
const update = (sessionId, text) =>
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
const ask = (sessionId, title) => {
  const id = nextId++;
  send({
    jsonrpc: '2.0',
    id,
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall: { toolCallId: title, kind: 'edit', title },
      options: [
        { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
        { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
      ],
    },
  });
  return new Promise((resolve) => waiting.set(id, resolve));
};
const prompt = async (params) => {
  const text = (params.prompt || []).map((block) => block.text || '').join('');
  if (text === 'tool') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'git log --oneline --all --graph --decorate -n 50', status: 'pending' } } });
  } else if (text === 'full') {
    update(params.sessionId, 'abcdefghijklmnopqr');
    update(params.sessionId, '\\nstuv');
  } else if (text === 'wrap') {
    update(params.sessionId, 'abcdefghijklmnopqrstuv');
  } else if (text === 'slow') {
    while (process.env.ASK_GATE && !require('node:fs').existsSync(process.env.ASK_GATE)) await new Promise((resolve) => setTimeout(resolve, 10));
    const answer = await ask(params.sessionId, 'slow file');
    update(params.sessionId, 'answered ' + answer.result.outcome.optionId);
  } else if (text === 'two') {
    const answers = await Promise.all([ask(params.sessionId, 'first file'), ask(params.sessionId, 'second file')]);
    update(params.sessionId, 'answers ' + JSON.stringify(answers.map((message) => message.result.outcome)));
  } else {
    update(params.sessionId, text);
  }
  return { stopReason: 'end_turn' };
};
const request = (message) => {
  const reply = (result) => send({ jsonrpc: '2.0', id: message.id, result });
  switch (message.method) {
    case 'initialize':
      return reply({ protocolVersion: 1, agentCapabilities: { loadSession: false } });
    case 'session/new':
      reply({ sessionId: 's1' });
      if (process.env.DIE_AT_REST) setTimeout(() => process.exit(0), 50);
      return;
    case 'session/prompt':
      prompt(message.params).then(reply);
      return;
    default:
      return send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } });
  }
};
let buffered = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffered += chunk;
  let at = buffered.indexOf('\\n');
  while (at !== -1) {
    const line = buffered.slice(0, at);
    buffered = buffered.slice(at + 1);
    if (line.trim()) {
      const message = JSON.parse(line);
      if (message.id !== undefined && message.method) {
        request(message);
      } else if (message.id !== undefined) {
        const resolve = waiting.get(message.id);
        waiting.delete(message.id);
        if (resolve) resolve(message);
      }
    }
    at = buffered.indexOf('\\n');
  }
});
process.stdin.on('end', () => process.exit(0));
`;

describe('runAcpWorker', () => {
  it('keeps one adapter for two lines and writes idle, working, idle, working, idle', async () => {
    const run = start({ provider: 'gemini' });
    run.input.write('first\n');
    await waitFor(() => count(run.states(), 'idle') >= 2, 'the first turn to end');
    run.input.write('second\n');
    await waitFor(() => count(run.states(), 'idle') >= 3, 'the second turn to end');
    run.input.end();
    expect(await run.done).toBe(0);
    expect(run.states()).toEqual(['idle', 'working', 'idle', 'working', 'idle', 'failed:worker_stopped']);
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
      'failed:worker_stopped',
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
    expect(run.states()).toEqual(['idle', 'working', 'failed:provider_error', 'working', 'idle', 'failed:worker_stopped']);
    expect(logText(run)).toMatch(/^prompt ok$/m);
  }, 20_000);

  it('closes an agent that ignores the cancel once the grace period passes, and exits 1', async () => {
    const run = start({ provider: 'gemini', stub: ['--mode', 'hang'], cancelGraceMs: 100 });
    run.input.write('hang\n');
    await waitFor(() => run.raw().includes('Working (esc to interrupt)'), 'the turn to show as working');
    run.input.write('\x03');
    expect(await run.done).toBe(1);
    // cancel_timeout is the only reason written: closing the adapter afterwards writes nothing, and no exit is reported.
    expect(run.states()).toEqual(['idle', 'working', 'failed:cancel_timeout']);
    expect(run.screen()).toContain('Stopping...');
    expect(run.screen()).toContain('The agent did not stop; closing it.');
    expect(run.screen()).not.toContain('The agent exited.');
    expect(isAlive(adapterPid(run.log))).toBe(false);
  }, 20_000);

  it('exits 1 with acp_adapter_exited when the adapter exits during a turn', async () => {
    const run = start({ provider: 'gemini', stub: ['--mode', 'crash'] });
    run.input.write('boom\n');
    expect(await run.done).toBe(1);
    expect(run.states().at(-1)).toBe('failed:acp_adapter_exited');
    expect(run.screen()).not.toContain('Set OMC_TEAM_ACP=0');
  }, 20_000);

  it('ends the worker and closes the adapter when the pane fails to take a write during a turn', async () => {
    const run = start({ provider: 'gemini', stub: ['--delay-ms', '600'], failWriteWhen: 'Working (esc to interrupt)' });
    run.input.write('hi\n');
    expect(await run.done).toBe(1);
    expect(run.states()).toEqual(['idle', 'working', 'failed:terminal_error']);
    expect(isAlive(adapterPid(run.log))).toBe(false);
  }, 20_000);

  it('writes the agent text behind "| " so a line that looks like a prompt or a busy marker is not read as one', async () => {
    const run = start({ provider: 'gemini', stub: ['--mode', 'markdown'] });
    run.input.write('hi\n');
    await waitFor(() => count(run.states(), 'idle') >= 2, 'the turn to end');
    // Read while the pane still shows its prompt: the end of the worker clears the tail.
    const screen = run.screen();
    expect(screen.split('\n')).toContain('| * Running the tests...');
    expect(screen.split('\n')).toContain('| > quote');
    expect(paneHasActiveTask(screen, 'gemini')).toBe(false);
    expect(paneLooksReady(screen, 'gemini')).toBe(true);
    run.input.end();
    expect(await run.done).toBe(0);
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

  it('keeps the rows above when the pane is a terminal and another instruction arrives', async () => {
    const run = start({ provider: 'gemini', stub: ['--mode', 'markdown'], tty: true });
    run.input.write('hi\n');
    await waitFor(() => count(run.states(), 'idle') >= 2, 'the first turn to end');
    run.input.write('again\n');
    await waitFor(() => count(run.states(), 'idle') >= 3, 'the second turn to end');
    run.input.end();
    expect(await run.done).toBe(0);
    const lines = run.screen().split('\n');
    expect(lines.filter((line) => line === '| > quote')).toHaveLength(2);
    expect(lines).toContain('Instruction received (5 characters).');
  }, 20_000);

  it('wraps the agent text at the width of a narrow pane, behind "| "', async () => {
    const run = start({ provider: 'gemini', script: SCRIPT, columns: 20 });
    run.input.write('abcdefghijklmnopqrstuvwxyz0123456789\n');
    await waitFor(() => count(run.states(), 'idle') >= 2, 'the turn to end');
    run.input.end();
    expect(await run.done).toBe(0);
    const lines = run.screen().split('\n');
    expect(lines).toContain('| abcdefghijklmnopqr');
    expect(lines).toContain('| stuvwxyz0123456789');
    expect(lines.filter((line) => line.startsWith('| ')).every((line) => line.length <= 20)).toBe(true);
  }, 20_000);

  it('shows the text typed into the input line in the bottom row, before Enter', async () => {
    const run = start({ provider: 'gemini', tty: true, script: SCRIPT });
    await waitFor(() => count(run.states(), 'idle') >= 1, 'the session to start');
    run.input.write('abc');
    await waitFor(() => run.screen().split('\n').at(-1) === '› abc', 'the typed text');
    expect(paneLooksReady(run.screen(), 'gemini')).toBe(true);
    run.input.write('\n');
    await waitFor(() => count(run.states(), 'idle') >= 2, 'the turn to end');
    run.input.end();
    expect(await run.done).toBe(0);
    expect(run.screen()).toContain('| abc');
  }, 20_000);

  it('keeps the status in the bottom row when text is typed during a turn, and that row is not ready', async () => {
    const run = start({ provider: 'gemini', stub: ['--delay-ms', '600'], tty: true });
    run.input.write('hi\n');
    await waitFor(() => run.raw().includes('Working (esc to interrupt)'), 'the status line');
    run.input.write('next');
    await waitFor(() => run.screen().split('\n').at(-1) === 'Working (esc to interrupt) next', 'the typed text under the status');
    expect(paneHasActiveTask(run.screen(), 'gemini')).toBe(true);
    expect(paneLooksReady(run.screen(), 'gemini')).toBe(false);
    await waitFor(() => count(run.states(), 'idle') >= 2, 'the first turn to end');
    run.input.write('\n');
    await waitFor(() => count(run.states(), 'idle') >= 3, 'the queued turn to end');
    run.input.end();
    expect(await run.done).toBe(0);
  }, 20_000);

  it('shows the typed answer after "answer: " while a question waits, and that row is not ready', async () => {
    const run = start({ provider: 'opencode', stub: ['--mode', 'write'], tty: true });
    run.input.write('hello\n');
    await waitFor(() => run.raw().includes('Permission needed: write file.'), 'the question');
    run.input.write('y');
    await waitFor(() => run.screen().split('\n').at(-1) === 'answer: y', 'the typed answer');
    expect(paneLooksReady(run.screen(), 'opencode')).toBe(false);
    run.input.write('\n');
    await waitFor(() => count(run.states(), 'idle') >= 2, 'the turn to end');
    run.input.end();
    expect(await run.done).toBe(0);
  }, 20_000);

  it('sets the unfinished input aside while a question waits, and puts it back after the answer', async () => {
    // TERM must not be dumb: readline then ignores the keys that clear the line.
    vi.stubEnv('TERM', 'xterm');
    const gate = askGate();
    const run = start({ provider: 'opencode', script: SCRIPT, tty: true, columns: 40, env: { ASK_GATE: gate } });
    await waitFor(() => count(run.states(), 'idle') >= 1, 'the session to start');
    run.input.write('slow\n');
    await waitFor(() => run.screen().split('\n').at(-1) === 'Working (esc to interrupt)', 'the status row');
    run.input.write('draft');
    await waitFor(() => run.screen().split('\n').at(-1) === 'Working (esc to interrupt) draft', 'the draft on the status row');
    writeFileSync(gate, '');
    await waitFor(() => run.raw().includes('Permission needed: slow file.'), 'the question');
    expect(run.screen().split('\n').at(-1)).toBe('answer:');
    run.input.write('y\n');
    await waitFor(() => (run.screen().split('\n').at(-1) ?? '').endsWith('draft'), 'the draft back on the input line');
    run.input.write('\n');
    await waitFor(() => count(run.states(), 'idle') >= 3, 'the draft turn to end');
    run.input.end();
    expect(await run.done).toBe(0);
    expect(run.screen()).toContain('| answered allow');
    expect(run.screen()).toContain('| draft');
  }, 20_000);

  it('sends the text set aside at a question when an empty line is entered', async () => {
    vi.stubEnv('TERM', 'xterm');
    const gate = askGate();
    const run = start({ provider: 'opencode', script: SCRIPT, tty: true, env: { ASK_GATE: gate } });
    await waitFor(() => count(run.states(), 'idle') >= 1, 'the session to start');
    run.input.write('slow\n');
    await waitFor(() => run.screen().split('\n').at(-1) === 'Working (esc to interrupt)', 'the status row');
    run.input.write('draft');
    await waitFor(() => run.screen().split('\n').at(-1) === 'Working (esc to interrupt) draft', 'the draft on the status row');
    writeFileSync(gate, '');
    await waitFor(() => run.raw().includes('Permission needed: slow file.'), 'the question');
    run.input.write('\n');
    await waitFor(() => run.raw().includes('Instruction received (5 characters).'), 'the set-aside text queued');
    run.input.write('y\n');
    await waitFor(() => count(run.states(), 'idle') >= 3, 'the queued turn to end');
    run.input.end();
    expect(await run.done).toBe(0);
    expect(run.screen()).toContain('| draft');
  }, 20_000);

  it('cuts the typed text to the width of a narrow pane, so the bottom row stays one row', async () => {
    const run = start({ provider: 'gemini', tty: true, columns: 20 });
    await waitFor(() => count(run.states(), 'idle') >= 1, 'the session to start');
    run.input.write('x'.repeat(40));
    await waitFor(() => (run.screen().split('\n').at(-1) ?? '').startsWith('› xxx'), 'the typed text');
    expect((run.screen().split('\n').at(-1) ?? '').length).toBeLessThanOrEqual(19);
    run.input.end();
    expect(await run.done).toBe(0);
  }, 20_000);

  it('closes the adapter when the terminal fails as the worker stops', async () => {
    const run = start({ provider: 'gemini', tty: true, rawModeError: true });
    await waitFor(() => count(run.states(), 'idle') >= 1, 'the session to start');
    run.input.write('\x03');
    expect(await run.done).toBe(0);
    expect(isAlive(adapterPid(run.log))).toBe(false);
  }, 20_000);

  it('wraps a tool title and an agent line at the width of a narrow pane, and expands tabs', async () => {
    const run = start({ provider: 'gemini', script: SCRIPT, columns: 20 });
    run.input.write('tool\n');
    await waitFor(() => count(run.states(), 'idle') >= 2, 'the tool turn to end');
    run.input.write('a\tb 中文中文中文中文中文中文\n');
    await waitFor(() => count(run.states(), 'idle') >= 3, 'the text turn to end');
    run.input.end();
    expect(await run.done).toBe(0);
    const lines = run.screen().split('\n');
    expect(lines.some((line) => line.startsWith('[tool] git log'))).toBe(true);
    expect(lines).toContain('| a' + ' '.repeat(7) + 'b 中文中文');
    expect(lines.every((line) => stringWidth(line) <= 20)).toBe(true);
  }, 20_000);

  it('writes a full row once and the text after it with no empty row between, whether a line feed or the wrap ends the row', async () => {
    const run = start({ provider: 'gemini', script: SCRIPT, columns: 20 });
    run.input.write('full\n');
    await waitFor(() => count(run.states(), 'idle') >= 2, 'the first turn to end');
    run.input.write('wrap\n');
    await waitFor(() => count(run.states(), 'idle') >= 3, 'the second turn to end');
    run.input.end();
    expect(await run.done).toBe(0);
    const lines = run.screen().split('\n');
    expect(lines.filter((line) => line === '| abcdefghijklmnopqr')).toHaveLength(2);
    expect(lines.filter((line) => line === '| stuv')).toHaveLength(2);
    expect(lines).not.toContain('|');
    expect(lines.every((line) => stringWidth(line) <= 20)).toBe(true);
  }, 20_000);

  it('shows the end of a long typed text in the bottom row, where the cursor is', async () => {
    const run = start({ provider: 'gemini', tty: true, columns: 20 });
    await waitFor(() => count(run.states(), 'idle') >= 1, 'the session to start');
    run.input.write('0123456789abcdefghijklmnopqrstuvwxyz');
    await waitFor(() => run.screen().split('\n').at(-1) === '› jklmnopqrstuvwxyz', 'the end of the typed text');
    run.input.end();
    expect(await run.done).toBe(0);
  }, 20_000);

  it('shows the typed text on the start row, with no prompt, while the adapter starts', async () => {
    const run = start({ provider: 'gemini', stub: ['--mode', 'silent'], tty: true, startTimeoutMs: 10_000 });
    await waitFor(() => /^pid \d+/m.test(logText(run)), 'the adapter to start');
    run.input.write('abc');
    await waitFor(() => run.screen().split('\n').at(-1) === 'Starting... abc', 'the typed text on the start row');
    expect(paneLooksReady(run.screen(), 'gemini')).toBe(false);
    run.input.write('\x03');
    expect(await run.done).toBe(0);
    expect(run.states()).toEqual(['failed:worker_stopped']);
    expect(isAlive(adapterPid(run.log))).toBe(false);
  }, 20_000);

  it('ends with acp_start_failed when the adapter never answers the start, and closes it', async () => {
    const run = start({ provider: 'gemini', stub: ['--mode', 'silent'], startTimeoutMs: 5_000 });
    // The adapter must have started before its start times out, so that its pid is in the log.
    await waitFor(() => /^pid \d+/m.test(logText(run)), 'the adapter to start');
    expect(await run.done).toBe(1);
    expect(run.states()).toEqual(['failed:acp_start_failed']);
    expect(run.screen()).toContain('The agent did not start: ACP_TURN_TIMEOUT');
    expect(run.screen()).toContain('Set OMC_TEAM_ACP=0 to run this worker in its own screen.');
    expect(isAlive(adapterPid(run.log))).toBe(false);
  }, 20_000);

  it('ends with acp_start_failed when the adapter exits before it answers session/new, and reports it', async () => {
    const run = start({ provider: 'gemini', stub: ['--mode', 'die-at-new'] });
    expect(await run.done).toBe(1);
    expect(run.states()).toEqual(['failed:acp_start_failed']);
    expect(run.screen()).toContain('The agent did not start:');
    expect(run.screen()).toContain('Set OMC_TEAM_ACP=0 to run this worker in its own screen.');
    expect(run.screen()).not.toContain('The agent exited.');
    expect(isAlive(adapterPid(run.log))).toBe(false);
  }, 20_000);

  it('answers the question as cancelled when Esc is pressed, and the turn ends as interrupted', async () => {
    const run = start({ provider: 'opencode', stub: ['--mode', 'write'] });
    run.input.write('hello\n');
    await waitFor(() => run.raw().includes('Permission needed: write file.'), 'the question');
    run.input.write('\x1b');
    await waitFor(() => run.states().at(-1) === 'idle:interrupted', 'the turn to end as interrupted');
    run.input.end();
    expect(await run.done).toBe(0);
    expect(logText(run).match(/^permission \{.*$/gm)).toEqual(['permission {"outcome":"cancelled"}']);
    expect(run.screen()).toContain('Stopping...');
  }, 20_000);

  it('shows two questions one after the other, and each answer goes to its own question', async () => {
    const run = start({ provider: 'opencode', script: SCRIPT });
    run.input.write('two\n');
    await waitFor(() => run.raw().includes('Permission needed: first file.'), 'the first question');
    expect(run.raw()).not.toContain('Permission needed: second file.');
    run.input.write('y\n');
    await waitFor(() => run.raw().includes('Permission needed: second file.'), 'the second question');
    run.input.write('n\n');
    await waitFor(() => count(run.states(), 'idle') >= 2, 'the turn to end');
    run.input.end();
    expect(await run.done).toBe(0);
    expect(run.screen()).toContain(
      '| answers [{"outcome":"selected","optionId":"allow"},{"outcome":"selected","optionId":"reject"}]',
    );
  }, 20_000);

  it('exits 1 with acp_adapter_exited when the adapter exits while the worker waits for input', async () => {
    const run = start({ provider: 'gemini', script: SCRIPT, env: { DIE_AT_REST: '1' } });
    expect(await run.done).toBe(1);
    expect(run.states().at(-1)).toBe('failed:acp_adapter_exited');
    expect(run.screen()).toContain('The agent exited.');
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
