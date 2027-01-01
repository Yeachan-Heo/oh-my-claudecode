import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

vi.mock('../../../team/cli-detection.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../team/cli-detection.js')>(),
  resolvePreflightBinaryPath: (agentType: string) => ({ path: `/fake/bin/${agentType}` }),
}));

import { parseTeamArgs, teamCommand } from '../team.js';
import { trackRecordPath } from '../../../team/track-record.js';
import { teamProfilesPath } from '../../../team/routing-state.js';

beforeEach(() => {
  vi.stubEnv('OMC_STATE_DIR', mkdtempSync(join(tmpdir(), 'omc-team-dry-state-')));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function captureConsoleLog(): string[] {
  const logs: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  return logs;
}

describe('parseTeamArgs --dry-run', () => {
  it('sets dryRun only when the flag is present', () => {
    expect(parseTeamArgs(['2:codex:executor', '--dry-run', '--task', 'fix sql migration']).dryRun).toBe(true);
    expect(parseTeamArgs(['2:codex:executor', '--task', 'fix sql migration']).dryRun).toBe(false);
  });
});

describe('omc team --dry-run', () => {
  it('prints the launch plan as JSON without starting workers or writing team state', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-team-dry-run-'));
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    const logs = captureConsoleLog();

    await teamCommand(['2:codex:executor', '--dry-run', '--json', '--task', 'fix sql migration']);

    const preview = JSON.parse(logs.join('\n'));
    expect(preview.configured_agents).toHaveLength(2);
    expect(preview.configured_agents[0]).toMatchObject({
      worker: 'worker-1',
      agent_type: 'codex',
      role: 'executor',
      binary_path: '/fake/bin/codex',
      binary_error: null,
    });
    expect(preview.launch_preview).toEqual({
      process_started: false,
      tmux_session_created: false,
      state_written: false,
      provider_called: false,
    });
    expect(existsSync(join(cwd, '.omc'))).toBe(false);
    // getOmcRoot honours OMC_STATE_DIR, so state written by the dry run would land here, not under cwd.
    expect(readdirSync(process.env.OMC_STATE_DIR!)).toEqual([]);
  });

  it('names the profiles file and fails when the routing file is corrupt', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-team-dry-corrupt-'));
    const profilesPath = teamProfilesPath(cwd);
    mkdirSync(dirname(profilesPath), { recursive: true });
    writeFileSync(profilesPath, '{not json');
    vi.stubEnv('OMC_TEAM_TRACK_RECORD', '1');
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    const logs = captureConsoleLog();

    try {
      await teamCommand(['2:codex:executor', '--dry-run', '--json', '--task', 'fix sql migration']);

      expect(errors.join('\n')).toContain(profilesPath);
      expect(process.exitCode).toBe(1);
      expect(logs.join('\n')).not.toContain('configured_agents');
    } finally {
      process.exitCode = undefined;
    }
  });

  it('shows the trust level from the track record and leaves the record unchanged', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-team-dry-trust-'));
    const recordPath = trackRecordPath(cwd);
    mkdirSync(dirname(recordPath), { recursive: true });
    const record = JSON.stringify({ 'codex:executor': { completions: 5, failures: 0, reopened: 0, total_ms: 0 } });
    writeFileSync(recordPath, record);
    vi.stubEnv('OMC_TEAM_TRACK_RECORD', '1');
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    const logs = captureConsoleLog();

    await teamCommand(['2:codex:executor', '--dry-run', '--json', '--task', 'fix sql migration']);

    const preview = JSON.parse(logs.join('\n'));
    expect(preview.configured_agents[0]).toMatchObject({
      agent_type: 'codex',
      role: 'executor',
      trust_level: 'operational',
    });
    expect(readFileSync(recordPath, 'utf-8')).toBe(record);
  });
});

