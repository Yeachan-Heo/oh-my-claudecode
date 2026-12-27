import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { copyHookLibDir } from './helpers/hook-lib.js';

const REPO_ROOT = resolve(__dirname, '..', '..');
const SESSION = 'persistent-mode-skill-block';

// The template hooks laid out as the installer lays them out (templates/hooks, scripts/lib under hooks/lib), a git
// project, and an empty HOME: no state of the machine is read, and the state resolves to <project>/.omc.
function setup(): { root: string; dir: string; home: string; hooks: string } {
  const root = mkdtempSync(join(tmpdir(), 'persistent-mode-skill-block-'));
  const hooks = join(root, 'hooks');
  const dir = join(root, 'project');
  const home = join(root, 'home');
  cpSync(join(REPO_ROOT, 'templates', 'hooks'), hooks, { recursive: true });
  copyHookLibDir(join(hooks, 'lib'));
  mkdirSync(dir);
  mkdirSync(home);
  execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'ignore' });
  return { root, dir, home, hooks };
}

function writeState(dir: string, file: string, state: Record<string, unknown>): void {
  const stateDir = join(dir, '.omc', 'state');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, file), JSON.stringify(state));
}

// The Stop hook as Claude Code starts it: the Stop payload on stdin, the decision on the last line of stdout.
function runStop(script: string, dir: string, home: string, stopHookActive: boolean): Record<string, unknown> {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of Object.keys(env)) {
    if (key.startsWith('OMC_')) delete env[key];
  }
  const payload = { session_id: SESSION, cwd: dir, stop_hook_active: stopHookActive };
  const result = spawnSync(process.execPath, [script], {
    input: JSON.stringify(payload),
    cwd: dir,
    env: env as NodeJS.ProcessEnv,
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 60_000,
  });
  expect(result.status, `Stop hook exited with ${result.status}: ${String(result.stderr)}`).toBe(0);
  const lines = String(result.stdout).split('\n').map((line) => line.trim()).filter(Boolean);
  const last = lines[lines.length - 1] ?? '{}';
  return JSON.parse(last) as Record<string, unknown>;
}

const NOW = () => new Date().toISOString();

describe('npm-installed Stop hook with an active skill', () => {
  it('blocks the stop with a reason instead of ending the turn with continue:false', () => {
    const s = setup();
    try {
      writeState(s.dir, 'skill-active-state.json', {
        active: true,
        skill_name: 'plan',
        session_id: SESSION,
        reinforcement_count: 0,
        max_reinforcements: 3,
        started_at: NOW(),
        last_checked_at: NOW(),
      });
      const out = runStop(join(s.hooks, 'persistent-mode.mjs'), s.dir, s.home, false);
      expect(out.continue).not.toBe(false);
      expect(out.decision).toBe('block');
      expect(String(out.reason)).toMatch(/SKILL ACTIVE: plan/);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  }, 90_000);
});
