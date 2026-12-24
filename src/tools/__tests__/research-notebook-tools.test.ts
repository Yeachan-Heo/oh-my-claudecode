import { execFile, execFileSync } from 'child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { promisify } from 'util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executionCell, researchRunDir, type ExecutionRecord } from '../../lib/research-notebook.js';
import {
  ResearchRunnerTimeoutError,
  executeInResearchRunner,
  stopAllResearchRunners,
  stopResearchRunner,
} from '../../lib/research-runner.js';
import { clearSecurityConfigCache } from '../../lib/security-config.js';
import { withLock } from '../python-repl/session-lock.js';
import { researchLedgerPath, researchLedgerTool } from '../research-ledger-tools.js';
import { researchCompleteTool, researchExecTool, researchStartTool } from '../research-notebook-tools.js';

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = join(import.meta.dirname, '../../..');

const state = vi.hoisted(() => ({ projectRoot: '' }));
vi.mock('../../lib/worktree-paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/worktree-paths.js')>()),
  validateWorkingDirectory: () => state.projectRoot,
}));
// The real lock, observed: the test checks that research_exec takes the session lock of its run.
vi.mock('../python-repl/session-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../python-repl/session-lock.js')>();
  return { ...actual, withLock: vi.fn(actual.withLock) };
});

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
type Cell = { cell_type: string; source: string; outputs: Array<Record<string, unknown>>; metadata: Record<string, unknown> };

let stateDir: string;
const savedEnv = {
  OMC_STATE_DIR: process.env.OMC_STATE_DIR,
  OMC_SECURITY: process.env.OMC_SECURITY,
  OMC_RESEARCH_MIN_RUNS: process.env.OMC_RESEARCH_MIN_RUNS,
};

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'omc-research-notebook-state-'));
  state.projectRoot = mkdtempSync(join(tmpdir(), 'omc-research-notebook-project-'));
  process.env.OMC_STATE_DIR = stateDir;
  delete process.env.OMC_SECURITY;
  delete process.env.OMC_RESEARCH_MIN_RUNS;
  clearSecurityConfigCache();
});

afterEach(async () => {
  await stopAllResearchRunners();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  clearSecurityConfigCache();
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(state.projectRoot, { recursive: true, force: true });
});

const textOf = (result: ToolResult): string => result.content[0].text;
const start = async (run: string, extra: Record<string, unknown> = {}): Promise<ToolResult> =>
  (await researchStartTool.handler({ researchSessionID: run, title: 'Title', goal: 'Goal', ...extra })) as ToolResult;
const exec = async (code: string, run = 'run-1', extra: Record<string, unknown> = {}): Promise<ToolResult> =>
  (await researchExecTool.handler({ researchSessionID: run, code, ...extra })) as ToolResult;
const readNotebook = (run = 'run-1') =>
  JSON.parse(readFileSync(join(researchRunDir(run), 'notebook.ipynb'), 'utf-8')) as {
    nbformat: number;
    cells: Cell[];
  };
const readRun = (run = 'run-1') => JSON.parse(readFileSync(join(researchRunDir(run), 'run.json'), 'utf-8'));
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const pidOf = (result: ToolResult): number => {
  const match = /^(\d+)$/m.exec(textOf(result));
  if (match === null) throw new Error(`no pid in result: ${textOf(result)}`);
  return Number(match[1]);
};
/** Resolves true when `promise` settles within `ms`, false when the deadline passes first. */
const settlesWithin = (promise: Promise<unknown>, ms: number): Promise<boolean> =>
  Promise.race([promise.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);
/** A directory holding git but no python3, for a PATH in which no interpreter starts. */
const pathWithGitOnly = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'omc-research-git-only-'));
  symlinkSync(execFileSync('which', ['git'], { encoding: 'utf-8' }).trim(), join(dir, 'git'));
  return dir;
};
/** A .venv interpreter of the project: a shell script that runs `setup` and then the python3 of PATH. */
const writeVenvPython = (setup: string): void => {
  const bin = join(state.projectRoot, '.venv', 'bin');
  mkdirSync(bin, { recursive: true });
  const python = join(bin, 'python');
  writeFileSync(python, `#!/bin/sh\n${setup}exec python3 "$@"\n`);
  chmodSync(python, 0o755);
};

