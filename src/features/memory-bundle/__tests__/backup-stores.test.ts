/**
 * Copy, deletion and restore of every store the registry backs up (features/memory/stores.ts, `backup: yes`), the claims, a snapshot written
 * before the manifest, and two projects restored apart. Every backed-up store needs a case in `casesOf`; a store the registry adds without one
 * fails its own test, so it cannot go unseen.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeBackup, parseBackup } from '../../backup/format.js';
import { restoreMemoryBackup, runMemoryBackup, snapshotDir, snapshotName } from '../backup.js';
import { restoreLibraryBackup, runLibraryBackup } from '../library-backup.js';
import { memoryOmcRootOf, projectMemoryRootOf } from '../collect.js';
import { getNotepadPath } from '../../../hooks/notepad/index.js';
import { getMemoryPath } from '../../../hooks/project-memory/storage.js';
import { globalWikiDir } from '../../../hooks/wiki/memory-index.js';
import { getWikiDir } from '../../../hooks/wiki/storage.js';
import { getOmcRoot, getProjectIdentifier } from '../../../lib/worktree-paths.js';
import { eventsDbPath } from '../../../../scripts/lib/observation-store.mjs';
import { MEMORY_STORES } from '../../memory/stores.js';
import { note, projectMemoryFor, tempDir, writeText } from './test-helpers.js';

const T0 = Date.UTC(2026, 11, 18, 12, 0, 0);
const HOUR = 60 * 60 * 1000;
const at = (hours: number): Date => new Date(T0 + hours * HOUR);
const read = (path: string): string => readFileSync(path, 'utf8');

/** How one backed-up store is written, copied into a snapshot, and restored from it. */
interface StoreCase {
  /** Writes the files of the store so that each holds the text `v`, and returns their paths. */
  write(v: string): Promise<string[]>;
  /** Takes a snapshot that holds the store, and returns its name. */
  take(now: Date): string;
  /** Restores the store from the snapshot `name`. */
  restore(name: string, now: Date): Promise<unknown>;
}

/** Writes each path a text that holds `v` and the position of the file, and returns the paths. */
function writeTexts(paths: string[], v: string): string[] {
  paths.forEach((path, i) => writeText(path, `${v} file ${i}\n`));
  return paths;
}

const filesWrite =
  (paths: string[]): StoreCase['write'] =>
  async (v) =>
    writeTexts(paths, v);