describe('omc team --dry-run start check', () => {
  // The root refusal of Claude Code is a POSIX rule; the check itself does not run on win32.
  it.skipIf(process.platform === 'win32')('reports a Claude worker on a root host as not ok and starts nothing', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-team-dry-root-'));
    vi.stubEnv('OMC_TEAM_PREFLIGHT', '1');
    vi.stubEnv('OMC_TEAM_WORKER_PERMISSIONS', '');
    vi.stubEnv('OMC_TEAM_EXECUTION_BACKEND', '');
    vi.stubEnv('IS_SANDBOX', '');
    vi.stubEnv('CLAUDE_CODE_BUBBLEWRAP', '');
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    const logs = captureConsoleLog();

    await teamCommand(['1:claude:executor', '--dry-run', '--json', '--task', 'fix sql migration']);

    const preview = JSON.parse(logs.join('\n'));
    expect(preview.status_projection.ok).toBe(false);
    expect(preview).toHaveProperty('preflight');
    expect(preview.preflight.findings).toEqual([
      expect.objectContaining({ level: 'problem', code: 'claude_root_bypass' }),
    ]);
    expect(readdirSync(process.env.OMC_STATE_DIR!)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('does not refuse a Claude worker on a root host when OMC_TEAM_PREFLIGHT is unset', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-team-dry-unset-'));
    // vitest.config.ts pins OMC_TEAM_PREFLIGHT=0 for the whole run. Stub it first so unstubAllEnvs restores that value,
    // then remove it so the start runs with the variable unset.
    vi.stubEnv('OMC_TEAM_PREFLIGHT', '0');
    delete process.env.OMC_TEAM_PREFLIGHT;
    vi.stubEnv('OMC_TEAM_PREFLIGHT_SKIP', '');
    vi.stubEnv('OMC_TEAM_WORKER_ENV_PASSTHROUGH', '');
    vi.stubEnv('OMC_TEAM_WORKER_PERMISSIONS', '');
    vi.stubEnv('OMC_TEAM_EXECUTION_BACKEND', '');
    vi.stubEnv('IS_SANDBOX', '');
    vi.stubEnv('CLAUDE_CODE_BUBBLEWRAP', '');
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    const logs = captureConsoleLog();

    await teamCommand(['1:claude:executor', '--dry-run', '--json', '--task', 'fix sql migration']);

    const preview = JSON.parse(logs.join('\n'));
    expect(preview.status_projection.ok).toBe(true);
    expect(preview).not.toHaveProperty('preflight');
    expect(readdirSync(process.env.OMC_STATE_DIR!)).toEqual([]);
  });

  it('omits the preflight field and keeps an ok status when the check is off, even on a root host', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-team-dry-off-'));
    vi.stubEnv('OMC_TEAM_PREFLIGHT', '0');
    vi.stubEnv('OMC_TEAM_WORKER_PERMISSIONS', '');
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    const logs = captureConsoleLog();

    await teamCommand(['1:claude:executor', '--dry-run', '--json', '--task', 'fix sql migration']);

    const preview = JSON.parse(logs.join('\n'));
    expect(preview.status_projection.ok).toBe(true);
    expect(preview).not.toHaveProperty('preflight');
    expect(readdirSync(process.env.OMC_STATE_DIR!)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('reports no findings for a Claude worker on a non-root host', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-team-dry-user-'));
    vi.stubEnv('OMC_TEAM_PREFLIGHT', '1');
    vi.stubEnv('OMC_TEAM_WORKER_PERMISSIONS', '');
    vi.stubEnv('OMC_TEAM_EXECUTION_BACKEND', '');
    vi.spyOn(process, 'getuid').mockReturnValue(1000);
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    const logs = captureConsoleLog();

    await teamCommand(['1:claude:executor', '--dry-run', '--json', '--task', 'fix sql migration']);

    const preview = JSON.parse(logs.join('\n'));
    expect(preview.status_projection.ok).toBe(true);
    expect(preview.preflight).toEqual({ findings: [], not_run: [] });
  });

  it('names the codex_account check as not run for a Codex worker when OMC_CODEX_DISCOVERY is 1', async () => {
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-team-dry-codex-account-')));
    vi.stubEnv('OMC_TEAM_PREFLIGHT', '1');
    vi.stubEnv('OMC_CODEX_DISCOVERY', '1');
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    const logs = captureConsoleLog();

    await teamCommand(['1:codex:executor', '--dry-run', '--json', '--task', 'fix sql migration']);

    const preview = JSON.parse(logs.join('\n'));
    expect(preview.preflight.not_run).toEqual(['codex_account']);
    expect(readdirSync(process.env.OMC_STATE_DIR!)).toEqual([]);
  });
});

describe('omc team --dry-run worker model and effort', () => {
  it('names the model of a Codex worker in configured_agents when the check is on', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-team-dry-model-on-'));
    vi.stubEnv('OMC_TEAM_PREFLIGHT', '1');
    vi.stubEnv('OMC_CODEX_DEFAULT_MODEL', 'gpt-5.5');
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    const logs = captureConsoleLog();

    await teamCommand(['1:codex:executor', '--dry-run', '--json', '--task', 'fix sql migration']);

    const preview = JSON.parse(logs.join('\n'));
    expect(preview.configured_agents[0]).toMatchObject({ agent_type: 'codex', model: 'gpt-5.5' });
    expect(preview.configured_agents[0]).toHaveProperty('effort');
    expect(preview.configured_agents[0]).toHaveProperty('effort_source');
    expect(readdirSync(process.env.OMC_STATE_DIR!)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('takes the effort of a Claude worker from CLAUDE_CODE_EFFORT_LEVEL when the check is on', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-team-dry-effort-on-'));
    const home = mkdtempSync(join(tmpdir(), 'omc-team-dry-effort-home-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'));
    vi.stubEnv('OMC_TEAM_PREFLIGHT', '1');
    vi.stubEnv('OMC_TEAM_WORKER_PERMISSIONS', '');
    vi.stubEnv('OMC_TEAM_EXECUTION_BACKEND', '');
    vi.stubEnv('CLAUDE_CODE_EFFORT_LEVEL', 'low');
    vi.spyOn(process, 'getuid').mockReturnValue(1000);
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    const logs = captureConsoleLog();

    await teamCommand(['1:claude:executor', '--dry-run', '--json', '--task', 'fix sql migration']);

    const preview = JSON.parse(logs.join('\n'));
    expect(preview.configured_agents[0]).toMatchObject({
      agent_type: 'claude',
      effort: 'low',
      effort_source: 'CLAUDE_CODE_EFFORT_LEVEL',
    });
  });

  it('leaves model, effort and effort_source out of configured_agents when the check is off', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-team-dry-model-off-'));
    vi.stubEnv('OMC_TEAM_PREFLIGHT', '0');
    vi.stubEnv('OMC_CODEX_DEFAULT_MODEL', 'gpt-5.5');
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    const logs = captureConsoleLog();

    await teamCommand(['1:codex:executor', '--dry-run', '--json', '--task', 'fix sql migration']);

    const preview = JSON.parse(logs.join('\n'));
    expect(Object.keys(preview.configured_agents[0]).sort()).toEqual([
      'agent_type',
      'binary_error',
      'binary_path',
      'role',
      'trust_level',
      'worker',
    ]);
    expect(preview).not.toHaveProperty('preflight');
    expect(readdirSync(process.env.OMC_STATE_DIR!)).toEqual([]);
  });
});
