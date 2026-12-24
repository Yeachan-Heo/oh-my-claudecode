import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { applyWorkspaceEdit, lspApplyEnabled } from '../apply-edit.js';
import type { WorkspaceEdit } from '../client.js';

let root: string;
let outside: string;
let savedSwitch: string | undefined;

function uriOf(path: string): string {
  return pathToFileURL(path).href;
}

function edit(path: string, range: [number, number, number, number], newText: string): WorkspaceEdit {
  return {
    changes: {
      [uriOf(path)]: [{
        range: { start: { line: range[0], character: range[1] }, end: { line: range[2], character: range[3] } },
        newText,
      }],
    },
  };
}

const noOpenDocuments = () => undefined;

beforeEach(() => {
  // realpath: on macOS tmpdir() is a link (/var -> /private/var), and the apply compares real paths.
  root = realpathSync(mkdtempSync(join(tmpdir(), 'omc-lsp-apply-')));
  outside = realpathSync(mkdtempSync(join(tmpdir(), 'omc-lsp-outside-')));
  savedSwitch = process.env.OMC_LSP_APPLY;
  delete process.env.OMC_LSP_APPLY;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
  if (savedSwitch === undefined) delete process.env.OMC_LSP_APPLY;
  else process.env.OMC_LSP_APPLY = savedSwitch;
});

describe('lspApplyEnabled', () => {
  it('is on only for OMC_LSP_APPLY=1', () => {
    expect(lspApplyEnabled()).toBe(false);
    process.env.OMC_LSP_APPLY = 'true';
    expect(lspApplyEnabled()).toBe(false);
    process.env.OMC_LSP_APPLY = '1';
    expect(lspApplyEnabled()).toBe(true);
  });
});

