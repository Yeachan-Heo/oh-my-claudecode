import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeBackup } from '../../backup/format.js';
import { snapshotName } from '../backup.js';
import { libraryBackupDir, listLibraryBackups, restoreLibraryBackup, runLibraryBackup, runLibraryBackupIfDue } from '../library-backup.js';
import { globalWikiDir } from '../../../hooks/wiki/memory-index.js';
import { tempDir, writeText } from './test-helpers.js';

const T0 = Date.UTC(2026, 11, 18, 12, 0, 0);
const HOUR = 60 * 60 * 1000;
const at = (hours: number) => new Date(T0 + hours * HOUR);

describe('omc memory backup of the global library', () => {
  let home: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    home = realpathSync.native(tempDir('omc-library-home-'));
    for (const key of ['OMC_HOME', 'HOME', 'USERPROFILE']) saved[key] = process.env[key];
    process.env.OMC_HOME = join(home, 'omc-home');
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    writeText(join(globalWikiDir(), 'alpha.md'), 'alpha v1\n');
    writeText(join(globalWikiDir(), '.history', 'alpha', 'v1.md'), 'history v1\n');
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('restores every page and history file of the library, and removes the pages written after the snapshot', () => {
    const snap = runLibraryBackup({ now: at(0) });
    writeText(join(globalWikiDir(), 'alpha.md'), 'alpha v2\n');
    writeText(join(globalWikiDir(), 'beta.md'), 'beta written later\n');
    unlinkSync(join(globalWikiDir(), '.history', 'alpha', 'v1.md'));

    const result = restoreLibraryBackup({ name: snap.name, now: at(1) });

    expect(result).toMatchObject({ restored: 2, removed: 1 });
    expect(listLibraryBackups().map((entry) => entry.name)).toContain(result.preRestore);
    expect(readFileSync(join(globalWikiDir(), 'alpha.md'), 'utf8')).toBe('alpha v1\n');
    expect(readFileSync(join(globalWikiDir(), '.history', 'alpha', 'v1.md'), 'utf8')).toBe('history v1\n');
    expect(existsSync(join(globalWikiDir(), 'beta.md'))).toBe(false);
  });

  it('lists no unfinished snapshot, and keeps the last good one', () => {
    const good = runLibraryBackup({ now: at(0) });
    writeFileSync(join(libraryBackupDir(), `${snapshotName(at(1))}.ndjson.tmp-interrupted`), 'half of a snapshot');

    expect(listLibraryBackups()).toEqual([{ name: good.name, bad: false }]);
  });

  it('keeps the 7 newest library snapshots, as the project snapshots are kept', () => {
    for (let i = 0; i < 8; i++) runLibraryBackup({ now: at(i) });

    expect(readdirSync(libraryBackupDir()).filter((file) => file.endsWith('.ndjson'))).toHaveLength(7);
  });

  it('takes one library snapshot a day at most', () => {
    expect(runLibraryBackupIfDue({ now: at(0) })).not.toBeNull();
    expect(runLibraryBackupIfDue({ now: at(1) })).toBeNull();
    expect(runLibraryBackupIfDue({ now: at(25) })).not.toBeNull();
  });

  it('does not take a file that a link inside the library points to', () => {
    const outside = join(home, 'outside-secret.md');
    writeText(outside, 'OUTSIDE-SECRET\n');
    symlinkSync(outside, join(globalWikiDir(), 'linked.md'));

    const snap = runLibraryBackup({ now: at(0) });

    expect(readFileSync(join(libraryBackupDir(), `${snap.name}.ndjson`), 'utf8')).not.toContain('OUTSIDE-SECRET');
  });

  it('refuses to restore a page under a link inside the library, and writes nothing through it', () => {
    const escape = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-library-escape-')));
    rmSync(join(globalWikiDir(), '.history'), { recursive: true, force: true });
    symlinkSync(escape, join(globalWikiDir(), '.history'));
    const name = snapshotName(at(2));
    mkdirSync(libraryBackupDir(), { recursive: true });
    writeFileSync(join(libraryBackupDir(), `${name}.ndjson`), encodeBackup({ createdAt: at(2).toISOString(), omcVersion: '0.0.0', projectId: 'global-library' }, [
      { path: 'wiki/.history/alpha/escape.md', mode: 0o600, data: Buffer.from('escaped\n') },
    ]).text);

    expect(() => restoreLibraryBackup({ name, now: at(3) })).toThrow(/is a link/);
    expect(readdirSync(escape)).toEqual([]);
  });

  it('refuses a name that is not a snapshot name, before it reads anything', () => {
    expect(() => restoreLibraryBackup({ name: 'alpha' })).toThrow(/not a snapshot name/);
  });
});
