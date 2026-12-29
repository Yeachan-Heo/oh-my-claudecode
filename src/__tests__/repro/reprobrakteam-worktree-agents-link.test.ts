// Reproduces D06085: installWorktreeRootAgents writes the generated worker overlay with writeFileSync
// to <worktree>/AGENTS.md. When AGENTS.md is a link to CLAUDE.md, that write changes the user's
// CLAUDE.md. Expected correct behavior: CLAUDE.md keeps its content whatever the overlay path does.
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { installWorktreeRootAgents } from '../../team/git-worktree.js';
import { teamOmcRoot } from '../../team/state-paths.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('reprobrakteam D06085: worktree root AGENTS.md overlay', () => {
  it('does not write the overlay through an AGENTS.md link into the user’s CLAUDE.md', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'omc-d06085-')));
    roots.push(root);
    const repoRoot = join(root, 'repo');
    mkdirSync(repoRoot, { recursive: true });
    // A git repository gives the fixture its own .omc root instead of the one shared by every non-git directory under HOME.
    execFileSync('git', ['init', '-q'], { cwd: repoRoot, stdio: 'ignore' });
    const worktreePath = join(teamOmcRoot(repoRoot), 'worktrees', 'worker-1');
    mkdirSync(worktreePath, { recursive: true });
    const claudePath = join(worktreePath, 'CLAUDE.md');
    writeFileSync(claudePath, 'USER RULES\n', 'utf-8');
    symlinkSync('CLAUDE.md', join(worktreePath, 'AGENTS.md'));

    installWorktreeRootAgents('team-d06085', 'worker-1', repoRoot, worktreePath, 'OVERLAY\n');

    expect(readFileSync(claudePath, 'utf-8')).toBe('USER RULES\n');
  });
});
