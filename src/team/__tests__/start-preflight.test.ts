import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { projectRequirementsNotice } from '../../../scripts/lib/project-requirements.mjs';
import { formatPreflight, localFindings, type PreflightFinding, type PreflightInput } from '../start-preflight.js';

// Guarded claude workers read team.workerAllow from the loaded config; a fixed config keeps the test off the account.
vi.mock('../../config/loader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/loader.js')>();
  return { ...actual, loadConfig: vi.fn(() => ({ team: {} })) };
});

const made: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

const cwd = tempDir('omc-start-preflight-');
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function input(workers: PreflightInput['workers']): PreflightInput {
  return { teamName: 'team', cwd, worktrees: false, workers, missingBinaries: [] };
}

const claudeWorkers: PreflightInput['workers'] = [{ name: 'worker-1', agentType: 'claude' }];

function rootCheck(env: NodeJS.ProcessEnv, workers = claudeWorkers) {
  return localFindings(input(workers), { env, platform: 'linux', uid: 0 });
}

const SECRET = 'sekret-9d1c';
const claudeWorker: PreflightInput['workers'][number] = { name: 'worker-1', agentType: 'claude' };
const codexWorker: PreflightInput['workers'][number] = { name: 'worker-2', agentType: 'codex' };

/** A project directory holding the given files. Its Claude config dir is `config` inside it. */
function project(files: Record<string, string>): string {
  const dir = tempDir('omc-start-preflight-requires-');
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

const requiresEnv = (...names: string[]) => JSON.stringify({ requires: { env: names } });

/** Host facts for a check of `dir`: an empty PATH and a Claude config dir with no settings, unless the test adds some. */
function hostEnv(dir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { CLAUDE_CONFIG_DIR: join(dir, 'config'), PATH: '', ...extra };
}

function requiresCheck(
  dir: string,
  workers: PreflightInput['workers'],
  env: NodeJS.ProcessEnv,
  worktrees = false,
): PreflightFinding[] {
  return localFindings({ teamName: 'team', cwd: dir, worktrees, workers, missingBinaries: [] }, { env, platform: 'linux', uid: 1000 });
}

function codesOf(findings: PreflightFinding[]): string[] {
  return findings.map((finding) => finding.code);
}

describe('start preflight: requires section', () => {
  it('reports env_missing for a declared variable that no worker gets', () => {
    const dir = project({ '.claude/omc.jsonc': requiresEnv('A_KEY') });
    expect(requiresCheck(dir, [claudeWorker], hostEnv(dir))).toEqual([
      expect.objectContaining({ level: 'problem', code: 'env_missing', message: 'A_KEY is not set.' }),
    ]);
  });

  it('reports env_not_passed with one paste-ready list when the leader sets the variable and the passthrough lacks it', () => {
    const dir = project({ '.claude/omc.jsonc': requiresEnv('A_KEY') });
    const env = hostEnv(dir, { A_KEY: SECRET, OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'B' });
    const findings = requiresCheck(dir, [claudeWorker], env);
    expect(findings).toEqual([
      expect.objectContaining({
        level: 'problem',
        code: 'env_not_passed',
        message: 'A_KEY is set here, but these workers do not receive it: worker-1.',
        fix: 'Start with OMC_TEAM_WORKER_ENV_PASSTHROUGH=B,A_KEY.',
      }),
    ]);
    expect(JSON.stringify(findings)).not.toContain(SECRET);
  });

  it('reports nothing when the passthrough names the variable', () => {
    const dir = project({ '.claude/omc.jsonc': requiresEnv('A_KEY') });
    expect(requiresCheck(dir, [claudeWorker], hostEnv(dir, { A_KEY: SECRET, OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'A_KEY' }))).toEqual([]);
  });

  it('advises only the variable names, leaving out a list entry written as NAME=value', () => {
    const dir = project({ '.claude/omc.jsonc': requiresEnv('A_KEY') });
    const passthrough = hostEnv(dir, { A_KEY: SECRET, OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'GOOD_NAME,OTHER_NAME=text' });
    expect(requiresCheck(dir, [claudeWorker], passthrough)).toEqual([
      expect.objectContaining({ code: 'env_not_passed', fix: 'Start with OMC_TEAM_WORKER_ENV_PASSTHROUGH=GOOD_NAME,A_KEY.' }),
    ]);
    const container = hostEnv(dir, { A_KEY: SECRET, OMC_TEAM_EXECUTION_BACKEND: 'docker', OMC_TEAM_CONTAINER_ENV: 'GOOD_NAME,OTHER_NAME=text' });
    expect(requiresCheck(dir, [claudeWorker], container)).toEqual([
      expect.objectContaining({ code: 'env_not_passed', fix: 'Start with OMC_TEAM_CONTAINER_ENV=GOOD_NAME,A_KEY.' }),
    ]);
  });

  it('lets a Claude worker get a variable from its settings, and still reports a Codex worker', () => {
    const dir = project({
      '.claude/omc.jsonc': requiresEnv('A_KEY'),
      'config/settings.json': JSON.stringify({ env: { A_KEY: SECRET } }),
    });
    expect(requiresCheck(dir, [claudeWorker], hostEnv(dir, { A_KEY: SECRET }))).toEqual([]);
    expect(requiresCheck(dir, [claudeWorker], hostEnv(dir))).toEqual([]);
    const mixed = requiresCheck(dir, [claudeWorker, codexWorker], hostEnv(dir, { A_KEY: SECRET }));
    expect(codesOf(mixed)).toEqual(['env_not_passed']);
    expect(mixed[0].message).toContain('worker-2');
    expect(mixed[0].message).not.toContain('worker-1');
    expect(codesOf(requiresCheck(dir, [claudeWorker, codexWorker], hostEnv(dir)))).toEqual(['env_missing']);
  });

  it('counts settings.local only when there is no worktree', () => {
    const dir = project({
      '.claude/omc.jsonc': requiresEnv('A_KEY'),
      '.claude/settings.local.json': JSON.stringify({ env: { A_KEY: SECRET } }),
    });
    expect(requiresCheck(dir, [claudeWorker], hostEnv(dir))).toEqual([]);
    expect(codesOf(requiresCheck(dir, [claudeWorker], hostEnv(dir), true))).toEqual(['env_missing']);
  });

  it('warns, and does not block, when a Claude settings file is unreadable and only Claude workers lack the variable', () => {
    for (const broken of ['config/settings.json', '.mcp.json']) {
      const dir = project({ '.claude/omc.jsonc': requiresEnv('A_KEY'), [broken]: '{ not json' });
      expect(requiresCheck(dir, [claudeWorker], hostEnv(dir))).toEqual([
        expect.objectContaining({
          level: 'warning',
          code: 'env_missing',
          message: 'A_KEY is not set. Claude settings could not be read, so this is not certain.',
        }),
      ]);
    }
  });

  it('reports a problem beside an unreadable settings file when a Codex worker surely lacks the variable', () => {
    const dir = project({ '.claude/omc.jsonc': requiresEnv('A_KEY'), 'config/settings.json': '{ not json' });
    expect(requiresCheck(dir, [claudeWorker, codexWorker], hostEnv(dir))).toEqual([
      expect.objectContaining({ level: 'problem', code: 'env_missing', message: 'A_KEY is not set.' }),
    ]);
  });

  it('warns about an unreadable omc.jsonc without printing its content, with the text of the notice', () => {
    const dir = project({ '.claude/omc.jsonc': `{"requires": {"env": ["A_KEY"]}, "note": "${SECRET}"` });
    const env = hostEnv(dir);
    const findings = requiresCheck(dir, [claudeWorker], env);
    expect(findings).toEqual([expect.objectContaining({ level: 'warning', code: 'project_config_unreadable' })]);
    expect(`${findings[0].message} ${findings[0].fix}`).toBe(projectRequirementsNotice(dir, env, 'linux'));
    expect(JSON.stringify(findings)).not.toContain(SECRET);
  });

  it('reports a problem for a requires section of the wrong shape, with the text of the notice', () => {
    const dir = project({ '.claude/omc.jsonc': JSON.stringify({ requires: { env: 'A_KEY' } }) });
    const env = hostEnv(dir);
    const findings = requiresCheck(dir, [claudeWorker], env);
    expect(findings).toEqual([expect.objectContaining({ level: 'problem', code: 'requires_invalid' })]);
    expect(`${findings[0].message} ${findings[0].fix}`).toBe(projectRequirementsNotice(dir, env, 'linux'));
  });

  it('checks programs on the host and leaves them out in a container', () => {
    const dir = project({ '.claude/omc.jsonc': JSON.stringify({ requires: { bin: ['ffmpeg'] } }) });
    expect(requiresCheck(dir, [claudeWorker], hostEnv(dir))).toEqual([
      expect.objectContaining({ level: 'problem', code: 'bin_missing', message: 'ffmpeg is not on PATH.' }),
    ]);
    expect(requiresCheck(dir, [claudeWorker], hostEnv(dir, { OMC_TEAM_EXECUTION_BACKEND: 'docker' }))).toEqual([]);
    expect(requiresCheck(dir, [claudeWorker], hostEnv(dir, { OMC_TEAM_PREFLIGHT_SKIP: 'bin_missing' }))).toEqual([]);
  });

  it('gives a container worker only the names listed in OMC_TEAM_CONTAINER_ENV', () => {
    const dir = project({ '.claude/omc.jsonc': requiresEnv('A_KEY') });
    const container = { OMC_TEAM_EXECUTION_BACKEND: 'docker', A_KEY: SECRET };
    expect(requiresCheck(dir, [claudeWorker], hostEnv(dir, { ...container, OMC_TEAM_CONTAINER_ENV: 'A_KEY' }))).toEqual([]);
    expect(requiresCheck(dir, [claudeWorker], hostEnv(dir, { ...container, OMC_TEAM_CONTAINER_ENV: 'B' }))).toEqual([
      expect.objectContaining({ code: 'env_not_passed', fix: 'Start with OMC_TEAM_CONTAINER_ENV=B,A_KEY.' }),
    ]);
  });

  it('removes a requires finding by its code in OMC_TEAM_PREFLIGHT_SKIP and keeps the root refusal', () => {
    const dir = project({ '.claude/omc.jsonc': requiresEnv('A_KEY') });
    const onRoot = (env: NodeJS.ProcessEnv) =>
      localFindings(
        { teamName: 'team', cwd: dir, worktrees: false, workers: [claudeWorker], missingBinaries: [] },
        { env: hostEnv(dir, env), platform: 'linux', uid: 0 },
      );
    expect(codesOf(onRoot({ OMC_TEAM_PREFLIGHT_SKIP: 'env_missing' }))).toEqual(['claude_root_bypass']);
    // Skipping the root refusal leaves the missing variable blocking the start.
    expect(onRoot({ OMC_TEAM_PREFLIGHT_SKIP: 'claude_root_bypass' })).toEqual([
      expect.objectContaining({ level: 'problem', code: 'env_missing' }),
    ]);
  });

  it('names the requires section once in the formatted check and never prints a value', () => {
    const dir = project({ '.claude/omc.jsonc': requiresEnv('A_KEY') });
    const env = hostEnv(dir, { A_KEY: SECRET, OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'B' });
    const findings = requiresCheck(dir, [claudeWorker, codexWorker], env);
    const text = formatPreflight(2, findings, env);
    expect(text.match(/The list is the requires section/g)).toHaveLength(1);
    expect(text).toContain('To skip one check, set OMC_TEAM_PREFLIGHT_SKIP to its code: env_not_passed.');
    expect(text).not.toContain(SECRET);
    expect(JSON.stringify(findings)).not.toContain(SECRET);
  });
});

describe('start preflight: claude as root', () => {
  it('reports one claude_root_bypass for a claude worker on root', () => {
    const findings = rootCheck({});
    expect(findings.map((finding) => finding.code)).toEqual(['claude_root_bypass']);
    expect(findings[0].level).toBe('problem');
  });

  it('reports nothing for the same worker on a regular user', () => {
    expect(localFindings(input(claudeWorkers), { env: {}, platform: 'linux', uid: 1000 })).toEqual([]);
  });

  it('reports nothing on root when the workers run under the guarded profile', () => {
    expect(rootCheck({ OMC_TEAM_WORKER_PERMISSIONS: 'guarded' })).toEqual([]);
  });

  it('reports nothing on root when the team only has codex workers', () => {
    expect(rootCheck({}, [{ name: 'worker-1', agentType: 'codex' }])).toEqual([]);
  });

  it('reports nothing on root when the sandbox variable reaches the workers', () => {
    expect(rootCheck({ IS_SANDBOX: '1', OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'IS_SANDBOX' })).toEqual([]);
  });

  it('gives the passthrough line that names the sandbox variable when it does not reach the workers', () => {
    const findings = rootCheck({ IS_SANDBOX: '1', OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'B' });
    expect(findings.map((finding) => finding.code)).toEqual(['claude_root_bypass']);
    expect(findings[0].fix).toContain('OMC_TEAM_WORKER_ENV_PASSTHROUGH=B,IS_SANDBOX');
  });

  it('advises only the variable names of the passthrough list, not NAME=value entries', () => {
    const findings = rootCheck({ IS_SANDBOX: '1', OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'GOOD_NAME,OTHER_NAME=text' });
    expect(findings[0].fix).toContain('OMC_TEAM_WORKER_ENV_PASSTHROUGH=GOOD_NAME,IS_SANDBOX.');
    expect(findings[0].fix).not.toContain('text');
    expect(findings[0].fix).not.toContain('OTHER_NAME=');
  });

  it('reports nothing on root when OMC_TEAM_PREFLIGHT_SKIP names the check', () => {
    expect(rootCheck({ OMC_TEAM_PREFLIGHT_SKIP: 'claude_root_bypass' })).toEqual([]);
  });

  it('keeps the refusal and adds preflight_skip_unknown for a code that cannot be skipped', () => {
    const findings = rootCheck({ OMC_TEAM_PREFLIGHT_SKIP: 'nope' });
    expect(findings.map((finding) => finding.code)).toEqual(['claude_root_bypass', 'preflight_skip_unknown']);
    expect(findings[0].level).toBe('problem');
    expect(findings[1].level).toBe('warning');
  });
});
