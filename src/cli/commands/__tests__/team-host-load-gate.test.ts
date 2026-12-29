import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { admitHostLoadForStart } from '../../../lib/host-load-gate.js';

const runtimeV2Mocks = vi.hoisted(() => ({
  isRuntimeV2Enabled: vi.fn(() => true),
  startTeamV2: vi.fn(),
  monitorTeamV2: vi.fn(),
  findActiveTeamsV2: vi.fn(async () => []),
}));

vi.mock('../../../team/runtime-v2.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/runtime-v2.js')>();
  // By default the real startTeamV2 runs: its host gate refuses before any side effect.
  runtimeV2Mocks.startTeamV2.mockImplementation(actual.startTeamV2);
  return {
    ...actual,
    isRuntimeV2Enabled: runtimeV2Mocks.isRuntimeV2Enabled,
    startTeamV2: runtimeV2Mocks.startTeamV2,
    monitorTeamV2: runtimeV2Mocks.monitorTeamV2,
    findActiveTeamsV2: runtimeV2Mocks.findActiveTeamsV2,
  };
});

/** A free-memory floor no host reaches (1e9 MB), so any measurement is saturated. */
const SATURATED_FREE_MEMORY_MB = '1000000000';
const GATE_ENV = [
  'OMC_HOST_LOAD_GATE',
  'OMC_HOST_LOAD_GATE_DISABLED',
  'OMC_HOST_LOAD_THRESHOLD',
  'OMC_FREE_MEMORY_THRESHOLD',
  'OMC_MAX_SIBLING_SESSIONS',
  'OMC_SPEND_CEILING_TOKENS',
  'OMC_SPEND_LAUNCH_BOUND_TOKENS',
  'OMC_SPEND_MODE',
  'OMC_JEV_POOL',
] as const;

const FAKE_RUNTIME = {
  teamName: 'gate-team',
  sessionName: 'team-session',
  instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  config: { worker_count: 2 },
  startupFailures: [],
};

/** A git repo with no usage, so the spend ledger holds nothing. */
function workspace(): string {
  const dir = mkdtempSync(join(homedir(), 'omc-team-host-gate-'));
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

describe('omc team start against the host load gate', () => {
  const originalCwd = process.cwd();
  const dirs: string[] = [];
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    runtimeV2Mocks.isRuntimeV2Enabled.mockReturnValue(true);
    runtimeV2Mocks.findActiveTeamsV2.mockResolvedValue([]);
    runtimeV2Mocks.monitorTeamV2.mockResolvedValue(null);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const key of GATE_ENV) delete process.env[key];
  });

  afterEach(() => {
    process.chdir(originalCwd);
    for (const key of GATE_ENV) delete process.env[key];
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    logSpy.mockRestore();
    errorSpy.mockRestore();
    vi.clearAllMocks();
    process.exitCode = 0;
  });

  function enter(env: Record<string, string>): string {
    const dir = workspace();
    dirs.push(dir);
    process.chdir(dir);
    Object.assign(process.env, env);
    return dir;
  }

  it('enforce refuses a start before it writes team state or keeps a spend reservation', async () => {
    const dir = enter({
      OMC_HOST_LOAD_GATE: 'enforce',
      OMC_FREE_MEMORY_THRESHOLD: SATURATED_FREE_MEMORY_MB,
      OMC_SPEND_CEILING_TOKENS: '1000000',
      OMC_SPEND_LAUNCH_BOUND_TOKENS: '10000',
    });
    const folder = join(dir, '.omc', 'state', 'jev', 'pool-agents');
    const { teamCommand } = await import('../team.js');

    await teamCommand(['2:claude', 'fix the login bug']);

    expect(runtimeV2Mocks.startTeamV2).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('host_load_gate_refused'));
    expect(process.exitCode).toBe(1);
    expect(existsSync(join(dir, '.omc', 'state', 'team'))).toBe(false);
    // The spend reservation was taken for the start and released by its failure; nothing is left in the pool.
    expect(existsSync(folder) ? readdirSync(folder) : []).toEqual([]);
  });

  it('enforce keeps stdout empty under --json: the refusal goes to stderr only', async () => {
    enter({
      OMC_HOST_LOAD_GATE: 'enforce',
      OMC_FREE_MEMORY_THRESHOLD: SATURATED_FREE_MEMORY_MB,
    });
    const { teamCommand } = await import('../team.js');

    await teamCommand(['2:claude', 'fix the login bug', '--json']);

    expect(logSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('host_load_gate_refused'));
    expect(process.exitCode).toBe(1);
  });

  it('starts when no gate switch is set, so a loaded host is not measured at all', async () => {
    enter({});
    runtimeV2Mocks.startTeamV2.mockImplementationOnce(async () => {
      // The start path's admission, as startTeamV2 runs it first; with no switch it returns without measuring.
      admitHostLoadForStart();
      return FAKE_RUNTIME;
    });
    const { teamCommand } = await import('../team.js');

    await teamCommand(['2:claude', 'fix the login bug']);

    expect(runtimeV2Mocks.startTeamV2).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });
});

describe('admitHostLoadForStart', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const key of GATE_ENV) delete process.env[key];
  });

  afterEach(() => {
    for (const key of GATE_ENV) delete process.env[key];
    errorSpy.mockRestore();
  });

  it('warn writes one stderr line for a saturated host and lets the start through', () => {
    process.env.OMC_HOST_LOAD_GATE = 'warn';
    process.env.OMC_FREE_MEMORY_THRESHOLD = SATURATED_FREE_MEMORY_MB;

    expect(() => admitHostLoadForStart()).not.toThrow();

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const line = String(errorSpy.mock.calls[0][0]);
    expect(line).toMatch(/^warning: host load gate: /);
    expect(line).not.toContain('\n');
  });

  it('an explicit threshold alone warns', () => {
    process.env.OMC_FREE_MEMORY_THRESHOLD = SATURATED_FREE_MEMORY_MB;

    expect(() => admitHostLoadForStart()).not.toThrow();

    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/^warning: host load gate: /));
  });

  it('enforce throws host_load_gate_refused with the reason', () => {
    process.env.OMC_HOST_LOAD_GATE = 'enforce';
    process.env.OMC_FREE_MEMORY_THRESHOLD = SATURATED_FREE_MEMORY_MB;

    expect(() => admitHostLoadForStart()).toThrow(/^host_load_gate_refused:/);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('is silent with no switch set', () => {
    expect(() => admitHostLoadForStart()).not.toThrow();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('OMC_HOST_LOAD_GATE_DISABLED turns off enforce and the thresholds', () => {
    process.env.OMC_HOST_LOAD_GATE = 'enforce';
    process.env.OMC_FREE_MEMORY_THRESHOLD = SATURATED_FREE_MEMORY_MB;
    process.env.OMC_HOST_LOAD_GATE_DISABLED = '1';

    expect(() => admitHostLoadForStart()).not.toThrow();
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
