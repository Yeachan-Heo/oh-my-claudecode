/**
 * Restore of a snapshot taken in another project: refused with both project identifiers, taken over with the other-project option.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryRestoreCommand } from '../../../cli/commands/memory-backup.js';
import { loadProjectMemory } from '../../../hooks/project-memory/storage.js';
import { checkoutIdentity } from '../../../lib/memory-location.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { encodeBackup, parseBackup } from '../../backup/index.js';
import { eventsDbPath } from '../../../../scripts/lib/observation-store.mjs';
import { listSnapshotFiles, runMemoryBackup, snapshotDir, snapshotName } from '../backup.js';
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

  it('keeps one snapshot of a checkout whose directory is gone, and keeps the retained count of one that exists', () => {
    const { project, omc, header } = projectWithSnapshot();
    mkdirSync(join(project, 'kept'));
    for (const [day, checkout] of [['02', 'gone:.'], ['03', 'gone:.'], ['04', 'gone:.'], ['05', 'kept:.'], ['06', 'kept:.'], ['07', 'kept:.']] as const) {
      writeText(join(snapshotDir(omc), `${snapshotName(new Date(`2026-12-${day}T10:00:00.000Z`))}.ndjson`), encodeBackup({ ...header, checkout }, []).text);
    }

    runMemoryBackup({ projectRoot: project, now: new Date('2026-12-20T10:00:00.000Z'), env: retainThree() });

    expect(checkoutsOf(omc)).toEqual(['.', 'kept:.', 'kept:.', 'kept:.', 'gone:.', '.']);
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
