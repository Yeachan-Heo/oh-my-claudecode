/**
 * Restore of a snapshot taken in another project: refused with both project identifiers, taken over with the other-project option.
 */
import { copyFileSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryRestoreCommand } from '../../../cli/commands/memory-backup.js';
import { loadProjectMemory } from '../../../hooks/project-memory/storage.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { parseBackup } from '../../backup/index.js';
import { eventsDbPath } from '../../../../scripts/lib/observation-store.mjs';
import { runMemoryBackup, snapshotDir } from '../backup.js';
import { note, tempDir, writeProjectMemory, writeText } from './test-helpers.js';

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

  it('restores the skills and the events database of a project moved to another path', async () => {
    const from = tempDir('omc-moved-from-');
    await writeProjectMemory(from, [note('written before the move')]);
    writeText(join(from, '.omc', 'skills', 'review.md'), 'skill v1\n');
    writeText(eventsDbPath(getOmcRoot(from)), 'events v1\n');
    const snap = runMemoryBackup({ projectRoot: from, now: new Date('2026-12-20T10:00:00.000Z') });

    const moved = join(tempDir('omc-moved-parent-'), 'project');
    renameSync(from, moved);
    writeText(join(moved, '.omc', 'skills', 'review.md'), 'skill v2\n');
    writeText(eventsDbPath(getOmcRoot(moved)), 'events v2\n');

    expect(await memoryRestoreCommand(snap.name, { project: moved, otherProject: true })).toBe(0);
    expect(readFileSync(join(moved, '.omc', 'skills', 'review.md'), 'utf8')).toBe('skill v1\n');
    expect(readFileSync(eventsDbPath(getOmcRoot(moved)), 'utf8')).toBe('events v1\n');
    expect((await loadProjectMemory(moved))?.customNotes.map((entry) => entry.content)).toEqual(['written before the move']);
  });
});
