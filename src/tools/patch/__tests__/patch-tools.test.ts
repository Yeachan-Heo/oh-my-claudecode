import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { applyPatchTool, applyPatchUndoTool } from '../../patch-tools.js';
import { buildOptInTools } from '../../opt-in-tools.js';

const sandbox = vi.hoisted(() => ({ root: '', state: '' }));

vi.mock('../../../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/worktree-paths.js')>('../../../lib/worktree-paths.js');
  return {
    ...actual,
    validateWorkingDirectory: vi.fn(() => sandbox.root),
    getOmcRoot: vi.fn(() => sandbox.state),
  };
});

let base: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'omc-patch-tools-')));
  sandbox.root = join(base, 'project');
  sandbox.state = join(base, 'omc');
  mkdirSync(sandbox.root);
  writeFileSync(join(sandbox.root, 'old.txt'), 'gone\n');
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function text(result: { content: Array<{ text: string }> }): string {
  return result.content[0].text;
}

describe('patch group registration', () => {
  it('registers nothing by default', () => {
    expect(buildOptInTools({})).toEqual([]);
  });

  it('registers apply_patch and apply_patch_undo in the patch category when the group is enabled', () => {
    const tools = buildOptInTools({ OMC_ENABLE_TOOLS: 'patch' });
    expect(tools.map((tool) => tool.name)).toEqual(['apply_patch', 'apply_patch_undo']);
    expect(tools.every((tool) => tool.category === 'patch')).toBe(true);
  });

  it('hides the group when OMC_DISABLE_TOOLS names it', () => {
    expect(buildOptInTools({ OMC_ENABLE_TOOLS: 'patch', OMC_DISABLE_TOOLS: 'patch' })).toEqual([]);
  });
});

describe('apply_patch tool', () => {
  it('applies the patch and reports the id, the operations and the files', async () => {
    const result = await applyPatchTool.handler({
      input: ['*** Begin Patch', '*** Add File: a.txt', '+hello', '*** Delete File: old.txt', '*** End Patch'].join('\n'),
    });
    expect(result.isError).toBeUndefined();
    expect(text(result)).toMatch(/^Applied patch [0-9a-f-]{36}: 2 operation\(s\), 2 file\(s\) changed\./);
    expect(text(result)).toContain('  added a.txt');
    expect(text(result)).toContain('  deleted old.txt');
    expect(readFileSync(join(sandbox.root, 'a.txt'), 'utf8')).toBe('hello\n');
  });

  it('returns an error result and writes nothing when a hunk does not match', async () => {
    const result = await applyPatchTool.handler({
      input: ['*** Begin Patch', '*** Add File: a.txt', '+hello', '*** Update File: old.txt', '@@', '-nope', '+x', '*** End Patch'].join('\n'),
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('Failed to find context for hunk 1 in old.txt');
    expect(existsSync(join(sandbox.root, 'a.txt'))).toBe(false);
  });

  it('refuses a path inside .git with an error result', async () => {
    const result = await applyPatchTool.handler({
      input: ['*** Begin Patch', '*** Add File: .git/hooks/x', '+y', '*** End Patch'].join('\n'),
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('inside .git');
  });
});

describe('apply_patch_undo tool', () => {
  it('restores the files of the patch with the id that apply_patch returned', async () => {
    const applied = await applyPatchTool.handler({
      input: ['*** Begin Patch', '*** Add File: a.txt', '+hello', '*** Delete File: old.txt', '*** End Patch'].join('\n'),
    });
    const id = /Applied patch ([0-9a-f-]{36})/.exec(text(applied))?.[1] ?? '';
    const undone = await applyPatchUndoTool.handler({ id });
    expect(undone.isError).toBeUndefined();
    expect(text(undone)).toContain('Restored 2 file(s)');
    expect(existsSync(join(sandbox.root, 'a.txt'))).toBe(false);
    expect(readFileSync(join(sandbox.root, 'old.txt'), 'utf8')).toBe('gone\n');
  });

  it('returns an error result for an id that names no record', async () => {
    const result = await applyPatchUndoTool.handler({ id: '00000000-0000-4000-8000-000000000000' });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('No patch record with id');
  });

  it.skipIf(process.platform === 'win32')('refuses to undo an added file that was replaced by a symlink and leaves its target intact', async () => {
    const applied = await applyPatchTool.handler({
      input: ['*** Begin Patch', '*** Add File: a.txt', '+hello', '*** End Patch'].join('\n'),
    });
    const id = /Applied patch ([0-9a-f-]{36})/.exec(text(applied))?.[1] ?? '';
    writeFileSync(join(sandbox.root, 'target.txt'), 'hello\n');
    rmSync(join(sandbox.root, 'a.txt'));
    symlinkSync('target.txt', join(sandbox.root, 'a.txt'));

    const result = await applyPatchUndoTool.handler({ id });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('symbolic link');
    expect(readFileSync(join(sandbox.root, 'target.txt'), 'utf8')).toBe('hello\n');
    expect(lstatSync(join(sandbox.root, 'a.txt')).isSymbolicLink()).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('refuses to undo through a parent directory replaced by a symlink', async () => {
    mkdirSync(join(sandbox.root, 'dir'));
    const applied = await applyPatchTool.handler({
      input: ['*** Begin Patch', '*** Add File: dir/added.txt', '+hello', '*** End Patch'].join('\n'),
    });
    const id = /Applied patch ([0-9a-f-]{36})/.exec(text(applied))?.[1] ?? '';
    renameSync(join(sandbox.root, 'dir'), join(sandbox.root, 'moved'));
    mkdirSync(join(sandbox.root, 'other-dir'));
    writeFileSync(join(sandbox.root, 'other-dir', 'added.txt'), 'hello\n');
    symlinkSync('other-dir', join(sandbox.root, 'dir'));

    const result = await applyPatchUndoTool.handler({ id });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/recorded location/);
    expect(readFileSync(join(sandbox.root, 'other-dir', 'added.txt'), 'utf8')).toBe('hello\n');
    expect(readFileSync(join(sandbox.root, 'moved', 'added.txt'), 'utf8')).toBe('hello\n');
    // The record of this patch is still there, so it can be undone later: its manifest, not the directory above it.
    const project = createHash('sha256').update(sandbox.root).digest('hex');
    expect(existsSync(join(sandbox.state, 'state', 'patch-undo', project, id, 'manifest.json'))).toBe(true);
  });

  it('keeps undo records of sibling repositories apart when they share one state root', async () => {
    const first = sandbox.root;
    const second = join(base, 'sibling');
    mkdirSync(second);
    writeFileSync(join(second, 'a.txt'), 'hello\n');
    const applied = await applyPatchTool.handler({
      input: ['*** Begin Patch', '*** Add File: a.txt', '+hello', '*** End Patch'].join('\n'),
    });
    const id = /Applied patch ([0-9a-f-]{36})/.exec(text(applied))?.[1] ?? '';

    sandbox.root = second;
    const siblingUndo = await applyPatchUndoTool.handler({ id });
    expect(siblingUndo.isError).toBe(true);
    expect(text(siblingUndo)).toContain('No patch record with id');
    expect(readFileSync(join(second, 'a.txt'), 'utf8')).toBe('hello\n');

    sandbox.root = first;
    const originalUndo = await applyPatchUndoTool.handler({ id });
    expect(originalUndo.isError).toBeUndefined();
    expect(existsSync(join(first, 'a.txt'))).toBe(false);
  });
});
