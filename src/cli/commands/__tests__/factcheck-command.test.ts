import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { factcheckClaimsCommand, factcheckReadinessCommand } from '../factcheck.js';
import { sentinelLogPath } from '../../../hooks/factcheck/sentinel.js';

const GATES = {
  selftest_ran: true,
  goldens_ran: true,
  sentinel_stop_smoke_ran: true,
  shadow_leak_check_ran: true,
};
const ENV_KEYS = ['XDG_CONFIG_HOME', 'OMC_STATE_DIR', 'OMC_HOME'] as const;

/** A claims payload with every required field, for the directory `cwd`. */
function claims(cwd: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: '1.0',
    run_id: 'run-test',
    ts: '2026-12-27T00:00:00Z',
    cwd,
    mode: 'quick',
    files_modified: [],
    files_created: [],
    artifacts_expected: [],
    gates: GATES,
    ...overrides,
  };
}

describe('omc factcheck', () => {
  const originalCwd = process.cwd();
  const originalEnv: Record<string, string | undefined> = {};
  let root: string;
  let project: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    for (const key of ENV_KEYS) originalEnv[key] = process.env[key];
    root = mkdtempSync(join(tmpdir(), 'omc-factcheck-cmd-'));
    project = join(root, 'project');
    mkdirSync(project);
    // The user config and the OMC state directory stay inside the temporary root.
    process.env.XDG_CONFIG_HOME = join(root, 'config');
    process.env.OMC_STATE_DIR = join(root, 'state');
    delete process.env.OMC_HOME;
    process.chdir(project);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
    rmSync(root, { recursive: true, force: true });
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  /** Writes the user config, the only place the guards keys are read from in these tests. */
  function writeUserConfig(guards: Record<string, unknown>): void {
    const dir = join(root, 'config', 'claude-omc');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.jsonc'), JSON.stringify({ guards }));
  }

  /** Writes a claims file in the project and returns its path. */
  function writeClaims(payload: Record<string, unknown>): string {
    const path = join(project, 'claims.json');
    writeFileSync(path, JSON.stringify(payload));
    return path;
  }

  function output(): string {
    return [...logSpy.mock.calls, ...errorSpy.mock.calls].flat().join('\n');
  }

  function sourceFile(name: string): void {
    mkdirSync(join(project, 'src'), { recursive: true });
    writeFileSync(join(project, name), 'export {};\n');
  }

  describe('--claims', () => {
    it('exits 1 when a claimed file does not exist', () => {
      const path = writeClaims(claims(project, { files_modified: ['src/missing.ts'] }));

      expect(factcheckClaimsCommand(path)).toBe(1);
      expect(output()).toContain('File not found: src/missing.ts');
    });

    it('exits 1 when a claimed path lies in a forbidden directory', () => {
      mkdirSync(join(project, '.omc', 'state'), { recursive: true });
      writeFileSync(join(project, '.omc', 'state', 'x.json'), '{}');
      const path = writeClaims(claims(project, { files_modified: ['.omc/state/x.json'] }));

      expect(factcheckClaimsCommand(path)).toBe(1);
      expect(output()).toContain('Forbidden path fragment: .omc/state/x.json');
    });

    it('does not count the location of a project under .omc/', () => {
      const worktree = join(root, '.omc', 'team', 't', 'worktrees', 'w1');
      mkdirSync(join(worktree, 'src'), { recursive: true });
      writeFileSync(join(worktree, 'src', 'a.ts'), 'export {};\n');
      process.chdir(worktree);
      const path = join(worktree, 'claims.json');
      writeFileSync(path, JSON.stringify(claims(worktree, { files_modified: ['src/a.ts'] })));

      expect(factcheckClaimsCommand(path)).toBe(0);
      expect(output()).toContain('PASS (mode quick)');
    });

    it('still exits 1 for a forbidden path inside a project under .omc/', () => {
      const worktree = join(root, '.omc', 'team', 't', 'worktrees', 'w1');
      mkdirSync(join(worktree, '.omc', 'state'), { recursive: true });
      writeFileSync(join(worktree, '.omc', 'state', 'x.json'), '{}');
      process.chdir(worktree);
      const path = join(worktree, 'claims.json');
      writeFileSync(path, JSON.stringify(claims(worktree, { files_modified: ['.omc/state/x.json'] })));

      expect(factcheckClaimsCommand(path)).toBe(1);
      expect(output()).toContain('Forbidden path fragment: .omc/state/x.json');
    });

    it('exits 0 for a claim that passes', () => {
      sourceFile('src/a.ts');
      const path = writeClaims(claims(project, { files_modified: ['src/a.ts'] }));

      expect(factcheckClaimsCommand(path)).toBe(0);
      expect(output()).toContain('PASS (mode quick)');
    });

    it('exits 0 for a WARN and prints the mismatch', () => {
      writeUserConfig({ factcheck: { mode: 'declared' } });
      sourceFile('src/a.ts');
      const path = writeClaims(claims(project, {
        files_modified: ['src/a.ts'],
        gates: { ...GATES, selftest_ran: false },
      }));

      expect(factcheckClaimsCommand(path)).toBe(0);
      expect(output()).toContain('WARN (mode declared)');
      expect(output()).toContain('Unverified gates');
    });

    it('reports unreadable JSON on one line that names the file, and exits 1', () => {
      const path = join(project, 'broken.json');
      writeFileSync(path, '{"schema_version": ');

      expect(factcheckClaimsCommand(path)).toBe(1);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`${path} is not valid JSON`));
    });

    it('appends one row per run when the sentinel guard is on', () => {
      writeUserConfig({ sentinel: { enabled: true } });
      sourceFile('src/a.ts');
      const path = writeClaims(claims(project, { files_modified: ['src/a.ts'] }));

      for (let run = 0; run < 3; run++) factcheckClaimsCommand(path);

      const rows = readFileSync(sentinelLogPath(process.cwd()), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(rows).toHaveLength(3);
      for (const row of rows) {
        expect(row).toMatchObject({ verdict: 'PASS', runtime: { timed_out: false } });
        expect(typeof row.reason).toBe('string');
        expect(row.reason.length).toBeGreaterThan(0);
      }
    });

    it('writes no sentinel log without the key', () => {
      sourceFile('src/a.ts');
      const path = writeClaims(claims(project, { files_modified: ['src/a.ts'] }));

      expect(factcheckClaimsCommand(path)).toBe(0);
      expect(existsSync(sentinelLogPath(process.cwd()))).toBe(false);
    });
  });

  describe('readiness', () => {
    it('reports the guard off and exits 0 without the key', () => {
      expect(factcheckReadinessCommand()).toBe(0);
      expect(output()).toContain('sentinel guard is off');
    });

    it('exits 1 with an empty log and says why', () => {
      writeUserConfig({ sentinel: { enabled: true } });

      expect(factcheckReadinessCommand()).toBe(1);
      expect(output()).toContain('sentinel not ready');
      expect(output()).toContain('the log holds no runs yet');
      expect(output()).toContain('omc factcheck --claims <file>');
    });

    it('exits 0 once the log holds passing runs', () => {
      writeUserConfig({ sentinel: { enabled: true } });
      sourceFile('src/a.ts');
      const path = writeClaims(claims(project, { files_modified: ['src/a.ts'] }));
      for (let run = 0; run < 8; run++) factcheckClaimsCommand(path);

      expect(factcheckReadinessCommand()).toBe(0);
      expect(output()).toContain('sentinel ready');
    });
  });

  it('--claims with the readiness subcommand is refused with exit 1, and readiness does not run', async () => {
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
    const { buildProgram } = await import('../../index.js');
    vi.unstubAllEnvs();
    try {
      await buildProgram().parseAsync(['node', 'omc', 'factcheck', '--claims', 'claims.json', 'readiness'], { from: 'node' });

      expect(process.exitCode).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith('omc factcheck: --claims does not go with readiness');
      expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('sentinel'));
    } finally {
      process.exitCode = undefined;
    }
  });

  describe('from a subdirectory of a git project', () => {
    it('reads and appends the sentinel log at the project root', () => {
      execFileSync('git', ['init', '-q'], { cwd: project, stdio: 'ignore' });
      writeUserConfig({ sentinel: { enabled: true } });
      const sub = join(project, 'src', 'deep');
      mkdirSync(sub, { recursive: true });
      const rootLog = join(project, 'sentinel_stop.jsonl');
      const passRow = JSON.stringify({ verdict: 'PASS', reason: 'ok', runtime: { timed_out: false, global_timeout: false } });
      writeFileSync(rootLog, `${Array(8).fill(passRow).join('\n')}\n`);
      process.chdir(sub);

      expect(factcheckReadinessCommand()).toBe(0);
      expect(output()).toContain('sentinel ready');

      const claimsPath = join(sub, 'claims.json');
      writeFileSync(claimsPath, JSON.stringify(claims(sub)));
      expect(factcheckClaimsCommand(claimsPath)).toBe(0);
      expect(readFileSync(rootLog, 'utf8').trim().split('\n')).toHaveLength(9);
      expect(existsSync(join(sub, 'sentinel_stop.jsonl'))).toBe(false);
    });

    it('reads the guards of the project config at the root, not of the subdirectory', () => {
      execFileSync('git', ['init', '-q'], { cwd: project, stdio: 'ignore' });
      mkdirSync(join(project, '.claude'), { recursive: true });
      writeFileSync(join(project, '.claude', 'omc.jsonc'), JSON.stringify({ guards: { sentinel: { enabled: true } } }));
      const sub = join(project, 'src', 'deep');
      mkdirSync(sub, { recursive: true });
      const rootLog = join(project, 'sentinel_stop.jsonl');
      const passRow = JSON.stringify({ verdict: 'PASS', reason: 'ok', runtime: { timed_out: false, global_timeout: false } });
      writeFileSync(rootLog, `${Array(8).fill(passRow).join('\n')}\n`);
      process.chdir(sub);

      expect(factcheckReadinessCommand()).toBe(0);
      expect(output()).toContain('sentinel ready');

      const claimsPath = join(sub, 'claims.json');
      writeFileSync(claimsPath, JSON.stringify(claims(sub)));
      expect(factcheckClaimsCommand(claimsPath)).toBe(0);
      expect(readFileSync(rootLog, 'utf8').trim().split('\n')).toHaveLength(9);
    });
  });

  describe('sentinelLogPath', () => {
    it('uses sentinel_stop.jsonl in the project when that file exists', () => {
      const inProject = join(project, 'sentinel_stop.jsonl');
      writeFileSync(inProject, '');

      expect(sentinelLogPath(process.cwd())).toBe(inProject);
    });
  });
});
