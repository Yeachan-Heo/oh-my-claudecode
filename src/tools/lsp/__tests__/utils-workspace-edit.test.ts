import { describe, expect, it } from 'vitest';
import type { WorkspaceEdit } from '../client.js';
import { countEdits, formatWorkspaceEdit, uriToPath } from '../utils.js';

describe('workspace edits with resource operations', () => {
  const resourceEdit = {
    documentChanges: [
      { kind: 'rename', oldUri: 'file:///a.ts', newUri: 'file:///b.ts' },
      { kind: 'create', uri: 'file:///new.ts' },
      { kind: 'delete', uri: 'file:///old.ts' },
    ],
  } as unknown as WorkspaceEdit;

  it('formats create, rename and delete entries without throwing', () => {
    expect(formatWorkspaceEdit(resourceEdit)).toBe([
      `rename: ${uriToPath('file:///a.ts')} -> ${uriToPath('file:///b.ts')}`,
      `create: ${uriToPath('file:///new.ts')}`,
      `delete: ${uriToPath('file:///old.ts')}`,
    ].join('\n'));
  });

  it('counts resource operations as files without text edits', () => {
    expect(countEdits(resourceEdit)).toEqual({ files: 3, edits: 0 });
  });

  it('counts text edits next to resource operations', () => {
    const edit = {
      documentChanges: [
        {
          textDocument: { uri: 'file:///x.ts' },
          edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: 'y' }],
        },
        { kind: 'create', uri: 'file:///n.ts' },
      ],
    } as unknown as WorkspaceEdit;
    expect(countEdits(edit)).toEqual({ files: 2, edits: 1 });
    expect(formatWorkspaceEdit(edit)).toContain(`create: ${uriToPath('file:///n.ts')}`);
  });
});
