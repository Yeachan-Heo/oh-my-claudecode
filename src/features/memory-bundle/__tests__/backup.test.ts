/**
 * Sub-step b: memory snapshots (retention, verification, restore, status and the session-start launch).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryBackupListCommand, memoryBackupRunCommand, memoryBackupStatusCommand, memoryRestoreCommand } from '../../../cli/commands/memory-backup.js';
import { encodeBackup, parseBackup } from '../../backup/format.js';
import { collectMemorySet, isBackedUp, listMemoryBackups, memoryBackupStatus, restoreMemoryBackup, runMemoryBackup, runMemoryBackupIfDue, snapshotDir, snapshotName, snapshotRootOf } from '../backup.js';
import { loadProjectMemory } from '../../../hooks/project-memory/storage.js';
import { getNotepadPath } from '../../../hooks/notepad/index.js';
import { getWikiDir, writePage } from '../../../hooks/wiki/storage.js';
import { MEMORY_STORES } from '../../memory/stores.js';
import { checkoutIdentity } from '../../../lib/memory-location.js';
import { clearWorktreeCache, getOmcRoot, getProjectIdentifier } from '../../../lib/worktree-paths.js';
import { startMemoryBackupInBackground } from '../../../../scripts/lib/memory-session-launch.mjs';
import { memoryOmcRoot } from '../../../../scripts/lib/memory-root.mjs';
import { closeEvents, eventsDbPath, insertObservation, observationRows, openEventsFile } from '../../../../scripts/lib/observation-store.mjs';
import { sessionStartLaunchArgs } from './session-start-launch.js';
import { note, tempDir, writeProjectMemory, writeText } from './test-helpers.js';

const copy = vi.hoisted(() => ({ file: '', mutationsLeft: 0, mutations: 0, vanishing: '' }));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: ((...args: unknown[]) => {
      const file = args[0];
      if (file === copy.vanishing) {
        copy.vanishing = '';
        actual.unlinkSync(file as string);
      }
      const data = (actual.readFileSync as (...a: unknown[]) => unknown)(...args);
      if (typeof file === 'string' && file === copy.file && copy.mutationsLeft > 0) {
        copy.mutationsLeft--;
        copy.mutations++;
        actual.appendFileSync(file, '.');
      }
      return data;
    }) as typeof actual.readFileSync,
  };
});

const engine = vi.hoisted(() => ({ missing: false }));
vi.mock('../../../../scripts/lib/observation-store.mjs', async (original) => {
  const actual = await original<typeof import('../../../../scripts/lib/observation-store.mjs')>();
  return {
    ...actual,
    vacuumEventsInto: (file: string, target: string) => {
      if (engine.missing) throw new Error('better-sqlite3 cannot be loaded');
      return actual.vacuumEventsInto(file, target);
    },
  };
});

const gitCommon = vi.hoisted(() => ({ down: false }));
vi.mock('../../../../scripts/lib/memory-project.mjs', async (original) => {
  const actual = await original<typeof import('../../../../scripts/lib/memory-project.mjs')>();
  return {
    ...actual,
    gitCommonDirOf: (directory: string) => (gitCommon.down ? null : actual.gitCommonDirOf(directory)),
  };
});

/** The parts of the better-sqlite3 handle this test uses beyond the store's own type. */
interface SqliteHandle {
  pragma(text: string): unknown;
  exec(sql: string): unknown;
  prepare(sql: string): { all(): unknown[] };
  close(): void;
}

const HOUR = 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 18, 12, 0, 0);

function wikiPage(filename: string, content: string) {
  return {
    filename,
    frontmatter: {
      title: filename, tags: [], created: '2026-12-01T00:00:00.000Z', updated: '2026-12-01T00:00:00.000Z',
      sources: [], links: [], category: 'reference' as const, confidence: 'high' as const, schemaVersion: 1,
    },
    content,
  };
}

