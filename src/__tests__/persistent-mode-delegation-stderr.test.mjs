import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import process from 'node:process';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// A bridge that exits 0 without printing anything: delegation has no usable output.
const SILENT_BRIDGE = 'process.exit(0);\n';

let shared = '';
const created = [];

beforeAll(() => {
  shared = mkdtempSync(join(tmpdir(), 'persistent-mode-delegation-stderr-'));
  cpSync(join(REPO_ROOT, 'scripts'), join(shared, 'scripts'), { recursive: true });
  mkdirSync(join(shared, 'bridge'), { recursive: true });
  writeFileSync(join(shared, 'bridge', 'cli.cjs'), SILENT_BRIDGE);
  // Empty PATH dir: the `omc-cli` fallback candidate cannot be found.
  mkdirSync(join(shared, 'empty-bin'), { recursive: true });
});

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
  rmSync(shared, { recursive: true, force: true });
});

function makeProject() {
  const dir = mkdtempSync(join(tmpdir(), 'persistent-mode-delegation-stderr-project-'));
  created.push(dir);
  const home = join(dir, 'home');
  const project = join(dir, 'project');
  mkdirSync(join(home, 'config'), { recursive: true });
  mkdirSync(project, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: project });
  return { home, project };
}

// Ralph active and a reviewer verification pending, so the re-entrant Stop asks the bridge.
function writePendingReviewer(f, sessionId) {
  const dir = join(f.project, '.omc', 'state', 'sessions', sessionId);
  mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(join(dir, 'ralph-state.json'), JSON.stringify({ active: true, session_id: sessionId, project_path: f.project, started_at: now, last_checked_at: now, iteration: 1, max_iterations: 100, prompt: 'finish' }));
  writeFileSync(join(dir, 'ralph-verification-state.json'), JSON.stringify({ pending: true, completion_claim: 'done', verification_attempts: 0, max_verification_attempts: 3, requested_at: now, critic_mode: 'architect', request_id: 'req-1', original_task: 'finish' }));
}

function runStop(f, sessionId) {
  const env = {
    ...process.env,
    HOME: f.home,
    USERPROFILE: f.home,
    CLAUDE_CONFIG_DIR: join(f.home, 'config'),
    OMC_STATE_DIR: '',
    OMC_PERSISTENT_MODE_TIMEOUT_MS: '8000',
    PATH: join(shared, 'empty-bin'),
  };
  delete env.Path;
  return spawnSync(process.execPath, [join(shared, 'scripts', 'persistent-mode.mjs')], {
    cwd: f.project,
    input: JSON.stringify({ hook_event_name: 'Stop', session_id: sessionId, cwd: f.project, stop_hook_active: true }),
    encoding: 'utf8',
    timeout: 60000,
    env,
  });
}

describe('persistent-mode: a failed bridge delegation is reported on stderr', () => {
  it('prints one line on stderr and keeps the stdout a JSON hook answer', () => {
    const f = makeProject();
    const sessionId = 'delegation-stderr';
    writePendingReviewer(f, sessionId);
    const result = runStop(f, sessionId);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toMatch(/\[omc persistent-mode\] bridge delegation failed \(.+\); reviewer gate skipped/);
    expect(() => JSON.parse(result.stdout.trim())).not.toThrow();
  }, 90000);
});
