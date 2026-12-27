import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtimeV2Mocks = vi.hoisted(() => ({
  isRuntimeV2Enabled: vi.fn(() => true),
  startTeamV2: vi.fn(),
  monitorTeamV2: vi.fn(),
  findActiveTeamsV2: vi.fn(async () => []),
}));

vi.mock('../../../team/runtime-v2.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/runtime-v2.js')>();
  return {
    ...actual,
    isRuntimeV2Enabled: runtimeV2Mocks.isRuntimeV2Enabled,
    startTeamV2: runtimeV2Mocks.startTeamV2,
    monitorTeamV2: runtimeV2Mocks.monitorTeamV2,
    findActiveTeamsV2: runtimeV2Mocks.findActiveTeamsV2,
  };
});

const NOW = Date.now();
const SPEND_ENV = ['OMC_SPEND_CEILING_TOKENS', 'OMC_SPEND_LAUNCH_BOUND_TOKENS', 'OMC_SPEND_MODE', 'OMC_JEV_POOL'] as const;

/** A git repo whose usage ledger holds `tokens` tokens in the last hour (none when 0). */
function workspace(tokens: number): string {
  const dir = mkdtempSync(join(homedir(), 'omc-team-spend-'));
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  if (tokens > 0) {
    mkdirSync(join(dir, '.omc', 'usage'), { recursive: true });
    const row = {
      ts: new Date(NOW - 60 * 60 * 1000).toISOString(),
      id: 'seed-1',
      agent: 'main',
      model: 'm-x',
      input: tokens,
      output: 0,
      cacheCreation: 0,
      cacheRead: 0,
    };
    writeFileSync(join(dir, '.omc', 'usage', 'sess-team.jsonl'), `${JSON.stringify(row)}\n`);
  }
  return dir;
}

