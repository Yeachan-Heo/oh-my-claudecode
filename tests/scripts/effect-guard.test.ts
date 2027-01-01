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
    ['mv -t /tmp/moved .omc'],
    ['mv --target-directory=/tmp/moved .omc'],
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

describe('effect guard with effect state, wrapped commands and directories that hold the journal', () => {
  function setup(): { root: string; omc: string } {
    const root = join(dir, 'repo');
    const omc = join(root, '.omc');
    writeRules(omc);
    return { root, omc };
  }

  it.each([['rm -rf .'], ['rm -rf ..'], ['find . -delete'], ['mv . /tmp/moved']])(
    'refuses %s, a removal or move of a directory that holds the journal',
    (command) => {
      const { root, omc } = setup();
      expect(evaluateEffectGuard('Bash', { command }, omc, root)?.reason, command).toContain('holds the effect journal');
    },
  );

  it.each([['mv x ..'], ['rm -rf dist'], ['cp -r . /tmp/copy']])(
    'allows %s, which removes or moves nothing that holds the journal',
    (command) => {
      const { root, omc } = setup();
      expect(evaluateEffectGuard('Bash', { command }, omc, root), command).toBeUndefined();
    },
  );

  it.each([
    ['git clean -fdx'],
    ['command git clean -fdx'],
    ['env git clean -fdx'],
    ['sudo git clean -fdx'],
    ['cd . && git clean -fdx'],
    ['bash -c "git clean -fdx"'],
    ['git clean -fdx -e node_modules'],
    ['git clean -fdxe .env'],
    ['git clean -fdx --exclude node_modules'],
  ])('refuses %s, a whole-tree cleanup behind a wrapper, a cd, a shell script or an exclude pattern', (command) => {
    const { root, omc } = setup();
    expect(evaluateEffectGuard('Bash', { command }, omc, root)?.reason, command).toContain('cleans the whole working tree');
  });

  it.each([['git clean -fdx -e x build'], ['git clean -fdx -- -e']])(
    'allows %s, a cleanup of a named path, where a word after -- is a path and not a flag',
    (command) => {
      const { root, omc } = setup();
      expect(evaluateEffectGuard('Bash', { command }, omc, root), command).toBeUndefined();
    },
  );

  it.each([['bash -c "cd inner && rm -rf .omc"'], ['bash -lc "cd inner && rm -rf .omc"'], ['sh -ec "cd inner && rm -rf .omc"']])(
    'reads the script of a combined shell option: %s removes the .omc that holds state in the directory it changes into',
    (command) => {
      const root = join(dir, 'repo');
      writeRules(join(root, 'inner', '.omc'));
      expect(evaluateEffectGuard('Bash', { command }, join(root, '.omc'), root)?.reason, command).toContain('remove an effect journal record');
    },
  );

  it('reads a journal path only through a system read verb; a ./ program is no read verb', () => {
    const { root, omc } = setup();
    expect(evaluateEffectGuard('Bash', { command: '/bin/cat .omc/state/effects/x 2>/dev/null' }, omc, root)).toBeUndefined();
    expect(evaluateEffectGuard('Bash', { command: './cat .omc/state/effects/x 2>/dev/null' }, omc, root)?.reason).toContain('effect journal record');
  });

  it('allows the removal of an .omc with no effect state, though the project has state', () => {
    const { root, omc } = setup();
    const other = join(dir, 'other', '.omc');
    mkdirSync(other, { recursive: true });
    for (const command of [`rm -rf ${other}`, 'rm -rf ../other/.omc']) {
      expect(evaluateEffectGuard('Bash', { command }, omc, root), command).toBeUndefined();
    }
  });
});