describe('omc memory backup', () => {
  let project: string;
  let omcRoot: string;
  let logged: string[];
  let errored: string[];
  const env = { OMC_MEMORY_BACKUP: '1' } as NodeJS.ProcessEnv;

  const snapshotDir = () => join(omcRoot, 'backups', 'memory');
  const at = (minutes: number) => new Date(T0 + minutes * 60_000);

  beforeEach(async () => {
    project = realpathSync.native(tempDir('omc-backup-project-'));
    omcRoot = getOmcRoot(project);
    await writeProjectMemory(project, [note('first note')]);
    writeText(join(project, '.omc', 'skills', 'review.md'), 'skill v1\n');
    writePage(project, wikiPage('alpha.md', 'alpha v1\n'));
    logged = [];
    errored = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errored.push(args.map(String).join(' ')); });
  });

  afterEach(() => {
    engine.missing = false;
    copy.file = '';
    copy.mutationsLeft = 0;
    copy.mutations = 0;
    copy.vanishing = '';
    vi.restoreAllMocks();
  });

  it('keeps the 7 newest snapshots by default and removes the oldest', async () => {
    for (let i = 0; i < 8; i++) {
      expect(await memoryBackupRunCommand({ project, env, now: at(i) })).toBe(0);
    }
    const names = readdirSync(snapshotDir());
    expect(names).toHaveLength(7);
    expect(names).not.toContain(`${at(0).toISOString().replace(/[:.]/g, '-')}.ndjson`);
    expect(names).toContain(`${at(7).toISOString().replace(/[:.]/g, '-')}.ndjson`);
  });

  it('refuses OMC_MEMORY_BACKUP_RETAIN=0.5 before it writes or removes a snapshot, and keeps the existing ones', async () => {
    expect(await memoryBackupRunCommand({ project, env, now: at(0) })).toBe(0);
    const before = snapshotFiles();
    expect(await memoryBackupRunCommand({ project, env: { ...env, OMC_MEMORY_BACKUP_RETAIN: '0.5' }, now: at(1) })).toBe(1);
    expect(errored.join('\n')).toContain('OMC_MEMORY_BACKUP_RETAIN must be a whole number of at least 1');
    expect(snapshotFiles()).toEqual(before);
  });

  it('marks a snapshot with one changed byte as BAD in list', async () => {
    for (let i = 0; i < 2; i++) await memoryBackupRunCommand({ project, env, now: at(i) });
    const newest = readdirSync(snapshotDir()).sort().at(-1)!;
    const file = join(snapshotDir(), newest);
    writeFileSync(file, readFileSync(file, 'utf8').replace(/"chain_sha256":"([0-9a-f])/, (_match, c: string) => `"chain_sha256":"${c === '0' ? '1' : '0'}`));

    logged.length = 0;
    expect(await memoryBackupListCommand({ project, env })).toBe(0);
    expect(logged.join('\n')).toContain(`${newest.replace(/\.ndjson$/, '')} BAD`);
  });

  it('marks a snapshot of another project as other project in list, and leaves it in place', async () => {
    await memoryBackupRunCommand({ project, env, now: at(0) });
    const other = snapshotName(at(-60));
    const snapshot = encodeBackup(
      { createdAt: at(-60).toISOString(), omcVersion: '0.0.0', projectId: 'other-project-0000000000000000', checkout: '.' },
      [{ path: 'notepad.md', mode: 0o600, data: Buffer.from('notes\n') }],
    );
    writeFileSync(join(snapshotDir(), `${other}.ndjson`), snapshot.text);
    expect(await memoryBackupRunCommand({ project, env, now: at(1) })).toBe(0);

    logged.length = 0;
    expect(await memoryBackupListCommand({ project, env })).toBe(0);
    expect(logged.find((line) => line.startsWith(`${other} `))).toContain(', other project');
    expect(logged.find((line) => line.startsWith(`${snapshotName(at(0))} `))).not.toContain('other project');
    expect(existsSync(join(snapshotDir(), `${other}.ndjson`))).toBe(true);
  });

  it('restores the snapshot state and first saves the state before the restore as pre-restore', async () => {
    await memoryBackupRunCommand({ project, env, now: at(0) });
    const snapshot = readdirSync(snapshotDir()).find((name) => !name.startsWith('pre-restore'))!;
    const ts = snapshot.replace(/\.ndjson$/, '');

    writeText(join(project, '.omc', 'skills', 'review.md'), 'skill v2\n');
    writePage(project, wikiPage('extra.md', 'added after the snapshot\n'));

    expect(await memoryRestoreCommand(ts, { project, env, now: at(5) })).toBe(0);
    expect(readFileSync(join(project, '.omc', 'skills', 'review.md'), 'utf8')).toBe('skill v1\n');
    expect(existsSync(join(omcRoot, 'wiki', 'extra.md'))).toBe(false);

    const preName = readdirSync(snapshotDir()).find((name) => name.startsWith('pre-restore-'))!;
    const pre = parseBackup(readFileSync(join(snapshotDir(), preName), 'utf8'));
    const preFiles = new Map(pre.files.map((file) => [file.path, file.data.toString('utf8')]));
    expect(preFiles.get('skills/review.md')).toBe('skill v2\n');
    expect(preFiles.has('wiki/extra.md')).toBe(true);
  });

  it('reports status 1 when the newest snapshot is older than two intervals (49 h)', async () => {
    await memoryBackupRunCommand({ project, env, now: at(0) });
    expect(await memoryBackupStatusCommand({ project, env, now: at(60) })).toBe(0);
    expect(await memoryBackupStatusCommand({ project, env, now: new Date(T0 + 49 * HOUR) })).toBe(1);
  });

  it('starts one detached background backup at session start when the newest snapshot is 25 h old, and none at 1 h', async () => {
    await memoryBackupRunCommand({ project, env, now: new Date(T0 - 25 * HOUR) });
    const spawned: unknown[][] = [];
    const spawn = (...args: unknown[]) => { spawned.push(args); return { on: () => {}, unref: () => {} }; };
    const sessionEnv = { OMC_MEMORY_BACKUP: '1' };

    expect(startMemoryBackupInBackground({ projectRoot: project, memoryOmc: omcRoot, env: sessionEnv, now: T0, spawn })).toBe(true);
    expect(spawned).toHaveLength(1);
    const [command, argv, options] = spawned[0] as [string, string[], { env: NodeJS.ProcessEnv }];
    expect(command).toBe(process.execPath);
    expect(argv[0].endsWith(join('bridge', 'cli.cjs'))).toBe(true);
    expect(argv.slice(1)).toEqual(['memory', 'backup', 'run', '--if-due', '--project', project]);
    expect(options.env.OMC_HOOK_BACKGROUND_CHILD).toBe('1');

    const fresh = tempDir('omc-backup-fresh-');
    const freshRoot = getOmcRoot(fresh);
    await memoryBackupRunCommand({ project: fresh, env, now: new Date(T0 - HOUR) });
    spawned.length = 0;
    expect(startMemoryBackupInBackground({ projectRoot: fresh, memoryOmc: freshRoot, env: sessionEnv, now: T0, spawn })).toBe(false);
    expect(spawned).toHaveLength(0);
  });

  const snapshotFiles = () => (existsSync(snapshotDir()) ? readdirSync(snapshotDir()).filter((name) => name.endsWith('.ndjson')) : []);
  const newestSnapshotName = () => snapshotFiles().filter((name) => !name.startsWith('pre-restore')).sort().at(-1)!.replace(/\.ndjson$/, '');

  it('takes one snapshot for the sessions that start in the same interval', async () => {
    expect(await memoryBackupRunCommand({ project, env, now: at(0), ifDue: true })).toBe(0);
    expect(await memoryBackupRunCommand({ project, env, now: at(1), ifDue: true })).toBe(0);
    expect(snapshotFiles()).toHaveLength(1);
    expect(logged.join('\n')).toContain('backup skipped');

    expect(await memoryBackupRunCommand({ project, env, now: new Date(T0 + 25 * HOUR), ifDue: true })).toBe(0);
    expect(snapshotFiles()).toHaveLength(2);
  });

  it('snapshots the whole project when the command runs from a subdirectory, and restores it from the root', async () => {
    const sub = join(project, 'pkg', 'app');
    mkdirSync(sub, { recursive: true });
    expect(await memoryBackupRunCommand({ project: sub, env, now: at(0) })).toBe(0);
    expect(existsSync(join(sub, '.omc'))).toBe(false);

    writeText(join(project, '.omc', 'skills', 'review.md'), 'skill v2\n');
    expect(await memoryRestoreCommand(newestSnapshotName(), { project: sub, env, now: at(5) })).toBe(0);
    expect(readFileSync(join(project, '.omc', 'skills', 'review.md'), 'utf8')).toBe('skill v1\n');
  });

  it('restores a skill larger than one megabyte', async () => {
    const big = `${'x'.repeat(1_500_000)}\n`;
    writeText(join(project, '.omc', 'skills', 'big.md'), big);
    expect(await memoryBackupRunCommand({ project, env, now: at(0) })).toBe(0);
    writeText(join(project, '.omc', 'skills', 'big.md'), 'changed\n');
    expect(await memoryRestoreCommand(newestSnapshotName(), { project, env, now: at(5) })).toBe(0);
    expect(readFileSync(join(project, '.omc', 'skills', 'big.md'), 'utf8')).toBe(big);
  });

  it('restores a small skill file of bytes that are not UTF-8 exactly', async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28]);
    writeText(join(project, '.omc', 'skills', 'logo.md'), bytes);
    expect(await memoryBackupRunCommand({ project, env, now: at(0) })).toBe(0);
    writeText(join(project, '.omc', 'skills', 'logo.md'), 'changed\n');
    expect(await memoryRestoreCommand(newestSnapshotName(), { project, env, now: at(5) })).toBe(0);
    expect(readFileSync(join(project, '.omc', 'skills', 'logo.md'))).toEqual(bytes);
  });

  it('keeps a damaged events database in the snapshot and restores its bytes', async () => {
    const db = eventsDbPath(omcRoot);
    mkdirSync(dirname(db), { recursive: true });
    writeFileSync(db, 'not a database');
    expect(await memoryBackupRunCommand({ project, env, now: at(0) })).toBe(0);
    writeFileSync(db, 'changed after the snapshot');
    expect(await memoryRestoreCommand(newestSnapshotName(), { project, env, now: at(5) })).toBe(0);
    expect(readFileSync(db, 'utf8')).toBe('not a database');
  });

  it('keeps rows that are only in the write-ahead log when no SQLite engine can copy the database', async () => {
    const file = eventsDbPath(omcRoot);
    const writer = openEventsFile(file) as unknown as SqliteHandle | null;
    if (!writer) throw new Error('the events database cannot be opened');
    writer.pragma('wal_autocheckpoint = 0');
    writer.exec("CREATE TABLE proof (word TEXT); INSERT INTO proof VALUES ('only in the log')");
    engine.missing = true;
    expect(await memoryBackupRunCommand({ project, env, now: at(0) })).toBe(0);
    engine.missing = false;
    writer.exec("UPDATE proof SET word = 'changed after the snapshot'");
    writer.close();

    expect(await memoryRestoreCommand(newestSnapshotName(), { project, env, now: at(5) })).toBe(0);
    const restored = openEventsFile(file, { create: false }) as unknown as SqliteHandle | null;
    try {
      expect(restored?.prepare('SELECT word FROM proof').all()).toEqual([{ word: 'only in the log' }]);
    } finally {
      restored?.close();
    }
  });

  it('retries a raw database copy whose write-ahead log changed while it was read', async () => {
    const db = eventsDbPath(omcRoot);
    const wal = `${db}-wal`;
    mkdirSync(dirname(db), { recursive: true });
    writeFileSync(db, 'not a database');
    writeFileSync(wal, 'wal bytes');
    engine.missing = true;
    copy.file = wal;
    copy.mutationsLeft = 1;

    expect(await memoryBackupRunCommand({ project, env, now: at(0) })).toBe(0);
    expect(copy.mutations).toBe(1);
    copy.mutationsLeft = 0;

    writeFileSync(db, 'changed after the snapshot');
    writeFileSync(wal, 'changed after the snapshot');
    expect(await memoryRestoreCommand(newestSnapshotName(), { project, env, now: at(5) })).toBe(0);
    expect(readFileSync(db, 'utf8')).toBe('not a database');
    expect(readFileSync(wal, 'utf8')).toBe('wal bytes.');
  });

  it('retries a raw database copy whose write-ahead log is removed just before it is read', async () => {
    const db = eventsDbPath(omcRoot);
    const wal = `${db}-wal`;
    mkdirSync(dirname(db), { recursive: true });
    writeFileSync(db, 'not a database');
    writeFileSync(wal, 'wal bytes');
    engine.missing = true;
    copy.vanishing = wal;

    expect(await memoryBackupRunCommand({ project, env, now: at(0) })).toBe(0);
    expect(existsSync(wal)).toBe(false);
    writeFileSync(db, 'changed after the snapshot');
    writeFileSync(wal, 'written after the snapshot');
    expect(await memoryRestoreCommand(newestSnapshotName(), { project, env, now: at(5) })).toBe(0);
    expect(readFileSync(db, 'utf8')).toBe('not a database');
    expect(existsSync(wal)).toBe(false);
  });

  it('publishes no snapshot when the raw database copy keeps changing through every attempt', async () => {
    const db = eventsDbPath(omcRoot);
    mkdirSync(dirname(db), { recursive: true });
    writeFileSync(db, 'not a database');
    engine.missing = true;
    copy.file = db;
    copy.mutationsLeft = Number.POSITIVE_INFINITY;

    expect(await memoryBackupRunCommand({ project, env, now: at(0) })).toBe(1);
    expect(copy.mutations).toBe(5);
    expect(errored.join('\n')).toContain('kept changing while it was copied; no snapshot was taken');
    expect(snapshotFiles()).toEqual([]);
    expect(existsSync(snapshotDir()) ? readdirSync(snapshotDir()) : []).toEqual([]);
  });

  it('reports status 1 when the newest snapshot fails its verification', async () => {
    await memoryBackupRunCommand({ project, env, now: at(0) });
    writeFileSync(join(snapshotDir(), snapshotFiles()[0]), 'truncated');
    expect(await memoryBackupStatusCommand({ project, env, now: at(60) })).toBe(1);
  });

  it('starts the snapshot from session start in a subdirectory with the subdirectory as --project, the CLI resolves the root', async () => {
    const sub = join(project, 'pkg', 'app');
    mkdirSync(sub, { recursive: true });
    const argv = await sessionStartLaunchArgs({ cwd: sub, session_id: 'backup-hook' }, { OMC_MEMORY_BACKUP: '1' });
    expect(argv).toEqual(['memory', 'backup', 'run', '--if-due', '--project', sub]);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });
});

describe('omc memory backup of the notepad under OMC_MEMORY=1', () => {
  let base: string;
  let home: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-backup-notepad-')));
    home = join(base, 'home');
    mkdirSync(home);
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  const filesOf = (path: string) => parseBackup(readFileSync(path, 'utf8')).files;

  it('keeps the notepad of a folder outside git from <project>/.omc/notepad.md', () => {
    const project = join(base, 'project');
    writeText(join(project, '.omc', 'notepad.md'), 'notes v1\n');

    const snap = runMemoryBackup({ projectRoot: project, now: new Date(T0) });

    expect(filesOf(snap.path).find((file) => file.path === 'notepad.md')?.data.toString('utf8')).toBe('notes v1\n');
  });

  it('refuses a home directory with its reason, and writes no snapshot there', () => {
    writeText(join(home, '.omc', 'notepad.md'), 'home notes\n');
    writeText(join(home, '.omc', 'skills', 'review.md'), 'skill v1\n');

    expect(() => runMemoryBackup({ projectRoot: home, now: new Date(T0) })).toThrow('Memory location refused: ');
    expect(readdirSync(join(home, '.omc')).sort()).toEqual(['notepad.md', 'skills']);
  });

  it('keeps a folder of a home directory that is a repository in its own .omc', () => {
    execFileSync('git', ['init', '-q', home]);
    const notes = join(home, 'notatki');
    writeText(join(notes, '.omc', 'notepad.md'), 'notes v1\n');

    const snap = runMemoryBackup({ projectRoot: notes, now: new Date(T0) });

    expect(snap.path.startsWith(join(notes, '.omc', 'backups'))).toBe(true);
    expect(existsSync(join(home, '.omc'))).toBe(false);
    expect(filesOf(snap.path).find((file) => file.path === 'notepad.md')?.data.toString('utf8')).toBe('notes v1\n');
  });

  it('starts no background snapshot at session start in a refused home directory', async () => {
    writeText(join(home, '.omc', 'notepad.md'), 'home notes\n');
    const spawned: unknown[][] = [];
    const spawn = (...args: unknown[]) => { spawned.push(args); return { on: () => {}, unref: () => {} }; };
    const memoryOmc = await memoryOmcRoot(home);

    expect(memoryOmc).toBeNull();
    expect(startMemoryBackupInBackground({ projectRoot: home, memoryOmc, env: { OMC_MEMORY_BACKUP: '1' }, now: T0, spawn })).toBe(false);
    expect(spawned).toHaveLength(0);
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

/** A repository with one commit, and a linked worktree of it, both under `base`. */
function linkedWorktreeOf(base: string): { main: string; linked: string } {
  const main = join(base, 'main');
  const linked = join(base, 'linked');
  execFileSync('git', ['init', '-q', main]);
  execFileSync('git', ['-C', main, '-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'init']);
  execFileSync('git', ['-C', main, 'worktree', 'add', '-q', '-b', 'linked', linked]);
  return { main, linked };
}

describe('omc memory backup of a linked worktree under OMC_MEMORY=1', () => {
  let base: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-backup-linked-')));
    mkdirSync(join(base, 'home'));
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
  });

  afterEach(() => {
    gitCommon.down = false;
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  const filesOf = (path: string) => parseBackup(readFileSync(path, 'utf8')).files;

  it('takes the project memory of the main worktree into a snapshot taken from a linked worktree', async () => {
    const { main, linked } = linkedWorktreeOf(base);
    await writeProjectMemory(main, [note('main note')]);

    const snap = runMemoryBackup({ projectRoot: linked, now: new Date(T0) });

    expect(filesOf(snap.path).find((file) => file.path === 'project-memory.json')?.data.toString('utf8')).toContain('main note');
    expect(existsSync(join(linked, '.omc', 'project-memory.json'))).toBe(false);
  });

  it('restores the project memory of the main worktree from a snapshot taken in the linked worktree', async () => {
    const { main, linked } = linkedWorktreeOf(base);
    await writeProjectMemory(main, [note('main note')]);
    const snap = runMemoryBackup({ projectRoot: linked, now: new Date(T0) });
    await writeProjectMemory(main, [note('changed note')]);

    await restoreMemoryBackup({ projectRoot: linked, name: snap.name, now: new Date(T0 + HOUR) });

    expect((await loadProjectMemory(main))?.customNotes.map((entry) => entry.content)).toEqual(['main note']);
    expect(existsSync(join(linked, '.omc', 'project-memory.json'))).toBe(false);
  });

  it('keeps a snapshot taken in a linked worktree in the main worktree, and restores it after the linked worktree is removed', async () => {
    const { main, linked } = linkedWorktreeOf(base);
    writePage(linked, wikiPage('linked.md', 'linked v1\n'));
    const snap = runMemoryBackup({ projectRoot: linked, now: new Date(T0) });

    expect(existsSync(join(getOmcRoot(main), 'backups', 'memory', `${snap.name}.ndjson`))).toBe(true);
    expect(existsSync(join(getOmcRoot(linked), 'backups'))).toBe(false);

    execFileSync('git', ['-C', main, 'worktree', 'remove', '--force', linked]);
    writePage(main, wikiPage('linked.md', 'linked v2\n'));
    await restoreMemoryBackup({ projectRoot: main, name: snap.name, now: new Date(T0 + HOUR) });

    expect(readFileSync(join(getOmcRoot(main), 'wiki', 'linked.md'), 'utf8')).toContain('linked v1');
  });

  it('restores only the shared memory from a snapshot of the linked worktree, and keeps the main worktree events database and skills', async () => {
    const { main, linked } = linkedWorktreeOf(base);
    writePage(linked, wikiPage('shared.md', 'shared v1\n'));
    writeText(join(linked, '.omc', 'skills', 'linked.md'), 'linked skill\n');
    writeText(eventsDbPath(getOmcRoot(main)), 'project events\n');
    const snap = runMemoryBackup({ projectRoot: linked, now: new Date(T0) });

    writePage(main, wikiPage('shared.md', 'shared v2\n'));
    writeText(join(main, '.omc', 'skills', 'main.md'), 'main skill v2\n');
    writeText(join(main, '.omc', 'skills', 'main-only.md'), 'main only\n');
    writeText(eventsDbPath(getOmcRoot(main)), 'main events\n');

    const result = await restoreMemoryBackup({ projectRoot: main, name: snap.name, now: new Date(T0 + HOUR) });

    expect(result).toMatchObject({ scope: 'shared', skipped: 2 });
    expect(readFileSync(join(getOmcRoot(main), 'wiki', 'shared.md'), 'utf8')).toContain('shared v1');
    expect(readFileSync(eventsDbPath(getOmcRoot(main)), 'utf8')).toBe('main events\n');
    expect(readFileSync(join(main, '.omc', 'skills', 'main.md'), 'utf8')).toBe('main skill v2\n');
    expect(readFileSync(join(main, '.omc', 'skills', 'main-only.md'), 'utf8')).toBe('main only\n');
    expect(existsSync(join(main, '.omc', 'skills', 'linked.md'))).toBe(false);
  });

  it('takes a snapshot without a checkout field for the main worktree, so a linked worktree keeps its own skills', async () => {
    const { main, linked } = linkedWorktreeOf(base);
    const dir = join(getOmcRoot(main), 'backups', 'memory');
    mkdirSync(dir, { recursive: true });
    const legacy = encodeBackup(
      { createdAt: new Date(T0).toISOString(), omcVersion: '0.0.0', projectId: getProjectIdentifier(main) },
      [{ path: 'skills/legacy.md', mode: 0o600, data: Buffer.from('legacy skill\n') }],
    );
    writeFileSync(join(dir, `${snapshotName(new Date(T0))}.ndjson`), legacy.text);
    writeText(join(linked, '.omc', 'skills', 'linked-only.md'), 'linked only\n');

    const result = await restoreMemoryBackup({ projectRoot: linked, name: snapshotName(new Date(T0)), now: new Date(T0 + HOUR) });

    expect(result).toMatchObject({ scope: 'shared', skipped: 1 });
    expect(existsSync(join(linked, '.omc', 'skills', 'legacy.md'))).toBe(false);
    expect(readFileSync(join(linked, '.omc', 'skills', 'linked-only.md'), 'utf8')).toBe('linked only\n');
  });

  it('refuses the session-start backup of a linked worktree moved by mv, since its checkout has no identity under OMC_MEMORY=1', async () => {
    const { linked } = linkedWorktreeOf(base);
    renameSync(linked, join(base, 'moved'));
    const moved = realpathSync.native(join(base, 'moved'));
    const spawned: unknown[][] = [];
    const spawn = (...args: unknown[]) => { spawned.push(args); return { on: () => {}, unref: () => {} }; };
    const env = { OMC_MEMORY_BACKUP: '1', OMC_MEMORY: '1' };

    expect(await memoryOmcRoot(moved)).toBeNull();
    // The .omc is given, so only the checkout identity refuses the start here.
    expect(startMemoryBackupInBackground({ projectRoot: moved, memoryOmc: getOmcRoot(moved), env, now: T0, spawn })).toBe(false);
    expect(spawned).toHaveLength(0);
  });

  it('keeps the only snapshot of the main worktree when the linked worktree takes more snapshots than the retention keeps', () => {
    const { main, linked } = linkedWorktreeOf(base);
    const mainSnap = runMemoryBackup({ projectRoot: main, now: new Date(T0 - HOUR) });
    const linkedSnaps = Array.from({ length: 8 }, (_, i) => runMemoryBackup({ projectRoot: linked, now: new Date(T0 + i * HOUR) }));

    const names = readdirSync(join(getOmcRoot(main), 'backups', 'memory')).map((file) => file.replace(/\.ndjson$/, ''));
    expect(names).toHaveLength(8);
    expect(names).toContain(mainSnap.name);
    expect(names).not.toContain(linkedSnaps[0].name);
    expect(names).toContain(linkedSnaps[7].name);
  });

  it('reads the newest snapshot of its own checkout at session start, where a linked worktree writes its snapshots', async () => {
    const { main, linked } = linkedWorktreeOf(base);
    runMemoryBackup({ projectRoot: main, now: new Date(T0) });
    const spawned: unknown[][] = [];
    const spawn = (...args: unknown[]) => { spawned.push(args); return { on: () => {}, unref: () => {} }; };
    const env = { OMC_MEMORY_BACKUP: '1' };
    const memoryOmc = await memoryOmcRoot(linked);

    expect(memoryOmc).toBe(getOmcRoot(main));
    // The main worktree's snapshot is fresh, but the linked worktree has none of its own yet.
    expect(startMemoryBackupInBackground({ projectRoot: linked, memoryOmc, env, now: T0 + HOUR, spawn })).toBe(true);
    expect(spawned).toHaveLength(1);
    runMemoryBackup({ projectRoot: linked, now: new Date(T0 + HOUR) });
    spawned.length = 0;
    expect(startMemoryBackupInBackground({ projectRoot: linked, memoryOmc, env, now: T0 + 2 * HOUR, spawn })).toBe(false);
    expect(spawned).toHaveLength(0);
  });

  it('gives each checkout its own snapshot interval, so a fresh main snapshot does not hold back the linked worktree', () => {
    const { main, linked } = linkedWorktreeOf(base);
    const env = { OMC_MEMORY_BACKUP: '1' };
    const mainSnap = runMemoryBackup({ projectRoot: main, now: new Date(T0) });

    expect(runMemoryBackupIfDue({ projectRoot: main, now: new Date(T0 + HOUR) })).toBeNull();
    const linkedSnap = runMemoryBackupIfDue({ projectRoot: linked, now: new Date(T0 + HOUR) });
    expect(linkedSnap).not.toBeNull();
    expect(memoryBackupStatus(main, env, new Date(T0 + HOUR)).newest).toBe(mainSnap.name);
    expect(memoryBackupStatus(linked, env, new Date(T0 + HOUR)).newest).toBe(linkedSnap?.name);
  });

  it('lists the checkout each snapshot was taken in', () => {
    const { main, linked } = linkedWorktreeOf(base);
    const mainSnap = runMemoryBackup({ projectRoot: main, now: new Date(T0) });
    const linkedSnap = runMemoryBackup({ projectRoot: linked, now: new Date(T0 + HOUR) });

    expect(listMemoryBackups(main).map(({ name, checkout }) => [name, checkout])).toEqual([
      [linkedSnap.name, 'worktrees/linked'],
      [mainSnap.name, '.'],
    ]);
  });

  it('keeps only the newest snapshot of a linked worktree that was removed, and the main worktree its snapshot', () => {
    const { main, linked } = linkedWorktreeOf(base);
    const linkedSnaps = Array.from({ length: 3 }, (_, i) => runMemoryBackup({ projectRoot: linked, now: new Date(T0 + i * HOUR) }));
    execFileSync('git', ['-C', main, 'worktree', 'remove', '--force', linked]);
    const mainSnap = runMemoryBackup({ projectRoot: main, now: new Date(T0 + 5 * HOUR) });

    const names = readdirSync(join(getOmcRoot(main), 'backups', 'memory')).map((file) => file.replace(/\.ndjson$/, ''));
    expect(names.sort()).toEqual([linkedSnaps[2].name, mainSnap.name].sort());
  });

  it('keeps the retained snapshots of a live linked worktree when git cannot say where the checkouts are', () => {
    const { main, linked } = linkedWorktreeOf(base);
    vi.stubEnv('OMC_MEMORY_BACKUP_RETAIN', '5');
    const linkedSnaps = Array.from({ length: 5 }, (_, i) => runMemoryBackup({ projectRoot: linked, now: new Date(T0 + i * HOUR) }));
    gitCommon.down = true;
    const newest = runMemoryBackup({ projectRoot: linked, now: new Date(T0 + 5 * HOUR) });

    const names = readdirSync(join(getOmcRoot(main), 'backups', 'memory')).map((file) => file.replace(/\.ndjson$/, ''));
    // Git cannot say which clone took the snapshots with a digest, so they count apart from the one taken now and none is removed.
    expect(names.sort()).toEqual([...linkedSnaps, newest].map((snap) => snap.name).sort());
  });

  it('restores the events database and skills of a snapshot from a removed linked worktree with wholeSet', async () => {
    const { main, linked } = linkedWorktreeOf(base);
    writeText(join(linked, '.omc', 'skills', 'linked.md'), 'linked skill\n');
    writeText(eventsDbPath(getOmcRoot(main)), 'project events\n');
    const snap = runMemoryBackup({ projectRoot: linked, now: new Date(T0) });
    execFileSync('git', ['-C', main, 'worktree', 'remove', '--force', linked]);
    writeText(eventsDbPath(getOmcRoot(main)), 'main events\n');

    const result = await restoreMemoryBackup({ projectRoot: main, name: snap.name, now: new Date(T0 + HOUR), wholeSet: true });

    expect(result).toMatchObject({ scope: 'all', skipped: 0 });
    expect(readFileSync(join(main, '.omc', 'skills', 'linked.md'), 'utf8')).toBe('linked skill\n');
    expect(readFileSync(eventsDbPath(getOmcRoot(main)), 'utf8')).toBe('project events\n');
  });

  it('copies the events database of the project into a snapshot taken in a linked worktree, and names it in the manifest', () => {
    const { main, linked } = linkedWorktreeOf(base);
    writeObservation(getOmcRoot(main), 'project observation', T0);

    const snap = runMemoryBackup({ projectRoot: linked, now: new Date(T0) });

    const manifest = filesOf(snap.path).find((file) => file.path === 'manifest.json');
    expect(JSON.parse(manifest?.data.toString('utf8') ?? 'null')).toMatchObject({ events: 'memory' });
    expect(snapshotObservationTitles(snap.path, join(base, 'snapshot-events.db'))).toEqual(['project observation']);
    expect(existsSync(eventsDbPath(getOmcRoot(linked)))).toBe(false);
  });

  it('restores the events database of the project in a linked worktree only with wholeSet, which removes an observation added after the snapshot', async () => {
    const { main, linked } = linkedWorktreeOf(base);
    writeObservation(getOmcRoot(main), 'before snapshot', T0);
    const snap = runMemoryBackup({ projectRoot: linked, now: new Date(T0) });
    writeObservation(getOmcRoot(main), 'after snapshot', T0 + HOUR);

    const kept = await restoreMemoryBackup({ projectRoot: linked, name: snap.name, now: new Date(T0 + 2 * HOUR) });
    expect(kept).toMatchObject({ scope: 'shared', skipped: 1 });
    expect(observationTitlesIn(eventsDbPath(getOmcRoot(main)))).toEqual(['after snapshot', 'before snapshot']);

    const whole = await restoreMemoryBackup({ projectRoot: linked, name: snap.name, now: new Date(T0 + 3 * HOUR), wholeSet: true });
    expect(whole).toMatchObject({ scope: 'all', skipped: 0 });
    expect(observationTitlesIn(eventsDbPath(getOmcRoot(main)))).toEqual(['before snapshot']);
  });

  it('restores a snapshot taken in a linked worktree before the project database was shared into that worktree, never into the project database', async () => {
    const { main, linked } = linkedWorktreeOf(base);
    writeObservation(getOmcRoot(main), 'project observation', T0);
    const name = snapshotName(new Date(T0));
    const dir = join(getOmcRoot(main), 'backups', 'memory');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.ndjson`), encodeBackup(
      { createdAt: new Date(T0).toISOString(), omcVersion: '0.0.0', projectId: getProjectIdentifier(main), checkout: checkoutIdentity(linked)! },
      [
        { path: 'manifest.json', mode: 0o600, data: Buffer.from('{"areas":["observations"]}\n') },
        { path: 'observations/events.db', mode: 0o600, data: Buffer.from('linked own events\n') },
      ],
    ).text);

    expect(await restoreMemoryBackup({ projectRoot: linked, name, now: new Date(T0 + HOUR) })).toMatchObject({ scope: 'all', skipped: 0 });
    expect(readFileSync(eventsDbPath(getOmcRoot(linked)), 'utf8')).toBe('linked own events\n');

    expect(await restoreMemoryBackup({ projectRoot: main, name, now: new Date(T0 + 2 * HOUR), wholeSet: true })).toMatchObject({ scope: 'shared', skipped: 1 });
    expect(observationTitlesIn(eventsDbPath(getOmcRoot(main)))).toEqual(['project observation']);
  });

  it('takes the events database a restore in a linked worktree writes into the pre-restore snapshot, and restores the snapshot over it', async () => {
    const { main, linked } = linkedWorktreeOf(base);
    writeObservation(getOmcRoot(main), 'project observation', T0);
    writeText(eventsDbPath(getOmcRoot(linked)), 'linked events before restore\n');
    const name = snapshotName(new Date(T0));
    const dir = join(getOmcRoot(main), 'backups', 'memory');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.ndjson`), encodeBackup(
      { createdAt: new Date(T0).toISOString(), omcVersion: '0.0.0', projectId: getProjectIdentifier(main), checkout: checkoutIdentity(linked)! },
      [
        { path: 'manifest.json', mode: 0o600, data: Buffer.from('{"areas":["observations"]}\n') },
        { path: 'observations/events.db', mode: 0o600, data: Buffer.from('restored events\n') },
      ],
    ).text);

    const result = await restoreMemoryBackup({ projectRoot: linked, name, now: new Date(T0 + HOUR) });

    expect(readFileSync(eventsDbPath(getOmcRoot(linked)), 'utf8')).toBe('restored events\n');
    const preRestore = parseBackup(readFileSync(join(dir, `${result.preRestore}.ndjson`), 'utf8'));
    expect(preRestore.files.find((file) => file.path === 'observations/events.db')?.data.toString('utf8')).toBe('linked events before restore\n');
  });

  it('locates the events database of the project for the registry, where the observer writes it', () => {
    const { main, linked } = linkedWorktreeOf(base);
    const observations = MEMORY_STORES.find((store) => store.id === 'observations');

    expect(observations?.locate(linked)).toEqual([eventsDbPath(getOmcRoot(main)), join(getOmcRoot(main), 'state', 'observations')]);
  });
});

/** A snapshot from before the checkout field existed, in the folder of `root`'s own memory. */
function writeLegacySnapshot(root: string, name: string, files: Array<[string, string]>): void {
  const dir = join(getOmcRoot(root), 'backups', 'memory');
  mkdirSync(dir, { recursive: true });
  const legacy = encodeBackup(
    { createdAt: new Date(T0).toISOString(), omcVersion: '0.0.0', projectId: getProjectIdentifier(root) },
    files.map(([path, text]) => ({ path, mode: 0o600, data: Buffer.from(text) })),
  );
  writeFileSync(join(dir, `${name}.ndjson`), legacy.text);
}

describe('omc memory backup of a linked worktree without OMC_MEMORY', () => {
  let base: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-backup-dev-')));
    mkdirSync(join(base, 'home'));
    vi.stubEnv('OMC_MEMORY', '');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('starts the session-start backup of a linked worktree moved by mv as the `.` checkout', () => {
    const { linked } = linkedWorktreeOf(base);
    renameSync(linked, join(base, 'moved'));
    const moved = realpathSync.native(join(base, 'moved'));
    const spawned: unknown[][] = [];
    const spawn = (...args: unknown[]) => { spawned.push(args); return { on: () => {}, unref: () => {} }; };
    const env = { OMC_MEMORY_BACKUP: '1' };

    expect(startMemoryBackupInBackground({ projectRoot: moved, memoryOmc: getOmcRoot(moved), env, now: T0, spawn })).toBe(true);
    expect(spawned).toHaveLength(1);
  });

  it('refuses the snapshot and the session-start backup of a linked worktree moved by mv when its snapshots share the OMC_STATE_DIR folder', () => {
    const state = join(base, 'state');
    mkdirSync(state);
    vi.stubEnv('OMC_STATE_DIR', state);
    const { linked } = linkedWorktreeOf(base);
    renameSync(linked, join(base, 'moved'));
    const moved = realpathSync.native(join(base, 'moved'));
    const spawned: unknown[][] = [];
    const spawn = (...args: unknown[]) => { spawned.push(args); return { on: () => {}, unref: () => {} }; };

    expect(() => runMemoryBackup({ projectRoot: moved, now: new Date(T0) })).toThrow('git cannot read its repository');
    expect(existsSync(join(getOmcRoot(moved), 'backups', 'memory'))).toBe(false);
    expect(startMemoryBackupInBackground({
      projectRoot: moved, memoryOmc: getOmcRoot(moved), env: { OMC_MEMORY_BACKUP: '1', OMC_STATE_DIR: state }, now: T0, spawn,
    })).toBe(false);
    expect(spawned).toHaveLength(0);
  });

  it('restores the skills and the events database of a snapshot without a checkout field taken in the linked worktree', async () => {
    const { linked } = linkedWorktreeOf(base);
    const name = snapshotName(new Date(T0));
    writeLegacySnapshot(linked, name, [['skills/legacy.md', 'legacy skill\n'], ['observations/events.db', 'legacy events\n']]);
    writeText(join(linked, '.omc', 'skills', 'linked-only.md'), 'linked only\n');
    writeText(eventsDbPath(getOmcRoot(linked)), 'linked events\n');

    const result = await restoreMemoryBackup({ projectRoot: linked, name, now: new Date(T0 + HOUR) });

    expect(result).toMatchObject({ scope: 'all', skipped: 0 });
    expect(readFileSync(join(linked, '.omc', 'skills', 'legacy.md'), 'utf8')).toBe('legacy skill\n');
    expect(existsSync(join(linked, '.omc', 'skills', 'linked-only.md'))).toBe(false);
    expect(readFileSync(eventsDbPath(getOmcRoot(linked)), 'utf8')).toBe('legacy events\n');
  });

  it('shows a snapshot without a checkout field as the newest of the linked worktree, and waits for the interval before the next', () => {
    const { linked } = linkedWorktreeOf(base);
    const name = snapshotName(new Date(T0));
    writeLegacySnapshot(linked, name, [['skills/legacy.md', 'legacy skill\n']]);
    const env = { OMC_MEMORY_BACKUP: '1' };

    expect(memoryBackupStatus(linked, env, new Date(T0 + HOUR))).toMatchObject({ newest: name, stale: false });
    expect(runMemoryBackupIfDue({ projectRoot: linked, env, now: new Date(T0 + HOUR) })).toBeNull();
    expect(runMemoryBackupIfDue({ projectRoot: linked, env, now: new Date(T0 + 25 * HOUR) })).not.toBeNull();
  });

  it('refuses a snapshot, a restore and a status when git cannot read the checkout, and writes and removes nothing', async () => {
    const project = join(base, 'project');
    execFileSync('git', ['init', '-q', project]);
    writeText(join(project, '.omc', 'notepad.md'), 'notes v1\n');
    const before = runMemoryBackup({ projectRoot: project, now: new Date(T0) });
    // Counted once while git can still name the checkout: once `.git` is broken, getOmcRoot falls back to the home directory.
    const snapshotDirectory = join(getOmcRoot(project), 'backups', 'memory');
    const snapshots = () => readdirSync(snapshotDirectory).sort();
    const listed = snapshots();
    // The checkout still has a `.git` entry, but it names a git directory that does not exist, so git cannot say where the checkout is.
    rmSync(join(project, '.git'), { recursive: true, force: true });
    writeFileSync(join(project, '.git'), `gitdir: ${join(base, 'missing')}\n`);
    const env = { OMC_MEMORY_BACKUP: '1' };

    expect(() => runMemoryBackup({ projectRoot: project, now: new Date(T0 + HOUR) })).toThrow('git cannot read its repository');
    expect(() => runMemoryBackupIfDue({ projectRoot: project, env, now: new Date(T0 + 48 * HOUR) })).toThrow('git cannot read its repository');
    expect(() => memoryBackupStatus(project, env, new Date(T0 + HOUR))).toThrow('git cannot read its repository');
    await expect(restoreMemoryBackup({ projectRoot: project, name: before.name, now: new Date(T0 + HOUR) })).rejects.toThrow('git cannot read its repository');
    expect(snapshots()).toEqual(listed);
  });
});

describe('omc memory backup in a home directory without OMC_MEMORY', () => {
  let base: string;
  let home: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-backup-home-')));
    home = join(base, 'home');
    mkdirSync(home);
    vi.stubEnv('OMC_MEMORY', '');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('keeps the 7 newest snapshots of the home directory and removes the oldest', () => {
    for (let i = 0; i < 8; i++) runMemoryBackup({ projectRoot: home, now: new Date(T0 + i * HOUR) });

    const names = readdirSync(join(getOmcRoot(home), 'backups', 'memory')).sort();
    expect(names).toEqual(Array.from({ length: 7 }, (_, k) => `${snapshotName(new Date(T0 + (k + 1) * HOUR))}.ndjson`));
  });
});

describe('omc memory backup of a folder outside git beside the home directory without OMC_MEMORY', () => {
  let base: string;
  let home: string;
  let notes: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-backup-shared-folder-')));
    home = join(base, 'home');
    notes = join(base, 'notes');
    mkdirSync(home);
    mkdirSync(notes);
    vi.stubEnv('OMC_MEMORY', '');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('keeps a snapshot of a folder outside git when the home directory takes more snapshots than the retention keeps', () => {
    expect(getOmcRoot(notes)).toBe(getOmcRoot(home));
    const snapNotes = runMemoryBackup({ projectRoot: notes, now: new Date(T0 - HOUR) });
    for (let i = 0; i < 8; i++) runMemoryBackup({ projectRoot: home, now: new Date(T0 + i * HOUR) });

    const homeNames = Array.from({ length: 7 }, (_, k) => `${snapshotName(new Date(T0 + (k + 1) * HOUR))}.ndjson`);
    expect(readdirSync(join(getOmcRoot(home), 'backups', 'memory')).sort()).toEqual([`${snapNotes.name}.ndjson`, ...homeNames].sort());
  });

  it('starts a snapshot of the home directory at session start although a folder outside git has a snapshot within the interval', () => {
    runMemoryBackup({ projectRoot: notes, now: new Date(T0) });
    const spawned: unknown[][] = [];
    const spawn = (...args: unknown[]) => { spawned.push(args); return { on: () => {}, unref: () => {} }; };

    expect(startMemoryBackupInBackground({ projectRoot: home, memoryOmc: getOmcRoot(home), env: { OMC_MEMORY_BACKUP: '1' }, now: T0 + HOUR, spawn })).toBe(true);
    expect(spawned).toHaveLength(1);
  });
});

describe('omc memory backup at session start in a subdirectory of a linked worktree moved by mv without OMC_MEMORY', () => {
  let base: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-backup-moved-session-')));
    mkdirSync(join(base, 'home'));
    vi.stubEnv('OMC_MEMORY', '');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('starts the snapshot from a subdirectory of the moved worktree', () => {
    const { linked } = linkedWorktreeOf(base);
    const moved = join(base, 'moved');
    renameSync(linked, moved);
    const sub = join(moved, 'pkg', 'app');
    mkdirSync(sub, { recursive: true });
    expect(checkoutIdentity(moved)).toBeNull();
    const spawned: unknown[][] = [];
    const spawn = (...args: unknown[]) => { spawned.push(args); return { on: () => {}, unref: () => {} }; };

    expect(startMemoryBackupInBackground({ projectRoot: sub, memoryOmc: join(moved, '.omc'), env: { OMC_MEMORY_BACKUP: '1' }, now: T0, spawn })).toBe(true);
    expect(spawned).toHaveLength(1);
    expect(((spawned[0] as unknown[])[1] as string[]).slice(-2)).toEqual(['--project', sub]);
  });
});

describe('omc memory backup of a linked worktree moved by mv in a folder shared with other checkouts', () => {
  let base: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-backup-moved-shared-')));
    mkdirSync(join(base, 'home'));
    vi.stubEnv('OMC_MEMORY', '');
    vi.stubEnv('OMC_STATE_DIR', join(base, 'state'));
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('names the repair and the main worktree when it refuses, and lists its snapshots instead of refusing', () => {
    const { main, linked } = linkedWorktreeOf(base);
    const taken = runMemoryBackup({ projectRoot: linked, now: new Date(T0) });
    const moved = join(base, 'moved');
    renameSync(linked, moved);
    // A snapshot without a checkout field, as an earlier version wrote it: its checkout cannot be named, so it is listed as `?`.
    const unnamed = snapshotName(new Date(T0 + HOUR));
    const header = { createdAt: new Date(T0 + HOUR).toISOString(), omcVersion: '0.0.0', projectId: getProjectIdentifier(main) };
    writeFileSync(join(getOmcRoot(main), 'backups', 'memory', `${unnamed}.ndjson`), encodeBackup(header, [{ path: 'notepad.md', mode: 0o600, data: Buffer.from('notes\n') }]).text);

    expect(() => runMemoryBackup({ projectRoot: moved, now: new Date(T0 + 2 * HOUR) })).toThrow('git worktree repair');
    expect(() => runMemoryBackup({ projectRoot: moved, now: new Date(T0 + 2 * HOUR) })).toThrow(`--project ${main}`);
    expect(listMemoryBackups(moved).map(({ name, checkout, bad }) => [name, checkout, bad])).toEqual([
      [unnamed, '?', false],
      [taken.name, 'worktrees/linked', false],
    ]);
  });
});

/** Runs git with a fixed commit identity, for the repositories the tests build. */
function gitWithIdentity(args: string[]): void {
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com' },
  });
}

describe('omc memory backup of the linked worktrees of a bare repository under OMC_MEMORY=1', () => {
  let base: string;
  let bare: string;
  let live: string;
  let removed: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-backup-bare-')));
    mkdirSync(join(base, 'home'));
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
    clearWorktreeCache();
    const main = join(base, 'main');
    bare = join(base, 'repo.git');
    live = join(base, 'wt-a');
    removed = join(base, 'wt-b');
    gitWithIdentity(['init', '-q', main]);
    gitWithIdentity(['-C', main, 'commit', '-q', '--allow-empty', '-m', 'init']);
    gitWithIdentity(['clone', '-q', '--bare', main, bare]);
    gitWithIdentity(['-C', bare, 'worktree', 'add', '-q', '--detach', live]);
    gitWithIdentity(['-C', bare, 'worktree', 'add', '-q', '--detach', removed]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('keeps only the newest snapshot of a removed linked worktree, and the 7 newest of the live one', () => {
    const gone = [0, 1, 2].map((i) => runMemoryBackup({ projectRoot: removed, now: new Date(T0 + i * HOUR) }));
    gitWithIdentity(['-C', bare, 'worktree', 'remove', '--force', removed]);
    const kept = Array.from({ length: 8 }, (_, i) => runMemoryBackup({ projectRoot: live, now: new Date(T0 + (10 + i) * HOUR) }));

    const listed = listMemoryBackups(live);
    expect(listed.filter((snap) => snap.checkout === 'worktrees/wt-b').map((snap) => snap.name)).toEqual([gone[2].name]);
    expect(listed.filter((snap) => snap.checkout === 'worktrees/wt-a').map((snap) => snap.name)).toEqual(kept.slice(1).reverse().map((snap) => snap.name));
  });

  it('keeps every snapshot of a removed linked worktree whose header has no common directory digest, and reads them all', () => {
    const earlier = [0, 1, 2].map((i) => writeEarlierSnapshot(live, 'worktrees/wt-b', new Date(T0 + i * HOUR)));
    gitWithIdentity(['-C', bare, 'worktree', 'remove', '--force', removed]);
    runMemoryBackup({ projectRoot: live, now: new Date(T0 + 10 * HOUR) });

    const listed = listMemoryBackups(live);
    expect(listed.every((snap) => !snap.bad)).toBe(true);
    expect(listed.filter((snap) => snap.checkout === 'worktrees/wt-b').map((snap) => snap.name)).toEqual([...earlier].reverse());
  });
});

describe('omc memory backup of two clones of one origin under OMC_STATE_DIR', () => {
  let base: string;
  let cloneA: string;
  let cloneB: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-backup-clones-')));
    mkdirSync(join(base, 'home'));
    mkdirSync(join(base, 'state'));
    vi.stubEnv('OMC_MEMORY', '');
    vi.stubEnv('OMC_STATE_DIR', join(base, 'state'));
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
    clearWorktreeCache();
    const origin = join(base, 'origin');
    cloneA = join(base, 'clone-a', 'repo');
    cloneB = join(base, 'clone-b', 'repo');
    mkdirSync(join(base, 'clone-a'));
    mkdirSync(join(base, 'clone-b'));
    gitWithIdentity(['init', '-q', origin]);
    gitWithIdentity(['-C', origin, 'commit', '-q', '--allow-empty', '-m', 'init']);
    gitWithIdentity(['clone', '-q', origin, cloneA]);
    gitWithIdentity(['clone', '-q', origin, cloneB]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('keeps the 7 newest snapshots of a live linked worktree of the other clone, and the newest of an older removed one', () => {
    expect(getProjectIdentifier(cloneB)).toBe(getProjectIdentifier(cloneA));
    const featureA = join(base, 'a', 'feature');
    const featureB = join(base, 'b', 'feature');
    mkdirSync(join(base, 'a'));
    mkdirSync(join(base, 'b'));
    gitWithIdentity(['-C', cloneA, 'worktree', 'add', '-q', '--detach', featureA]);
    gitWithIdentity(['-C', cloneB, 'worktree', 'add', '-q', '--detach', featureB]);
    const identity = checkoutIdentity(featureA);
    expect(checkoutIdentity(featureB)).toBe(identity);

    const removed = [0, 1].map((i) => runMemoryBackup({ projectRoot: featureB, now: new Date(T0 + i * HOUR) }));
    const live = Array.from({ length: 8 }, (_, i) => runMemoryBackup({ projectRoot: featureA, now: new Date(T0 + (10 + i) * HOUR) }));
    gitWithIdentity(['-C', cloneB, 'worktree', 'remove', '--force', featureB]);
    runMemoryBackup({ projectRoot: cloneB, now: new Date(T0 + 20 * HOUR) });

    const listed = listMemoryBackups(cloneB).filter((snap) => snap.checkout === identity).map((snap) => snap.name);
    expect(listed).toEqual([...live.slice(1).reverse().map((snap) => snap.name), removed[1].name]);
  });

  it('starts a due snapshot in a clone whose recent snapshot is the other clone\'s, and not once its own snapshot is recent', () => {
    runMemoryBackup({ projectRoot: cloneA, now: new Date(T0) });
    const spawned: unknown[][] = [];
    const spawn = (...args: unknown[]) => { spawned.push(args); return { on: () => {}, unref: () => {} }; };
    const env = { OMC_MEMORY_BACKUP: '1', OMC_STATE_DIR: join(base, 'state') };
    const memoryOmc = snapshotRootOf(cloneB);

    expect(startMemoryBackupInBackground({ projectRoot: cloneB, memoryOmc, env, now: T0 + HOUR, spawn })).toBe(true);
    expect(spawned).toHaveLength(1);
    runMemoryBackup({ projectRoot: cloneB, now: new Date(T0 + HOUR) });
    spawned.length = 0;
    expect(startMemoryBackupInBackground({ projectRoot: cloneB, memoryOmc, env, now: T0 + 2 * HOUR, spawn })).toBe(false);
    expect(spawned).toHaveLength(0);
  });
});

describe('omc memory backup at session start when HOME is a repository and a workspace sits in it, under OMC_MEMORY=1', () => {
  let base: string;
  let work: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-backup-home-workspace-')));
    const home = join(base, 'home');
    work = join(home, 'work');
    mkdirSync(work, { recursive: true });
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    clearWorktreeCache();
    gitWithIdentity(['init', '-q', home]);
    gitWithIdentity(['-C', home, 'commit', '-q', '--allow-empty', '-m', 'init']);
    writeFileSync(join(work, '.omc-workspace'), '{"id":"home-work"}\n');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('starts no backup within the interval of the snapshot the CLI took of the workspace, and one after it', () => {
    runMemoryBackup({ projectRoot: work, now: new Date(T0) });
    const spawned: unknown[][] = [];
    const spawn = (...args: unknown[]) => { spawned.push(args); return { on: () => {}, unref: () => {} }; };
    const env = { OMC_MEMORY: '1', OMC_MEMORY_BACKUP: '1' };
    const memoryOmc = snapshotRootOf(work);

    expect(startMemoryBackupInBackground({ projectRoot: work, memoryOmc, env, now: T0 + HOUR, spawn })).toBe(false);
    expect(spawned).toHaveLength(0);
    expect(startMemoryBackupInBackground({ projectRoot: work, memoryOmc, env, now: T0 + 25 * HOUR, spawn })).toBe(true);
  });
});

describe('omc memory backup of a linked worktree moved by mv that has its own .omc, without OMC_MEMORY', () => {
  let base: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-backup-moved-retain-')));
    mkdirSync(join(base, 'home'));
    vi.stubEnv('OMC_MEMORY', '');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('keeps the 7 newest snapshots of the moved worktree and removes the oldest', () => {
    const { linked } = linkedWorktreeOf(base);
    renameSync(linked, join(base, 'moved'));
    const moved = realpathSync.native(join(base, 'moved'));
    for (let i = 0; i < 8; i++) runMemoryBackup({ projectRoot: moved, now: new Date(T0 + i * HOUR) });

    expect(listMemoryBackups(moved).map((snap) => snap.name)).toEqual(
      Array.from({ length: 7 }, (_, k) => snapshotName(new Date(T0 + (7 - k) * HOUR))),
    );
  });
});

describe('omc memory backup of a linked worktree of a repository with a separate git directory under OMC_STATE_DIR', () => {
  let base: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-backup-separate-')));
    mkdirSync(join(base, 'home'));
    mkdirSync(join(base, 'state'));
    vi.stubEnv('OMC_MEMORY', '');
    vi.stubEnv('OMC_STATE_DIR', join(base, 'state'));
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('says that core.worktree, not git worktree repair, names the main worktree', () => {
    const work = join(base, 'work');
    const linked = join(base, 'linked');
    gitWithIdentity(['init', '-q', '--separate-git-dir', join(base, 'gitdir'), work]);
    gitWithIdentity(['-C', work, 'commit', '-q', '--allow-empty', '-m', 'init']);
    gitWithIdentity(['-C', work, 'worktree', 'add', '-q', '--detach', linked]);

    expect(() => runMemoryBackup({ projectRoot: linked, now: new Date(T0) })).toThrow('core.worktree');
  });
});

describe('omc memory backup at session start in a submodule without OMC_MEMORY', () => {
  let base: string;
  let superproject: string;
  let submodule: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-backup-submodule-')));
    mkdirSync(join(base, 'home'));
    vi.stubEnv('OMC_MEMORY', '');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
    const library = join(base, 'library');
    superproject = join(base, 'app');
    submodule = join(superproject, 'lib');
    gitWithIdentity(['init', '-q', library]);
    gitWithIdentity(['-C', library, 'commit', '-q', '--allow-empty', '-m', 'init']);
    gitWithIdentity(['init', '-q', superproject]);
    gitWithIdentity(['-C', superproject, 'commit', '-q', '--allow-empty', '-m', 'init']);
    gitWithIdentity(['-C', superproject, '-c', 'protocol.file.allow=always', 'submodule', '-q', 'add', library, 'lib']);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('finds the snapshot that the CLI took of the superproject, so no backup starts within the interval', () => {
    runMemoryBackup({ projectRoot: submodule, now: new Date(T0) });
    expect(listMemoryBackups(superproject)).toHaveLength(1);
    const spawned: unknown[][] = [];
    const spawn = (...args: unknown[]) => { spawned.push(args); return { on: () => {}, unref: () => {} }; };
    const env = { OMC_MEMORY_BACKUP: '1' };
    const memoryOmc = getOmcRoot(superproject);

    expect(startMemoryBackupInBackground({ projectRoot: submodule, memoryOmc, env, now: T0 + HOUR, spawn })).toBe(false);
    expect(spawned).toHaveLength(0);
    expect(startMemoryBackupInBackground({ projectRoot: submodule, memoryOmc, env, now: T0 + 25 * HOUR, spawn })).toBe(true);
  });
});

describe('omc memory backup at session start in a subdirectory of a submodule whose superproject is the home directory, under OMC_MEMORY=1', () => {
  let base: string;
  let sub: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-backup-home-submodule-')));
    const home = join(base, 'home');
    mkdirSync(home);
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const library = join(base, 'library');
    gitWithIdentity(['init', '-q', library]);
    gitWithIdentity(['-C', library, 'commit', '-q', '--allow-empty', '-m', 'init']);
    gitWithIdentity(['init', '-q', home]);
    gitWithIdentity(['-C', home, 'commit', '-q', '--allow-empty', '-m', 'init']);
    gitWithIdentity(['-C', home, '-c', 'protocol.file.allow=always', 'submodule', '-q', 'add', library, 'lib']);
    sub = join(home, 'lib', 'src');
    mkdirSync(sub, { recursive: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('finds the snapshot that the CLI took of the subdirectory, so no backup starts within the interval', () => {
    runMemoryBackup({ projectRoot: sub, now: new Date(T0) });
    expect(listMemoryBackups(sub)).toHaveLength(1);
    const spawned: unknown[][] = [];
    const spawn = (...args: unknown[]) => { spawned.push(args); return { on: () => {}, unref: () => {} }; };
    const env = { OMC_MEMORY_BACKUP: '1', OMC_MEMORY: '1' };
    const memoryOmc = snapshotRootOf(sub);

    expect(startMemoryBackupInBackground({ projectRoot: sub, memoryOmc, env, now: T0 + HOUR, spawn })).toBe(false);
    expect(spawned).toHaveLength(0);
    expect(startMemoryBackupInBackground({ projectRoot: sub, memoryOmc, env, now: T0 + 25 * HOUR, spawn })).toBe(true);
  });
});

describe('omc memory backup at session start in a submodule that only a linked worktree has, without OMC_MEMORY', () => {
  let base: string;
  let linked: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-backup-linked-submodule-')));
    mkdirSync(join(base, 'home'));
    vi.stubEnv('OMC_MEMORY', '');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
    const library = join(base, 'library');
    const app = join(base, 'app');
    gitWithIdentity(['init', '-q', library]);
    gitWithIdentity(['-C', library, 'commit', '-q', '--allow-empty', '-m', 'init']);
    gitWithIdentity(['init', '-q', app]);
    gitWithIdentity(['-C', app, 'commit', '-q', '--allow-empty', '-m', 'init']);
    linked = join(base, 'app-feature');
    gitWithIdentity(['-C', app, 'worktree', 'add', '-q', '-b', 'feature', linked]);
    // The submodule is initialised in the linked worktree only: the main worktree has none.
    gitWithIdentity(['-C', linked, '-c', 'protocol.file.allow=always', 'submodule', '-q', 'add', library, 'lib']);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('finds the snapshot that the CLI took of the submodule, so no backup starts within the interval', () => {
    const submodule = join(linked, 'lib');
    runMemoryBackup({ projectRoot: submodule, now: new Date(T0) });
    expect(listMemoryBackups(submodule)).toHaveLength(1);
    const spawned: unknown[][] = [];
    const spawn = (...args: unknown[]) => { spawned.push(args); return { on: () => {}, unref: () => {} }; };
    const env = { OMC_MEMORY_BACKUP: '1' };
    const memoryOmc = snapshotRootOf(submodule);

    expect(startMemoryBackupInBackground({ projectRoot: submodule, memoryOmc, env, now: T0 + HOUR, spawn })).toBe(false);
    expect(spawned).toHaveLength(0);
    expect(startMemoryBackupInBackground({ projectRoot: submodule, memoryOmc, env, now: T0 + 25 * HOUR, spawn })).toBe(true);
  });
});

describe('omc memory backup of the history of the wiki pages under OMC_MEMORY=1', () => {
  let project: string;

  beforeEach(() => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-backup-history-')));
    mkdirSync(join(base, 'home'));
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
    clearWorktreeCache();
    project = tempDir('omc-backup-history-project-');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const historyDir = () => join(getOmcRoot(project), 'wiki', '.history', 'alpha');
  const filesOf = (path: string) => parseBackup(readFileSync(path, 'utf8')).files;

  it('keeps the stored versions of each page in the snapshot', () => {
    writePage(project, wikiPage('alpha.md', 'alpha v1\n'));
    writePage(project, wikiPage('alpha.md', 'alpha v2\n'));

    const snap = runMemoryBackup({ projectRoot: project, now: new Date(T0) });

    const historyPaths = filesOf(snap.path).map((file) => file.path).filter((path) => path.startsWith('wiki/.history/alpha/'));
    expect(historyPaths).toContain('wiki/.history/alpha/index.jsonl');
    expect(historyPaths.length).toBeGreaterThan(1);
  });

  it('restores the stored versions of a page with the page, and keeps the version of the snapshot', async () => {
    writePage(project, wikiPage('alpha.md', 'alpha v1\n'));
    writePage(project, wikiPage('alpha.md', 'alpha v2\n'));
    const snap = runMemoryBackup({ projectRoot: project, now: new Date(T0) });
    const versions = readdirSync(historyDir()).sort();
    const index = readFileSync(join(historyDir(), 'index.jsonl'), 'utf8');
    rmSync(historyDir(), { recursive: true, force: true });

    await restoreMemoryBackup({ projectRoot: project, name: snap.name, now: new Date(T0 + HOUR) });

    expect(readdirSync(historyDir()).sort()).toEqual(versions);
    expect(readFileSync(join(historyDir(), 'index.jsonl'), 'utf8')).toBe(index);
  });

  it('removes the versions written after the snapshot when it restores the page', async () => {
    writePage(project, wikiPage('alpha.md', 'alpha v1\n'));
    writePage(project, wikiPage('alpha.md', 'alpha v2\n'));
    const snap = runMemoryBackup({ projectRoot: project, now: new Date(T0) });
    const versions = readdirSync(historyDir()).sort();
    const index = readFileSync(join(historyDir(), 'index.jsonl'), 'utf8');
    writePage(project, wikiPage('alpha.md', 'alpha v3\n'));
    expect(readdirSync(historyDir()).sort()).not.toEqual(versions);

    await restoreMemoryBackup({ projectRoot: project, name: snap.name, now: new Date(T0 + HOUR) });

    expect(readdirSync(historyDir()).sort()).toEqual(versions);
    expect(readFileSync(join(historyDir(), 'index.jsonl'), 'utf8')).toBe(index);
    expect(readFileSync(join(getOmcRoot(project), 'wiki', 'alpha.md'), 'utf8')).toContain('alpha v2');
  });
});

describe('omc memory backup of the repositories of a workspace without OMC_MEMORY', () => {
  let base: string;
  let repoA: string;
  let repoB: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(homedir(), 'omc-backup-workspace-dev-')));
    mkdirSync(join(base, 'home'));
    vi.stubEnv('OMC_MEMORY', '');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
    const ws = join(base, 'ws');
    repoA = join(ws, 'repo-a');
    repoB = join(ws, 'repo-b');
    mkdirSync(ws);
    writeFileSync(join(ws, '.omc-workspace'), '{}\n');
    execFileSync('git', ['init', '-q', repoA]);
    execFileSync('git', ['init', '-q', repoB]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('keeps the snapshots of another repository of the workspace when this repository takes more snapshots than the retention keeps', () => {
    const seeded = [T0 - 2 * HOUR, T0 - HOUR].map((at) => writeCheckoutSnapshot(repoA, 'repo-b:.', new Date(at)));
    for (let i = 0; i < 8; i++) runMemoryBackup({ projectRoot: repoA, now: new Date(T0 + i * HOUR) });

    expect(listMemoryBackups(repoA).filter((snap) => snap.checkout === 'repo-b:.').map((snap) => snap.name)).toEqual([seeded[1], seeded[0]]);
  });
});

/**
 * A snapshot of `checkout` taken at `at`, in the snapshot folder of `directory`, with the header an earlier version wrote: no digest of the common
 * git directory.
 */
function writeEarlierSnapshot(directory: string, checkout: string, at: Date): string {
  const dir = snapshotDir(snapshotRootOf(directory));
  mkdirSync(dir, { recursive: true });
  const name = snapshotName(at);
  const snapshot = encodeBackup(
    { createdAt: at.toISOString(), omcVersion: '0.0.0', projectId: getProjectIdentifier(directory), checkout },
    [{ path: 'notepad.md', mode: 0o600, data: Buffer.from('notes\n') }],
  );
  writeFileSync(join(dir, `${name}.ndjson`), snapshot.text);
  return name;
}

/** A snapshot of `checkout` taken at `at`, in the snapshot folder of `root`, written as a snapshot of that checkout is. */
function writeCheckoutSnapshot(root: string, checkout: string, at: Date): string {
  const dir = join(getOmcRoot(root), 'backups', 'memory');
  mkdirSync(dir, { recursive: true });
  const name = snapshotName(at);
  const snapshot = encodeBackup(
    { createdAt: at.toISOString(), omcVersion: '0.0.0', projectId: getProjectIdentifier(root), checkout },
    [{ path: 'notepad.md', mode: 0o600, data: Buffer.from('notes\n') }],
  );
  writeFileSync(join(dir, `${name}.ndjson`), snapshot.text);
  return name;
}

describe('omc memory backup of the repositories of a workspace under OMC_MEMORY=1', () => {
  let base: string;
  let ws: string;
  let repoA: string;
  let repoB: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(homedir(), 'omc-backup-workspace-')));
    mkdirSync(join(base, 'home'));
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
    ws = join(base, 'ws');
    repoA = join(ws, 'repo-a');
    repoB = join(ws, 'repo-b');
    mkdirSync(ws);
    writeFileSync(join(ws, '.omc-workspace'), '{}\n');
    execFileSync('git', ['init', '-q', repoA]);
    execFileSync('git', ['init', '-q', repoB]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('names the checkout of each repository by its place in the workspace, so the snapshots of two repositories stay apart', () => {
    const snapA = runMemoryBackup({ projectRoot: repoA, now: new Date(T0) });
    const snapB = runMemoryBackup({ projectRoot: repoB, now: new Date(T0 + HOUR) });

    expect(listMemoryBackups(repoA).map(({ name, checkout }) => [name, checkout])).toEqual([
      [snapB.name, 'repo-b:.'],
      [snapA.name, 'repo-a:.'],
    ]);
  });

  it('gives each repository of a workspace its own snapshot interval', () => {
    runMemoryBackup({ projectRoot: repoA, now: new Date(T0) });

    expect(runMemoryBackupIfDue({ projectRoot: repoA, now: new Date(T0 + HOUR) })).toBeNull();
    expect(runMemoryBackupIfDue({ projectRoot: repoB, now: new Date(T0 + HOUR) })).not.toBeNull();
  });

  it('keeps the only snapshot of a repository of the workspace when the other repository takes more snapshots than the retention keeps', () => {
    const snapB = runMemoryBackup({ projectRoot: repoB, now: new Date(T0 - HOUR) });
    const snapsA = Array.from({ length: 8 }, (_, i) => runMemoryBackup({ projectRoot: repoA, now: new Date(T0 + i * HOUR) }));

    expect(listMemoryBackups(repoB).map(({ name, checkout }) => [name, checkout])).toEqual([
      ...snapsA.slice(1).reverse().map((snap) => [snap.name, 'repo-a:.']),
      [snapB.name, 'repo-b:.'],
    ]);
  });

  it('restores the shared memory from another repository of the workspace, and leaves the skills of this repository as they are', async () => {
    writeText(join(repoA, '.omc', 'skills', 'review.md'), 'skill of A v1\n');
    writeText(join(repoB, '.omc', 'skills', 'review.md'), 'skill of B v1\n');
    const snapA = runMemoryBackup({ projectRoot: repoA, now: new Date(T0) });
    writeText(join(repoB, '.omc', 'skills', 'review.md'), 'skill of B v2\n');
    writeText(join(repoB, '.omc', 'skills', 'only-b.md'), 'only B\n');

    const result = await restoreMemoryBackup({ projectRoot: repoB, name: snapA.name, now: new Date(T0 + HOUR) });

    expect(result).toMatchObject({ scope: 'shared', skipped: 1 });
    expect(readFileSync(join(repoB, '.omc', 'skills', 'review.md'), 'utf8')).toBe('skill of B v2\n');
    expect(readFileSync(join(repoB, '.omc', 'skills', 'only-b.md'), 'utf8')).toBe('only B\n');
  });
});

describe('omc memory backup of every store the registry takes', () => {
  let project: string;
  let omc: string;
  const at = (hours: number) => new Date(T0 + hours * HOUR);

  beforeEach(() => {
    project = realpathSync.native(tempDir('omc-backup-every-store-'));
    omc = getOmcRoot(project);
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_STATE_DIR', '');
    writePage(project, wikiPage('alpha.md', 'alpha v1\n'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    copy.vanishing = '';
  });

  /** One file for each kind of store the registry takes. */
  function storeFiles(): Array<{ store: string; path: string }> {
    return [
      { store: 'wiki', path: join(getWikiDir(project), 'alpha.md') },
      { store: 'wiki', path: join(getWikiDir(project), '.history', 'alpha', 'v1.md') },
      { store: 'wiki-claims', path: join(getWikiDir(project), 'claims', 'c1.md') },
      { store: 'notepad', path: getNotepadPath(project) },
      { store: 'observations', path: eventsDbPath(omc) },
      { store: 'skills', path: join(project, '.omc', 'skills', 'review.md') },
      { store: 'skills', path: join(project, '.omc', 'skills', 'folder', 'SKILL.md') },
      { store: 'skills', path: join(project, '.agents', 'skills', 'tool', 'SKILL.md') },
      { store: 'session-summaries', path: join(omc, 'sessions', 's1.json') },
      { store: 'session-summaries', path: join(omc, 'state', 'session-summary-s1.json') },
    ];
  }

  it('names the areas it takes in the manifest, which leads the snapshot', () => {
    const [manifest] = collectMemorySet(project);
    expect(manifest.path).toBe('manifest.json');
    expect(JSON.parse(manifest.data.toString('utf8'))).toEqual({
      areas: ['wiki-pages', 'wiki-history', 'wiki-claims', 'project-memory', 'notepad', 'observations', 'skills', 'agents-skills', 'session-summaries', 'session-summary-cache'],
      events: 'memory',
    });
  });

  it('restores each store from a snapshot, and removes what was written after it', async () => {
    const files = storeFiles();
    files.forEach((entry, i) => writeText(entry.path, `${entry.store} v1 ${i}\n`));
    const snap = runMemoryBackup({ projectRoot: project, now: at(0) });
    for (const entry of files) unlinkSync(entry.path);
    const later = [join(getWikiDir(project), 'claims', 'c2.md'), join(project, '.omc', 'skills', 'later', 'SKILL.md'), join(omc, 'sessions', 's2.json')];
    for (const path of later) writeText(path, 'written after the snapshot\n');

    const result = await restoreMemoryBackup({ projectRoot: project, name: snap.name, now: at(1) });

    expect(result.removed).toBe(later.length);
    files.forEach((entry, i) => expect(readFileSync(entry.path, 'utf8')).toBe(`${entry.store} v1 ${i}\n`));
    for (const path of later) expect(existsSync(path)).toBe(false);
  });

  it('leaves the areas a snapshot does not name as they are', async () => {
    writeText(join(project, '.omc', 'skills', 'review.md'), 'skill now\n');
    mkdirSync(snapshotDir(omc), { recursive: true });
    const name = snapshotName(at(0));
    writeFileSync(join(snapshotDir(omc), `${name}.ndjson`), encodeBackup({ createdAt: at(0).toISOString(), omcVersion: '0.0.0', projectId: getProjectIdentifier(project, process.env) }, [
      { path: 'manifest.json', mode: 0o600, data: Buffer.from('{"areas":["wiki-pages"]}\n') },
      { path: 'wiki/alpha.md', mode: 0o600, data: Buffer.from('alpha old\n') },
    ]).text);

    await restoreMemoryBackup({ projectRoot: project, name, now: at(1) });

    expect(readFileSync(join(getWikiDir(project), 'alpha.md'), 'utf8')).toBe('alpha old\n');
    expect(readFileSync(join(project, '.omc', 'skills', 'review.md'), 'utf8')).toBe('skill now\n');
  });

  it('restores a snapshot written before the manifest, and keeps the claims and skill folders it never held', async () => {
    writeText(join(getWikiDir(project), 'claims', 'c1.md'), 'claim now\n');
    writeText(join(project, '.omc', 'skills', 'folder', 'SKILL.md'), 'folder skill now\n');
    writeText(join(project, '.omc', 'skills', 'review.md'), 'review now\n');
    mkdirSync(snapshotDir(omc), { recursive: true });
    const name = snapshotName(at(0));
    writeFileSync(join(snapshotDir(omc), `${name}.ndjson`), encodeBackup({ createdAt: at(0).toISOString(), omcVersion: '0.0.0', projectId: getProjectIdentifier(project, process.env) }, [
      { path: 'wiki/alpha.md', mode: 0o600, data: Buffer.from('alpha legacy\n') },
      { path: 'skills/review.md', mode: 0o600, data: Buffer.from('review legacy\n') },
    ]).text);

    await restoreMemoryBackup({ projectRoot: project, name, now: at(1) });

    expect(readFileSync(join(getWikiDir(project), 'alpha.md'), 'utf8')).toBe('alpha legacy\n');
    expect(readFileSync(join(project, '.omc', 'skills', 'review.md'), 'utf8')).toBe('review legacy\n');
    expect(readFileSync(join(getWikiDir(project), 'claims', 'c1.md'), 'utf8')).toBe('claim now\n');
    expect(readFileSync(join(project, '.omc', 'skills', 'folder', 'SKILL.md'), 'utf8')).toBe('folder skill now\n');
  });

  it('does not take a file that a link inside a store folder points to', () => {
    const outside = join(realpathSync.native(tempDir('omc-outside-store-')), 'secret.md');
    writeText(outside, 'OUTSIDE-SECRET\n');
    writeText(join(project, '.omc', 'skills', 'own.md'), 'own\n');
    symlinkSync(outside, join(project, '.omc', 'skills', 'linked.md'));
    symlinkSync(outside, join(getWikiDir(project), 'linked.md'));

    const snap = runMemoryBackup({ projectRoot: project, now: at(0) });
    const parsed = parseBackup(readFileSync(join(snapshotDir(omc), `${snap.name}.ndjson`), 'utf8'));
    const paths = parsed.files.map((file) => file.path);

    expect(paths).toContain('skills/own.md');
    expect(paths).not.toContain('skills/linked.md');
    expect(paths).not.toContain('wiki/linked.md');
    expect(parsed.files.some((file) => file.data.toString('utf8').includes('OUTSIDE-SECRET'))).toBe(false);
  });

  it('refuses to restore a file under a link inside a store folder, and writes nothing through it', async () => {
    // A plain folder: tempDir would make it a git repository, and its `.git` would be an entry of the folder before the restore.
    const outsideDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-outside-restore-')));
    writeText(join(project, '.omc', 'skills', 'own.md'), 'own\n');
    symlinkSync(outsideDir, join(project, '.omc', 'skills', 'linked'));
    mkdirSync(snapshotDir(omc), { recursive: true });
    const name = snapshotName(at(0));
    writeFileSync(join(snapshotDir(omc), `${name}.ndjson`), encodeBackup({ createdAt: at(0).toISOString(), omcVersion: '0.0.0', projectId: getProjectIdentifier(project, process.env) }, [
      { path: 'skills/linked/escape.md', mode: 0o600, data: Buffer.from('escaped\n') },
    ]).text);

    await expect(restoreMemoryBackup({ projectRoot: project, name, now: at(1) })).rejects.toThrow(/is a link/);
    expect(readdirSync(outsideDir)).toEqual([]);
  });

  it('keeps the last good snapshot when a backup is interrupted or fails while it reads the memory set', async () => {
    const good = runMemoryBackup({ projectRoot: project, now: at(0) });
    const goodPath = join(snapshotDir(omc), `${good.name}.ndjson`);
    const goodText = readFileSync(goodPath, 'utf8');
    // An interrupted run leaves its temporary file behind; no list or restore reads it as a snapshot.
    writeFileSync(join(snapshotDir(omc), `${snapshotName(at(1))}.ndjson.tmp-interrupted`), 'half of a snapshot');
    // A run that fails while it reads a page writes no snapshot.
    copy.vanishing = join(getWikiDir(project), 'alpha.md');
    expect(() => runMemoryBackup({ projectRoot: project, now: at(2) })).toThrow();

    expect(listMemoryBackups(project).map((snapshot) => [snapshot.name, snapshot.bad])).toEqual([[good.name, false]]);
    expect(readFileSync(goodPath, 'utf8')).toBe(goodText);
    await expect(restoreMemoryBackup({ projectRoot: project, name: good.name, now: at(3) })).resolves.toMatchObject({ scope: 'all' });
  });
});

describe('omc memory backup without OMC_MEMORY takes the areas it took before the switch', () => {
  let project: string;
  let omc: string;
  const at = (hours: number) => new Date(T0 + hours * HOUR);

  beforeEach(() => {
    project = realpathSync.native(tempDir('omc-backup-no-switch-'));
    omc = getOmcRoot(project);
    vi.stubEnv('OMC_MEMORY', '');
    vi.stubEnv('OMC_STATE_DIR', '');
    writePage(project, wikiPage('alpha.md', 'alpha v1\n'));
    writeText(join(getWikiDir(project), 'claims', 'c1.md'), 'claim v1\n');
    writeText(join(omc, 'sessions', 's1.json'), '{"session":"s1"}\n');
    writeText(join(omc, 'state', 'session-summary-s1.json'), '{"summary":"s1"}\n');
    writeText(join(project, '.omc', 'skills', 'review.md'), 'skill v1\n');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('leaves the claims, the session summaries and the global library out of a snapshot', () => {
    const snap = runMemoryBackup({ projectRoot: project, now: at(0) });
    const paths = parseBackup(readFileSync(join(snapshotDir(omc), `${snap.name}.ndjson`), 'utf8')).files.map((file) => file.path);

    expect(paths).toContain('wiki/alpha.md');
    expect(paths).toContain('skills/review.md');
    expect(paths).not.toContain('wiki/claims/c1.md');
    expect(paths).not.toContain('sessions/s1.json');
    expect(paths).not.toContain('state/session-summary-s1.json');
    expect(isBackedUp('wiki-claims')).toBe(false);
    expect(isBackedUp('session-summaries')).toBe(false);
    expect(isBackedUp('global-library')).toBe(false);
  });

  it('takes the top-level skill files only, and no .agents/skills, without the switch', () => {
    writeText(join(project, '.omc', 'skills', 'folder', 'SKILL.md'), 'folder skill v1\n');
    writeText(join(project, '.agents', 'skills', 'agent.md'), 'agent skill v1\n');
    const snap = runMemoryBackup({ projectRoot: project, now: at(0) });
    const paths = parseBackup(readFileSync(join(snapshotDir(omc), `${snap.name}.ndjson`), 'utf8')).files.map((file) => file.path);

    expect(paths).toContain('skills/review.md');
    expect(paths).not.toContain('skills/folder/SKILL.md');
    expect(paths.some((path) => path.startsWith('agents-skills/'))).toBe(false);
  });

  it('takes the skill folders and .agents/skills with OMC_MEMORY=1', () => {
    writeText(join(project, '.omc', 'skills', 'folder', 'SKILL.md'), 'folder skill v1\n');
    writeText(join(project, '.agents', 'skills', 'agent.md'), 'agent skill v1\n');
    vi.stubEnv('OMC_MEMORY', '1');
    const snap = runMemoryBackup({ projectRoot: project, now: at(0) });
    const paths = parseBackup(readFileSync(join(snapshotDir(omc), `${snap.name}.ndjson`), 'utf8')).files.map((file) => file.path);

    expect(paths).toContain('skills/folder/SKILL.md');
    expect(paths).toContain('agents-skills/agent.md');
  });

  it('restores a snapshot without the switch and keeps the skill folders and .agents/skills it never held', async () => {
    const snap = runMemoryBackup({ projectRoot: project, now: at(0) });
    writeText(join(project, '.omc', 'skills', 'folder', 'SKILL.md'), 'folder skill v1\n');
    writeText(join(project, '.agents', 'skills', 'agent.md'), 'agent skill v1\n');
    writeText(join(project, '.omc', 'skills', 'review.md'), 'skill v2\n');

    await restoreMemoryBackup({ projectRoot: project, name: snap.name, now: at(1) });

    expect(readFileSync(join(project, '.omc', 'skills', 'review.md'), 'utf8')).toBe('skill v1\n');
    expect(readFileSync(join(project, '.omc', 'skills', 'folder', 'SKILL.md'), 'utf8')).toBe('folder skill v1\n');
    expect(readFileSync(join(project, '.agents', 'skills', 'agent.md'), 'utf8')).toBe('agent skill v1\n');
  });

  it('restores the skill folders and .agents/skills of a snapshot taken with OMC_MEMORY=1, without the switch', async () => {
    writeText(join(project, '.omc', 'skills', 'folder', 'SKILL.md'), 'folder skill v1\n');
    writeText(join(project, '.agents', 'skills', 'agent.md'), 'agent skill v1\n');
    vi.stubEnv('OMC_MEMORY', '1');
    const snap = runMemoryBackup({ projectRoot: project, now: at(0) });
    vi.stubEnv('OMC_MEMORY', '');
    writeText(join(project, '.omc', 'skills', 'folder', 'SKILL.md'), 'folder skill v2\n');
    writeText(join(project, '.agents', 'skills', 'agent.md'), 'agent skill v2\n');

    await restoreMemoryBackup({ projectRoot: project, name: snap.name, now: at(1) });

    expect(readFileSync(join(project, '.omc', 'skills', 'folder', 'SKILL.md'), 'utf8')).toBe('folder skill v1\n');
    expect(readFileSync(join(project, '.agents', 'skills', 'agent.md'), 'utf8')).toBe('agent skill v1\n');
  });

  it('keeps in the pre-restore snapshot of a flat snapshot only the top-level skill file the restore replaces', async () => {
    const snap = runMemoryBackup({ projectRoot: project, now: at(0) });
    writeText(join(project, '.omc', 'skills', 'review.md'), 'skill v2\n');
    writeText(join(project, '.omc', 'skills', 'folder', 'SKILL.md'), 'folder skill v2\n');

    const result = await restoreMemoryBackup({ projectRoot: project, name: snap.name, now: at(1) });

    expect(readFileSync(join(project, '.omc', 'skills', 'review.md'), 'utf8')).toBe('skill v1\n');
    expect(readFileSync(join(project, '.omc', 'skills', 'folder', 'SKILL.md'), 'utf8')).toBe('folder skill v2\n');
    const preRestore = parseBackup(readFileSync(join(snapshotDir(omc), `${result.preRestore}.ndjson`), 'utf8')).files;
    expect(preRestore.find((file) => file.path === 'skills/review.md')?.data.toString('utf8')).toBe('skill v2\n');
    expect(preRestore.some((file) => file.path === 'skills/folder/SKILL.md')).toBe(false);
  });

  it('takes the claims, the session summaries and the global library with OMC_MEMORY=1', () => {
    vi.stubEnv('OMC_MEMORY', '1');
    const snap = runMemoryBackup({ projectRoot: project, now: at(0) });
    const paths = parseBackup(readFileSync(join(snapshotDir(omc), `${snap.name}.ndjson`), 'utf8')).files.map((file) => file.path);

    expect(paths).toContain('wiki/claims/c1.md');
    expect(paths).toContain('sessions/s1.json');
    expect(paths).toContain('state/session-summary-s1.json');
    expect(isBackedUp('global-library')).toBe(true);
  });

  it('restores the claims and the session summaries of a snapshot taken with OMC_MEMORY=1, and keeps in the pre-restore snapshot the claims it replaces', async () => {
    vi.stubEnv('OMC_MEMORY', '1');
    const snap = runMemoryBackup({ projectRoot: project, now: at(0) });
    vi.stubEnv('OMC_MEMORY', '');
    writeText(join(getWikiDir(project), 'claims', 'c1.md'), 'claim v2\n');
    writeText(join(getWikiDir(project), 'claims', 'c2.md'), 'claim written later\n');

    const result = await restoreMemoryBackup({ projectRoot: project, name: snap.name, now: at(1) });

    expect(result).toMatchObject({ scope: 'all', skipped: 0 });
    expect(readFileSync(join(getWikiDir(project), 'claims', 'c1.md'), 'utf8')).toBe('claim v1\n');
    expect(existsSync(join(getWikiDir(project), 'claims', 'c2.md'))).toBe(false);
    expect(readFileSync(join(omc, 'sessions', 's1.json'), 'utf8')).toBe('{"session":"s1"}\n');
    const preRestore = parseBackup(readFileSync(join(snapshotDir(omc), `${result.preRestore}.ndjson`), 'utf8')).files;
    expect(preRestore.find((file) => file.path === 'wiki/claims/c1.md')?.data.toString('utf8')).toBe('claim v2\n');
    expect(preRestore.find((file) => file.path === 'wiki/claims/c2.md')?.data.toString('utf8')).toBe('claim written later\n');
  });
});

describe('omc memory restore messages for a snapshot taken in another checkout under OMC_MEMORY=1', () => {
  let base: string;
  let logged: string[];

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-restore-message-')));
    mkdirSync(join(base, 'home'));
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
    logged = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('names the events database of the project when a restore from a linked worktree leaves it as it is', async () => {
    const { main, linked } = linkedWorktreeOf(base);
    writeObservation(getOmcRoot(main), 'before snapshot', T0);
    const snap = runMemoryBackup({ projectRoot: linked, now: new Date(T0) });
    writeObservation(getOmcRoot(main), 'after snapshot', T0 + HOUR);
    logged.length = 0;

    expect(await memoryRestoreCommand(snap.name, { project: linked, now: new Date(T0 + 2 * HOUR) })).toBe(0);
    const text = logged.join('\n');
    expect(text).toContain('the events database of the project, shared by its worktrees, was left as it is');
    expect(text).not.toContain('of another checkout');
    expect(text).toContain('--whole-set restores them too');
  });

  it('names both the events database of the project and the files of another checkout when both are left as they are', async () => {
    const { main, linked } = linkedWorktreeOf(base);
    writeObservation(getOmcRoot(main), 'project observation', T0);
    writeText(join(linked, '.omc', 'skills', 'linked.md'), 'linked skill\n');
    const snap = runMemoryBackup({ projectRoot: linked, now: new Date(T0) });
    logged.length = 0;

    expect(await memoryRestoreCommand(snap.name, { project: main, now: new Date(T0 + HOUR) })).toBe(0);
    const text = logged.join('\n');
    expect(text).toContain('the events database of the project, shared by its worktrees, was left as it is');
    expect(text).toContain('1 file of another checkout (events database, skills) was left as they are');
    expect(text).toContain('--whole-set restores them too');
  });

  it('names only the files of another checkout when the snapshot holds no events database of the project', async () => {
    const { main, linked } = linkedWorktreeOf(base);
    writeText(join(main, '.omc', 'skills', 'main.md'), 'main skill\n');
    const snap = runMemoryBackup({ projectRoot: main, now: new Date(T0) });
    logged.length = 0;

    expect(await memoryRestoreCommand(snap.name, { project: linked, now: new Date(T0 + HOUR) })).toBe(0);
    const text = logged.join('\n');
    expect(text).toContain('1 file of another checkout (events database, skills) was left as they are');
    expect(text).not.toContain('events database of the project');
    expect(text).toContain('--whole-set restores them too');
  });
});
