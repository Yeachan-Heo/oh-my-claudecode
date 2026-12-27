import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(__dirname, '..', '..', '..');
const TEMPLATE_HOOKS = resolve(REPO_ROOT, 'templates', 'hooks');
const SCRIPTS_LIB = resolve(REPO_ROOT, 'scripts', 'lib');
const SESSION = 's5962-n2';

// A git project directory, an empty HOME, and the hooks installed with scripts/lib, so that no state of the machine is read.
function setup(): { root: string; dir: string; home: string; stop: string } {
  const root = mkdtempSync(join(tmpdir(), 's5962-n2-stop-'));
  const dir = join(root, 'project');
  const home = join(root, 'home');
  mkdirSync(dir);
  mkdirSync(home);
  spawnSync('git', ['init', '-q', dir], { stdio: 'pipe' });
  const hooksDir = join(root, 'hooks');
  cpSync(TEMPLATE_HOOKS, hooksDir, { recursive: true });
  cpSync(SCRIPTS_LIB, join(hooksDir, 'lib'), { recursive: true });
  return { root, dir, home, stop: join(hooksDir, 'persistent-mode.mjs') };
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
  const lines = String(result.stdout).split('\n').map((line) => line.trim()).filter(Boolean);
  const last = lines[lines.length - 1] ?? '{}';
  return JSON.parse(last) as Record<string, unknown>;
}

const NOW = () => new Date().toISOString();

describe('[D01325, D048-N1] npm-installed Stop hook with an active skill', () => {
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
      const out = runStop(s.stop, s.dir, s.home, false);
      expect(out.continue).not.toBe(false);
      expect(out.decision).toBe('block');
      expect(String(out.reason)).toMatch(/SKILL ACTIVE: plan/);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  }, 90_000);
});
