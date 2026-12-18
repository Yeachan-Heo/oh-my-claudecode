import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentTreeBinding } from '../tree-binding.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

describe('currentTreeBinding', () => {
  let repo: string;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'omc-tree-binding-'));
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'owner@example.com');
    git(repo, 'config', 'user.name', 'Owner');
    writeFileSync(join(repo, 'a.ts'), 'export const a = 1;\n');
    git(repo, 'add', 'a.ts');
    git(repo, 'commit', '-q', '-m', 'init');
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('returns the HEAD commit and a dirty hash for a clean tree', () => {
    const binding = currentTreeBinding(repo, 1200);
    expect(binding.head).toBe(git(repo, 'rev-parse', 'HEAD'));
    expect(binding.dirtyHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes the dirty hash when a tracked file is edited again', () => {
    writeFileSync(join(repo, 'a.ts'), 'export const a = 2;\n');
    const first = currentTreeBinding(repo, 1200).dirtyHash;
    writeFileSync(join(repo, 'a.ts'), 'export const a = 3;\n');
    const second = currentTreeBinding(repo, 1200).dirtyHash;
    expect(first).not.toBeNull();
    expect(second).not.toBe(first);
  });

  it('changes the dirty hash when the content of an untracked file changes', () => {
    writeFileSync(join(repo, 'b.ts'), 'export const b = 1;\n');
    const first = currentTreeBinding(repo, 1200).dirtyHash;
    writeFileSync(join(repo, 'b.ts'), 'export const b = 2;\n');
    const second = currentTreeBinding(repo, 1200).dirtyHash;
    expect(second).not.toBe(first);
  });

  it('covers a binary change of a tracked file', () => {
    writeFileSync(join(repo, 'image.bin'), Buffer.from([0, 1, 2, 3]));
    git(repo, 'add', 'image.bin');
    git(repo, 'commit', '-q', '-m', 'binary');
    const clean = currentTreeBinding(repo, 1200).dirtyHash;
    writeFileSync(join(repo, 'image.bin'), Buffer.from([0, 1, 2, 4]));
    expect(currentTreeBinding(repo, 1200).dirtyHash).not.toBe(clean);
  });

  it('ignores files under .omc', () => {
    const clean = currentTreeBinding(repo, 1200).dirtyHash;
    mkdirSync(join(repo, '.omc', 'ultragoal'), { recursive: true });
    writeFileSync(join(repo, '.omc', 'ultragoal', 'ledger.jsonl'), '{"event":"x"}\n');
    expect(currentTreeBinding(repo, 1200).dirtyHash).toBe(clean);
  });

  it('moves the head after a commit', () => {
    const before = currentTreeBinding(repo, 1200).head;
    writeFileSync(join(repo, 'a.ts'), 'export const a = 9;\n');
    git(repo, 'commit', '-q', '-am', 'next');
    expect(currentTreeBinding(repo, 1200).head).not.toBe(before);
  });

  it('returns null head and dirty hash outside a git repository', () => {
    const plain = mkdtempSync(join(tmpdir(), 'omc-tree-binding-plain-'));
    try {
      expect(currentTreeBinding(plain, 1200)).toEqual({ head: null, dirtyHash: null });
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('returns a null dirty hash when the budget is already spent', () => {
    expect(currentTreeBinding(repo, 0).dirtyHash).toBeNull();
  });
});
