import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { researchRunDir } from '../../../lib/research-notebook.js';
import { researchCompleteTool, researchStartTool } from '../../research-notebook-tools.js';
import { pythonReplHandler } from '../index.js';
import { resetExecutionCounter } from '../tool.js';
import { SocketTimeoutError } from '../socket-client.js';

const state = vi.hoisted(() => ({ socketRequest: vi.fn() }));
vi.mock('../socket-client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../socket-client.js')>()),
  sendSocketRequest: state.socketRequest,
}));
vi.mock('../bridge-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../bridge-manager.js')>()),
  ensureBridge: vi.fn(async () => ({ socketPath: '/unused.sock' })),
  spawnBridgeServer: vi.fn(async () => ({ socketPath: '/unused.sock' })),
  killBridgeWithEscalation: vi.fn(async () => ({ terminated: true, terminatedBy: 'SIGKILL', terminationTimeMs: 1 })),
}));

type Cell = { source: string; outputs: Array<Record<string, unknown>>; metadata: Record<string, unknown> };

let stateDir: string;
const savedEnv = { OMC_STATE_DIR: process.env.OMC_STATE_DIR, OMC_ENABLE_TOOLS: process.env.OMC_ENABLE_TOOLS };

const executeResult = (overrides: Record<string, unknown>) => ({
  success: true,
  stdout: '',
  stderr: '',
  markers: [],
  artifacts: [],
  timing: { started_at: '2026-12-18T00:00:00Z', duration_ms: 5 },
  memory: { rss_mb: 1, vms_mb: 2 },
  ...overrides,
});

const execute = (run: string, code: string) =>
  pythonReplHandler({ action: 'execute', researchSessionID: run, code, queueTimeout: 5_000 });

const readCells = (run: string): Cell[] =>
  (JSON.parse(readFileSync(join(researchRunDir(run), 'notebook.ipynb'), 'utf-8')) as { cells: Cell[] }).cells;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'omc-research-cells-state-'));
  process.env.OMC_STATE_DIR = stateDir;
  delete process.env.OMC_ENABLE_TOOLS;
  state.socketRequest.mockReset();
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.restoreAllMocks();
  rmSync(stateDir, { recursive: true, force: true });
});

async function startRun(run: string): Promise<void> {
  const result = await researchStartTool.handler({ researchSessionID: run, title: 'T', goal: 'G' });
  expect(result.isError).toBeUndefined();
}

describe('python_repl executions in an active research run', () => {
  it('adds one stdout cell per execute while the research group is on and the run is active', async () => {
    process.env.OMC_ENABLE_TOOLS = 'research';
    await startRun('run-1');
    state.socketRequest.mockResolvedValueOnce(executeResult({ stdout: 'hi\n' }));
    await execute('run-1', 'print("hi")');
    const cells = readCells('run-1');
    expect(cells).toHaveLength(1);
    expect(cells[0].source).toBe('print("hi")');
    expect(cells[0].outputs).toEqual([expect.objectContaining({ output_type: 'stream', name: 'stdout', text: 'hi\n' })]);
    expect(cells[0].metadata).toEqual({ omc: { source: 'python_repl' } });
  });

  it('records the cells after a drafted run, and makes the run active again', async () => {
    process.env.OMC_ENABLE_TOOLS = 'research';
    await startRun('run-1');
    const drafted = await researchCompleteTool.handler({ researchSessionID: 'run-1', summary: 'Draft', final: false });
    expect(drafted.isError).toBeUndefined();
    state.socketRequest.mockResolvedValueOnce(executeResult({ stdout: 'after draft\n' }));
    await execute('run-1', 'print("after draft")');
    expect(readCells('run-1')).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(researchRunDir('run-1'), 'run.json'), 'utf-8')).status).toBe('active');
  });

  it('adds an error cell when the code raised', async () => {
    process.env.OMC_ENABLE_TOOLS = 'research';
    await startRun('run-1');
    state.socketRequest.mockResolvedValueOnce(
      executeResult({
        success: false,
        error: { type: 'ZeroDivisionError', message: 'division by zero', traceback: 'Traceback\nZeroDivisionError' },
      }),
    );
    await execute('run-1', '1 / 0');
    expect(readCells('run-1')[0].outputs).toEqual([
      expect.objectContaining({ output_type: 'error', ename: 'ZeroDivisionError', evalue: 'division by zero' }),
    ]);
  });

  it('adds an error cell when the execution passed its time limit', async () => {
    process.env.OMC_ENABLE_TOOLS = 'research';
    await startRun('run-1');
    state.socketRequest.mockRejectedValueOnce(new SocketTimeoutError('Request timeout after 1000ms', 1000));
    const output = await pythonReplHandler({
      action: 'execute',
      researchSessionID: 'run-1',
      code: 'import time; time.sleep(9)',
      executionTimeout: 1000,
      queueTimeout: 5_000,
    });
    expect(output).toContain('Execution Timeout');
    expect(readCells('run-1')[0].outputs).toEqual([
      expect.objectContaining({ output_type: 'error', ename: 'ExecutionTimeout' }),
    ]);
  });

  it('gives the same result, and writes no notebook, when no run is active', async () => {
    state.socketRequest.mockResolvedValue(executeResult({ stdout: '3\n' }));
    process.env.OMC_ENABLE_TOOLS = 'research';
    const withGroup = await execute('no-run', 'print(3)');
    delete process.env.OMC_ENABLE_TOOLS;
    resetExecutionCounter('no-run');
    const withoutGroup = await execute('no-run', 'print(3)');
    expect(withGroup).toBe(withoutGroup);
    expect(() => readCells('no-run')).toThrow();
  });

  it('writes no cell when the research group is off, even with an active run', async () => {
    await startRun('run-1');
    state.socketRequest.mockResolvedValueOnce(executeResult({ stdout: 'x\n' }));
    await execute('run-1', 'print("x")');
    expect(readCells('run-1')).toEqual([]);
  });

  it('keeps the result and reports to stderr when the cell cannot be written', async () => {
    process.env.OMC_ENABLE_TOOLS = 'research';
    await startRun('run-1');
    writeFileSync(join(researchRunDir('run-1'), 'notebook.ipynb'), '{ not json');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    state.socketRequest.mockResolvedValueOnce(executeResult({ stdout: 'kept\n' }));
    const output = await execute('run-1', 'print("kept")');
    expect(output).toContain('kept');
    expect(errors).toHaveBeenCalled();
  });
});