describe('omc team start against the spend ceiling', () => {
  const originalCwd = process.cwd();
  const dirs: string[] = [];
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    runtimeV2Mocks.isRuntimeV2Enabled.mockReturnValue(true);
    runtimeV2Mocks.findActiveTeamsV2.mockResolvedValue([]);
    runtimeV2Mocks.startTeamV2.mockResolvedValue({
      teamName: 'spend-team',
      sessionName: 'team-session',
      instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      config: { worker_count: 2 },
      startupFailures: [],
    });
    runtimeV2Mocks.monitorTeamV2.mockResolvedValue(null);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const key of SPEND_ENV) delete process.env[key];
  });

  afterEach(() => {
    process.chdir(originalCwd);
    for (const key of SPEND_ENV) delete process.env[key];
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    logSpy.mockRestore();
    errorSpy.mockRestore();
    vi.clearAllMocks();
    process.exitCode = 0;
  });

  function enter(tokens: number, env: Record<string, string>): string {
    const dir = workspace(tokens);
    dirs.push(dir);
    process.chdir(dir);
    Object.assign(process.env, env);
    return dir;
  }

  it('refuses a team whose workers would pass the ceiling and starts nothing', async () => {
    enter(990000, { OMC_SPEND_CEILING_TOKENS: '1000000', OMC_SPEND_LAUNCH_BOUND_TOKENS: '10000' });
    const { teamCommand } = await import('../team.js');

    await teamCommand(['2:claude', 'fix the login bug']);

    expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('spend_ceiling_exceeded'));
    expect(process.exitCode).toBe(1);
  });

  it('starts a team under the ceiling and holds its reservation as alive until the team is shut down', async () => {
    const dir = enter(900000, { OMC_SPEND_CEILING_TOKENS: '1000000', OMC_SPEND_LAUNCH_BOUND_TOKENS: '10000' });
    const { teamCommand } = await import('../team.js');

    await teamCommand(['2:claude', 'fix the login bug']);

    expect(runtimeV2Mocks.startTeamV2).toHaveBeenCalledTimes(1);
    expect(logSpy.mock.calls.flat().join('\n')).toContain('Team started: spend-team');
    const folder = join(dir, '.omc', 'state', 'jev', 'pool-agents');
    const reservations = readdirSync(folder).map((name) => JSON.parse(readFileSync(join(folder, name), 'utf8')));
    expect(reservations).toMatchObject([{ state: 'alive', subagent_type: 'team', bound_tokens: 20000 }]);
  });

  it('releases the reservation when the team start fails, and shows the start error to the user', async () => {
    const dir = enter(0, { OMC_SPEND_CEILING_TOKENS: '1000000', OMC_SPEND_LAUNCH_BOUND_TOKENS: '10000' });
    const folder = join(dir, '.omc', 'state', 'jev', 'pool-agents');
    let heldDuringStart: unknown[] = [];
    runtimeV2Mocks.startTeamV2.mockImplementationOnce(async () => {
      heldDuringStart = readdirSync(folder).map((name) => JSON.parse(readFileSync(join(folder, name), 'utf8')));
      throw new Error('provider_error=spawn_failed');
    });
    const { teamCommand } = await import('../team.js');

    // teamCommand reports a start error on stderr and sets the exit code; it does not reject.
    await teamCommand(['2:claude', 'fix the login bug']);

    expect(heldDuringStart).toMatchObject([{ subagent_type: 'team', bound_tokens: 20000 }]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('provider_error=spawn_failed'));
    expect(process.exitCode).toBe(1);
    expect(existsSync(folder)).toBe(true);
    expect(readdirSync(folder)).toEqual([]);
  });

  it('reserves in hard mode the response margin for every worker', async () => {
    const dir = enter(0, { OMC_SPEND_CEILING_TOKENS: '1000000', OMC_SPEND_LAUNCH_BOUND_TOKENS: '10000', OMC_SPEND_MODE: 'hard' });
    const { teamCommand } = await import('../team.js');

    await teamCommand(['2:claude', 'fix the login bug']);

    const folder = join(dir, '.omc', 'state', 'jev', 'pool-agents');
    const reservations = readdirSync(folder).map((name) => JSON.parse(readFileSync(join(folder, name), 'utf8')));
    // 2 workers x (10000 bound + 32000 default margin)
    expect(reservations).toMatchObject([{ subagent_type: 'team', bound_tokens: 84000 }]);
  });

  it('keeps the reservation of a start when a parallel start of the same team name fails, until the team is shut down', async () => {
    const dir = enter(0, { OMC_SPEND_CEILING_TOKENS: '1000000', OMC_SPEND_LAUNCH_BOUND_TOKENS: '10000' });
    const folder = join(dir, '.omc', 'state', 'jev', 'pool-agents');
    const read = () => readdirSync(folder).map((name) => JSON.parse(readFileSync(join(folder, name), 'utf8')));
    const { teamCommand } = await import('../team.js');
    let held: Array<{ tool_use_id: string; label: string }> = [];
    runtimeV2Mocks.startTeamV2
      .mockImplementationOnce(async () => {
        // The second start runs while the first has not written its team state yet, so both take the same name.
        await teamCommand(['2:claude', 'fix the login bug']);
        return { teamName: 'spend-team', sessionName: 'team-session', instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', config: { worker_count: 2 }, startupFailures: [] };
      })
      .mockImplementationOnce(async () => {
        held = read();
        throw new Error('provider_error=spawn_failed');
      });

    await teamCommand(['2:claude', 'fix the login bug']);

    expect(held).toHaveLength(2);
    expect(held[0].tool_use_id).toBe(held[1].tool_use_id);
    expect(read()).toMatchObject([{ state: 'alive', subagent_type: 'team', bound_tokens: 20000 }]);

    // A later CLI run, from a subdirectory of the same repo, releases it by the team name.
    const subdir = join(dir, 'packages', 'app');
    mkdirSync(subdir, { recursive: true });
    process.chdir(subdir);
    await teamCommand(['shutdown', held[0].label]);
    expect(readdirSync(folder)).toEqual([]);
  });

  it('refuses in hard mode a team with workers the ledger cannot measure', async () => {
    enter(0, { OMC_SPEND_CEILING_TOKENS: '1000000', OMC_SPEND_LAUNCH_BOUND_TOKENS: '10000', OMC_SPEND_MODE: 'hard' });
    const { teamCommand } = await import('../team.js');

    await teamCommand(['1:codex', 'fix the login bug']);

    expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('spend_measurement_incomplete'));
    expect(process.exitCode).toBe(1);
  });

  it('warns in soft mode about unmeasured workers and starts', async () => {
    enter(0, { OMC_SPEND_CEILING_TOKENS: '1000000', OMC_SPEND_LAUNCH_BOUND_TOKENS: '10000' });
    const { teamCommand } = await import('../team.js');

    await teamCommand(['1:codex', 'fix the login bug']);

    expect(runtimeV2Mocks.startTeamV2).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('spend_measurement_incomplete'));
  });

  it('refuses in hard mode a start whose workers team.roleRouting sends to an unmeasured CLI', async () => {
    const dir = enter(0, { OMC_SPEND_CEILING_TOKENS: '1000000', OMC_SPEND_LAUNCH_BOUND_TOKENS: '10000', OMC_SPEND_MODE: 'hard' });
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'omc.jsonc'), JSON.stringify({ team: { roleRouting: { executor: { provider: 'codex' } } } }));
    const { teamCommand } = await import('../team.js');

    await teamCommand(['2:claude', 'do the thing']);

    expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('spend_measurement_incomplete'));
  });

  it('keeps the reservation of a team whose start outlasts the pending TTL', async () => {
    const dir = enter(0, { OMC_SPEND_CEILING_TOKENS: '1000000', OMC_SPEND_LAUNCH_BOUND_TOKENS: '10000' });
    const folder = join(dir, '.omc', 'state', 'jev', 'pool-agents');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      runtimeV2Mocks.startTeamV2.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 3 * 60 * 1000);
        return { teamName: 'spend-team', sessionName: 'team-session', instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', config: { worker_count: 2 }, startupFailures: [] };
      });
      const { teamCommand } = await import('../team.js');
      await teamCommand(['2:claude', 'fix the login bug']);
    } finally {
      vi.useRealTimers();
    }
    const reservations = readdirSync(folder).map((name) => JSON.parse(readFileSync(join(folder, name), 'utf8')));
    expect(reservations).toMatchObject([{ state: 'alive', subagent_type: 'team', bound_tokens: 20000 }]);
  });

  it('releases the reservation when shutdown finds no team state', async () => {
    const dir = enter(0, { OMC_SPEND_CEILING_TOKENS: '1000000', OMC_SPEND_LAUNCH_BOUND_TOKENS: '10000' });
    const folder = join(dir, '.omc', 'state', 'jev', 'pool-agents');
    const { teamCommand } = await import('../team.js');
    await teamCommand(['2:claude', 'fix the login bug']);
    const [reservation] = readdirSync(folder).map((name) => JSON.parse(readFileSync(join(folder, name), 'utf8')));

    await teamCommand(['shutdown', reservation.label]);

    expect(logSpy.mock.calls.flat().join('\n')).toContain('No team state found');
    expect(readdirSync(folder)).toEqual([]);
  });

  it('starts an unchanged team when no ceiling is set', async () => {
    enter(990000, {});
    const { teamCommand } = await import('../team.js');

    await teamCommand(['2:claude', 'fix the login bug']);

    expect(runtimeV2Mocks.startTeamV2).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('spend_'));
  });
});
