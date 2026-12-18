/**
 * conflict_list and conflict_resolve (the opt-in `conflict` group): the blocks of a file, numbered at each call, and the
 * resolution of one block that refuses when the block changed since it was listed.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { conflictListTool } from '../conflict-tools.js';

const sandbox = vi.hoisted(() => ({ root: '', restricted: false }));

vi.mock('../../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../lib/worktree-paths.js')>('../../lib/worktree-paths.js');
  return { ...actual, validateWorkingDirectory: vi.fn(() => sandbox.root) };
});

vi.mock('../../lib/security-config.js', async () => {
  const actual = await vi.importActual<typeof import('../../lib/security-config.js')>('../../lib/security-config.js');
  return { ...actual, isToolPathRestricted: vi.fn(() => sandbox.restricted) };
});

const TWO_BLOCKS = [
  'line1',
  '<<<<<<< HEAD',
  'ours a',
  'ours b',
  '=======',
  'theirs a',
  '>>>>>>> feature',
  'middle',
  '<<<<<<< HEAD',
  'ours c',
  '||||||| base',
  'base c',
  '=======',
  'theirs c',
  '>>>>>>> feature',
  'end',
].join('\n');

let base: string;
let outside: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'omc-conflict-tools-')));
  sandbox.root = join(base, 'project');
  outside = join(base, 'outside');
  mkdirSync(sandbox.root);
  mkdirSync(outside);
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

function projectFile(name: string, text: string): string {
  const path = join(sandbox.root, name);
  writeFileSync(path, text);
  return path;
}

function textOf(result: { content: Array<{ type: 'text'; text: string }> }): string {
  return result.content.map((part) => part.text).join('\n');
}

describe('conflict_list', () => {
  it('lists the blocks in order with their line ranges, side sizes and an 8-character hash', async () => {
    const path = projectFile('two.txt', TWO_BLOCKS);
    const result = await conflictListTool.handler({ path });
    expect(result.isError).toBeFalsy();
    const lines = textOf(result).split('\n');
    expect(lines[0]).toBe(`2 unresolved conflicts in ${path}`);
    expect(lines[1]).toMatch(/^#1 L2-7 ours=2 base=none theirs=1 hash=[0-9a-f]{8}$/);
    expect(lines[2]).toMatch(/^#2 L9-15 ours=1 base=1 theirs=1 hash=[0-9a-f]{8}$/);
  });

  it('gives the two blocks different hashes', async () => {
    const result = await conflictListTool.handler({ path: projectFile('hashes.txt', TWO_BLOCKS) });
    const hashes = textOf(result).match(/hash=([0-9a-f]{8})/g) ?? [];
    expect(hashes).toHaveLength(2);
    expect(hashes[0]).not.toBe(hashes[1]);
  });

  it('answers No conflicts for a file without markers', async () => {
    const result = await conflictListTool.handler({ path: projectFile('plain.txt', 'nothing here\n') });
    expect(textOf(result)).toBe('No conflicts');
  });

  it('does not count an opener that is never closed', async () => {
    const result = await conflictListTool.handler({ path: projectFile('open.txt', '<<<<<<< HEAD\nours\n=======\ntheirs\n') });
    expect(textOf(result)).toBe('No conflicts');
  });

  it('refuses a path outside the project when tool paths are restricted', async () => {
    const path = join(outside, 'secret.txt');
    writeFileSync(path, TWO_BLOCKS);
    sandbox.restricted = true;
    try {
      const result = await conflictListTool.handler({ path });
      expect(result.isError).toBe(true);
    } finally {
      sandbox.restricted = false;
    }
  });

  it('is marked read-only', () => {
    expect(conflictListTool.annotations).toEqual({ readOnlyHint: true });
  });

  it('scans at most 10 MB and says so when the file is larger', async () => {
    const head = TWO_BLOCKS.split('\n').slice(0, 7).join('\n');
    const path = projectFile('big.txt', `${head}\n${'y'.repeat(10 * 1024 * 1024 + 1)}`);
    const text = textOf(await conflictListTool.handler({ path }));
    expect(text).toContain('#1 L2-7');
    expect(text).toContain('scan hit the 10 MB cap');
  });
});
