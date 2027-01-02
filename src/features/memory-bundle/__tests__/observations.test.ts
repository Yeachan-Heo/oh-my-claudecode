/**
 * Sub-step g: observations and summaries of the events database travel with the bundle and the snapshots.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryExportCommand, memoryImportCommand, memoryLintCommand } from '../../../cli/commands/memory-bundle.js';
import { memoryBackupRunCommand, memoryRestoreCommand } from '../../../cli/commands/memory-backup.js';
import { parseBackup } from '../../backup/format.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { setOffRecord } from '../../../../scripts/lib/off-record-gate.mjs';
import {
  closeEvents,
  deleteSessionSummary,
  eventsDbPath,
  insertObservation,
  insertSummary,
  observationRows,
  openEvents,
  openEventsFile,
  summaryRows,
  upsertExtract,
} from '../../../../scripts/lib/observation-store.mjs';
import { collectElements } from '../collect.js';
import { importMemoryBundle } from '../import.js';
import { readBundleDir } from '../index.js';
import { tempDir, writeProjectMemory, note } from './test-helpers.js';

/** The connection behind an events database, for a bulk insert in one transaction. */
type BulkDb = {
  prepare(sql: string): { run(...params: unknown[]): unknown };
  transaction(fn: () => void): () => void;
};

/** The events database of a project; the test fails when better-sqlite3 cannot open it. */
function openTestEvents(root: string): NonNullable<ReturnType<typeof openEvents>> {
  const db = openEvents(getOmcRoot(root));
  if (!db) throw new Error('the observation store cannot be opened');
  return db;
}

