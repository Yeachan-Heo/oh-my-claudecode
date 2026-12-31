/**
 * Registration of `omc ask` and `omc infer model run` calls in the process registry (OMC_PROCESS_REGISTRY=1). The ask runs are real child
 * processes of a fake Claude session: a node script whose command line the session lookup accepts as the claude host. The infer
 * calls run in this process, with the session lookup replaced, because the call under test is the process itself. The provider
 * CLI is a shell script on PATH, so the tests that start processes are skipped on Windows.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { once } from 'events';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { Command } from 'commander';
import { listOwned, type OwnedProcess } from '../../scripts/lib/owned-processes.mjs';
import { hostProcess } from '../../scripts/lib/session-recover.mjs';
import { registerInferCommand } from '../cli/commands/infer.js';

vi.mock('../../scripts/lib/session-recover.mjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../scripts/lib/session-recover.mjs')>();
  return { ...actual, hostProcess: vi.fn() };
});

const POSIX = process.platform !== 'win32';
const RUNNER = fileURLToPath(new URL('../../scripts/run-provider-advisor.js', import.meta.url));

/** The provider CLI on PATH. It marks its start in STARTED_FILE and waits while HOLD_FILE exists. */
const FAKE_PROVIDER = [
  '#!/bin/sh',
  'if [ "$1" = "--version" ]; then exit 0; fi',
  ': > "$STARTED_FILE"',
  'cat > /dev/null',
  'while [ -e "$HOLD_FILE" ]; do sleep 0.1; done',
  "printf 'stub'",
  '',
].join('\n');

/** The fake Claude session: it runs its arguments as a child and exits with the child's code. Its path matches claude-code/cli.js. */
const FAKE_CLAUDE_HOST = [
  "const { spawn } = require('node:child_process');",
  "const child = spawn(process.execPath, process.argv.slice(2), { stdio: 'ignore' });",
  "child.on('exit', (code, signal) => process.exit(signal ? 1 : code ?? 1));",
  '',
].join('\n');

/** Loaded before ask runs: it makes the process look like Windows and logs every PowerShell call that the session lookup would make. */
const FAKE_WINDOWS_PRELOAD = [
  "import { appendFileSync } from 'node:fs';",
  "import { createRequire, syncBuiltinESMExports } from 'node:module';",
  "const childProcess = createRequire(import.meta.url)('node:child_process');",
  'const execFileSync = childProcess.execFileSync;',
  'childProcess.execFileSync = function (file, ...rest) {',
  '  if (String(file).toLowerCase().includes("powershell")) appendFileSync(process.env.PS_LOG, `${file}\\n`);',
  '  return execFileSync.call(this, file, ...rest);',
  '};',
  '// A shell spawn would start cmd.exe, which a POSIX host lacks: every spawn runs without a shell.',
  'const spawnSync = childProcess.spawnSync;',
  'childProcess.spawnSync = function (file, args, options) {',
  '  return spawnSync.call(this, file, args, { ...options, shell: false });',
  '};',
  'syncBuiltinESMExports();',
  "Object.defineProperty(process, 'platform', { value: 'win32' });",
  '',
].join('\n');

/** Whether a Claude session is above this test process. A bare run of ask would then be found under it too, so that case is skipped. */
async function claudeSessionAbove(pid: number): Promise<boolean> {
  const actual = await vi.importActual<typeof import('../../scripts/lib/session-recover.mjs')>('../../scripts/lib/session-recover.mjs');
  try {
    return actual.hostProcess(pid) !== null;
  } catch {
    return false;
  }
}

const ambientSession = POSIX && (await claudeSessionAbove(process.pid));

const children: ChildProcess[] = [];
let root = '';
let home = '';
let project = '';
let bin = '';
let started = '';
let hold = '';
let psLog = '';
let savedHome: string | undefined;
let savedSwitch: string | undefined;

function registryOf(kind: string): OwnedProcess[] {
  return listOwned().processes.filter((entry) => entry.kind === kind);
}

/** Asserts that a record is due `limitMs` after it was created; the deadline is read a few milliseconds before the creation time is set. */
function expectDeadlineWithin(entry: OwnedProcess, limitMs: number): void {
  const span = Date.parse(entry.deadlineAt ?? '') - Date.parse(entry.createdAt);
  expect(span).toBeGreaterThan(limitMs - 10_000);
  expect(span).toBeLessThanOrEqual(limitMs);
}

