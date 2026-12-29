import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReplanHint } from '../../../scripts/lib/replan-hints.mjs';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { ultragoalDecisionsPath } from '../../ultragoal/artifacts.js';
import { hintCommand } from '../hint.js';

/** A human_reward row as `omc ultragoal reward apply` appends it, dated now so that the hint is active. */
function writeReward(path: string, previewId: string, reward: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const row = {
    decision_kind: 'human_reward',
    goal_id: 'G001-first',
    target_ref: new Date().toISOString(),
    decision: 'rated',
    reward,
    reason_summary: 'validated outcome evidence was clear',
    preview_id: previewId,
    ts: new Date().toISOString(),
  };
  writeFileSync(path, `${JSON.stringify(row)}\n`);
}

describe('omc hint', () => {
  let cwd: string;
  let logs: string[];
  let errors: string[];

  beforeEach(() => {
    cwd = mkdtempSync(join(homedir(), 'omc-hint-'));
    execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe', windowsHide: true });
    logs = [];
    errors = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(cwd, { recursive: true, force: true });
  });

  it('refuses add without a --source-ref', async () => {
    await expect(hintCommand([
      'add', '--kind', 'prefer', '--summary', 'Prefer validated outcome evidence.', '--strength', 'medium',
    ], cwd)).rejects.toThrow(/source_refs/);
  });

  it('adds, lists, edits and retires a manual hint', async () => {
    await hintCommand([
      'add', '--kind', 'prefer', '--summary', 'Prefer validated outcome evidence.', '--strength', 'medium',
      '--source-ref', 'decision:abc123', '--json',
    ], cwd);
    const added = JSON.parse(logs.at(-1) ?? '{}') as { id: string; hint_kind: string; source_refs: string[] };
    expect(added).toMatchObject({ hint_kind: 'prefer', source_refs: ['decision:abc123'] });

    logs = [];
    await hintCommand(['list', '--json'], cwd);
    expect(JSON.parse(logs.at(-1) ?? '[]')).toHaveLength(1);

    await hintCommand(['edit', added.id, '--summary', 'Prefer evidence that was validated.'], cwd);
    logs = [];
    await hintCommand(['list', '--json'], cwd);
    expect(JSON.parse(logs.at(-1) ?? '[]')[0]).toMatchObject({ summary: 'Prefer evidence that was validated.' });

    await hintCommand(['retire', added.id], cwd);
    logs = [];
    await hintCommand(['list', '--json'], cwd);
    expect(JSON.parse(logs.at(-1) ?? '[]')).toEqual([]);
  });

  it('with two plans, reads the derived hints of the plan named by --plan-id and manages manual hints without it', async () => {
    mkdirSync(join(getOmcRoot(cwd), 'ultragoal', 'plans', 'plan-b'), { recursive: true });
    writeReward(ultragoalDecisionsPath(cwd, 'plan-a'), 'abc123', 4);

    await hintCommand([
      'add', '--kind', 'avoid', '--summary', 'Avoid unbounded refactors.', '--source-ref', 'decision:manual', '--json',
    ], cwd);
    const manual = JSON.parse(logs.at(-1) ?? '{}') as { id: string };

    logs = [];
    await hintCommand(['list', '--json'], cwd);
    expect((JSON.parse(logs.at(-1) ?? '[]') as ReplanHint[]).map((hint) => hint.id)).toEqual([manual.id]);
    expect(errors.join('\n')).toContain('--plan-id');

    logs = [];
    await hintCommand(['list', '--json', '--plan-id', 'plan-a'], cwd);
    expect((JSON.parse(logs.at(-1) ?? '[]') as ReplanHint[]).map((hint) => hint.id).sort()).toEqual(['decision:abc123', manual.id].sort());

    await expect(hintCommand(['list', '--plan-id', 'bad id'], cwd)).rejects.toThrow(/Invalid --plan-id/);
    await expect(hintCommand(['edit', 'decision:abc123', '--plan-id', 'plan-a', '--summary', 'Changed.'], cwd))
      .rejects.toThrow(/derived/i);

    await hintCommand(['edit', manual.id, '--summary', 'Avoid bounded refactors.'], cwd);
    await hintCommand(['retire', 'decision:abc123', '--plan-id', 'plan-a'], cwd);
    logs = [];
    await hintCommand(['list', '--json', '--plan-id', 'plan-a'], cwd);
    expect((JSON.parse(logs.at(-1) ?? '[]') as ReplanHint[]).map((hint) => hint.id)).toEqual([manual.id]);

    await hintCommand(['retire', manual.id], cwd);
    logs = [];
    await hintCommand(['list', '--json'], cwd);
    expect(JSON.parse(logs.at(-1) ?? '[]')).toEqual([]);
  });

  it('writes and reads the state of the git root from a subdirectory, as the hook does', async () => {
    const sub = join(cwd, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    writeReward(ultragoalDecisionsPath(cwd), 'legacy1', 4);

    await hintCommand(['add', '--kind', 'avoid', '--summary', 'Avoid churn.', '--source-ref', 'decision:sub', '--json'], sub);
    const manual = JSON.parse(logs.at(-1) ?? '{}') as { id: string };

    expect(existsSync(join(getOmcRoot(cwd), 'state', 'replan-hints.json'))).toBe(true);
    expect(existsSync(join(sub, '.omc'))).toBe(false);

    logs = [];
    await hintCommand(['list', '--json'], sub);
    expect((JSON.parse(logs.at(-1) ?? '[]') as ReplanHint[]).map((hint) => hint.id).sort()).toEqual(['decision:legacy1', manual.id].sort());
  });

  it('reads the git root from a subdirectory when OMC_STATE_DIR moves the state root', async () => {
    const stateDir = mkdtempSync(join(homedir(), 'omc-hint-state-'));
    vi.stubEnv('OMC_STATE_DIR', stateDir);
    try {
      const sub = join(cwd, 'app');
      mkdirSync(sub);
      writeReward(ultragoalDecisionsPath(cwd), 'central1', 4);

      await hintCommand(['add', '--kind', 'avoid', '--summary', 'Avoid churn.', '--source-ref', 'decision:sub', '--json'], sub);
      const manual = JSON.parse(logs.at(-1) ?? '{}') as { id: string };
      expect(getOmcRoot(cwd).startsWith(stateDir)).toBe(true);

      logs = [];
      await hintCommand(['list', '--json'], sub);
      expect((JSON.parse(logs.at(-1) ?? '[]') as ReplanHint[]).map((hint) => hint.id).sort()).toEqual(['decision:central1', manual.id].sort());
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
