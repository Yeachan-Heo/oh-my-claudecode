/**
 * conflict_list and conflict_resolve (the opt-in `conflict` group): the blocks of a file, numbered at each call, and the
 * resolution of one block that refuses when the block changed since it was listed.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { conflictListTool, conflictResolveTool } from '../conflict-tools.js';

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

/** The hash conflict_list reports for block `number` of `path`. */
async function hashOf(path: string, number: number): Promise<string> {
  const line = textOf(await conflictListTool.handler({ path })).split('\n').find((row) => row.startsWith(`#${number} `));
  const hash = line?.match(/hash=([0-9a-f]{8})$/)?.[1];
  if (!hash) throw new Error(`no hash for block ${number}`);
  return hash;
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
    const path = projectFile('hashes.txt', TWO_BLOCKS);
    expect(await hashOf(path, 1)).not.toBe(await hashOf(path, 2));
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

describe('conflict_resolve', () => {
  it('takes theirs for block 1 and leaves block 2 as it was', async () => {
    const path = projectFile('take-theirs.txt', TWO_BLOCKS);
    const hash = await hashOf(path, 1);
    const result = await conflictResolveTool.handler({ path, block: 1, hash, take: 'theirs' });
    expect(result.isError).toBeFalsy();
    expect(readFileSync(path, 'utf8')).toBe(
      ['line1', 'theirs a', 'middle', '<<<<<<< HEAD', 'ours c', '||||||| base', 'base c', '=======', 'theirs c', '>>>>>>> feature', 'end'].join('\n'),
    );
    expect(textOf(result)).toContain('Unresolved conflicts left: 1');
  });

  it('takes both sides with take both', async () => {
    const path = projectFile('take-both.txt', TWO_BLOCKS);
    await conflictResolveTool.handler({ path, block: 2, hash: await hashOf(path, 2), take: 'both' });
    expect(readFileSync(path, 'utf8')).toContain('line1\n<<<<<<< HEAD\nours a\nours b\n=======\ntheirs a\n>>>>>>> feature\nmiddle\nours c\ntheirs c\nend');
  });

  it('refuses a hash that does not match the block and leaves the file unchanged', async () => {
    const path = projectFile('bad-hash.txt', TWO_BLOCKS);
    const result = await conflictResolveTool.handler({ path, block: 1, hash: '00000000', take: 'ours' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('conflict_list');
    expect(readFileSync(path, 'utf8')).toBe(TWO_BLOCKS);
  });

  it('refuses a block number that does not exist', async () => {
    const path = projectFile('no-block.txt', TWO_BLOCKS);
    const result = await conflictResolveTool.handler({ path, block: 3, hash: '00000000', take: 'ours' });
    expect(result.isError).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(TWO_BLOCKS);
  });

  it('refuses take base on a 2-way block', async () => {
    const path = projectFile('base-2way.txt', TWO_BLOCKS);
    const result = await conflictResolveTool.handler({ path, block: 1, hash: await hashOf(path, 1), take: 'base' });
    expect(result.isError).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(TWO_BLOCKS);
  });

  it('refuses when both take and content are sent, or neither', async () => {
    const path = projectFile('both-args.txt', TWO_BLOCKS);
    const hash = await hashOf(path, 1);
    expect((await conflictResolveTool.handler({ path, block: 1, hash, take: 'ours', content: 'x' })).isError).toBe(true);
    expect((await conflictResolveTool.handler({ path, block: 1, hash })).isError).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(TWO_BLOCKS);
  });

  it('expands @ours and @theirs tokens in content and passes other lines through', async () => {
    const path = projectFile('tokens.txt', TWO_BLOCKS);
    await conflictResolveTool.handler({ path, block: 1, hash: await hashOf(path, 1), content: '// keep both\n@ours\n@theirs' });
    expect(readFileSync(path, 'utf8').split('\n').slice(0, 6)).toEqual(['line1', '// keep both', 'ours a', 'ours b', 'theirs a', 'middle']);
  });

  it('keeps CRLF line endings after a resolution', async () => {
    const crlf = 'a\r\n<<<<<<< HEAD\r\nours\r\n=======\r\ntheirs\r\n>>>>>>> feature\r\nb\r\n';
    const path = projectFile('crlf.txt', crlf);
    const result = await conflictResolveTool.handler({ path, block: 1, hash: await hashOf(path, 1), take: 'ours' });
    expect(result.isError).toBeFalsy();
    expect(readFileSync(path, 'utf8')).toBe('a\r\nours\r\nb\r\n');
  });

  it('keeps the mode of the file', async () => {
    const path = projectFile('mode.txt', TWO_BLOCKS);
    chmodSync(path, 0o755);
    await conflictResolveTool.handler({ path, block: 1, hash: await hashOf(path, 1), take: 'ours' });
    expect(statSync(path).mode & 0o777).toBe(0o755);
  });

  it('keeps a symbolic link a link and writes the new text into its target', async () => {
    const target = projectFile('target.txt', TWO_BLOCKS);
    const link = join(sandbox.root, 'link.txt');
    symlinkSync(target, link);
    const result = await conflictResolveTool.handler({ path: link, block: 1, hash: await hashOf(link, 1), take: 'ours' });
    expect(result.isError).toBeFalsy();
    expect(statSync(link).isFile()).toBe(true);
    expect(readFileSync(target, 'utf8').split('\n')[1]).toBe('ours a');
  });

  it('refuses a path outside the project before it writes, with the real hash of the block', async () => {
    // The hash is the real one, so only the project-root check can refuse the write.
    const path = join(outside, 'elsewhere.txt');
    writeFileSync(path, TWO_BLOCKS);
    const result = await conflictResolveTool.handler({ path, block: 1, hash: await hashOf(path, 1), take: 'ours' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('outside the project root');
    expect(readFileSync(path, 'utf8')).toBe(TWO_BLOCKS);
  });

  it('refuses a symbolic link inside the project whose target is outside it', async () => {
    const target = join(outside, 'via-link.txt');
    writeFileSync(target, TWO_BLOCKS);
    const link = join(sandbox.root, 'outside-link.txt');
    symlinkSync(target, link);
    const result = await conflictResolveTool.handler({ path: link, block: 1, hash: await hashOf(link, 1), take: 'ours' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('outside the project root');
    expect(readFileSync(target, 'utf8')).toBe(TWO_BLOCKS);
  });

  it('refuses a file that is not valid UTF-8 and leaves its bytes unchanged', async () => {
    // 0xB1 is 'ą' in ISO-8859-2; it is not a UTF-8 sequence, so writing the text back would change the byte.
    const path = join(sandbox.root, 'latin2.c');
    const bytes = Buffer.concat([Buffer.from(`${TWO_BLOCKS}\n`, 'utf8'), Buffer.from([0xb1, 0x0a])]);
    writeFileSync(path, bytes);
    const result = await conflictResolveTool.handler({ path, block: 1, hash: await hashOf(path, 1), take: 'ours' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('not valid UTF-8');
    expect(readFileSync(path).equals(bytes)).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)('refuses a read-only file and leaves no temporary file behind', async () => {
    const path = projectFile('read-only.txt', TWO_BLOCKS);
    const hash = await hashOf(path, 1);
    chmodSync(path, 0o444);
    try {
      const result = await conflictResolveTool.handler({ path, block: 1, hash, take: 'ours' });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('read-only');
      expect(readFileSync(path, 'utf8')).toBe(TWO_BLOCKS);
      expect(readdirSync(sandbox.root).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    } finally {
      chmodSync(path, 0o644);
    }
  });

  it('is marked destructive', () => {
    expect(conflictResolveTool.annotations).toEqual({ destructiveHint: true });
  });
});
