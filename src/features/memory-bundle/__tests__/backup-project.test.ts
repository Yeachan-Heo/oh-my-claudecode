/**
 * Restore of a snapshot taken in another project: refused with both project identifiers, taken over with the other-project option.
 */
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryRestoreCommand } from '../../../cli/commands/memory-backup.js';
import { loadProjectMemory } from '../../../hooks/project-memory/storage.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { parseBackup } from '../../backup/index.js';
import { runMemoryBackup, snapshotDir } from '../backup.js';
import { note, tempDir, writeProjectMemory } from './test-helpers.js';

describe('omc memory restore of a snapshot taken in another project', () => {
  let errored: string[];

  beforeEach(() => {
    errored = [];
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errored.push(args.map(String).join(' ')); });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refuses the snapshot and names both project identifiers, and restores it with --other-project', async () => {
    const a = tempDir('omc-restore-from-a-');
    const b = tempDir('omc-restore-into-b-');
    await writeProjectMemory(a, [note('written in A')]);
    await writeProjectMemory(b, [note('written in B')]);
    const snap = runMemoryBackup({ projectRoot: a, now: new Date('2026-12-20T10:00:00.000Z') });
    const takenIn = parseBackup(readFileSync(snap.path, 'utf8')).header.projectId;
    mkdirSync(snapshotDir(getOmcRoot(b)), { recursive: true });
    copyFileSync(snap.path, join(snapshotDir(getOmcRoot(b)), `${snap.name}.ndjson`));

    expect(await memoryRestoreCommand(snap.name, { project: b })).toBe(1);
    expect(errored.join('\n')).toContain(takenIn);
    expect(errored.join('\n')).toContain('--other-project');
    expect((await loadProjectMemory(b))?.customNotes.map((entry) => entry.content)).toEqual(['written in B']);

    expect(await memoryRestoreCommand(snap.name, { project: b, otherProject: true })).toBe(0);
    expect((await loadProjectMemory(b))?.customNotes.map((entry) => entry.content)).toEqual(['written in A']);
  });
});