describe('omc memory backup: every backed-up store, the claims, the old format and two projects', () => {
  let home: string;
  let project: string;
  const made: string[] = [];

  /** A fresh directory that is a git repository, removed after the test. */
  const fresh = (prefix: string): string => {
    const dir = realpathSync.native(tempDir(prefix));
    made.push(dir);
    return dir;
  };

  beforeEach(() => {
    home = fresh('omc-store-home-');
    project = fresh('omc-store-project-');
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('OMC_HOME', join(home, 'omc-home'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** The cases by store id. A store the registry backs up must have one. */
  function casesOf(): Record<string, StoreCase | undefined> {
    const projectCase = (write: StoreCase['write']): StoreCase => ({
      write,
      take: (now) => runMemoryBackup({ projectRoot: project, now }).name,
      restore: async (name, now) => {
        await restoreMemoryBackup({ projectRoot: project, name, now });
      },
    });
    const libraryCase = (write: StoreCase['write']): StoreCase => ({
      write,
      take: (now) => runLibraryBackup({ now }).name,
      restore: async (name, now) => {
        restoreLibraryBackup({ name, now });
      },
    });
    const wiki = getWikiDir(project);
    const omc = getOmcRoot(project);
    const projectMemory = getMemoryPath(projectMemoryRootOf(project));
    const events = eventsDbPath(memoryOmcRootOf(project));
    const library = globalWikiDir();
    return {
      wiki: projectCase(filesWrite([join(wiki, 'wiki-case.md'), join(wiki, '.history', 'wiki-case', 'v1.md')])),
      'wiki-claims': projectCase(filesWrite([join(wiki, 'claims', 'claim-case.md')])),
      'global-library': libraryCase(filesWrite([join(library, 'library-case.md'), join(library, '.history', 'library-case', 'v1.md')])),
      'project-memory': projectCase(async (v) => {
        writeText(projectMemory, `${JSON.stringify(projectMemoryFor(project, { customNotes: [note(v)] }))}\n`);
        return [projectMemory];
      }),
      notepad: projectCase(filesWrite([getNotepadPath(project)])),
      observations: projectCase(filesWrite([events])),
      'events-session-summaries': projectCase(filesWrite([events])),
      'session-summaries': projectCase(filesWrite([join(omc, 'sessions', 's1.json'), join(omc, 'state', 'session-summary-s1.json')])),
      skills: projectCase(
        filesWrite([
          join(project, '.omc', 'skills', 'review.md'),
          join(project, '.omc', 'skills', 'folder', 'SKILL.md'),
          join(project, '.agents', 'skills', 'tool', 'SKILL.md'),
        ]),
      ),
    };
  }

  /** The memory files of a project, as a snapshot of it holds them. */
  function filesOfProject(root: string): string[] {
    return [
      getMemoryPath(projectMemoryRootOf(root)),
      join(getWikiDir(root), 'page.md'),
      join(getWikiDir(root), 'claims', 'claim.md'),
      join(root, '.omc', 'skills', 'review.md'),
    ];
  }

  /** Writes the memory files of a project, each holding `tag` and `version`. */
  function seed(root: string, tag: string, version: string): void {
    writeText(getMemoryPath(projectMemoryRootOf(root)), `${JSON.stringify(projectMemoryFor(root, { customNotes: [note(`${tag} ${version}`)] }))}\n`);
    writeText(join(getWikiDir(root), 'page.md'), `${tag} page ${version}\n`);
    writeText(join(getWikiDir(root), 'claims', 'claim.md'), `${tag} claim ${version}\n`);
    writeText(join(root, '.omc', 'skills', 'review.md'), `${tag} skill ${version}\n`);
  }

  /** The names of the files in a project's snapshot folder. */
  const snapshotsOf = (root: string): string[] => readdirSync(snapshotDir(memoryOmcRootOf(root))).sort();

  it('has a case for each store the registry backs up, and no case for another store', () => {
    const backedUp = MEMORY_STORES.filter((entry) => entry.backup.kind === 'yes')
      .map((entry) => entry.id)
      .sort();

    expect(Object.keys(casesOf()).sort()).toEqual(backedUp);
  });

  for (const entry of MEMORY_STORES) {
    if (entry.backup.kind !== 'yes') continue;

    it(`${entry.id}: a snapshot holds its files, and a restore after their deletion gives back the same text`, async () => {
      const store = casesOf()[entry.id];
      if (store === undefined) throw new Error(`store ${entry.id} is backed up by the registry but has no case in casesOf`);

      const v = `${entry.id} text v1`;
      const paths = await store.write(v);
      const before = paths.map((path) => read(path));
      expect(before.every((text) => text.includes(v))).toBe(true);

      const name = store.take(at(0));
      for (const path of paths) unlinkSync(path);
      expect(paths.some((path) => existsSync(path))).toBe(false);

      await store.restore(name, at(1));
      expect(paths.map((path) => read(path))).toEqual(before);
    });
  }

  it('restores the claims as the snapshot holds them, removes the claims written after it, and keeps the replaced ones in the pre-restore snapshot', async () => {
    const claims = join(getWikiDir(project), 'claims');
    const c1 = join(claims, 'c1.md');
    const c2 = join(claims, 'c2.md');
    writeText(c1, 'claim v1\n');
    const snap = runMemoryBackup({ projectRoot: project, now: at(0) });
    writeText(c1, 'claim v2\n');
    writeText(c2, 'claim written later\n');

    const result = await restoreMemoryBackup({ projectRoot: project, name: snap.name, now: at(1) });

    expect(result.scope).toBe('all');
    expect(read(c1)).toBe('claim v1\n');
    expect(existsSync(c2)).toBe(false);
    const held = parseBackup(read(join(snapshotDir(memoryOmcRootOf(project)), `${result.preRestore}.ndjson`))).files;
    expect(held.find((file) => file.path === 'wiki/claims/c1.md')?.data.toString('utf8')).toBe('claim v2\n');
    expect(held.find((file) => file.path === 'wiki/claims/c2.md')?.data.toString('utf8')).toBe('claim written later\n');
  });

  it('restores a snapshot written before the manifest: the areas it always held come back, and the claims and agent skills it never held stay', async () => {
    const wiki = getWikiDir(project);
    const omc = getOmcRoot(project);
    const legacyMemory = `${JSON.stringify(projectMemoryFor(project, { customNotes: [note('legacy note')] }))}\n`;
    const legacy = encodeBackup({ createdAt: at(0).toISOString(), omcVersion: '0.0.0', projectId: getProjectIdentifier(project, process.env) }, [
      { path: 'wiki/alpha.md', mode: 0o600, data: Buffer.from('alpha legacy\n') },
      { path: 'project-memory.json', mode: 0o600, data: Buffer.from(legacyMemory) },
      { path: 'notepad.md', mode: 0o600, data: Buffer.from('notes legacy\n') },
      { path: 'observations/events.db', mode: 0o600, data: Buffer.from('events legacy\n') },
      { path: 'skills/review.md', mode: 0o600, data: Buffer.from('review legacy\n') },
    ]);
    const name = snapshotName(at(0));
    writeText(join(snapshotDir(memoryOmcRootOf(project)), `${name}.ndjson`), legacy.text);

    writeText(join(wiki, 'alpha.md'), 'alpha now\n');
    writeText(join(wiki, 'beta.md'), 'beta written later\n');
    writeText(getNotepadPath(project), 'notes now\n');
    writeText(join(project, '.omc', 'skills', 'review.md'), 'review now\n');
    writeText(join(wiki, 'claims', 'c1.md'), 'claim now\n');
    writeText(join(project, '.agents', 'skills', 'tool', 'SKILL.md'), 'agent now\n');
    writeText(join(omc, 'sessions', 's1.json'), 'session now\n');

    await restoreMemoryBackup({ projectRoot: project, name, now: at(1) });

    expect(read(join(wiki, 'alpha.md'))).toBe('alpha legacy\n');
    expect(existsSync(join(wiki, 'beta.md'))).toBe(false);
    expect(read(getNotepadPath(project))).toBe('notes legacy\n');
    expect(read(join(project, '.omc', 'skills', 'review.md'))).toBe('review legacy\n');
    expect(read(eventsDbPath(memoryOmcRootOf(project)))).toBe('events legacy\n');
    expect(read(getMemoryPath(projectMemoryRootOf(project)))).toBe(legacyMemory);
    expect(read(join(wiki, 'claims', 'c1.md'))).toBe('claim now\n');
    expect(read(join(project, '.agents', 'skills', 'tool', 'SKILL.md'))).toBe('agent now\n');
    expect(read(join(omc, 'sessions', 's1.json'))).toBe('session now\n');
  });

  it('restores one project without changing another: the files and the snapshots of the other stay as they were', async () => {
    const other = fresh('omc-store-other-');
    seed(project, 'first', 'v1');
    seed(other, 'second', 'v1');
    const snapFirst = runMemoryBackup({ projectRoot: project, now: at(0) });
    runMemoryBackup({ projectRoot: other, now: at(0) });
    seed(project, 'first', 'v2');
    seed(other, 'second', 'v2');
    const otherBefore = filesOfProject(other).map((path) => read(path));
    const otherSnapshots = snapshotsOf(other);

    const result = await restoreMemoryBackup({ projectRoot: project, name: snapFirst.name, now: at(1) });

    expect(result.scope).toBe('all');
    expect(read(join(getWikiDir(project), 'page.md'))).toBe('first page v1\n');
    expect(read(join(getWikiDir(project), 'claims', 'claim.md'))).toBe('first claim v1\n');
    expect(read(join(project, '.omc', 'skills', 'review.md'))).toBe('first skill v1\n');
    expect(otherBefore.every((text) => text.includes('v2'))).toBe(true);
    expect(filesOfProject(other).map((path) => read(path))).toEqual(otherBefore);
    expect(snapshotsOf(other)).toEqual(otherSnapshots);
  });

  it('refuses a snapshot of another project, and writes nothing in this one', async () => {
    const other = fresh('omc-store-other-');
    seed(other, 'second', 'v1');
    const snapOther = runMemoryBackup({ projectRoot: other, now: at(0) });
    seed(project, 'first', 'v2');
    writeText(join(snapshotDir(memoryOmcRootOf(project)), `${snapOther.name}.ndjson`), readFileSync(snapOther.path));

    await expect(restoreMemoryBackup({ projectRoot: project, name: snapOther.name, now: at(1) })).rejects.toThrow('was taken in project');
    expect(read(join(getWikiDir(project), 'page.md'))).toBe('first page v2\n');
  });
});
