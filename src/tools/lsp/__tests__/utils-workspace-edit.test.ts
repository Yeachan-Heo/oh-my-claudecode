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

describe('malformed workspace edit entries are refused', () => {
  const asEdit = (documentChanges: unknown[]) => ({ documentChanges }) as unknown as WorkspaceEdit;

  it('refuses a rename without newUri', () => {
    const edit = asEdit([{ kind: 'rename', oldUri: 'file:///a.ts' }]);
    expect(() => formatWorkspaceEdit(edit)).toThrow(/malformed rename/);
  });

  it('refuses a rename without oldUri', () => {
    const edit = asEdit([{ kind: 'rename', newUri: 'file:///b.ts' }]);
    expect(() => formatWorkspaceEdit(edit)).toThrow(/malformed rename/);
  });

  it('refuses a create without uri', () => {
    const edit = asEdit([{ kind: 'create' }]);
    expect(() => formatWorkspaceEdit(edit)).toThrow(/malformed create/);
  });

  it('refuses a text entry without textDocument', () => {
    const edit = asEdit([{ edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: 'y' }] }]);
    expect(() => formatWorkspaceEdit(edit)).toThrow(/malformed document change/);
  });

  it('refuses a text entry without edits when counting', () => {
    const edit = asEdit([{ textDocument: { uri: 'file:///x.ts' } }]);
    expect(() => countEdits(edit)).toThrow(/malformed document change/);
  });
});
