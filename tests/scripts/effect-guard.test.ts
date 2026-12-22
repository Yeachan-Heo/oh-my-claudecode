import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { evaluateEffectGuard } from '../../scripts/lib/effect-guard.mjs';

const RELEASE_RULE = { tool: 'Bash', match: 'gh release create', effect_kind: 'release' };

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'effect-guard-unit-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeRules(omc: string): void {
  mkdirSync(omc, { recursive: true });
  writeFileSync(join(omc, 'effect-accept.json'), JSON.stringify([RELEASE_RULE]));
}

describe('effect guard roots of a team worker worktree', () => {
  it('does not count the .omc that holds the worker worktree, so a cleanup inside it passes', () => {
    const project = join(dir, 'repo');
    const projectOmc = join(project, '.omc');
    writeRules(projectOmc);
    const worker = join(projectOmc, 'team', 't1', 'worktrees', 'w1');
    mkdirSync(worker, { recursive: true });
    const workerOmc = join(worker, '.omc');

    for (const command of ['git clean -fdx', 'rm -rf .omc']) {
      expect(evaluateEffectGuard('Bash', { command }, workerOmc, worker), command).toBeUndefined();
    }
  });

  it('still refuses the whole-tree cleanup from the project that holds the rules file', () => {
    const project = join(dir, 'repo');
    const projectOmc = join(project, '.omc');
    writeRules(projectOmc);

    const denied = evaluateEffectGuard('Bash', { command: 'git clean -fdx' }, projectOmc, project);
    expect(denied?.reason).toContain('cleans the whole working tree');
  });
});
