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

describe('effect guard, the .omc and its journal without effect state', () => {
  function setup(): { root: string; omc: string } {
    const root = join(dir, 'repo');
    mkdirSync(root, { recursive: true });
    return { root, omc: join(root, '.omc') };
  }

  it.each([
    ['a move of a file into the journal', 'mv /tmp/f .omc/state/effects'],
    ['a copy of a journal into the state directory', 'cp -r /tmp/f/effects .omc/state/'],
    ['a move of a directory onto the state directory', 'mv /tmp/s .omc/state'],
    ['a tar extraction into the journal', 'tar -xf /tmp/x.tar -C .omc/state/effects'],
    ['an rsync into the journal', 'rsync -a /tmp/f/ .omc/state/effects/'],
    ['a link into the journal', 'ln -s /tmp/f .omc/state/effects'],
    ['a find that copies into the journal', 'find /tmp/f -exec cp {} .omc/state/effects \\;'],
  ])('refuses %s', (_label, command) => {
    const { root, omc } = setup();
    expect(evaluateEffectGuard('Bash', { command }, omc, root)?.reason, command).toContain('no effect state exists');
  });

  it.each([
    ['rm -rf .omc'],
    ['rm -rf .omc/state'],
    ['rmdir .omc/state/effects'],
    ['mv .omc /tmp/moved'],
    ['mv .omc/state/effects /tmp/moved'],
    ['ls .omc > /tmp/listing'],
  ])('allows %s, a removal, a move out or a read of the journal, with no effect state', (command) => {
    const { root, omc } = setup();
    expect(evaluateEffectGuard('Bash', { command }, omc, root), command).toBeUndefined();
  });

  it('refuses the removal of the .omc once effect state exists', () => {
    const { root, omc } = setup();
    writeRules(omc);
    expect(evaluateEffectGuard('Bash', { command: 'rm -rf .omc' }, omc, root)?.reason).toContain('remove an effect journal record');
  });
});