describe('research_start', () => {
  it('creates the run folder with an empty notebook and run.json in status active', async () => {
    const result = await start('run-1');
    expect(result.isError).toBeUndefined();
    expect(readdirSync(researchRunDir('run-1')).sort()).toEqual(['notebook.ipynb', 'run.json']);
    expect(readNotebook().nbformat).toBe(4);
    expect(readNotebook().cells).toEqual([]);
    expect(readRun()).toMatchObject({ researchSessionID: 'run-1', title: 'Title', goal: 'Goal', dataPath: null, status: 'active' });
  });

  it('refuses a second start with the same researchSessionID', async () => {
    await start('run-1');
    const again = await start('run-1');
    expect(again.isError).toBe(true);
  });

  it('refuses a researchSessionID that is not a safe path segment', async () => {
    const result = await start('../escape');
    expect(result.isError).toBe(true);
  });

  it('keeps a dataPath inside the project and refuses one outside it', async () => {
    writeFileSync(join(state.projectRoot, 'data.csv'), 'a,b\n1,2\n');
    expect((await start('run-1', { dataPath: 'data.csv' })).isError).toBeUndefined();
    expect(readRun().dataPath).toBe(realpathSync(join(state.projectRoot, 'data.csv')));

    const outside = mkdtempSync(join(tmpdir(), 'omc-research-outside-'));
    writeFileSync(join(outside, 'x.csv'), 'x');
    try {
      expect((await start('run-2', { dataPath: join(outside, 'x.csv') })).isError).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('research_exec', () => {
  it('writes one stdout cell and an nbformat 4 notebook', async () => {
    await start('run-1');
    const result = await exec('import json; print(json.dumps({"a": 1}))');
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('{"a": 1}');
    const cells = readNotebook().cells;
    expect(cells).toHaveLength(1);
    expect(cells[0].cell_type).toBe('code');
    expect(cells[0].outputs).toEqual([
      expect.objectContaining({ output_type: 'stream', name: 'stdout', text: '{"a": 1}\n' }),
    ]);
  });

  it('reads a file from dataPath with open()', async () => {
    const file = join(state.projectRoot, 'data.txt');
    writeFileSync(file, 'hello from the project');
    await start('run-1', { dataPath: 'data.txt' });
    const result = await exec(`print(open(${JSON.stringify(file)}).read())`);
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('hello from the project');
  });

  it('imports a module that lies in the project folder', async () => {
    writeFileSync(join(state.projectRoot, 'analysis.py'), 'VALUE = 42\n');
    await start('run-1');
    const result = await exec('import analysis\nprint(analysis.VALUE)');
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('42');
  });

  it('returns the output of a subprocess that writes to the file descriptors', async () => {
    await start('run-1');
    const result = await exec("import os\nprint('before')\nos.system('echo from-shell')\nprint('after')");
    expect(result.isError).toBeUndefined();
    const text = textOf(result);
    expect(text).toContain('from-shell');
    expect(text.indexOf('before')).toBeLessThan(text.indexOf('from-shell'));
    expect(text.indexOf('from-shell')).toBeLessThan(text.indexOf('after'));
  });

  it('keeps the error of a run with long stdout, and shows stderr in its own section', async () => {
    await start('run-1');
    const result = await exec(
      "import sys\nfor i in range(5000):\n    print(i)\nprint('warn', file=sys.stderr)\nraise ValueError('bad-boom')",
    );
    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text).toContain('ValueError: bad-boom');
    expect(text).toContain('--- stderr ---\nwarn');
  });

  it('makes a drafted run active again when its next research_exec times out', async () => {
    await start('run-1');
    await researchCompleteTool.handler({ researchSessionID: 'run-1', summary: 'Draft', final: false });
    expect(readRun().status).toBe('incomplete');
    expect((await exec('while True:\n    pass', 'run-1', { timeout: 1 })).isError).toBe(true);
    expect(readRun().status).toBe('active');
    expect(readNotebook().cells).toHaveLength(1);
  });

  it('keeps the namespace and the protocol when the code calls exit() or quit()', async () => {
    await start('run-1');
    await exec('value = 7');
    expect((await exec('exit()')).isError).toBe(true);
    expect(textOf(await exec('print(value)'))).toContain('7');
    await exec('value = 8');
    expect((await exec('quit()')).isError).toBe(true);
    expect(textOf(await exec('print(value)'))).toContain('8');
  });

  it('gives input() and a subprocess that reads stdin end of file, and keeps the runner', async () => {
    await start('run-1');
    const asked = await exec('input()');
    expect(asked.isError).toBe(true);
    expect(textOf(asked)).toContain('EOFError');
    const piped = await exec("import subprocess\nprint(subprocess.run(['cat'], capture_output=True).stdout == b'')");
    expect(piped.isError).toBeUndefined();
    expect(textOf(piped)).toContain('True');
    expect(textOf(await exec('print(1 + 1)'))).toContain('2');
  });

  it('keeps the interpreter when a cell wraps sys.stdout.buffer and the wrapper is dropped', async () => {
    await start('run-1');
    await exec('kept = 41');
    // The wrapper is the only reference to the buffer of the cell's stream. Dropping it at the end of the cell closes that
    // buffer, so the flush of the cell fails. The runner must answer and keep its namespace.
    const wrapped = await exec("import io, sys\nsys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')\nprint('x')");
    expect(wrapped.isError).toBeUndefined();
    expect(textOf(await exec('print(kept + 1)'))).toContain('42');
  });

  it('keeps the interpreter when one print is over the reply limit', async () => {
    await start('run-1');
    await exec('value = 5');
    // Non-ASCII text takes up to 12 bytes of JSON per character: 3 MiB of it is over the 16 MiB reply limit unclipped.
    expect((await exec("print('\u0105' * (3 * 1024 * 1024))")).isError).toBeUndefined();
    expect(textOf(await exec('print(value)'))).toContain('5');
  });

  it('pickles a function that the code defined', async () => {
    await start('run-1');
    const result = await exec(
      'import pickle\ndef double(x):\n    return x * 2\nprint(pickle.loads(pickle.dumps(double))(21))',
    );
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('42');
  });

  it('keeps a variable between two calls', async () => {
    await start('run-1');
    await exec('value = 41');
    const result = await exec('print(value + 1)');
    expect(textOf(result)).toContain('42');
  });

  it('records an exception as an error output and returns isError', async () => {
    await start('run-1');
    const result = await exec('raise ValueError("boom")');
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('ValueError');
    expect(readNotebook().cells[0].outputs).toEqual([
      expect.objectContaining({ output_type: 'error', ename: 'ValueError', evalue: 'boom' }),
    ]);
  });

  it('keeps stderr of a successful run out of the stream outputs', async () => {
    await start('run-1');
    const result = await exec('import sys\nprint("warn", file=sys.stderr)\nprint("ok")');
    expect(result.isError).toBeUndefined();
    const cell = readNotebook().cells[0];
    expect(cell.outputs.some((o) => o.output_type === 'stream' && o.name === 'stderr')).toBe(false);
    expect(cell.metadata).toEqual({ omc: expect.objectContaining({ stderr: 'warn\n' }) });
  });

  it('refuses while the Python sandbox setting is on, and names the setting', async () => {
    await start('run-1');
    process.env.OMC_SECURITY = 'strict';
    clearSecurityConfigCache();
    const result = await exec('print(1)');
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('pythonSandbox');
    expect(readNotebook().cells).toEqual([]);
  });

  it('refuses a run that was never started', async () => {
    const result = await exec('print(1)', 'never-started');
    expect(result.isError).toBe(true);
  });

  it('refuses with advice when no Python interpreter can be started', async () => {
    await start('run-1');
    // A PATH with git but without python3: the state folder still resolves, and no interpreter starts.
    const onlyGit = mkdtempSync(join(tmpdir(), 'omc-research-git-only-'));
    symlinkSync(execFileSync('which', ['git'], { encoding: 'utf-8' }).trim(), join(onlyGit, 'git'));
    const savedPath = process.env.PATH;
    process.env.PATH = onlyGit;
    try {
      const result = await exec('print(1)');
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('Python interpreter');
    } finally {
      process.env.PATH = savedPath;
      rmSync(onlyGit, { recursive: true, force: true });
    }
  });

  it('kills the interpreter at the time limit, records an error cell and says its state is lost', async () => {
    await start('run-1');
    const pid = pidOf(await exec('import os\nprint(os.getpid())'));
    expect(alive(pid)).toBe(true);
    const result = await exec('import time\ntime.sleep(30)', 'run-1', { timeout: 1 });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('interpreter state');
    expect(alive(pid)).toBe(false);
    expect(readNotebook().cells.at(-1)?.outputs).toEqual([
      expect.objectContaining({ output_type: 'error', ename: 'ExecutionTimeout' }),
    ]);
  });

  it('caps the stdout kept in a cell at 262144 characters and counts the characters cut', async () => {
    await start('run-1');
    // 2 MiB of 'x' and the newline of print: 2097153 characters, of which 262144 are kept.
    await exec("print('x' * (2 * 1024 * 1024))");
    const text = String(readNotebook().cells[0].outputs[0].text);
    const marker = '\n[truncated 1835009 characters]\n';
    expect(text.length).toBe(256 * 1024 + marker.length);
    expect(text).toContain(marker);
  });

  it('stops the interpreter when one reply passes 16 MiB, records an error cell and starts a new interpreter next', async () => {
    await start('run-1');
    const pid = pidOf(await exec('import os\nprint(os.getpid())'));
    // The runner clips stdout, stderr, the message and the traceback of a reply, so a long print never gets past the limit.
    // The exception name is the one text of a reply that is not clipped, so it carries the 17 MiB here.
    const result = await exec("raise type('n' * (17 * 1024 * 1024), (Exception,), {})()");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('the interpreter was stopped');
    expect(readNotebook().cells.at(-1)?.outputs).toEqual([
      expect.objectContaining({ output_type: 'error', ename: 'ResearchRunnerOutputError' }),
    ]);
    const next = await exec('import os\nprint(os.getpid())');
    expect(next.isError).toBeUndefined();
    expect(pidOf(next)).not.toBe(pid);
  });

  it('caps the error message of a failed cell at 262144 characters and counts the characters cut', async () => {
    await start('run-1');
    // 2 MiB of 'm' in the message: 2097152 characters, of which 262144 are kept.
    await exec("raise ValueError('m' * (2 * 1024 * 1024))");
    const output = readNotebook().cells[0].outputs.at(-1) as { evalue: string };
    const marker = '\n[truncated 1835008 characters]\n';
    expect(output.evalue.length).toBe(256 * 1024 + marker.length);
    expect(output.evalue).toContain(marker);
  });

  it('records an interpreter that exits as an error cell, and starts a new one on the next call', async () => {
    await start('run-1');
    const result = await exec('import os\nos._exit(3)');
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('research runner exited');
    expect(readNotebook().cells.at(-1)?.outputs).toEqual([expect.objectContaining({ output_type: 'error' })]);
    const next = await exec('print(2)');
    expect(next.isError).toBeUndefined();
    expect(textOf(next)).toContain('2');
  });

  it('keeps the namespace when the code raises SystemExit', async () => {
    await start('run-1');
    await exec('value = 7');
    expect((await exec('raise SystemExit(2)')).isError).toBe(true);
    expect(textOf(await exec('print(value)'))).toContain('7');
  });

  it('runs the code with the .venv interpreter of the project when there is one', async () => {
    await start('run-1');
    writeVenvPython('touch venv-used\n');
    expect((await exec('print(1)')).isError).toBeUndefined();
    expect(existsSync(join(state.projectRoot, 'venv-used'))).toBe(true);
  });

  it('refuses a reply line from the interpreter that is not JSON', async () => {
    await start('run-1');
    writeVenvPython('echo "not a reply"\n');
    const result = await exec('print(1)');
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('not JSON');
  });

  it('takes the session lock of the run for each execution', async () => {
    await start('run-1');
    vi.mocked(withLock).mockClear();
    await exec('print(1)');
    expect(vi.mocked(withLock)).toHaveBeenCalledWith('run-1', expect.any(Function), expect.any(Number));
  });

  it('keeps ten cells when two processes append five cells each to one run', async () => {
    await start('run-1');
    const runDir = researchRunDir('run-1');
    const appendScript = (tag: string) => `
      (async () => {
        const { withLock } = await import(${JSON.stringify(pathToFileURL(join(PROJECT_ROOT, 'src/tools/python-repl/session-lock.ts')).href)});
        const { appendCell } = await import(${JSON.stringify(pathToFileURL(join(PROJECT_ROOT, 'src/lib/research-notebook.ts')).href)});
        for (let i = 0; i < 5; i++) {
          await withLock('run-1', () => appendCell(${JSON.stringify(runDir)}, {
            cell_type: 'code', id: '${tag}-' + i, execution_count: null, metadata: {}, source: '${tag}', outputs: [],
          }));
        }
      })().catch((error) => { console.error(error); process.exit(1); });
    `;
    const children = ['a', 'b'].map((tag) =>
      execFileAsync(process.execPath, ['--import', 'tsx', '-e', appendScript(tag)], {
        cwd: PROJECT_ROOT,
        env: { ...process.env },
      }),
    );
    await Promise.all(children);
    expect(readNotebook().cells).toHaveLength(10);
  }, 60_000);
});

describe('research runner shutdown', () => {
  it('leaves no interpreter process after stopAllResearchRunners', async () => {
    await start('run-1');
    const pid = pidOf(await exec('import os\nprint(os.getpid())'));
    expect(alive(pid)).toBe(true);
    await stopAllResearchRunners();
    expect(alive(pid)).toBe(false);
  });

  it('stops a runner whose interpreter never started, without waiting for an exit that does not come', async () => {
    const onlyGit = pathWithGitOnly();
    const savedPath = process.env.PATH;
    process.env.PATH = onlyGit;
    try {
      const failed = executeInResearchRunner('run-enoent', state.projectRoot, 'print(1)', 10_000).catch(
        (error: unknown) => error,
      );
      expect(await settlesWithin(stopResearchRunner('run-enoent'), 3000)).toBe(true);
      expect(await failed).toBeInstanceOf(Error);
    } finally {
      process.env.PATH = savedPath;
      rmSync(onlyGit, { recursive: true, force: true });
    }
  });

  it('rejects a timed-out call only once the interpreter has exited', async () => {
    const started = await executeInResearchRunner('run-timeout', state.projectRoot, 'import os\nprint(os.getpid())', 10_000);
    const pid = Number(started.stdout.trim());
    expect(alive(pid)).toBe(true);
    await expect(
      executeInResearchRunner('run-timeout', state.projectRoot, 'import time\ntime.sleep(30)', 100),
    ).rejects.toBeInstanceOf(ResearchRunnerTimeoutError);
    expect(alive(pid)).toBe(false);
  });
});


describe('research_complete draft report', () => {
  const complete = async (args: Record<string, unknown>, run = 'run-1'): Promise<ToolResult> =>
    (await researchCompleteTool.handler({ researchSessionID: run, summary: 'Doubling holds.', ...args })) as ToolResult;

  it('writes report.md from the cells, sets status incomplete and stops the interpreter', async () => {
    await start('run-1', { title: 'Latency study' });
    await exec('value = 3');
    await exec('print(value * 2)');
    const pid = pidOf(await exec('import os\nprint(os.getpid())'));
    const result = await complete({ final: false });
    expect(result.isError).toBeUndefined();
    const report = readFileSync(join(researchRunDir('run-1'), 'report.md'), 'utf-8');
    expect(report).toContain('# Latency study');
    expect(report).toContain('Doubling holds.');
    expect(report.match(/^### Cell \d+$/gm)).toHaveLength(3);
    expect(report).toContain('value * 2');
    expect(readRun().status).toBe('incomplete');
    expect(alive(pid)).toBe(false);
  });

  it('sets status back to active on the next research_exec', async () => {
    await start('run-1');
    await complete({ final: false });
    expect(readRun().status).toBe('incomplete');
    await exec('print(1)');
    expect(readRun().status).toBe('active');
  });
});

describe('research_complete final report gates', () => {
  const complete = async (args: Record<string, unknown>, run = 'run-1'): Promise<ToolResult> =>
    (await researchCompleteTool.handler({ researchSessionID: run, summary: 'Done.', ...args })) as ToolResult;
  const claim = async (run = 'run-1'): Promise<string> => {
    const result = (await researchLedgerTool.handler({
      op: 'claim',
      researchSessionID: run,
      claim: 'The doubling holds',
      confidence: 'medium',
      unknowns: [],
      evidenceNeeded: ['a source'],
      counterexampleQueries: ['a counterexample'],
      sourceConflictPolicy: 'accept majority',
      dropCondition: 'x',
      verifierChecks: ['check the source'],
    })) as ToolResult;
    return result.content[0].text.replace('claimId: ', '');
  };
  const evidence = async (claimId: string, source: string, verdict: string, run = 'run-1') =>
    researchLedgerTool.handler({
      op: 'evidence',
      researchSessionID: run,
      claimId,
      source,
      confidence: 'high',
      verdict,
    });

  it('refuses final=true with no successful run and names the one required run', async () => {
    await start('run-1');
    const result = await complete({ final: true });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('1 successful run');
    expect(readRun().status).toBe('active');
    expect(() => readFileSync(join(researchRunDir('run-1'), 'report.md'))).toThrow();
  });

  it('counts a failed cell as no successful run', async () => {
    await start('run-1');
    await exec('raise RuntimeError("no")');
    expect((await complete({ final: true })).isError).toBe(true);
  });

  it('reads OMC_RESEARCH_MIN_RUNS: a larger number needs more cells, 0 needs none', async () => {
    await start('run-1');
    await exec('print(1)');
    process.env.OMC_RESEARCH_MIN_RUNS = '2';
    expect((await complete({ final: true })).isError).toBe(true);
    await exec('print(2)');
    expect((await complete({ final: true })).isError).toBeUndefined();
    expect(readRun().status).toBe('closed');
  });

  it('accepts final=true with OMC_RESEARCH_MIN_RUNS=0 and no cells', async () => {
    await start('run-1');
    process.env.OMC_RESEARCH_MIN_RUNS = '0';
    expect((await complete({ final: true })).isError).toBeUndefined();
    expect(readRun().status).toBe('closed');
  });

  it('refuses a value of OMC_RESEARCH_MIN_RUNS that is not a whole number', async () => {
    await start('run-1');
    await exec('print(1)');
    process.env.OMC_RESEARCH_MIN_RUNS = 'many';
    const result = await complete({ final: true });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('OMC_RESEARCH_MIN_RUNS');
  });

  it('refuses final=true while a claim is uncertain, and names its claimId', async () => {
    await start('run-1');
    await exec('print(1)');
    const claimId = await claim();
    const result = await complete({ final: true });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(claimId);
    expect(readRun().status).toBe('active');
  });

  it('closes the run when every claim is accepted or rejected', async () => {
    await start('run-1');
    await exec('print(1)');
    const accepted = await claim();
    await evidence(accepted, 'source a', 'support');
    await evidence(accepted, 'source b', 'support');
    const rejected = await claim();
    await evidence(rejected, 'source c', 'contradict');
    const result = await complete({ final: true });
    expect(result.isError).toBeUndefined();
    expect(readRun().status).toBe('closed');
    expect(readFileSync(join(researchRunDir('run-1'), 'report.md'), 'utf-8')).toContain('Done.');
  });

  it('refuses any change to a closed run', async () => {
    await start('run-1');
    process.env.OMC_RESEARCH_MIN_RUNS = '0';
    await complete({ final: true });
    expect((await complete({ final: false })).isError).toBe(true);
    expect((await exec('print(1)')).isError).toBe(true);
    expect(readRun().status).toBe('closed');
  });

  it('keeps the ledger file where research_ledger writes it', () => {
    expect(researchLedgerPath('run-1').endsWith(join('research', 'runs', 'run-1', 'ledger.json'))).toBe(true);
  });
});

describe('executionCell caps', () => {
  const MIB = 1024 * 1024;
  const cell = (fields: Partial<ExecutionRecord>) =>
    executionCell({ source: 'research_exec', code: '', success: true, stdout: '', stderr: '', error: null, ...fields });

  it('caps the stderr kept in the cell metadata at 1 MiB', () => {
    const omc = cell({ stderr: 'e'.repeat(2 * MIB) }).metadata.omc as { stderr: string };
    expect(omc.stderr.length).toBeLessThan(MIB + 200);
    expect(omc.stderr).toContain('[truncated');
  });

  it('caps the error message and the traceback of a failed cell at 1 MiB', () => {
    const output = cell({
      success: false,
      error: { name: 'ValueError', message: 'm'.repeat(2 * MIB), traceback: 't'.repeat(2 * MIB) },
    }).outputs.at(-1) as { evalue: string; traceback: string[] };
    expect(output.evalue.length).toBeLessThan(MIB + 200);
    expect(output.traceback.join('\n').length).toBeLessThan(MIB + 200);
  });
});
