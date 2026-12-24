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
});
