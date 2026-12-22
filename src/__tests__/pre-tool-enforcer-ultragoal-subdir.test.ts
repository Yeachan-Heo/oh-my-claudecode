/**
 * The /goal guard of ultragoal in scripts/pre-tool-enforcer.mjs, run from a git subdirectory. The plan is created by
 * createUltragoalPlan from that subdirectory, so the hook must read the plan and the terminal state at the git root.
 * Each case runs the real hook script in a temporary repository.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { createUltragoalPlan } from '../ultragoal/artifacts.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PRE_HOOK = join(ROOT, 'scripts', 'pre-tool-enforcer.mjs');
const SESSION = 'ultragoal-subdir-s1';
const CONTROL_SESSION = 'ultragoal-subdir-control';
const DONE_SESSION = 'ultragoal-subdir-done';

describe('ultragoal /goal guard run from a git subdirectory (pre-tool-enforcer.mjs)', () => {
  let root: string;
  let repo: string;
  let subdir: string;
  let home: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ultragoal-subdir-guard-')));
    repo = join(root, 'repo');
    subdir = join(repo, 'pkg', 'sub');
    home = join(root, 'home');
    mkdirSync(subdir, { recursive: true });
    mkdirSync(home, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    writeFileSync(join(subdir, 'notes.md'), '# notes\n');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });

  async function createPlanFromSubdir(): Promise<void> {
    await createUltragoalPlan(subdir, {
      brief: 'Anchor the ultragoal state at the git root',
      goals: [
        { title: 'Anchor state', objective: 'Anchor the state readers at the git root' },
        { title: 'Test anchor', objective: 'Cover the anchor with tests' },
      ],
    });
  }

  const planPath = () => join(repo, '.omc', 'ultragoal', 'goals.json');
  const readPlan = () => JSON.parse(readFileSync(planPath(), 'utf8'));

  function writeUltragoalState(session: string): void {
    const now = new Date().toISOString();
    const dir = join(repo, '.omc', 'state', 'sessions', session);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'ultragoal-state.json'), JSON.stringify({
      active: true,
      current_phase: 'executing',
      session_id: session,
      started_at: now,
      updated_at: now,
      last_checked_at: now,
    }));
  }

  function hookEnv(): NodeJS.ProcessEnv {
    return {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(root, 'config'),
      CLAUDE_CONFIG_DIR: join(root, 'claude'),
      NODE_NO_WARNINGS: '1',
      OMC_DISABLE_MULTIREPO: '1',
      OMC_PRE_TOOL_ADVISORY_COOLDOWN_MS: '0',
      OMC_JEV_LOG_DIR: join(root, 'jev-log'),
    };
  }

  // A Read of a file in the subdirectory: no other guard applies to it, so the verdict is the /goal guard's.
  function runGuard(session: string, extra: Record<string, unknown> = {}): { decision: string; reason: string } {
    const result = spawnSync(process.execPath, [PRE_HOOK], {
      input: JSON.stringify({
        hook_event_name: 'PreToolUse',
        tool_name: 'Read',
        tool_input: { file_path: join(subdir, 'notes.md') },
        tool_use_id: `toolu_${session}`,
        session_id: session,
        permission_mode: 'default',
        cwd: subdir,
        ...extra,
      }),
      cwd: subdir,
      env: hookEnv(),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60000,
    });
    expect(result.status, result.stderr).toBe(0);
    const text = result.stdout.trim();
    let json: any = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = JSON.parse(text.split('\n').filter(Boolean).pop() ?? 'null');
      }
    }
    return {
      decision: json?.hookSpecificOutput?.permissionDecision ?? 'allow',
      reason: String(json?.hookSpecificOutput?.permissionDecisionReason ?? ''),
    };
  }

  it('denies an active /goal that does not match the plan created from a subdirectory', async () => {
    await createPlanFromSubdir();
    writeUltragoalState(SESSION);

    const result = runGuard(SESSION, { goal: { objective: 'Refactor the logging module', status: 'active' } });

    expect(result.decision).toBe('deny');
    expect(result.reason).toContain('[ULTRAGOAL /GOAL REQUIRED]');
    expect(result.reason).toContain('appears unrelated');
    // The expected objective came from the plan at the git root, not the empty placeholder.
    expect(result.reason).not.toContain('<record one in');
  });

  it('lets a call through when the active /goal matches the plan created from a subdirectory', async () => {
    await createPlanFromSubdir();
    writeUltragoalState(SESSION);
    const objective = readPlan().claudeObjective;
    expect(typeof objective).toBe('string');

    const result = runGuard(SESSION, { goal: { objective, status: 'active' } });

    expect(result.decision).toBe('allow');
  });

  it('recognises a completed plan created from a subdirectory as terminal and does not block', async () => {
    await createPlanFromSubdir();

    // Control: the plan is still open and no /goal is visible, so the guard denies.
    writeUltragoalState(CONTROL_SESSION);
    const control = runGuard(CONTROL_SESSION);
    expect(control.decision).toBe('deny');
    expect(control.reason).toContain('no active Claude /goal snapshot was visible');

    // Every goal complete: the plan is terminal, the guard is not active and the same call passes.
    const plan = readPlan();
    for (const goal of plan.goals) goal.status = 'complete';
    writeFileSync(planPath(), JSON.stringify(plan));
    writeUltragoalState(DONE_SESSION);

    expect(runGuard(DONE_SESSION).decision).toBe('allow');
  });
});
