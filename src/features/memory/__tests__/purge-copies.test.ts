/**
 * Copies of one entry in the snapshots of the project: what is listed, what is changed, and what is left alone.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseBackup } from '../../backup/index.js';
import { restoreMemoryBackup, runMemoryBackup, snapshotName } from '../../memory-bundle/backup.js';
import { libraryBackupDir, restoreLibraryBackup, runLibraryBackup } from '../../memory-bundle/library-backup.js';
import { type Claim, writeClaimUnsafe } from '../../../hooks/wiki/claims.js';
import { HISTORY_DIR } from '../../../hooks/wiki/history.js';
import { globalWikiDir } from '../../../hooks/wiki/memory-index.js';
import { getWikiDir, withWikiLock, writePage } from '../../../hooks/wiki/storage.js';
import { clearWorktreeCache, getOmcRoot } from '../../../lib/worktree-paths.js';
import { PurgeError } from '../purge.js';
import { listCopies, purgeCopies } from '../purge-copies.js';

const HOUR = 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 18, 12, 0, 0);
const at = (hours: number) => new Date(T0 + hours * HOUR);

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

describe('omc memory copies of one entry', () => {
  let base: string;
  let project: string;
  let outside: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-purge-copies-')));
    mkdirSync(join(base, 'home'));
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
    vi.stubEnv('OMC_HOME', join(base, 'omc-home'));
    clearWorktreeCache();
    project = realpathSync.native(mkdtempSync(join(base, 'project-')));
    execFileSync('git', ['init', '-q', project], { stdio: 'ignore' });
    outside = join(base, 'outside.ndjson');
    writeFileSync(outside, 'OUTSIDE\n');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  const snapshotDir = () => join(getOmcRoot(project), 'backups', 'memory');
  const snapshotPath = (name: string) => join(snapshotDir(), `${name}.ndjson`);
  const filesOf = (path: string) => parseBackup(readFileSync(path, 'utf8')).files;
  const textsOf = (path: string) => filesOf(path).map((file) => file.data.toString('utf8')).join('\n');

  /** A claim record of the project wiki, written as the claim command writes it. */
  function claimOf(id: string, subject: string, text: string): Claim {
    return {
      text,
      frontmatter: {
        format: 1,
        id,
        revision: 1,
        lifecycle: 'active',
        subject,
        claim_kind: 'fact',
        assertion_origin: 'source',
        evidence: [],
        recorded_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
    };
  }

  function writeClaim(claim: Claim): void {
    withWikiLock(project, () => writeClaimUnsafe(project, claim));
  }

  /** Two pages: alpha with a stored version, and beta, which the entry does not touch. */
  function writeAlphaAndBeta(): void {
    writePage(project, wikiPage('beta.md', 'BETA-BODY\n'));
    writePage(project, wikiPage('alpha.md', 'ALPHA-BODY-0\n'));
    writePage(project, wikiPage('alpha.md', 'ALPHA-BODY-1\n'));
  }

  it('lists the snapshots that hold the entry as removable, and changes none of them while listing', () => {
    writePage(project, wikiPage('beta.md', 'BETA-BODY\n'));
    const before = runMemoryBackup({ projectRoot: project, now: at(0) });
    writePage(project, wikiPage('alpha.md', 'ALPHA-BODY-0\n'));
    writePage(project, wikiPage('alpha.md', 'ALPHA-BODY-1\n'));
    const holding = runMemoryBackup({ projectRoot: project, now: at(1) });
    const bytes = readFileSync(snapshotPath(holding.name), 'utf8');

    const list = listCopies(project, 'alpha.md');

    expect(list.removable).toEqual([expect.objectContaining({ path: snapshotPath(holding.name), id: 'alpha.md' })]);
    expect(list.removable.map((copy) => copy.path)).not.toContain(snapshotPath(before.name));
    expect(readFileSync(snapshotPath(holding.name), 'utf8')).toBe(bytes);
  });

  it('lists the places OMC does not reach as out of reach, with their kinds', () => {
    const list = listCopies(project, 'alpha.md');

    expect(list.outOfReach.map((copy) => copy.kind)).toEqual(['claude-note', 'conversation', 'remote', 'published', 'commit']);
    expect(list.removable).toEqual([]);
  });

  it('names Obsidian, Notion and gbrain among the places OMC does not reach', () => {
    const labels = listCopies(project, 'alpha.md').outOfReach.map((copy) => copy.label).join('\n');

    expect(labels).toContain('Obsidian');
    expect(labels).toContain('Notion');
    expect(labels).toContain('gbrain');
  });

  it('lists nothing when the project has no snapshots', () => {
    expect(listCopies(project, 'alpha.md').removable).toEqual([]);
  });

  it('lists a library entry of the home directory, which is in no project, and creates no .omc there', () => {
    const home = join(base, 'home');

    const list = listCopies(home, 'alpha.md', 'global');

    expect(list.removable).toEqual([]);
    expect(list.outOfReach.map((copy) => copy.kind)).toEqual(['claude-note', 'conversation', 'remote', 'published']);
    expect(existsSync(join(home, '.omc'))).toBe(false);
  });

  it('still refuses a project entry of the home directory', () => {
    expect(() => listCopies(join(base, 'home'), 'alpha.md')).toThrow(PurgeError);
  });

  it('refuses a library entry of the home directory without OMC_MEMORY=1, as before', () => {
    vi.stubEnv('OMC_MEMORY', '0');

    expect(() => listCopies(join(base, 'home'), 'alpha.md', 'global')).toThrow(PurgeError);
  });

  it('removes the text of the entry from the snapshots, keeps the other entries, the header and a snapshot without the entry', () => {
    writePage(project, wikiPage('beta.md', 'BETA-BODY\n'));
    const without = runMemoryBackup({ projectRoot: project, now: at(0) });
    const withoutBytes = readFileSync(snapshotPath(without.name), 'utf8');
    writeAlphaAndBeta();
    const holding = runMemoryBackup({ projectRoot: project, now: at(1) });
    const header = parseBackup(readFileSync(snapshotPath(holding.name), 'utf8')).header;

    const list = listCopies(project, 'alpha.md');
    const result = purgeCopies(list);

    expect(result).toEqual({ done: list.removable, remaining: [] });
    const paths = filesOf(snapshotPath(holding.name)).map((file) => file.path);
    expect(paths).not.toContain('wiki/alpha.md');
    expect(paths.filter((path) => path.startsWith('wiki/.history/alpha/'))).toEqual([]);
    expect(paths).toContain('wiki/beta.md');
    expect(textsOf(snapshotPath(holding.name))).not.toContain('ALPHA-BODY');
    expect(textsOf(snapshotPath(holding.name))).toContain('BETA-BODY');
    expect(parseBackup(readFileSync(snapshotPath(holding.name), 'utf8')).header).toEqual(header);
    expect(readFileSync(snapshotPath(without.name), 'utf8')).toBe(withoutBytes);
  });

  it('keeps the raw header line of a snapshot, with the digest of its git common directory, when it removes the entry', () => {
    writeAlphaAndBeta();
    const holding = runMemoryBackup({ projectRoot: project, now: at(1) });
    const rawHeader = readFileSync(snapshotPath(holding.name), 'utf8').split('\n', 1)[0];
    expect(JSON.parse(rawHeader)).toHaveProperty('gitCommonDirSha256', expect.any(String));

    purgeCopies(listCopies(project, 'alpha.md'));

    expect(readFileSync(snapshotPath(holding.name), 'utf8').split('\n', 1)[0]).toBe(rawHeader);
  });

  it('removes the entry from the index and the log of the snapshot, not only from its page', () => {
    writeAlphaAndBeta();
    const holding = runMemoryBackup({ projectRoot: project, now: at(1) });
    expect(textsOf(snapshotPath(holding.name))).toContain('](alpha.md)');

    purgeCopies(listCopies(project, 'alpha.md'));

    expect(textsOf(snapshotPath(holding.name))).not.toContain('](alpha.md)');
    expect(textsOf(snapshotPath(holding.name))).toContain('](beta.md)');
  });

  it('removes the claims of the entry from the snapshot, and keeps a claim of another entry', () => {
    writeAlphaAndBeta();
    writeClaim(claimOf('claim-alpha', 'alpha.md', 'ALPHA-CLAIM'));
    writeClaim(claimOf('claim-beta', 'beta.md', 'BETA-CLAIM'));
    const link = claimOf('claim-link', 'beta.md', 'LINK-CLAIM');
    writeClaim({ ...link, frontmatter: { ...link.frontmatter, to: 'alpha.md' } });
    const holding = runMemoryBackup({ projectRoot: project, now: at(1) });

    const list = listCopies(project, 'alpha.md');
    expect(list.removable).toEqual([expect.objectContaining({ path: snapshotPath(holding.name) })]);
    expect(purgeCopies(list)).toEqual({ done: list.removable, remaining: [] });

    const paths = filesOf(snapshotPath(holding.name)).map((file) => file.path);
    expect(paths).not.toContain('wiki/claims/claim-alpha.md');
    expect(paths).not.toContain('wiki/claims/claim-link.md');
    expect(paths).toContain('wiki/claims/claim-beta.md');
    expect(textsOf(snapshotPath(holding.name))).not.toContain('ALPHA-CLAIM');
    expect(textsOf(snapshotPath(holding.name))).not.toContain('LINK-CLAIM');
    expect(textsOf(snapshotPath(holding.name))).toContain('BETA-CLAIM');
  });

  it('does not bring a claim of the entry back when a snapshot that held it is restored after the purge', async () => {
    writeAlphaAndBeta();
    writeClaim(claimOf('claim-alpha', 'alpha.md', 'ALPHA-CLAIM'));
    writeClaim(claimOf('claim-beta', 'beta.md', 'BETA-CLAIM'));
    const holding = runMemoryBackup({ projectRoot: project, now: at(1) });
    purgeCopies(listCopies(project, 'alpha.md'));
    unlinkSync(join(getWikiDir(project), 'claims', 'claim-alpha.md'));
    unlinkSync(join(getWikiDir(project), 'claims', 'claim-beta.md'));

    await restoreMemoryBackup({ projectRoot: project, name: holding.name, now: at(2) });

    expect(existsSync(join(getWikiDir(project), 'claims', 'claim-alpha.md'))).toBe(false);
    expect(readFileSync(join(getWikiDir(project), 'claims', 'claim-beta.md'), 'utf8')).toContain('BETA-CLAIM');
  });

  it('refuses an id that is not the file name of an entry', () => {
    expect(() => listCopies(project, '../alpha.md')).toThrow(PurgeError);
    expect(() => listCopies(project, 'index.md')).toThrow(PurgeError);
    expect(() => listCopies(project, 'alpha')).toThrow(PurgeError);
  });

  it('keeps a damaged snapshot byte for byte, lists it out of reach, and still cleans the readable one beside it', () => {
    writeAlphaAndBeta();
    const holding = runMemoryBackup({ projectRoot: project, now: at(1) });
    const damaged = snapshotName(at(3));
    mkdirSync(snapshotDir(), { recursive: true });
    writeFileSync(snapshotPath(damaged), 'not a backup\n');

    const list = listCopies(project, 'alpha.md');
    expect(list.removable.map((copy) => copy.path)).toEqual([snapshotPath(holding.name)]);
    expect(list.outOfReach).toContainEqual(
      expect.objectContaining({ kind: 'damaged-snapshot', path: snapshotPath(damaged), reason: expect.any(String) }),
    );

    expect(purgeCopies(list)).toEqual({ done: list.removable, remaining: [] });
    expect(readFileSync(snapshotPath(damaged), 'utf8')).toBe('not a backup\n');
    expect(existsSync(snapshotPath(damaged))).toBe(true);
    expect(textsOf(snapshotPath(holding.name))).not.toContain('ALPHA-BODY');
    expect(textsOf(snapshotPath(holding.name))).toContain('BETA-BODY');
  });

  it.skipIf(process.platform === 'win32')('refuses a snapshot that is a link, and reads and changes nothing behind it', () => {
    writeAlphaAndBeta();
    const holding = runMemoryBackup({ projectRoot: project, now: at(1) });
    unlinkSync(snapshotPath(holding.name));
    symlinkSync(outside, snapshotPath(holding.name));

    expect(() => listCopies(project, 'alpha.md')).toThrow(PurgeError);
    expect(readFileSync(outside, 'utf8')).toBe('OUTSIDE\n');
  });

  it.skipIf(process.platform === 'win32')('stops a purge at a link and reports the copies it changed and the rest', () => {
    writeAlphaAndBeta();
    const older = runMemoryBackup({ projectRoot: project, now: at(1) });
    writePage(project, wikiPage('alpha.md', 'ALPHA-BODY-2\n'));
    const newer = runMemoryBackup({ projectRoot: project, now: at(2) });
    const list = listCopies(project, 'alpha.md');
    expect(list.removable.map((copy) => copy.path)).toEqual([snapshotPath(newer.name), snapshotPath(older.name)]);
    unlinkSync(snapshotPath(older.name));
    symlinkSync(outside, snapshotPath(older.name));

    const result = purgeCopies(list);

    expect(result.done).toEqual([list.removable[0]]);
    expect(result.remaining).toEqual([list.removable[1]]);
    expect(result.error).toContain('refusing to follow a link');
    expect(textsOf(snapshotPath(newer.name))).not.toContain('ALPHA-BODY');
    expect(readFileSync(outside, 'utf8')).toBe('OUTSIDE\n');
    expect(readdirSync(snapshotDir()).filter((name) => !name.endsWith('.ndjson'))).toEqual([]);
  });
});

