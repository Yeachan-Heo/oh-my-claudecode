/**
 * Restore of a snapshot taken in another project: refused with both project identifiers, taken over with the other-project option.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryBackupRunCommand, memoryRestoreCommand } from '../../../cli/commands/memory-backup.js';
import { loadProjectMemory } from '../../../hooks/project-memory/storage.js';
import { globalWikiDir } from '../../../hooks/wiki/memory-index.js';
import { MEMORY_STORES } from '../../memory/stores.js';
import { checkoutIdentity } from '../../../lib/memory-location.js';
import { getOmcRoot, getProjectIdentifier } from '../../../lib/worktree-paths.js';
import { encodeBackup, parseBackup } from '../../backup/index.js';
import { closeEvents, eventsDbPath, insertObservation, observationRows, openEventsFile } from '../../../../scripts/lib/observation-store.mjs';
import { listSnapshotFiles, restoreMemoryBackup, runMemoryBackup, runMemoryBackupIfDue, snapshotDir, snapshotName } from '../backup.js';
import { libraryBackupDir, listLibraryBackups } from '../library-backup.js';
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

describe('memory snapshots: retention by checkout, and a linked worktree moved by mv', () => {
  let base: string;
  let savedMemory: string | undefined;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-backup-checkout-')));
    mkdirSync(join(base, 'home'));
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
    vi.stubEnv('OMC_HOME', join(base, 'omc-home'));
    savedMemory = process.env.OMC_MEMORY;
    delete process.env.OMC_MEMORY;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (savedMemory === undefined) delete process.env.OMC_MEMORY;
    else process.env.OMC_MEMORY = savedMemory;
    rmSync(base, { recursive: true, force: true });
  });

  function git(cwd: string, ...args: string[]): void {
    execFileSync('git', args, {
      cwd,
      stdio: 'ignore',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'OMC test',
        GIT_AUTHOR_EMAIL: 'omc-test@example.invalid',
        GIT_COMMITTER_NAME: 'OMC test',
        GIT_COMMITTER_EMAIL: 'omc-test@example.invalid',
        GIT_CONFIG_GLOBAL: join(base, 'home', 'gitconfig'),
        GIT_CONFIG_SYSTEM: join(base, 'home', 'gitconfig-system'),
        GIT_CEILING_DIRECTORIES: dirname(base),
      },
    });
  }

  /** A project with one snapshot taken in its main worktree on 2026-12-01, and the header of that snapshot to plant others with. */
  function projectWithSnapshot(): { project: string; omc: string; header: ReturnType<typeof parseBackup>['header'] } {
    const project = join(base, 'project');
    mkdirSync(project);
    git(project, 'init', '-q');
    const first = runMemoryBackup({ projectRoot: project, now: new Date('2026-12-01T10:00:00.000Z'), env: retainThree() });
    return { project, omc: getOmcRoot(project), header: parseBackup(readFileSync(first.path, 'utf8')).header };
  }

  function retainThree(): NodeJS.ProcessEnv {
    return { ...process.env, OMC_MEMORY_BACKUP_RETAIN: '3' };
  }

  /** The checkout of each snapshot in the folder, newest first. */
  function checkoutsOf(omc: string): Array<string | undefined> {
    return listSnapshotFiles(omc).map((snapshot) => parseBackup(readFileSync(snapshot.path, 'utf8')).header.checkout);
  }

  it('keeps the retained count of each checkout, and a prefixed main checkout is never judged gone', () => {
    const { project, omc, header } = projectWithSnapshot();
    for (const [day, checkout] of [['02', 'gone:.'], ['03', 'gone:.'], ['04', 'gone:.'], ['05', 'gone:.'], ['06', 'kept:.'], ['07', 'kept:.'], ['08', 'kept:.'], ['09', 'kept:.']] as const) {
      writeText(join(snapshotDir(omc), `${snapshotName(new Date(`2026-12-${day}T10:00:00.000Z`))}.ndjson`), encodeBackup({ ...header, checkout }, []).text);
    }

    runMemoryBackup({ projectRoot: project, now: new Date('2026-12-20T10:00:00.000Z'), env: retainThree() });

    expect(checkoutsOf(omc)).toEqual(['.', 'kept:.', 'kept:.', 'kept:.', 'gone:.', 'gone:.', 'gone:.', '.']);
  });

  it('keeps the last snapshot of a removed linked worktree when a live clone with the same worktree name has newer snapshots', () => {
    const { project, omc, header } = projectWithSnapshot();
    const goneAt = join(snapshotDir(omc), `${snapshotName(new Date('2026-12-04T10:00:00.000Z'))}.ndjson`);
    const liveAt = join(snapshotDir(omc), `${snapshotName(new Date('2026-12-06T10:00:00.000Z'))}.ndjson`);
    const unnamedAt = join(snapshotDir(omc), `${snapshotName(new Date('2026-12-07T10:00:00.000Z'))}.ndjson`);
    const foreignAt = join(snapshotDir(omc), `${snapshotName(new Date('2026-12-05T10:00:00.000Z'))}.ndjson`);
    // The repository of the project has no worktrees/feature, so that worktree is gone. The other clone shares the project identifier but has
    // another common git directory digest, so its snapshots are live and count apart from the removed one: two of them, on 12-05 and 12-06, share
    // that digest and both stay. A snapshot from before the digest existed is live too, and counts under the checkout name alone.
    writeText(goneAt, encodeBackup({ ...header, checkout: 'worktrees/feature' }, []).text);
    writeText(foreignAt, encodeBackup({ ...header, checkout: 'worktrees/feature', gitCommonDirSha256: '0'.repeat(64) }, []).text);
    writeText(liveAt, encodeBackup({ ...header, checkout: 'worktrees/feature', gitCommonDirSha256: '0'.repeat(64) }, []).text);
    writeText(unnamedAt, encodeBackup({ createdAt: header.createdAt, omcVersion: header.omcVersion, projectId: header.projectId, checkout: 'worktrees/feature' }, []).text);

    runMemoryBackup({ projectRoot: project, now: new Date('2026-12-20T10:00:00.000Z'), env: retainThree() });

    const remaining = listSnapshotFiles(omc).map((snapshot) => snapshot.path);
    expect(remaining).toContain(goneAt);
    expect(remaining).toContain(foreignAt);
    expect(remaining).toContain(liveAt);
    expect(remaining).toContain(unnamedAt);
  });

  it('keeps the retained count of a clone sharing the folder apart from the live worktree of this clone with the same name', () => {
    const { project, omc, header } = projectWithSnapshot();
    git(project, 'commit', '-q', '--allow-empty', '-m', 'init');
    const feature = join(base, 'feature');
    git(project, 'worktree', 'add', '-q', '--detach', feature);
    const identity = checkoutIdentity(feature) ?? '';
    expect(identity).not.toBe('');
    const here = header.gitCommonDirSha256 ?? '';
    expect(here).toMatch(/^[0-9a-f]{64}$/);
    const snapshotAt = (day: string) => join(snapshotDir(omc), `${snapshotName(new Date(`2026-12-${day}T10:00:00.000Z`))}.ndjson`);
    // The other clone has the same project identifier and another common git directory digest.
    for (const day of ['02', '03']) writeText(snapshotAt(day), encodeBackup({ ...header, checkout: identity, gitCommonDirSha256: '1'.repeat(64) }, []).text);
    for (const day of ['04', '05', '06', '07']) writeText(snapshotAt(day), encodeBackup({ ...header, checkout: identity, gitCommonDirSha256: here }, []).text);

    runMemoryBackup({ projectRoot: project, now: new Date('2026-12-20T10:00:00.000Z'), env: retainThree() });

    const remaining = listSnapshotFiles(omc).map((snapshot) => snapshot.path);
    expect(remaining).not.toContain(snapshotAt('04'));
    for (const day of ['05', '06', '07', '02', '03']) expect(remaining).toContain(snapshotAt(day));
  });

  it('takes a due snapshot in each of two clones sharing a folder when their snapshots are less than an interval apart', () => {
    vi.stubEnv('OMC_STATE_DIR', join(base, 'state'));
    const origin = 'https://example.invalid/omc/two-clones.git';
    const [a, b] = ['clone-a', 'clone-b'].map((name) => join(base, name, 'repo'));
    for (const clone of [a, b]) {
      mkdirSync(clone, { recursive: true });
      git(clone, 'init', '-q');
      git(clone, 'remote', 'add', 'origin', origin);
    }
    expect(getProjectIdentifier(b)).toBe(getProjectIdentifier(a));
    const env = { ...retainThree(), OMC_MEMORY_BACKUP_INTERVAL_HOURS: '24' };

    const snapshotOfA = runMemoryBackupIfDue({ projectRoot: a, now: new Date('2026-12-20T10:00:00.000Z'), env });
    const snapshotOfB = runMemoryBackupIfDue({ projectRoot: b, now: new Date('2026-12-20T11:00:00.000Z'), env });

    expect(snapshotOfA).not.toBeNull();
    expect(snapshotOfB).not.toBeNull();
    expect(listSnapshotFiles(getOmcRoot(a)).map((snapshot) => snapshot.path).sort()).toEqual([snapshotOfA?.path, snapshotOfB?.path].sort());
  });

  it('takes a snapshot of a linked worktree moved by mv without OMC_MEMORY=1', () => {
    const repo = join(base, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
    const worktree = join(base, 'worktree');
    git(repo, 'worktree', 'add', '-q', worktree, '-b', 'feature');
    const moved = join(base, 'moved');
    renameSync(worktree, moved);
    expect(checkoutIdentity(moved)).toBeNull();

    const snapshot = runMemoryBackup({ projectRoot: moved, now: new Date('2026-12-20T10:00:00.000Z') });

    expect(parseBackup(readFileSync(snapshot.path, 'utf8')).header.checkout).toBe('.');
  });
});

