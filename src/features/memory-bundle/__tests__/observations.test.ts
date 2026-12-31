/**
 * Sub-step g: observations and summaries of the events database travel with the bundle and the snapshots.
 */
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryExportCommand, memoryImportCommand, memoryLintCommand } from '../../../cli/commands/memory-bundle.js';
import { memoryBackupRunCommand, memoryRestoreCommand } from '../../../cli/commands/memory-backup.js';
import { parseBackup } from '../../backup/format.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import {
  closeEvents,
  insertObservation,
  insertSummary,
  observationRows,
  openEvents,
  openEventsFile,
  summaryRows,
} from '../../../../scripts/lib/observation-store.mjs';
import { readBundleDir } from '../index.js';
import { tempDir, writeProjectMemory, note } from './test-helpers.js';

/** The events database of a project; the test fails when better-sqlite3 cannot open it. */
function openTestEvents(root: string): NonNullable<ReturnType<typeof openEvents>> {
  const db = openEvents(getOmcRoot(root));
  if (!db) throw new Error('the observation store cannot be opened');
  return db;
}

function seedEvents(root: string): void {
  const db = openTestEvents(root);
  try {
    insertObservation(db, 'session-1', Date.UTC(2026, 11, 3), {
      type: 'discovery', title: 'Found a flaky test', narrative: 'Retries hid the failure.', files: 'tests/a.test.ts', concepts: 'tests',
    });
    insertObservation(db, 'session-1', Date.UTC(2026, 11, 3, 1), {
      type: 'change', title: 'Pinned the clock', narrative: 'Fake timers in the helper.', files: 'tests/helper.ts', concepts: 'tests',
    });
    insertSummary(db, 'session-1', Date.UTC(2026, 11, 3, 2), {
      investigated: 'the test suite', learned: 'retries hide failures', completed: 'pinned the clock', notes: '',
    });
  } finally {
    closeEvents(db);
  }
}

describe('observations in the memory bundle and the snapshots', () => {
  let logged: string[];
  let errored: string[];

  beforeEach(() => {
    logged = [];
    errored = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errored.push(args.map(String).join(' ')); });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exports each observation and summary as a concept file under observations/ and lints the bundle clean', async () => {
    const src = tempDir('omc-obs-src-');
    await writeProjectMemory(src, [note('a note')]);
    seedEvents(src);
    const bundle = join(tempDir('omc-obs-out-'), 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);

    const files = [...readBundleDir(bundle).keys()].filter((path) => path.startsWith('observations/') && path !== 'observations/index.md');
    expect(files).toHaveLength(3);
    const all = files.map((path) => readFileSync(join(bundle, path), 'utf8')).join('\n');
    expect(all).toContain('Found a flaky test');
    expect(all).toContain('retries hide failures');
    expect(await memoryLintCommand(bundle, {})).toBe(0);
  });

  it('adds no masked copy of a row that holds a secret when the bundle is imported into its own project', async () => {
    const src = tempDir('omc-obs-secret-');
    const db = openTestEvents(src);
    try {
      insertObservation(db, 'session-1', Date.UTC(2026, 11, 3), {
        type: 'discovery', title: 'Rotated a key', narrative: 'The key was sk-ant-api03-AAAAAAAAAAAAAAAAAAAA.', files: '', concepts: '',
      });
    } finally {
      closeEvents(db);
    }
    const bundle = join(tempDir('omc-obs-secret-out-'), 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(await memoryImportCommand(bundle, { project: src })).toBe(0);
    const after = openTestEvents(src);
    try {
      expect(observationRows(after, 10)).toHaveLength(1);
    } finally {
      closeEvents(after);
    }
  });

  it('keeps the events database in the snapshot and restores the rows from it', async () => {
    const src = tempDir('omc-obs-backup-');
    seedEvents(src);
    const env = { OMC_MEMORY_BACKUP: '1' } as NodeJS.ProcessEnv;
    expect(await memoryBackupRunCommand({ project: src, env, now: new Date(Date.UTC(2026, 11, 18)) })).toBe(0);

    const snapshotDir = join(getOmcRoot(src), 'backups', 'memory');
    const name = readdirSync(snapshotDir).find((entry) => !entry.startsWith('pre-restore'))!;
    const archive = parseBackup(readFileSync(join(snapshotDir, name), 'utf8'));
    const dbFile = archive.files.find((file) => file.path === 'observations/events.db');
    expect(dbFile).toBeDefined();

    const copy = join(tempDir('omc-obs-copy-'), 'events.db');
    writeFileSync(copy, dbFile!.data);
    const db = openEventsFile(copy, { create: false })!;
    try {
      expect(observationRows(db, 10)).toHaveLength(2);
      expect(summaryRows(db, 10)).toHaveLength(1);
    } finally {
      closeEvents(db);
      rmSync(copy, { force: true });
    }

    const live = openTestEvents(src);
    try {
      insertObservation(live, 'session-2', Date.UTC(2026, 11, 4), {
        type: 'change', title: 'Added after the snapshot', narrative: 'Not in the snapshot.', files: '', concepts: '',
      });
    } finally {
      closeEvents(live);
    }

    expect(await memoryRestoreCommand(name.replace(/\.ndjson$/, ''), { project: src, env, now: new Date(Date.UTC(2026, 11, 19)) })).toBe(0);
    const restored = openTestEvents(src);
    try {
      expect(observationRows(restored, 10)).toHaveLength(2);
      expect(summaryRows(restored, 10)).toHaveLength(1);
    } finally {
      closeEvents(restored);
    }
  });

  it('keeps a full 40-character commit SHA in a stored observation', () => {
    const sha = '3f9c2b7e1a4d8f06c5b2e9d71a3f8c0b6e4d2a95';
    const db = openTestEvents(tempDir('omc-obs-sha-'));
    try {
      insertObservation(db, 'session-1', Date.UTC(2026, 11, 3), {
        type: 'change', title: 'Fixed rollback', narrative: `Commit ${sha} restores it.`, files: '', concepts: '',
      });
      expect(observationRows(db, 10).map((row) => row.narrative)).toEqual([`Commit ${sha} restores it.`]);
    } finally {
      closeEvents(db);
    }
  });

  it('keeps a commit SHA and masks the value of AWS_SECRET_ACCESS_KEY in a stored observation', () => {
    const sha = '3f9c2b7e1a4d8f06c5b2e9d71a3f8c0b6e4d2a95';
    const secret = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
    const db = openTestEvents(tempDir('omc-obs-aws-'));
    try {
      insertObservation(db, 'session-1', Date.UTC(2026, 11, 3), {
        type: 'change', title: 'Rotated AWS key', narrative: `Commit ${sha} restores it. export AWS_SECRET_ACCESS_KEY=${secret}`, files: '', concepts: '',
      });
      const narratives = observationRows(db, 10).map((row) => row.narrative).join('\n');
      expect(narratives).toContain(sha);
      expect(narratives).not.toContain(secret);
    } finally {
      closeEvents(db);
    }
  });

  it('imports observations and summaries into an empty project once and skips them on a second import', async () => {
    const src = tempDir('omc-obs-import-src-');
    seedEvents(src);
    const bundle = join(tempDir('omc-obs-import-out-'), 'B');
    await memoryExportCommand({ project: src, out: bundle });

    const dest = tempDir('omc-obs-import-dest-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    const db = openTestEvents(dest);
    try {
      expect(observationRows(db, 10)).toHaveLength(2);
      expect(summaryRows(db, 10)).toHaveLength(1);
    } finally {
      closeEvents(db);
    }

    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    expect(logged.join('\n')).toContain('unchanged 3');
  });
});
