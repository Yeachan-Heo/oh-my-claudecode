/**
 * Sub-step b: memory snapshots (retention, verification, restore, status and the session-start launch).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryBackupListCommand, memoryBackupRunCommand, memoryBackupStatusCommand, memoryRestoreCommand } from '../../../cli/commands/memory-backup.js';
import { encodeBackup, parseBackup } from '../../backup/format.js';
import { listMemoryBackups, memoryBackupStatus, restoreMemoryBackup, runMemoryBackup, runMemoryBackupIfDue, snapshotName } from '../backup.js';
import { loadProjectMemory } from '../../../hooks/project-memory/storage.js';
import { writePage } from '../../../hooks/wiki/storage.js';
import { clearWorktreeCache, getOmcRoot, getProjectIdentifier } from '../../../lib/worktree-paths.js';
import { startMemoryBackupInBackground } from '../../../../scripts/lib/memory-session-launch.mjs';
import { memoryOmcRoot } from '../../../../scripts/lib/memory-root.mjs';
import { eventsDbPath, openEventsFile } from '../../../../scripts/lib/observation-store.mjs';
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
    project = tempDir('omc-backup-project-');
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
    writeText(eventsDbPath(getOmcRoot(linked)), 'linked events\n');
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
    expect(names.sort()).toEqual([...linkedSnaps.slice(1), newest].map((snap) => snap.name).sort());
  });

  it('restores the events database and skills of a snapshot from a removed linked worktree with wholeSet', async () => {
    const { main, linked } = linkedWorktreeOf(base);
    writeText(join(linked, '.omc', 'skills', 'linked.md'), 'linked skill\n');
    writeText(eventsDbPath(getOmcRoot(linked)), 'linked events\n');
    const snap = runMemoryBackup({ projectRoot: linked, now: new Date(T0) });
    execFileSync('git', ['-C', main, 'worktree', 'remove', '--force', linked]);
    writeText(eventsDbPath(getOmcRoot(main)), 'main events\n');

    const result = await restoreMemoryBackup({ projectRoot: main, name: snap.name, now: new Date(T0 + HOUR), wholeSet: true });

    expect(result).toMatchObject({ scope: 'all', skipped: 0 });
    expect(readFileSync(join(main, '.omc', 'skills', 'linked.md'), 'utf8')).toBe('linked skill\n');
    expect(readFileSync(eventsDbPath(getOmcRoot(main)), 'utf8')).toBe('linked events\n');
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
