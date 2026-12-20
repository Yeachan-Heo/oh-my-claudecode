import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hintCommand } from '../hint.js';

describe('omc hint', () => {
  let cwd: string;
  let logs: string[];

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'omc-hint-'));
    logs = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(cwd, { recursive: true, force: true });
  });

  it('refuses add without a --source-ref', async () => {
    await expect(hintCommand([
      'add', '--kind', 'prefer', '--summary', 'Prefer validated outcome evidence.', '--strength', 'medium', '--topic', 'outcome evidence',
    ], cwd)).rejects.toThrow(/source_refs/);
  });

  it('adds, lists, edits and retires a manual hint', async () => {
    await hintCommand([
      'add', '--kind', 'prefer', '--summary', 'Prefer validated outcome evidence.', '--strength', 'medium',
      '--topic', 'outcome evidence', '--source-ref', 'decision:abc123', '--json',
    ], cwd);
    const added = JSON.parse(logs.at(-1) ?? '{}') as { id: string; hint_kind: string; source_refs: string[] };
    expect(added).toMatchObject({ hint_kind: 'prefer', source_refs: ['decision:abc123'] });

    logs = [];
    await hintCommand(['list', '--json'], cwd);
    expect(JSON.parse(logs.at(-1) ?? '[]')).toHaveLength(1);

    await hintCommand(['edit', added.id, '--summary', 'Prefer evidence that was validated.'], cwd);
    logs = [];
    await hintCommand(['list', '--json'], cwd);
    expect(JSON.parse(logs.at(-1) ?? '[]')[0]).toMatchObject({ summary: 'Prefer evidence that was validated.' });

    await hintCommand(['retire', added.id], cwd);
    logs = [];
    await hintCommand(['list', '--json'], cwd);
    expect(JSON.parse(logs.at(-1) ?? '[]')).toEqual([]);
  });
});
