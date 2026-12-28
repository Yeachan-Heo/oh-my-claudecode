import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../../../team/cli-detection.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../team/cli-detection.js')>(),
  resolvePreflightBinaryPath: (agentType: string) => ({ path: `/fake/bin/${agentType}` }),
}));

import { parseTeamArgs, resolveTeamWorkerLimit, teamCommand } from '../team.js';

const created: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

/**
 * Points the user config at a temp XDG home (with `team.ops` set to `ops` when given) and the process cwd at a temp project
 * without a project config. Returns the project directory.
 */
function setUp(ops?: Record<string, unknown>): string {
  const cwd = tempDir('omc-team-limit-cwd-');
  const xdg = tempDir('omc-team-limit-xdg-');
  if (ops !== undefined) {
    mkdirSync(join(xdg, 'claude-omc'), { recursive: true });
    writeFileSync(join(xdg, 'claude-omc', 'config.jsonc'), JSON.stringify({ team: { ops } }));
  }
  vi.stubEnv('XDG_CONFIG_HOME', xdg);
  vi.stubEnv('OMC_STATE_DIR', tempDir('omc-team-limit-state-'));
  vi.spyOn(process, 'cwd').mockReturnValue(cwd);
  return cwd;
}

describe('skills/team/SKILL.md sentinel readiness step', () => {
  const skill = readFileSync(new URL('../../../../skills/team/SKILL.md', import.meta.url), 'utf-8');

  it('writes the claims file, runs --claims, then readiness, in that order', () => {
    const claims = skill.indexOf('.omc/state/factcheck/claims.json');
    const check = skill.indexOf('omc factcheck --claims .omc/state/factcheck/claims.json');
    const readiness = skill.indexOf('omc factcheck readiness');
    expect(claims).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(claims);
    expect(readiness).toBeGreaterThan(check);
  });

  it('points to the Ralph claims format instead of repeating it', () => {
    expect(skill).toContain('skills/ralph/SKILL.md');
    expect(skill).not.toContain('"schema_version"');
  });

  it('treats a failed or not-ready gate as a blocker that does not stop shutdown', () => {
    expect(skill).toContain('A gate that did not run stays `false`');
    expect(skill).toContain('continue with shutdown and cleanup');
    expect(skill).not.toContain('wait for it');
  });
});

describe('skills/team/SKILL.md auto-sized N', () => {
  const skill = readFileSync(new URL('../../../../skills/team/SKILL.md', import.meta.url), 'utf-8');

  it('caps an auto-sized N at team.ops.maxAgents', () => {
    expect(skill).toContain('N is auto-sized to min(decomposition estimate, `team.ops.maxAgents`)');
    expect(skill).toContain('the auto-sized N in Phase 2 is capped there too');
  });
});

describe('resolveTeamWorkerLimit', () => {
  it('keeps 20 when the key is absent', () => {
    expect(resolveTeamWorkerLimit(undefined)).toStrictEqual({ limit: 20 });
  });

  it.each([1, 3, 20])('takes the integer %i from 1 to 20 without a warning', (value) => {
    expect(resolveTeamWorkerLimit(value)).toStrictEqual({ limit: value });
  });

  it.each([0, -1, 21, 2.5, '3', null])('keeps 20 and warns for the invalid value %j', (value) => {
    const resolved = resolveTeamWorkerLimit(value);
    expect(resolved.limit).toBe(20);
    expect(resolved.warning).toContain('team.ops.maxAgents');
  });
});

describe('parseTeamArgs with a worker limit', () => {
  it('rejects a single spec above the limit', () => {
    expect(() => parseTeamArgs(['4:claude', '--task', 'x'], 'claude', 3)).toThrow(
      'Invalid worker count "4". Expected 1-3.',
    );
  });

  it('rejects a mixed spec whose total is above the limit', () => {
    expect(() => parseTeamArgs(['2:claude,2:codex', '--task', 'x'], 'claude', 3)).toThrow(
      'Total worker count 4 exceeds maximum 3.',
    );
  });

  it('starts without a count at the limit when the limit is below the default of 3', () => {
    const two = parseTeamArgs(['--task', 'x'], 'claude', 2);
    expect(two.workerCount).toBe(2);
    expect(two.agentTypes).toHaveLength(2);
    expect(parseTeamArgs(['--task', 'x'], 'claude', 1).workerCount).toBe(1);
  });

  it('accepts a count equal to the limit', () => {
    expect(parseTeamArgs(['3:claude', '--task', 'x'], 'claude', 3).workerCount).toBe(3);
  });

  it('defaults to the ceiling of 20', () => {
    expect(parseTeamArgs(['20', '--task', 'x']).workerCount).toBe(20);
    expect(() => parseTeamArgs(['21', '--task', 'x'])).toThrow('Expected 1-20.');
  });
});

describe('omc team with team.ops.maxAgents', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let logs: string[];

  beforeEach(() => {
    logs = [];
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
    process.exitCode = 0;
  });

  it('rejects 4 workers under maxAgents 3 before anything is created', async () => {
    const cwd = setUp({ maxAgents: 3 });

    await teamCommand(['4:claude', 'add a logging line']);

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid worker count "4". Expected 1-3.'));
    expect(process.exitCode).toBe(1);
    expect(logs).toEqual([]);
    expect(existsSync(join(cwd, '.omc'))).toBe(false);
  });

  it('accepts 3 workers under maxAgents 3', async () => {
    setUp({ maxAgents: 3 });

    await teamCommand(['3:claude', '--dry-run', '--json', '--task', 'add a logging line']);

    const preview = JSON.parse(logs.join('\n'));
    expect(preview.configured_agents).toHaveLength(3);
    expect(process.exitCode).not.toBe(1);
  });

  it('accepts 20 workers without the key and rejects 21', async () => {
    setUp();

    await teamCommand(['20', '--dry-run', '--json', '--task', 'add a logging line']);
    expect(JSON.parse(logs.join('\n')).configured_agents).toHaveLength(20);
    expect(process.exitCode).not.toBe(1);

    logs.length = 0;
    await teamCommand(['21', '--dry-run', '--json', '--task', 'add a logging line']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid worker count "21". Expected 1-20.'));
    expect(process.exitCode).toBe(1);
    expect(logs).toEqual([]);
  });

  it('keeps 20 for an invalid value, warns on stderr, and still starts', async () => {
    setUp({ maxAgents: 25 });

    await teamCommand(['20', '--dry-run', '--json', '--task', 'add a logging line']);

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('team.ops.maxAgents: invalid value 25'));
    expect(JSON.parse(logs.join('\n')).configured_agents).toHaveLength(20);
    expect(process.exitCode).not.toBe(1);
  });
});