describe('applyWorkspaceEdit', () => {
  it('applies a rename across two files and reports files and edits', () => {
    const a = join(root, 'a.ts');
    const b = join(root, 'b.ts');
    writeFileSync(a, 'const foo = 1;\n');
    writeFileSync(b, 'foo();\nfoo();\n');
    const workspaceEdit: WorkspaceEdit = {
      changes: {
        [uriOf(a)]: [{ range: { start: { line: 0, character: 6 }, end: { line: 0, character: 9 } }, newText: 'bar' }],
        [uriOf(b)]: [
          { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: 'bar' },
          { range: { start: { line: 1, character: 0 }, end: { line: 1, character: 3 } }, newText: 'bar' },
        ],
      },
    };

    const result = applyWorkspaceEdit(workspaceEdit, { workspaceRoot: root, openText: noOpenDocuments });

    expect(result.files).toHaveLength(2);
    expect(result.edits).toBe(3);
    expect(readFileSync(a, 'utf-8')).toBe('const bar = 1;\n');
    expect(readFileSync(b, 'utf-8')).toBe('bar();\nbar();\n');
  });

  it('applies documentChanges with a null document version', () => {
    const a = join(root, 'a.ts');
    writeFileSync(a, 'let x = 1;\n');
    const workspaceEdit: WorkspaceEdit = {
      documentChanges: [{
        textDocument: { uri: uriOf(a), version: null } as { uri: string },
        edits: [{ range: { start: { line: 0, character: 4 }, end: { line: 0, character: 5 } }, newText: 'y' }],
      }],
    };

    applyWorkspaceEdit(workspaceEdit, { workspaceRoot: root, openText: noOpenDocuments });

    expect(readFileSync(a, 'utf-8')).toBe('let y = 1;\n');
  });

  it('refuses a file outside the root and writes nothing', () => {
    const a = join(root, 'a.ts');
    const x = join(outside, 'x.ts');
    writeFileSync(a, 'foo\n');
    writeFileSync(x, 'foo\n');
    const workspaceEdit: WorkspaceEdit = {
      changes: {
        [uriOf(a)]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: 'bar' }],
        [uriOf(x)]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: 'bar' }],
      },
    };

    expect(() => applyWorkspaceEdit(workspaceEdit, { workspaceRoot: root, openText: noOpenDocuments }))
      .toThrow(/refused: .*outside/);
    expect(readFileSync(a, 'utf-8')).toBe('foo\n');
    expect(readFileSync(x, 'utf-8')).toBe('foo\n');
  });

  it('refuses a path that does not exist under the root', () => {
    const missing = join('/etc', 'omc-lsp-apply-missing-x');
    expect(() => applyWorkspaceEdit(edit(missing, [0, 0, 0, 1], 'x'), { workspaceRoot: root, openText: noOpenDocuments }))
      .toThrow(/refused/);
  });

  it('applies to a file under a workspace root that is itself a link, with the edit URI under the link', () => {
    const real = join(root, 'proj');
    mkdirSync(real);
    const linkedRoot = join(root, 'proj-link');
    symlinkSync(real, linkedRoot);
    const a = join(real, 'a.ts');
    writeFileSync(a, 'foo\n');
    const viaLink = join(linkedRoot, 'a.ts');

    const result = applyWorkspaceEdit(edit(viaLink, [0, 0, 0, 3], 'bar'), { workspaceRoot: linkedRoot, openText: noOpenDocuments });

    expect(result.files).toEqual([a]);
    expect(readFileSync(a, 'utf-8')).toBe('bar\n');
  });

  it('refuses a symlink under the root that points outside it', () => {
    const target = join(outside, 'target.ts');
    writeFileSync(target, 'foo\n');
    const link = join(root, 'link.ts');
    symlinkSync(target, link);

    expect(() => applyWorkspaceEdit(edit(link, [0, 0, 0, 3], 'bar'), { workspaceRoot: root, openText: noOpenDocuments }))
      .toThrow(/refused: .*outside/);
    expect(readFileSync(target, 'utf-8')).toBe('foo\n');
  });

  it('refuses resource operations: create, rename and delete', () => {
    for (const kind of ['create', 'rename', 'delete']) {
      const workspaceEdit = { documentChanges: [{ kind, uri: uriOf(join(root, 'n.ts')) }] } as unknown as WorkspaceEdit;
      expect(() => applyWorkspaceEdit(workspaceEdit, { workspaceRoot: root, openText: noOpenDocuments }))
        .toThrow(/refused: .*not supported/);
    }
  });

  it('refuses a file that is not UTF-8 (Windows-1250 bytes) and leaves it unchanged', () => {
    const a = join(root, 'a.txt');
    // "ś" is 0x9C in Windows-1250 and a lone continuation byte in UTF-8.
    const bytes = Buffer.from([0x66, 0x6f, 0x6f, 0x20, 0x9c, 0x0a]);
    writeFileSync(a, bytes);

    expect(() => applyWorkspaceEdit(edit(a, [0, 0, 0, 3], 'bar'), { workspaceRoot: root, openText: noOpenDocuments }))
      .toThrow(/not UTF-8/);
    expect(readFileSync(a)).toEqual(bytes);
  });

  it('refuses overlapping ranges and writes nothing', () => {
    const a = join(root, 'a.ts');
    writeFileSync(a, 'abcdef\n');
    const workspaceEdit: WorkspaceEdit = {
      changes: {
        [uriOf(a)]: [
          { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }, newText: 'X' },
          { range: { start: { line: 0, character: 2 }, end: { line: 0, character: 5 } }, newText: 'Y' },
        ],
      },
    };

    expect(() => applyWorkspaceEdit(workspaceEdit, { workspaceRoot: root, openText: noOpenDocuments }))
      .toThrow(/overlapping/);
    expect(readFileSync(a, 'utf-8')).toBe('abcdef\n');
  });

  it('refuses a file that changed on disk after the server read it, and writes nothing', () => {
    const a = join(root, 'a.ts');
    const b = join(root, 'b.ts');
    writeFileSync(a, 'foo\n');
    writeFileSync(b, 'foo\n');
    const serverCopies: Record<string, string> = { [a]: 'foo\n', [b]: 'old\n' };

    expect(() => applyWorkspaceEdit({
      changes: {
        [uriOf(a)]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: 'bar' }],
        [uriOf(b)]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: 'bar' }],
      },
    }, { workspaceRoot: root, openText: (path) => serverCopies[path] }))
      .toThrow(/refused: changed since the language server read it: .*b\.ts/);
    expect(readFileSync(a, 'utf-8')).toBe('foo\n');
    expect(readFileSync(b, 'utf-8')).toBe('foo\n');
  });

  it('uses CRLF line boundaries for positions', () => {
    const a = join(root, 'a.ts');
    writeFileSync(a, 'one\r\nfoo\r\nthree\r\n');

    applyWorkspaceEdit(edit(a, [1, 0, 1, 3], 'bar'), { workspaceRoot: root, openText: noOpenDocuments });

    expect(readFileSync(a, 'utf-8')).toBe('one\r\nbar\r\nthree\r\n');
  });

  it.skipIf(process.platform === 'win32')('keeps the file mode of the edited file', () => {
    const a = join(root, 'run.ts');
    writeFileSync(a, 'foo\n');
    chmodSync(a, 0o755);

    applyWorkspaceEdit(edit(a, [0, 0, 0, 3], 'bar'), { workspaceRoot: root, openText: noOpenDocuments });

    expect(readFileSync(a, 'utf-8')).toBe('bar\n');
    expect(statSync(a).mode & 0o777).toBe(0o755);
  });

  it('writes an empty edit list as no change', () => {
    const a = join(root, 'a.ts');
    writeFileSync(a, 'foo\n');

    const result = applyWorkspaceEdit({ changes: { [uriOf(a)]: [] } }, { workspaceRoot: root, openText: noOpenDocuments });

    expect(result).toEqual({ files: [], edits: 0 });
    expect(readFileSync(a, 'utf-8')).toBe('foo\n');
  });

  it('refuses a negative or NaN character and writes nothing', () => {
    const a = join(root, 'a.ts');
    const b = join(root, 'b.ts');
    writeFileSync(a, 'const a = 1;\nconst b = 2;\n');
    writeFileSync(b, 'const a = 1;\n');

    expect(() => applyWorkspaceEdit({
      changes: {
        [uriOf(a)]: [{ range: { start: { line: 1, character: -13 }, end: { line: 1, character: 0 } }, newText: 'WIPED\n' }],
      },
    }, { workspaceRoot: root, openText: noOpenDocuments })).toThrow(/refused/);
    expect(() => applyWorkspaceEdit({
      changes: {
        [uriOf(b)]: [{ range: { start: { line: 0, character: NaN }, end: { line: 0, character: NaN } }, newText: 'CORRUPT:' }],
      },
    }, { workspaceRoot: root, openText: noOpenDocuments })).toThrow(/refused/);
    expect(readFileSync(a, 'utf-8')).toBe('const a = 1;\nconst b = 2;\n');
    expect(readFileSync(b, 'utf-8')).toBe('const a = 1;\n');
  });

  it('reads only documentChanges when both changes and documentChanges are present', () => {
    const a = join(root, 'a.ts');
    writeFileSync(a, 'const a = 1;\n');
    const insert = { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: 'import x;\n' };

    const result = applyWorkspaceEdit({
      changes: { [uriOf(a)]: [insert] },
      documentChanges: [{ textDocument: { uri: uriOf(a) }, edits: [insert] }],
    }, { workspaceRoot: root, openText: noOpenDocuments });

    expect(result.edits).toBe(1);
    expect(readFileSync(a, 'utf-8')).toBe('import x;\nconst a = 1;\n');
  });

  it('applies changes when documentChanges is an empty array', () => {
    const a = join(root, 'a.ts');
    writeFileSync(a, 'const a = 1;\n');
    const insert = { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: 'import x;\n' };

    const result = applyWorkspaceEdit({
      changes: { [uriOf(a)]: [insert] },
      documentChanges: [],
    }, { workspaceRoot: root, openText: noOpenDocuments });

    expect(result.edits).toBe(1);
    expect(readFileSync(a, 'utf-8')).toBe('import x;\nconst a = 1;\n');
  });

  it('applies two documentChanges entries for one file in order, each on the text the previous one left', () => {
    const a = join(root, 'a.ts');
    writeFileSync(a, 'foo\n');

    const result = applyWorkspaceEdit({
      documentChanges: [
        {
          textDocument: { uri: uriOf(a) },
          edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: 'import x;\n' }],
        },
        {
          textDocument: { uri: uriOf(a) },
          edits: [{ range: { start: { line: 1, character: 0 }, end: { line: 1, character: 3 } }, newText: 'bar' }],
        },
      ],
    }, { workspaceRoot: root, openText: noOpenDocuments });

    expect(result.edits).toBe(2);
    expect(readFileSync(a, 'utf-8')).toBe('import x;\nbar\n');
  });

  it('applies two documentChanges entries that replace the same range one after the other', () => {
    const a = join(root, 'a.ts');
    writeFileSync(a, 'foo\n');
    const replace = (newText: string) => ({
      textDocument: { uri: uriOf(a) },
      edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText }],
    });

    const result = applyWorkspaceEdit({ documentChanges: [replace('bar'), replace('baz')] }, { workspaceRoot: root, openText: noOpenDocuments });

    expect(result.edits).toBe(2);
    expect(readFileSync(a, 'utf-8')).toBe('baz\n');
  });
});