/** The text of the observation and summary files of a bundle folder. */
function observationTexts(bundle: string): string[] {
  return [...readBundleDir(bundle)]
    .filter(([path]) => path.startsWith('observations/') && path !== 'observations/index.md')
    .map(([, text]) => text);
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
    vi.unstubAllEnvs();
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

  it('leaves out a session switched off-record after its export, and the next export removes it from the bundle', async () => {
    const jev = tempDir('omc-obs-off-jev-');
    vi.stubEnv('OMC_JEV_LOG_DIR', jev);
    const src = tempDir('omc-obs-off-src-');
    seedEvents(src);
    const db = openTestEvents(src);
    try {
      insertSummary(db, 'session-2', Date.UTC(2026, 11, 4), {
        investigated: 'the deploy script', learned: 'the cache is shared', completed: 'documented it', notes: '',
      });
    } finally {
      closeEvents(db);
    }
    const bundle = join(tempDir('omc-obs-off-out-'), 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(observationTexts(bundle).join('\n')).toContain('Found a flaky test');

    setOffRecord({ sessionId: 'session-1', offRecord: true }, { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: jev });
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const after = observationTexts(bundle);
    expect(after.join('\n')).not.toContain('Found a flaky test');
    expect(after.join('\n')).not.toContain('retries hide failures');
    expect(after).toHaveLength(1);
    expect(after[0]).toContain('the cache is shared');
  });

  it('leaves out the observations and summaries of a session whose off-record marker cannot be read', async () => {
    const jev = tempDir('omc-obs-unreadable-jev-');
    vi.stubEnv('OMC_JEV_LOG_DIR', jev);
    // A file where the marker folder belongs: the marker cannot be read, so the session counts as off-record.
    writeFileSync(join(jev, 'off-record'), '');
    const src = tempDir('omc-obs-unreadable-src-');
    seedEvents(src);
    const bundle = join(tempDir('omc-obs-unreadable-out-'), 'B');

    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const exported = observationTexts(bundle).join('\n');
    expect(exported).not.toContain('Found a flaky test');
    expect(exported).not.toContain('retries hide failures');
  });

  it('does not let the rows of an off-record session use up the row limit of the export', async () => {
    const jev = tempDir('omc-obs-limit-jev-');
    vi.stubEnv('OMC_JEV_LOG_DIR', jev);
    setOffRecord({ sessionId: 'session-off', offRecord: true }, { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: jev });
    const src = tempDir('omc-obs-limit-src-');
    const db = openTestEvents(src);
    try {
      // The oldest row is on record. The 100 thousand off-record rows after it fill the limit of the export if they are counted.
      insertObservation(db, 'session-on', Date.UTC(2026, 0, 1), {
        type: 'change', title: 'Oldest on-record row', narrative: 'Kept.', files: '', concepts: '',
      });
      const raw = db as unknown as BulkDb;
      const insert = raw.prepare('INSERT INTO observations (session, ts, type, title, narrative, files, concepts) VALUES (?, ?, ?, ?, ?, ?, ?)');
      raw.transaction(() => {
        for (let i = 0; i < 100_000; i++) insert.run('session-off', Date.UTC(2026, 0, 2) + i, 'change', 'Off-record row', 'Off-record.', '', '');
      })();
    } finally {
      closeEvents(db);
    }
    const elements = await collectElements(src, { masked: false });
    expect(elements.filter((element) => element.kind === 'observation').map((element) => element.meta.session)).toEqual(['session-on']);
  }, 30_000);

  it('keeps the extract of a session on this computer: an export does not carry it', async () => {
    const src = tempDir('omc-obs-extract-src-');
    const db = openTestEvents(src);
    try {
      insertObservation(db, 'session-1', Date.UTC(2026, 11, 3), {
        type: 'change', title: 'Kept observation', narrative: 'Exported.', files: '', concepts: '',
      });
      expect(upsertExtract(db, 'session-extract', Date.UTC(2026, 11, 5), '/work/project', 'Raw extract text that stays local.')).toBe(true);
    } finally {
      closeEvents(db);
    }
    const bundle = join(tempDir('omc-obs-extract-out-'), 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const exported = observationTexts(bundle).join('\n');
    expect(exported).toContain('Exported.');
    expect(exported).not.toContain('Raw extract text');
  });

  it('does not restore the summary of a deleted session on import, and counts and names the refusal', async () => {
    const src = tempDir('omc-obs-deleted-src-');
    seedEvents(src);
    const bundle = join(tempDir('omc-obs-deleted-out-'), 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);

    const dest = tempDir('omc-obs-deleted-dest-');
    const db = openTestEvents(dest);
    try {
      insertSummary(db, 'session-1', Date.UTC(2026, 11, 3, 2), {
        investigated: 'the test suite', learned: 'retries hide failures', completed: 'pinned the clock', notes: '',
      });
      deleteSessionSummary(db, 'session-1');
    } finally {
      closeEvents(db);
    }

    const report = await importMemoryBundle({ projectRoot: dest, files: readBundleDir(bundle) });
    expect(report.written).toBe(2);
    expect(report.unchanged).toBe(0);
    expect(report.warnings.join('\n')).toContain('1 summaries were not imported');
    expect(report.warnings.join('\n')).toContain('session-1');
    const after = openTestEvents(dest);
    try {
      expect(summaryRows(after, 10)).toHaveLength(0);
      expect(observationRows(after, 10)).toHaveLength(2);
    } finally {
      closeEvents(after);
    }
  });
});

/** A repository with one commit, and a linked worktree of it, both under `base`. */
function linkedWorktreeOf(base: string): { main: string; linked: string } {
  const main = join(base, 'main');
  const linked = join(base, 'linked');
  const identity = { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com' };
  execFileSync('git', ['init', '-q', main]);
  execFileSync('git', ['-C', main, 'commit', '-q', '--allow-empty', '-m', 'init'], { env: identity });
  execFileSync('git', ['-C', main, 'worktree', 'add', '-q', '-b', 'linked', linked]);
  return { main, linked };
}

/** Adds one observation to the events database of a project, in the .omc of its checkout (getOmcRoot). */
function seedObservation(root: string, title: string): void {
  const db = openTestEvents(root);
  try {
    insertObservation(db, 'session-1', Date.UTC(2026, 11, 3), { type: 'change', title, narrative: `${title}.`, files: '', concepts: '' });
  } finally {
    closeEvents(db);
  }
}

describe('observations of a linked worktree under OMC_MEMORY=1', () => {
  let base: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-obs-linked-')));
    mkdirSync(join(base, 'home'));
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(base, { recursive: true, force: true });
  });

  it('exports the observations of the main worktree from a linked worktree, and not the rows of the linked worktree', async () => {
    const { main, linked } = linkedWorktreeOf(base);
    seedObservation(main, 'Seen in main');
    seedObservation(linked, 'Only in linked');
    const bundle = join(base, 'bundle');
    expect(await memoryExportCommand({ project: linked, out: bundle })).toBe(0);

    const exported = observationTexts(bundle).join('\n');
    expect(exported).toContain('Seen in main');
    expect(exported).not.toContain('Only in linked');
  });

  it('imports observations into the database of the main worktree, and the undo of the import removes them', async () => {
    const { main, linked } = linkedWorktreeOf(base);
    seedObservation(main, 'Seen in main');
    const source = join(base, 'source');
    execFileSync('git', ['init', '-q', source]);
    seedObservation(source, 'Imported from source');
    const bundle = join(base, 'bundle');
    expect(await memoryExportCommand({ project: source, out: bundle })).toBe(0);

    const env = { OMC_MEMORY: '1', OMC_MEMORY_BACKUP: '1' } as NodeJS.ProcessEnv;
    expect(await memoryBackupRunCommand({ project: linked, env, now: new Date(Date.UTC(2026, 11, 18)) })).toBe(0);
    const snapshot = readdirSync(join(getOmcRoot(main), 'backups', 'memory')).find((name) => !name.startsWith('pre-restore'))!;

    expect(await memoryImportCommand(bundle, { project: linked })).toBe(0);
    const imported = openTestEvents(main);
    try {
      expect(observationRows(imported, 10).map((row) => row.title)).toEqual(expect.arrayContaining(['Seen in main', 'Imported from source']));
    } finally {
      closeEvents(imported);
    }
    expect(existsSync(eventsDbPath(getOmcRoot(linked)))).toBe(false);

    expect(await memoryRestoreCommand(snapshot.replace(/\.ndjson$/, ''), { project: linked, env, wholeSet: true, now: new Date(Date.UTC(2026, 11, 19)) })).toBe(0);
    const restored = openTestEvents(main);
    try {
      expect(observationRows(restored, 10).map((row) => row.title)).toEqual(['Seen in main']);
    } finally {
      closeEvents(restored);
    }
  });
});