describe('omc memory restore in the main worktree under OMC_MEMORY=1', () => {
  let base: string;
  const HOUR = 60 * 60 * 1000;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-restore-main-')));
    mkdirSync(join(base, 'home'));
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('takes the events database of the project back to a snapshot of the main worktree without --whole-set, and the pre-restore snapshot keeps the later observation', async () => {
    const main = join(base, 'main');
    mkdirSync(main);
    execFileSync('git', ['init', '-q', main]);
    const omc = getOmcRoot(main);
    const at = Date.parse('2026-12-20T10:00:00.000Z');
    writeObservation(omc, 'before snapshot', at);
    const snap = runMemoryBackup({ projectRoot: main, now: new Date(at) });
    writeObservation(omc, 'after snapshot', at + HOUR);

    const result = await restoreMemoryBackup({ projectRoot: main, name: snap.name, now: new Date(at + 2 * HOUR) });

    expect(result).toMatchObject({ scope: 'all', skipped: 0 });
    expect(observationTitlesIn(eventsDbPath(omc))).toEqual(['before snapshot']);
    const preRestore = join(snapshotDir(omc), `${result.preRestore}.ndjson`);
    expect(snapshotObservationTitles(preRestore, join(base, 'pre-restore-events.db'))).toEqual(['after snapshot', 'before snapshot']);
  });
});