async function waitFor(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the fake provider to start');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-owned-ask-'));
  home = join(root, 'home');
  project = join(root, 'project');
  bin = join(root, 'bin');
  started = join(root, 'started');
  hold = join(root, 'hold');
  psLog = join(root, 'ps.log');
  for (const dir of [home, project, bin]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(bin, 'claude'), FAKE_PROVIDER);
  chmodSync(join(bin, 'claude'), 0o755);
  // The same stub as claude.exe, for the tests that fake win32: a Windows lookup then finds this stub, not a real program under WSL.
  writeFileSync(join(bin, 'claude.exe'), FAKE_PROVIDER);
  chmodSync(join(bin, 'claude.exe'), 0o755);
  savedHome = process.env.OMC_HOME;
  savedSwitch = process.env.OMC_PROCESS_REGISTRY;
  process.env.OMC_HOME = home;
  delete process.env.OMC_PROCESS_REGISTRY;
  vi.mocked(hostProcess).mockReset();
});

afterEach(() => {
  for (const child of children.splice(0)) {
    child.kill('SIGKILL');
    // A detached child leads its own process group: its runs and their providers are ended with it.
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The group has already ended.
      }
    }
  }
  if (savedHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedHome;
  if (savedSwitch === undefined) delete process.env.OMC_PROCESS_REGISTRY;
  else process.env.OMC_PROCESS_REGISTRY = savedSwitch;
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!POSIX)('omc ask registers its run under the Claude session', () => {
  const hostScript = () => join(root, 'claude-code', 'cli.js');

  beforeEach(() => {
    mkdirSync(join(root, 'claude-code'), { recursive: true });
    writeFileSync(hostScript(), FAKE_CLAUDE_HOST);
  });

  function runnerEnv(switchValue: string | undefined): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
      OMC_HOME: home,
      OMC_STATE_DIR: join(root, 'state'),
      STARTED_FILE: started,
      HOLD_FILE: hold,
      PS_LOG: psLog,
    };
    delete env.OMC_PROCESS_REGISTRY;
    if (switchValue !== undefined) env.OMC_PROCESS_REGISTRY = switchValue;
    return env;
  }

  /** Runs ask as a child of the fake Claude session, in a process group of its own. */
  function startUnderSession(switchValue: string | undefined): ChildProcess {
    const session = spawn(process.execPath, [hostScript(), RUNNER, 'claude', 'hello'], {
      cwd: project,
      env: runnerEnv(switchValue),
      stdio: 'ignore',
      detached: true,
    });
    children.push(session);
    return session;
  }

  /** Runs ask as a child of this test process, with no Claude session above it. */
  function startBare(switchValue: string | undefined): ChildProcess {
    const run = spawn(process.execPath, [RUNNER, 'claude', 'hello'], {
      cwd: project,
      env: runnerEnv(switchValue),
      stdio: 'ignore',
      detached: true,
    });
    children.push(run);
    return run;
  }

  it('lists the run under its session while it runs, and as orphan once the session ends first', async () => {
    writeFileSync(hold, '');
    const session = startUnderSession('1');
    await waitFor(() => existsSync(started));

    const runs = registryOf('ask');
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ parentPid: session.pid, group: false, state: 'running' });
    // The runner sets no limit for claude, so its record is due a day after the run starts.
    expectDeadlineWithin(runs[0], 24 * 60 * 60 * 1000);

    session.kill('SIGKILL');
    await once(session, 'exit');
    expect(registryOf('ask')).toMatchObject([{ state: 'orphan' }]);
  });

  it('removes the record when the run ends', async () => {
    writeFileSync(hold, '');
    const session = startUnderSession('1');
    await waitFor(() => existsSync(started));
    expect(registryOf('ask')).toHaveLength(1);

    rmSync(hold, { force: true });
    const [code] = await once(session, 'exit');
    expect(code).toBe(0);
    expect(registryOf('ask')).toEqual([]);
  });

  it.each<[string, string | undefined]>([
    ['unset', undefined],
    ['0', '0'],
  ])('records nothing and still runs when OMC_PROCESS_REGISTRY is %s', async (_label, switchValue) => {
    writeFileSync(hold, '');
    const session = startUnderSession(switchValue);
    await waitFor(() => existsSync(started));
    expect(registryOf('ask')).toEqual([]);

    rmSync(hold, { force: true });
    const [code] = await once(session, 'exit');
    expect(code).toBe(0);
  });

  it.skipIf(ambientSession)('records nothing when no Claude session is above the run', async () => {
    writeFileSync(hold, '');
    const run = startBare('1');
    await waitFor(() => existsSync(started));
    expect(registryOf('ask')).toEqual([]);

    rmSync(hold, { force: true });
    const [code] = await once(run, 'exit');
    expect(code).toBe(0);
  });

  it('does not search the session on Windows, even with the switch on', () => {
    writeFileSync(join(root, 'windows.mjs'), FAKE_WINDOWS_PRELOAD);
    const result = spawnSync(
      process.execPath,
      ['--import', pathToFileURL(join(root, 'windows.mjs')).href, RUNNER, 'claude', 'hello'],
      { cwd: project, env: runnerEnv('1'), stdio: 'ignore' },
    );
    expect(result.status).toBe(0);
    expect(existsSync(started)).toBe(true);
    expect(existsSync(psLog) ? readFileSync(psLog, 'utf8') : '').toBe('');
  });
});