describe('omc memory copies of a global library entry', () => {
  let base: string;
  let project: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-purge-library-copies-')));
    mkdirSync(join(base, 'home'));
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
    vi.stubEnv('OMC_HOME', join(base, 'omc-home'));
    clearWorktreeCache();
    project = realpathSync.native(mkdtempSync(join(base, 'project-')));
    execFileSync('git', ['init', '-q', project], { stdio: 'ignore' });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  /** A file of the global library's wiki folder. */
  function writeLibraryFile(relative: string, text: string): void {
    mkdirSync(dirname(join(globalWikiDir(), relative)), { recursive: true });
    writeFileSync(join(globalWikiDir(), relative), text);
  }

  const libraryPath = (name: string) => join(libraryBackupDir(), `${name}.ndjson`);
  const libraryTextOf = (path: string) => parseBackup(readFileSync(path, 'utf8')).files.map((file) => file.data.toString('utf8')).join('\n');

  it('lists the library snapshots that hold the entry as removable, and removes its text and history from them', () => {
    writeLibraryFile('alpha.md', 'ALPHA-LIBRARY\n');
    writeLibraryFile(join(HISTORY_DIR, 'alpha', 'v1.md'), 'ALPHA-HISTORY\n');
    writeLibraryFile('beta.md', 'BETA-LIBRARY\n');
    const snapshot = runLibraryBackup({ now: at(0) });

    const list = listCopies(project, 'alpha.md', 'global');
    expect(list.removable).toEqual([expect.objectContaining({ path: libraryPath(snapshot.name), id: 'alpha.md' })]);

    expect(purgeCopies(list)).toEqual({ done: list.removable, remaining: [] });
    const paths = parseBackup(readFileSync(libraryPath(snapshot.name), 'utf8')).files.map((file) => file.path);
    expect(paths).not.toContain('wiki/alpha.md');
    expect(paths.filter((path) => path.startsWith(`wiki/${HISTORY_DIR}/alpha/`))).toEqual([]);
    expect(paths).toContain('wiki/beta.md');
    expect(libraryTextOf(libraryPath(snapshot.name))).not.toContain('ALPHA-LIBRARY');
    expect(libraryTextOf(libraryPath(snapshot.name))).toContain('BETA-LIBRARY');
  });

  it('does not bring the entry back when a library snapshot that held it is restored after the purge', () => {
    writeLibraryFile('alpha.md', 'ALPHA-LIBRARY\n');
    writeLibraryFile('beta.md', 'BETA-LIBRARY\n');
    const snapshot = runLibraryBackup({ now: at(0) });
    unlinkSync(join(globalWikiDir(), 'alpha.md'));
    purgeCopies(listCopies(project, 'alpha.md', 'global'));

    restoreLibraryBackup({ name: snapshot.name, now: at(1) });

    expect(existsSync(join(globalWikiDir(), 'alpha.md'))).toBe(false);
    expect(readFileSync(join(globalWikiDir(), 'beta.md'), 'utf8')).toBe('BETA-LIBRARY\n');
  });
});