/** Adds one observation to the events database of the `.omc` folder `omcRoot`. */
function writeObservation(omcRoot: string, title: string, ts: number): void {
  const db = openEventsFile(eventsDbPath(omcRoot));
  if (db === null) throw new Error('the events database is unavailable');
  try {
    insertObservation(db, 'session-1', ts, { type: 'change', title, narrative: `${title}.`, files: '', concepts: '' });
  } finally {
    closeEvents(db);
  }
}

/** The titles of the observations in an events database file, sorted. */
function observationTitlesIn(file: string): string[] {
  const db = openEventsFile(file, { create: false });
  if (db === null) throw new Error('the events database is unavailable');
  try {
    return observationRows(db, 100).map((row) => row.title).sort();
  } finally {
    closeEvents(db);
  }
}

/** The titles of the observations in the events database a snapshot holds, read from a copy written to `scratch`. */
function snapshotObservationTitles(snapshot: string, scratch: string): string[] {
  const events = parseBackup(readFileSync(snapshot, 'utf8')).files.find((file) => file.path === 'observations/events.db');
  if (events === undefined) throw new Error('the snapshot holds no events database');
  writeFileSync(scratch, events.data);
  return observationTitlesIn(scratch);
}

describe('omc memory backup run takes the global library, and restore --library brings it back', () => {
  let base: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-backup-library-')));
    mkdirSync(join(base, 'home'));
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
    vi.stubEnv('OMC_HOME', join(base, 'omc-home'));
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('locates the library snapshots with the memory snapshots, where omc memory status reads them', () => {
    const project = join(base, 'project');
    mkdirSync(project);
    execFileSync('git', ['init', '-q', project], { stdio: 'ignore' });

    expect(MEMORY_STORES.find((store) => store.id === 'memory-snapshots')?.locate(project)).toContain(libraryBackupDir());
  });

  it('writes a library snapshot with backup run, and restore --library brings back a page deleted after it', async () => {
    const page = join(globalWikiDir(), 'alpha.md');
    writeText(page, 'ALPHA-LIBRARY\n');
    const project = join(base, 'project');
    mkdirSync(project);
    execFileSync('git', ['init', '-q', project], { stdio: 'ignore' });

    expect(await memoryBackupRunCommand({ project })).toBe(0);

    const [snapshot] = listLibraryBackups();
    expect(snapshot).toMatchObject({ bad: false });
    expect(existsSync(join(libraryBackupDir(), `${snapshot.name}.ndjson`))).toBe(true);
    unlinkSync(page);

    expect(await memoryRestoreCommand(snapshot.name, { library: true })).toBe(0);
    expect(readFileSync(page, 'utf8')).toBe('ALPHA-LIBRARY\n');
  });
});