describe.skipIf(!POSIX)('omc infer registers its call under the Claude session', () => {
  const INFER_ARGS = ['model', 'run', '--provider', 'claude', '--prompt', 'hi', '--json'];
  const SAVED_ENV = ['PATH', 'OMC_INFER', 'STARTED_FILE', 'HOLD_FILE', 'CLAUDE_CONFIG_DIR'] as const;
  let savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    savedEnv = Object.fromEntries(SAVED_ENV.map((key) => [key, process.env[key]]));
    const configDir = join(root, 'claude-config');
    mkdirSync(configDir, { recursive: true });
    process.env.PATH = `${bin}${delimiter}${savedEnv.PATH ?? ''}`;
    process.env.OMC_INFER = '1';
    process.env.STARTED_FILE = started;
    process.env.HOLD_FILE = hold;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    process.env.OMC_PROCESS_REGISTRY = '1';
    process.exitCode = undefined;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    for (const key of SAVED_ENV) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  async function runInfer(): Promise<void> {
    const program = new Command();
    program.exitOverride();
    registerInferCommand(program);
    await program.parseAsync(['node', 'omc', 'infer', ...INFER_ARGS]);
  }

  /** The envelope printed by the last call. */
  function envelope(): { ok: boolean } {
    return JSON.parse(String(vi.mocked(console.log).mock.calls.at(-1)?.[0]));
  }

  it('lists the call under its session while it runs, as orphan once the session ends first, and removes it when the call ends', async () => {
    writeFileSync(hold, '');
    const session = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    children.push(session);
    vi.mocked(hostProcess).mockReturnValue({ pid: session.pid as number, start: '' });

    const call = runInfer();
    await waitFor(() => existsSync(started));
    expect(registryOf('infer')).toMatchObject([
      { pid: process.pid, parentPid: session.pid, group: false, state: 'running' },
    ]);
    // Without --timeout-ms the call has infer's default limit of 300 000 ms.
    expectDeadlineWithin(registryOf('infer')[0], 300_000);

    session.kill('SIGKILL');
    await once(session, 'exit');
    expect(registryOf('infer')).toMatchObject([{ state: 'orphan' }]);

    rmSync(hold, { force: true });
    await call;
    expect(registryOf('infer')).toEqual([]);
    expect(envelope().ok).toBe(true);
  });

  it('records nothing when no Claude session is above the call', async () => {
    writeFileSync(hold, '');
    vi.mocked(hostProcess).mockReturnValue(null);

    const call = runInfer();
    await waitFor(() => existsSync(started));
    expect(registryOf('infer')).toEqual([]);

    rmSync(hold, { force: true });
    await call;
    expect(envelope().ok).toBe(true);
  });

  it('records nothing and still answers when the session lookup fails', async () => {
    writeFileSync(hold, '');
    vi.mocked(hostProcess).mockImplementation(() => {
      throw new Error('process table unreadable');
    });

    const call = runInfer();
    await waitFor(() => existsSync(started));
    expect(registryOf('infer')).toEqual([]);

    rmSync(hold, { force: true });
    await call;
    expect(envelope().ok).toBe(true);
  });

  it.each<[string, string | undefined]>([
    ['unset', undefined],
    ['0', '0'],
  ])('does not search the session when OMC_PROCESS_REGISTRY is %s', async (_label, switchValue) => {
    if (switchValue === undefined) delete process.env.OMC_PROCESS_REGISTRY;
    else process.env.OMC_PROCESS_REGISTRY = switchValue;
    vi.mocked(hostProcess).mockReturnValue({ pid: process.ppid, start: '' });

    await runInfer();
    expect(hostProcess).not.toHaveBeenCalled();
    expect(envelope().ok).toBe(true);
  });

  it('does not search the session on Windows, even with the switch on', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      await runInfer();
    } finally {
      if (descriptor) Object.defineProperty(process, 'platform', descriptor);
    }
    expect(hostProcess).not.toHaveBeenCalled();
    expect(envelope().ok).toBe(true);
  });
});
