/**
 * Sync when the import of one device's bundle throws: that device is rejected, the other device is still imported.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memorySyncCommand } from '../../../cli/commands/memory-bundle.js';
import { loadProjectMemory } from '../../../hooks/project-memory/storage.js';
import { importMemoryBundle } from '../import.js';
import { note, tempDir, writeProjectMemory } from './test-helpers.js';

vi.mock('../import.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../import.js')>();
  return { ...actual, importMemoryBundle: vi.fn(actual.importMemoryBundle) };
});

import { symlinkSync } from 'node:fs';

describe('omc memory sync when the import of one bundle throws', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects the device whose import throws with exit 2 and still imports the other device', async () => {
    const shared = tempDir('omc-sync-fail-shared-');
    const a = tempDir('omc-sync-fail-a-');
    const b = tempDir('omc-sync-fail-b-');
    await writeProjectMemory(a, [note('note from A')]);
    await writeProjectMemory(b, [note('note from B')]);
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared, push: true })).toBe(0);

    const c = tempDir('omc-sync-fail-c-');
    vi.mocked(importMemoryBundle).mockRejectedValueOnce(new Error('disk full'));
    expect(await memorySyncCommand({ project: c, dir: shared, pull: true })).toBe(2);
    // The first device in folder order fails, the second one is imported: exactly one of the two notes arrives.
    expect((await loadProjectMemory(c))?.customNotes ?? []).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('skips a dangling link in the sync folder and imports the device beside it', async () => {
    const shared = tempDir('omc-sync-dangling-shared-');
    const a = tempDir('omc-sync-dangling-a-');
    const c = tempDir('omc-sync-dangling-c-');
    await writeProjectMemory(a, [note('note from A')]);
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
    // The target does not exist, so statSync on the link throws ENOENT.
    symlinkSync(`${shared}-brak`, `${shared}/zerwane`);
    expect(await memorySyncCommand({ project: c, dir: shared, pull: true })).toBe(0);
    expect((await loadProjectMemory(c))?.customNotes ?? []).toHaveLength(1);
  });
});
