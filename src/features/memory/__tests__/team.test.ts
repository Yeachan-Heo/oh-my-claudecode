import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { secretsDir, setSecret } from '../../../../scripts/lib/secret-store.mjs';
import { runWikiLifecycle } from '../../../hooks/wiki/lifecycle.js';
import { getWikiDir, parseFrontmatter, titleToSlug, type WikiLockOptions, type WikiRoot } from '../../../hooks/wiki/storage.js';
import { addBlacklistEntry } from '../../../lib/memory-guard/blacklist.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { approveEntry, isApproved } from '../approvals.js';
import { createEntry, type EntryRecord, type EntryRef, readEntry, replaceEntry } from '../entries.js';
import { planPurge, PurgeNameError, purgeEntry } from '../purge.js';
import { readOtherTeamEntries, readTeamEntries, shareEntry, teamCopiesOfEntry } from '../team.js';
import { readTeamKeys, TEAM_KEYS_FILE, teamTagIn, teamTagOf } from '../team-link.js';

// Counts the wiki locks taken in one test. A share takes two: the read of the entry, then its own write. The hook changes the entry
// file just before the second lock, the window between the read and the write that a share must notice.
const lockHook = vi.hoisted(() => ({ calls: 0, at: 0, run: null as null | (() => void) }));

vi.mock('../../../hooks/wiki/storage.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../hooks/wiki/storage.js')>();
  return {
    ...actual,
    withWikiLock: <T>(root: WikiRoot, fn: () => T, options?: WikiLockOptions): T => {
      lockHook.calls += 1;
      if (lockHook.run !== null && lockHook.calls === lockHook.at) {
        const run = lockHook.run;
        lockHook.run = null;
        run();
      }
      return actual.withWikiLock(root, fn, options);
    },
  };
});

// The AWS example keys are fixed, public test values; they match the secret mask.
const SECRET = 'AKIAIOSFODNN7EXAMPLE';
const OTHER_SECRET = 'AKIAI44QH8DHBEXAMPLE';
const BODY = 'Reservations keep port 8080.';
// Stored as a secret value; its shape matches no credential pattern, so only the stored-value mask can hide it.
const STORED_VALUE = 'plum-harbor-4471';
// The record of the source entry an imported page was made from. Its digest must not reach a team copy.
const IMPORTED_FROM = {
  system: 'reverie',
  id: 'rev-0001',
  layer: 'l2',
  source_digest: 'src-digest-0001',
  page_digest: 'page-digest-0001',
};

const ENV_KEYS = [
  'CLAUDE_CODE_SESSION_ID',
  'HOME',
  'OMC_HOME',
  'OMC_MEMORY',
  'OMC_MEMORY_GUARD',
  'OMC_OFF_RECORD',
  'OMC_STATE_DIR',
  'OMC_WIKI_HISTORY',
  'USERPROFILE',
] as const;

// Links need a privilege on Windows, so the link cases run on the other systems only.
const itWithLinks = process.platform === 'win32' ? it.skip : it;

// Whether the file system ignores letter case, so that a name in another case names the same file. Linux does not; macOS and Windows
// do, unless a volume keeps case. The probe decides, so the case test runs only where it can pass.
const ignoresCase = ((): boolean => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'team-case-')));
  try {
    writeFileSync(join(dir, 'Probe.md'), '');
    return existsSync(join(dir, 'probe.md'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();
const itIgnoresCase = ignoresCase ? it : it.skip;

const saved: Record<string, string | undefined> = {};
let base = '';

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'team-entries-')));
  process.env.HOME = join(base, 'home');
  process.env.USERPROFILE = process.env.HOME;
  process.env.OMC_HOME = join(base, 'omc');
  mkdirSync(process.env.HOME, { recursive: true });
  process.env.OMC_MEMORY = '1';
  clearWorktreeCache();
  lockHook.calls = 0;
  lockHook.at = 0;
  lockHook.run = null;
  // Only Date is faked: the decision days are fixed below, and nothing depends on the real clock.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2027, 0, 15, 12));
});

afterEach(() => {
  vi.useRealTimers();
  for (const key of ENV_KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(base, { recursive: true, force: true });
});

function project(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function sharedFolder(dir: string): string {
  return join(dir, '.omc', 'wiki-shared');
}

function seed(dir: string, body = BODY): EntryRef {
  return createEntry(dir, { title: 'Port rule', body, decidedOn: '2027-01-10' });
}

function entryOf(dir: string, id: string): EntryRecord {
  const entry = readEntry(dir, id);
  if (entry === null) throw new Error(`no entry ${id}`);
  return entry;
}

/** A team page as a copy stands in the shared folder. `lines` are extra frontmatter lines, such as a team_entry tag. */
function pageText(title: string, created: string, lines: string[] = []): string {
  return [
    '---',
    `title: "${title}"`,
    'tags: []',
    `created: ${created}`,
    'updated: 2027-01-10T00:00:00.000Z',
    'sources: []',
    'links: []',
    'category: decision',
    'confidence: medium',
    'schemaVersion: 1',
    'origin: team',
    ...lines,
    '---',
    '',
    `# ${title}`,
    '',
    'Body text.',
    '',
  ].join('\n');
}

function withdraw(dir: string, id: string, requestId: string): void {
  runWikiLifecycle(dir, { action: 'withdraw', page: id, expectedRevision: entryOf(dir, id).revision, requestId, reason: 'test' });
}

describe('team entries', () => {
  it('shares nothing without the share command', () => {
    const dir = project('nothing-shared');
    seed(dir);

    expect(readTeamEntries(dir)).toEqual([]);
    expect(existsSync(join(dir, '.omc', 'wiki-shared'))).toBe(false);
  });

  it('writes the copy into .omc/wiki-shared, marked with origin team and tagged for its entry', () => {
    const dir = project('copy');
    const ref = seed(dir);

    const shared = shareEntry(dir, ref.id);

    expect(shared.id).toMatch(/^port-rule-[0-9a-f]{8}\.md$/);
    expect(shared.path).toBe(join(sharedFolder(dir), shared.id));
    const text = readFileSync(shared.path, 'utf-8');
    expect(text).toContain('origin: team');
    expect(text).toContain(BODY);
    expect(readTeamKeys(dir)).toHaveLength(1);
    expect(teamTagIn(text)).toBe(teamTagOf(readTeamKeys(dir)[0], ref.id));
  });

  it('reads the shared entries back with their fields', () => {
    const dir = project('read-back');
    const ref = createEntry(dir, {
      title: 'Port rule',
      body: BODY,
      decidedOn: '2027-01-10',
      evidence: 'Ticket 42',
      about: ['ports.ts'],
      tags: ['ports'],
    });
    const shared = shareEntry(dir, ref.id);

    const entries = readTeamEntries(dir);

    expect(entries).toHaveLength(1);
    const [entry] = entries;
    expect(entry).toMatchObject({
      id: shared.id,
      path: shared.path,
      title: 'Port rule',
      category: 'decision',
      tags: ['ports'],
      evidence: 'Ticket 42',
      about: ['ports.ts'],
      validFrom: '2027-01-10',
      lifecycle: 'active',
    });
    expect(entry?.content).toContain(BODY);
    expect(entry).not.toHaveProperty('created');
  });

  it('masks the secrets of the text before it is written', () => {
    const dir = project('masked');
    const ref = createEntry(dir, { title: 'Port rule', body: `Gate key ${SECRET} stays with ops.`, decidedOn: '2027-01-10' });

    const shared = shareEntry(dir, ref.id);

    const text = readFileSync(shared.path, 'utf-8');
    expect(text).not.toContain(SECRET);
    expect(text).toContain('Gate key');
    expect(text).toContain('stays with ops.');
  });

  it('leaves the private blocks out of the copy', () => {
    const dir = project('private-block');
    const ref = createEntry(dir, {
      title: 'Port rule',
      body: 'Reservations keep port 8080. <private>Acme pays 40 EUR a month</private> Ops owns the port.',
      decidedOn: '2027-01-10',
      evidence: 'Ticket 42 <private>Acme contact</private>',
    });

    const shared = shareEntry(dir, ref.id);

    const text = readFileSync(shared.path, 'utf-8');
    expect(text).not.toContain('Acme');
    expect(text).not.toContain('40 EUR');
    expect(text).toContain('Ops owns the port.');
    expect(text).toContain('Ticket 42');
  });

  it('masks a stored secret value before it is written', () => {
    const dir = project('stored-secret');
    setSecret(secretsDir(), { name: 'SHARE_TEST_TOKEN', kind: 'protected', value: STORED_VALUE });
    const ref = createEntry(dir, { title: 'Port rule', body: `The gate answers to ${STORED_VALUE} at noon.`, decidedOn: '2027-01-10' });

    const shared = shareEntry(dir, ref.id);

    const text = readFileSync(shared.path, 'utf-8');
    expect(text).not.toContain(STORED_VALUE);
    expect(text).toContain('at noon.');
  });

  it('refuses the copy while the secret store cannot be read, and writes nothing', () => {
    const dir = project('unreadable-store');
    const ref = seed(dir);
    mkdirSync(secretsDir(), { recursive: true });
    writeFileSync(join(secretsDir(), 'store.json'), 'not json');

    expect(() => shareEntry(dir, ref.id)).toThrow('the secret store cannot be read');
    expect(existsSync(join(dir, '.omc', 'wiki-shared'))).toBe(false);
  });

  it('leaves the recall fields of the personal page out of the copy', () => {
    const dir = project('personal-recall');
    const ref = seed(dir);
    const personal = entryOf(dir, ref.id).path;
    writeFileSync(
      personal,
      readFileSync(personal, 'utf-8').replace('schemaVersion: 1\n', 'schemaVersion: 1\nrecall: true\nrecall_summary: "Always show the port"\n'),
    );

    const shared = shareEntry(dir, ref.id);

    const text = readFileSync(shared.path, 'utf-8');
    expect(text).not.toContain('recall');
    expect(text).not.toContain('Always show the port');
  });

  it('leaves the imported_from record of the personal page out of the copy, and keeps it on the page', () => {
    const dir = project('imported-copy');
    const ref = seed(dir);
    const personal = entryOf(dir, ref.id).path;
    writeFileSync(
      personal,
      readFileSync(personal, 'utf-8').replace('schemaVersion: 1\n', `schemaVersion: 1\nimported_from: ${JSON.stringify(IMPORTED_FROM)}\n`),
    );

    const shared = shareEntry(dir, ref.id);

    expect(parseFrontmatter(readFileSync(personal, 'utf-8'))?.frontmatter.imported_from).toEqual(IMPORTED_FROM);
    expect(readFileSync(shared.path, 'utf-8')).not.toContain('imported_from');
    expect(readFileSync(shared.path, 'utf-8')).not.toContain(IMPORTED_FROM.source_digest);
  });

  it('drops the recall fields of a team file on read', () => {
    const dir = project('team-recall');
    const shared = sharedFolder(dir);
    mkdirSync(shared, { recursive: true });
    writeFileSync(
      join(shared, 'manual.md'),
      [
        '---',
        'title: "Manual"',
        'tags: []',
        'created: 2027-01-10T00:00:00.000Z',
        'updated: 2027-01-10T00:00:00.000Z',
        'sources: []',
        'links: []',
        'category: decision',
        'confidence: medium',
        'schemaVersion: 1',
        'origin: team',
        'recall: true',
        'recall_summary: "Always show this"',
        '---',
        '',
        '# Manual',
        '',
        'Body text.',
        '',
      ].join('\n'),
    );

    const entries = readTeamEntries(dir);

    expect(entries.map(entry => entry.id)).toEqual(['manual.md']);
    expect(entries[0]).not.toHaveProperty('recall');
    expect(entries[0]).not.toHaveProperty('recallSummary');
    expect(JSON.stringify(entries)).not.toContain('Always show this');
  });

  it('returns a team copy with its lifecycle, so a superseded or withdrawn copy is not read as active', () => {
    const dir = project('lifecycle');
    const shared = sharedFolder(dir);
    mkdirSync(shared, { recursive: true });
    const page = (title: string, lifecycle: string) =>
      [
        '---',
        `title: "${title}"`,
        'tags: []',
        'created: 2027-01-10T00:00:00.000Z',
        'updated: 2027-01-10T00:00:00.000Z',
        'sources: []',
        'links: []',
        'category: decision',
        'confidence: medium',
        'schemaVersion: 1',
        'origin: team',
        `lifecycle: ${lifecycle}`,
        '---',
        '',
        `# ${title}`,
        '',
        'Body text.',
        '',
      ].join('\n');
    writeFileSync(join(shared, 'old.md'), page('Old', 'superseded'));
    writeFileSync(join(shared, 'gone.md'), page('Gone', 'withdrawn'));
    writeFileSync(join(shared, 'new.md'), page('New', 'active'));

    const states = Object.fromEntries(readTeamEntries(dir).map(entry => [entry.id, entry.lifecycle]));

    expect(states).toEqual({ 'gone.md': 'withdrawn', 'new.md': 'active', 'old.md': 'superseded' });
  });

  it('names the copy after the masked title, so a secret in the title stays out of the file name', () => {
    const dir = project('masked-title');
    const ref = createEntry(dir, { title: `Key ${SECRET} rule`, body: BODY, decidedOn: '2027-01-10' });

    const shared = shareEntry(dir, ref.id);

    expect(shared.id).not.toMatch(/akiaiosfodnn7example/i);
    const text = readFileSync(shared.path, 'utf-8');
    const title = parseFrontmatter(text)?.frontmatter.title ?? '';
    expect(title).not.toContain(SECRET);
    expect(shared.id).toMatch(/-[0-9a-f]{8}\.md$/);
    expect(shared.id.startsWith(titleToSlug(title).replace(/\.md$/, ''))).toBe(true);
    expect(readdirSync(sharedFolder(dir))).toEqual([shared.id]);
  });

  it('keeps the secret, its lower-case form, the entry id and the key out of the name and the text of a copy', () => {
    const dir = project('no-secret');
    const ref = createEntry(dir, { title: `Key ${SECRET} rule`, body: BODY, decidedOn: '2027-01-10' });

    const shared = shareEntry(dir, ref.id);

    const [key] = readTeamKeys(dir);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    const text = readFileSync(shared.path, 'utf-8');
    for (const secret of [SECRET, SECRET.toLowerCase()]) {
      expect(shared.id).not.toContain(secret);
      expect(text).not.toContain(secret);
    }
    expect(text).not.toContain(ref.id);
    expect(text).not.toContain(key);
  });

  it('leaves a file named after the entry id, with no tag, as it is', () => {
    const dir = project('id-name');
    const ref = seed(dir);
    const shared = sharedFolder(dir);
    mkdirSync(shared, { recursive: true });
    const manual = pageText('Port rule', entryOf(dir, ref.id).created);
    writeFileSync(join(shared, ref.id), manual);

    const copy = shareEntry(dir, ref.id);

    expect(readFileSync(join(shared, ref.id), 'utf-8')).toBe(manual);
    expect(readdirSync(shared).sort()).toEqual([copy.id, ref.id].sort());
  });

  it('names two copies whose titles differ only in a secret after different files, so neither overwrites the other', () => {
    const dir = project('same-masked-title');
    const first = createEntry(dir, { title: `Key ${SECRET} rule`, body: 'First body.', decidedOn: '2027-01-10' });
    const second = createEntry(dir, { title: `Key ${OTHER_SECRET} rule`, body: 'Second body.', decidedOn: '2027-01-10' });

    const firstCopy = shareEntry(dir, first.id);
    const secondCopy = shareEntry(dir, second.id);

    expect(secondCopy.id).not.toBe(firstCopy.id);
    expect(readdirSync(sharedFolder(dir)).sort()).toEqual([firstCopy.id, secondCopy.id].sort());
    expect(readFileSync(firstCopy.path, 'utf-8')).toContain('First body.');
    expect(readFileSync(secondCopy.path, 'utf-8')).toContain('Second body.');
  });

  it('keeps the copies of two entries with the same creation time, and a new share of one leaves the other', () => {
    const dir = project('same-created');
    const port = seed(dir);
    const cache = createEntry(dir, { title: 'Cache rule', body: 'Cache for 60 seconds.', decidedOn: '2027-01-10' });
    expect(entryOf(dir, port.id).created).toBe(entryOf(dir, cache.id).created);
    const portCopy = shareEntry(dir, port.id);
    const cacheCopy = shareEntry(dir, cache.id);
    const cacheBefore = readFileSync(cacheCopy.path, 'utf-8');

    const again = shareEntry(dir, port.id);

    expect(again).toMatchObject({ id: portCopy.id, removed: [], updated: [] });
    expect(readFileSync(cacheCopy.path, 'utf-8')).toBe(cacheBefore);
    expect(readdirSync(sharedFolder(dir)).sort()).toEqual([cacheCopy.id, portCopy.id].sort());
  });

  it('keeps a copy of another project with the same title, found in this folder, as it is', () => {
    const mine = project('same-title-mine');
    const theirs = project('same-title-theirs');
    const mineRef = seed(mine);
    const theirsRef = seed(theirs);
    const theirsCopy = shareEntry(theirs, theirsRef.id);
    const theirsBytes = readFileSync(theirsCopy.path, 'utf-8');
    mkdirSync(sharedFolder(mine), { recursive: true });
    copyFileSync(theirsCopy.path, join(sharedFolder(mine), theirsCopy.id));

    const mineCopy = shareEntry(mine, mineRef.id);

    expect(mineCopy.id).not.toBe(theirsCopy.id);
    expect(readFileSync(join(sharedFolder(mine), theirsCopy.id), 'utf-8')).toBe(theirsBytes);
    expect(teamCopiesOfEntry(mine, mineRef.id)).toEqual([{ id: mineCopy.id, path: mineCopy.path }]);
  });

  it('replaces the copy when the title is changed by hand: one file, and the old one listed as removed', () => {
    const dir = project('title-change');
    const ref = seed(dir);
    const personal = entryOf(dir, ref.id).path;
    const first = shareEntry(dir, ref.id);
    writeFileSync(personal, readFileSync(personal, 'utf-8').replace('title: "Port rule"', 'title: "Port gate"'));

    const second = shareEntry(dir, ref.id);

    expect(second.id).not.toBe(first.id);
    expect(second.id).toMatch(/^port-gate-[0-9a-f]{8}\.md$/);
    expect(second.id.slice(-12)).toBe(first.id.slice(-12));
    expect(second.removed).toEqual([{ id: first.id, path: first.path }]);
    expect(readdirSync(sharedFolder(dir))).toEqual([second.id]);
  });

  it('replaces the copy when a stored secret changes the masking, and keeps one file', () => {
    const dir = project('mask-changes');
    const ref = createEntry(dir, { title: `Key ${SECRET} ${STORED_VALUE}`, body: BODY, decidedOn: '2027-01-10' });
    const before = shareEntry(dir, ref.id);
    setSecret(secretsDir(), { name: 'SHARE_TEST_TOKEN', kind: 'protected', value: STORED_VALUE });

    const after = shareEntry(dir, ref.id);

    expect(after.id).not.toBe(before.id);
    expect(after.removed).toEqual([{ id: before.id, path: before.path }]);
    expect(readdirSync(sharedFolder(dir))).toEqual([after.id]);
  });

  it('shares one title twice into one file, and on a system that ignores case also under a lower-case name', () => {
    const dir = project('case-name');
    const ref = createEntry(dir, { title: 'JWT', body: BODY, decidedOn: '2027-01-10' });
    // The page is named as a manual file would name it, JWT.md: on a system that ignores case, jwt.md names the same file.
    renameSync(ref.path, join(ref.path, '..', 'JWT.md'));
    const first = shareEntry(dir, 'JWT.md');

    const again = shareEntry(dir, 'JWT.md');

    expect(again).toMatchObject({ id: first.id, path: first.path, removed: [], updated: [] });
    expect(readdirSync(sharedFolder(dir))).toEqual([first.id]);
    expect(readFileSync(again.path, 'utf-8')).toContain(BODY);
    expect(readTeamEntries(dir).map(entry => entry.id)).toEqual([again.id]);
    // The lower-case name reaches the same file only where the file system ignores case; elsewhere it names no entry.
    const ignoresCase = existsSync(join(getWikiDir(dir), 'jwt.md'));
    if (ignoresCase) expect(shareEntry(dir, 'jwt.md').id).toBe(first.id);
    else expect(() => shareEntry(dir, 'jwt.md')).toThrow('the entry is named JWT.md on disk');
  });

  it('refuses to replace a file under the copy name that has no tag of this entry, and leaves it unchanged', () => {
    const dir = project('foreign-untagged');
    const ref = seed(dir);
    const first = shareEntry(dir, ref.id);
    const foreign = pageText('Manual', entryOf(dir, ref.id).created);
    writeFileSync(first.path, foreign);

    expect(() => shareEntry(dir, ref.id)).toThrow(`team entries refused: ${first.path} is another team file`);

    expect(readFileSync(first.path, 'utf-8')).toBe(foreign);
  });

  it('refuses to replace a file under the copy name that has the tag of another key, and leaves it unchanged', () => {
    const dir = project('foreign-tagged');
    const ref = seed(dir);
    const first = shareEntry(dir, ref.id);
    const foreign = pageText('Manual', entryOf(dir, ref.id).created, [`team_entry: ${teamTagOf('ab'.repeat(32), ref.id)}`]);
    writeFileSync(first.path, foreign);

    expect(() => shareEntry(dir, ref.id)).toThrow(`team entries refused: ${first.path} is another team file`);

    expect(readFileSync(first.path, 'utf-8')).toBe(foreign);
  });

  it('marks the copy of a replaced entry as superseded, and leaves a colleague copy with the same text as it is', () => {
    const dir = project('replaced-copy');
    const first = seed(dir);
    const before = entryOf(dir, first.id);
    const oldCopy = shareEntry(dir, first.id);
    const colleague = join(sharedFolder(dir), 'colleague-port.md');
    writeFileSync(colleague, readFileSync(oldCopy.path, 'utf-8').replace(/team_entry: .*\n/, ''));
    const colleagueBefore = readFileSync(colleague, 'utf-8');
    const replacement = replaceEntry(
      dir,
      first.id,
      { title: 'Port rule two', body: 'Reservations keep port 9090.', decidedOn: '2027-01-15' },
      { expectedRevision: before.revision, expectedSha256: before.sha256, requestId: 'replace-port-rule' },
    );

    const copy = shareEntry(dir, replacement.id);

    expect(copy.updated).toEqual([{ id: oldCopy.id, path: oldCopy.path }]);
    expect(copy.removed).toEqual([]);
    expect(readFileSync(oldCopy.path, 'utf-8')).toContain('lifecycle: superseded');
    expect(readFileSync(oldCopy.path, 'utf-8')).toContain('valid_until: "2027-01-15"');
    expect(readFileSync(colleague, 'utf-8')).toBe(colleagueBefore);
  });

  it('marks the copy of a page that a merge removed as superseded, and lists it as updated', () => {
    const dir = project('merged-away');
    const ref = seed(dir);
    shareEntry(dir, ref.id);
    const [key] = readTeamKeys(dir);
    const gone = join(sharedFolder(dir), 'gone-copy.md');
    writeFileSync(gone, pageText('Gone', entryOf(dir, ref.id).created, [`team_entry: ${teamTagOf(key, 'gone.md')}`]));
    const personal = entryOf(dir, ref.id).path;
    writeFileSync(personal, readFileSync(personal, 'utf-8').replace('schemaVersion: 1\n', 'schemaVersion: 1\nmerged_from: ["gone.md"]\n'));

    const again = shareEntry(dir, ref.id);

    expect(again.updated).toEqual([{ id: 'gone-copy.md', path: gone }]);
    expect(readFileSync(gone, 'utf-8')).toContain('lifecycle: superseded');
  });

  it('marks the copy of a withdrawn entry as withdrawn, and names the copy it changed', () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const dir = project('withdrawn');
    const ref = seed(dir);
    const copy = shareEntry(dir, ref.id);
    withdraw(dir, ref.id, 'withdraw-port-rule');

    const marked = shareEntry(dir, ref.id);

    expect(marked).toMatchObject({ id: copy.id, lifecycle: 'withdrawn', removed: [], updated: [{ id: copy.id, path: copy.path }] });
    expect(readFileSync(copy.path, 'utf-8')).toContain('lifecycle: withdrawn');
  });

  it('refuses to share a withdrawn entry that has no copy, and creates no folder', () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const dir = project('withdrawn-no-copy');
    const ref = seed(dir);
    withdraw(dir, ref.id, 'withdraw-without-copy');

    expect(() => shareEntry(dir, ref.id)).toThrow(`${ref.id} is withdrawn: only an active entry is shared`);
    expect(existsSync(sharedFolder(dir))).toBe(false);
  });

  it('withdraws, undoes the withdrawal, and shares again into the same file', () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const dir = project('withdraw-undo');
    const ref = seed(dir);
    const copy = shareEntry(dir, ref.id);
    withdraw(dir, ref.id, 'withdraw-then-undo');
    expect(shareEntry(dir, ref.id).lifecycle).toBe('withdrawn');
    runWikiLifecycle(dir, { action: 'undo', target: 'withdraw-then-undo', requestId: 'undo-withdraw', reason: 'test' });
    expect(entryOf(dir, ref.id).lifecycle).toBe('active');

    const again = shareEntry(dir, ref.id);

    expect(again).toMatchObject({ id: copy.id, path: copy.path, lifecycle: 'active' });
    expect(readFileSync(again.path, 'utf-8')).not.toContain('lifecycle: withdrawn');
    expect(readTeamEntries(dir)).toEqual([expect.objectContaining({ id: copy.id, lifecycle: 'active' })]);
  });

  it('leaves the personal page as it is, and the approval of the entry still holds', () => {
    const dir = project('approval');
    const ref = seed(dir);
    const entry = entryOf(dir, ref.id);
    approveEntry(dir, ref.id, entry.sha256);
    const personalBefore = readFileSync(entry.path);

    shareEntry(dir, ref.id);

    expect(readFileSync(entry.path).equals(personalBefore)).toBe(true);
    expect(isApproved(dir, ref.id, entry.sha256)).toBe(true);
  });

  it('refuses a share when the entry file changed after it was read, and creates no copy', () => {
    const dir = project('changed-entry');
    const ref = seed(dir);
    const personal = entryOf(dir, ref.id).path;
    lockHook.calls = 0;
    lockHook.at = 2;
    lockHook.run = () => writeFileSync(personal, readFileSync(personal, 'utf-8').replace(BODY, 'Reservations keep port 9090.'));

    expect(() => shareEntry(dir, ref.id)).toThrow(`${ref.id} changed while it was shared; run the command again`);

    expect(lockHook.run).toBeNull();
    expect(existsSync(sharedFolder(dir))).toBe(false);
  });

  it('finds only the copies of its own project when two projects hold an entry with the same id, also after the copies cross over', () => {
    const mine = project('same-id-mine');
    const theirs = project('same-id-theirs');
    const mineRef = seed(mine);
    const theirsRef = seed(theirs);
    expect(theirsRef.id).toBe(mineRef.id);
    const mineCopy = shareEntry(mine, mineRef.id);
    const theirsCopy = shareEntry(theirs, theirsRef.id);

    expect(teamCopiesOfEntry(mine, mineRef.id)).toEqual([{ id: mineCopy.id, path: mineCopy.path }]);
    expect(teamCopiesOfEntry(theirs, theirsRef.id)).toEqual([{ id: theirsCopy.id, path: theirsCopy.path }]);

    // Each project's copy also lands in the other project's folder: the two copies cross over, and each project keeps its own.
    const mineBytes = readFileSync(mineCopy.path, 'utf-8');
    const theirsBytes = readFileSync(theirsCopy.path, 'utf-8');
    copyFileSync(theirsCopy.path, join(sharedFolder(mine), theirsCopy.id));
    copyFileSync(mineCopy.path, join(sharedFolder(theirs), mineCopy.id));

    expect(shareEntry(mine, mineRef.id)).toMatchObject({ id: mineCopy.id, removed: [], updated: [] });
    expect(shareEntry(theirs, theirsRef.id)).toMatchObject({ id: theirsCopy.id, removed: [], updated: [] });
    expect(teamCopiesOfEntry(mine, mineRef.id)).toEqual([{ id: mineCopy.id, path: mineCopy.path }]);
    expect(teamCopiesOfEntry(theirs, theirsRef.id)).toEqual([{ id: theirsCopy.id, path: theirsCopy.path }]);
    expect(readFileSync(mineCopy.path, 'utf-8')).toBe(mineBytes);
    expect(readFileSync(theirsCopy.path, 'utf-8')).toBe(theirsBytes);
    expect(readFileSync(join(sharedFolder(mine), theirsCopy.id), 'utf-8')).toBe(theirsBytes);
    expect(readFileSync(join(sharedFolder(theirs), mineCopy.id), 'utf-8')).toBe(mineBytes);
  });

  it('returns no copies, and reads no keys, while there is no shared folder', () => {
    const dir = project('copies-none');
    const ref = seed(dir);
    writeFileSync(join(getWikiDir(dir), TEAM_KEYS_FILE), 'not json');

    expect(teamCopiesOfEntry(dir, ref.id)).toEqual([]);
  });

  it('leaves out of the other entries the copies of the given ids, and keeps the rest', () => {
    const dir = project('other-entries');
    const ref = seed(dir);
    const copy = shareEntry(dir, ref.id);
    writeFileSync(join(sharedFolder(dir), 'colleague.md'), pageText('Colleague', entryOf(dir, ref.id).created));

    expect(readOtherTeamEntries(dir, [ref.id]).map(entry => entry.id)).toEqual(['colleague.md']);
    expect(readOtherTeamEntries(dir, []).map(entry => entry.id)).toEqual([copy.id, 'colleague.md'].sort());
  });

  it('leaves out the copy of an entry that a merge chain took in, when only the archive names it', () => {
    delete process.env.OMC_MEMORY;
    process.env.OMC_WIKI_HISTORY = '1';
    const dir = project('merge-chain-copies');
    const first = createEntry(dir, { title: 'Port rule', body: BODY, decidedOn: '2027-01-10' });
    const copy = shareEntry(dir, first.id);
    const second = createEntry(dir, { title: 'Port rule two', body: 'Reservations keep port 9090.', decidedOn: '2027-01-10' });
    runWikiLifecycle(dir, { action: 'merge', page: second.id, other: first.id, requestId: 'merge-chain-first', reason: 'duplicate' });
    const third = createEntry(dir, { title: 'Port rule three', body: 'Reservations keep port 7070.', decidedOn: '2027-01-10' });
    runWikiLifecycle(dir, { action: 'merge', page: third.id, other: second.id, requestId: 'merge-chain-second', reason: 'duplicate' });
    shareEntry(dir, third.id);

    // The search passes the live page and the merged_from names of the live pages: the third page names the second, and the copy of
    // the first is named only by the archived second page.
    expect(readFileSync(copy.path, 'utf-8')).toContain('lifecycle: superseded');
    expect(readOtherTeamEntries(dir, [third.id, second.id]).map(entry => entry.id)).toEqual([]);
  });

  it('refuses a share under a name that differs from the file on disk only in letter case, and names the file on disk', () => {
    const dir = project('share-other-case');
    const ref = createEntry(dir, { title: 'JWT', body: BODY, decidedOn: '2027-01-10' });
    renameSync(ref.path, join(ref.path, '..', 'JWT.md'));

    expect(() => shareEntry(dir, 'jwt.md')).toThrow('the entry is named JWT.md on disk, so give that name');
    expect(existsSync(sharedFolder(dir))).toBe(false);
  });

  it('refuses a share while the key file is damaged, and leaves the copies and the keys as they are', () => {
    const dir = project('damaged-keys');
    const ref = seed(dir);
    const copy = shareEntry(dir, ref.id);
    const copyBefore = readFileSync(copy.path, 'utf-8');
    const keysPath = join(getWikiDir(dir), TEAM_KEYS_FILE);
    writeFileSync(keysPath, 'not json');

    expect(() => shareEntry(dir, ref.id)).toThrow('team keys cannot be read');

    expect(readFileSync(copy.path, 'utf-8')).toBe(copyBefore);
    expect(readFileSync(keysPath, 'utf-8')).toBe('not json');
  });

  it('refuses to share an entry whose lifecycle this version does not know, and writes nothing', () => {
    const dir = project('unknown-lifecycle-entry');
    const ref = seed(dir);
    const personal = entryOf(dir, ref.id).path;
    writeFileSync(
      personal,
      readFileSync(personal, 'utf-8').replace('schemaVersion: 1\n', 'schemaVersion: 1\nlifecycle: archived\n'),
    );

    expect(() => shareEntry(dir, ref.id)).toThrow('does not know');
    expect(existsSync(join(dir, '.omc', 'wiki-shared'))).toBe(false);
  });

  it('skips a team copy whose lifecycle this version does not know', () => {
    const dir = project('unknown-lifecycle-copy');
    const shared = sharedFolder(dir);
    mkdirSync(shared, { recursive: true });
    writeFileSync(
      join(shared, 'archived.md'),
      [
        '---',
        'title: "Archived"',
        'tags: []',
        'created: 2027-01-10T00:00:00.000Z',
        'updated: 2027-01-10T00:00:00.000Z',
        'sources: []',
        'links: []',
        'category: decision',
        'confidence: medium',
        'schemaVersion: 1',
        'origin: team',
        'lifecycle: archived',
        '---',
        '',
        '# Archived',
        '',
        'Body text.',
        '',
      ].join('\n'),
    );

    expect(readTeamEntries(dir)).toEqual([]);
  });

  it('skips a team file that does not parse and a file that is not a page', () => {
    const dir = project('skips');
    const shared = sharedFolder(dir);
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, 'broken.md'), 'no frontmatter here\n');
    writeFileSync(join(shared, 'notes.txt'), 'not a page\n');
    const ref = seed(dir);
    const copy = shareEntry(dir, ref.id);

    expect(readTeamEntries(dir).map(entry => entry.id)).toEqual([copy.id]);
  });

  it('refuses an entry that is not there', () => {
    const dir = project('missing');
    seed(dir);

    expect(() => shareEntry(dir, 'missing.md')).toThrow('no entry named missing.md');
    expect(existsSync(join(dir, '.omc', 'wiki-shared'))).toBe(false);
  });

  it('refuses an entry that is superseded, and creates no folder without a copy', () => {
    const dir = project('superseded');
    const first = seed(dir);
    const before = entryOf(dir, first.id);
    replaceEntry(
      dir,
      first.id,
      { title: 'Port rule two', body: 'Reservations keep port 9090.', decidedOn: '2027-01-15' },
      { expectedRevision: before.revision, expectedSha256: before.sha256, requestId: 'replace-port-rule' },
    );

    expect(() => shareEntry(dir, first.id)).toThrow('only an active entry is shared');
    expect(existsSync(sharedFolder(dir))).toBe(false);
  });

  it('refuses a text that the memory blacklist names, with the guard on', () => {
    const dir = project('blacklisted');
    const ref = seed(dir);
    const entry = addBlacklistEntry(dir, { pattern: 'port 8080', kind: 'substring', reason: 'test' });
    process.env.OMC_MEMORY_GUARD = '1';

    expect(() => shareEntry(dir, ref.id)).toThrow(`BLACKLISTED:${entry.id}`);
    expect(existsSync(sharedFolder(dir))).toBe(false);
  });

  itWithLinks('refuses a shared folder that is a link to a folder outside the project', () => {
    const dir = project('linked-folder');
    const ref = seed(dir);
    const outside = join(base, 'outside-folder');
    mkdirSync(outside);
    symlinkSync(outside, join(dir, '.omc', 'wiki-shared'), 'dir');

    expect(() => shareEntry(dir, ref.id)).toThrow('is a link');
    expect(readdirSync(outside)).toEqual([]);
    expect(() => readTeamEntries(dir)).toThrow('is a link');
  });

  itWithLinks('refuses a team page that is a link to a file outside the shared folder', () => {
    const dir = project('linked-file');
    const ref = seed(dir);
    const personal = entryOf(dir, ref.id).path;
    const shared = sharedFolder(dir);
    mkdirSync(shared, { recursive: true });
    symlinkSync(personal, join(shared, ref.id), 'file');
    const personalBefore = readFileSync(personal, 'utf-8');

    expect(() => shareEntry(dir, ref.id)).toThrow('is a link');
    expect(readFileSync(personal, 'utf-8')).toBe(personalBefore);
    expect(() => readTeamEntries(dir)).toThrow('is a link');
  });

  it('refuses to mark a copy whose header does not parse, names its path, and leaves its bytes as they are', () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const dir = project('broken-header-copy');
    const ref = seed(dir);
    const copy = shareEntry(dir, ref.id);
    // The opening line of the header is broken, so the page does not parse. The team tag below it still reads.
    const broken = readFileSync(copy.path, 'utf-8').replace(/^---\n/, '--\n');
    writeFileSync(copy.path, broken);
    withdraw(dir, ref.id, 'withdraw-broken-header');

    expect(() => shareEntry(dir, ref.id)).toThrow(`team entries refused: ${copy.path} is not marked withdrawn`);
    expect(readFileSync(copy.path, 'utf-8')).toBe(broken);
  });

  it('keeps the bytes of a copy that holds a git conflict marker, and refuses to mark it', () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const dir = project('conflict-copy');
    const ref = seed(dir);
    const copy = shareEntry(dir, ref.id);
    const conflict = `<<<<<<< HEAD\n${BODY}\n=======\nReservations keep port 9090.\n>>>>>>> topic`;
    const conflicted = readFileSync(copy.path, 'utf-8').replace(BODY, conflict);
    writeFileSync(copy.path, conflicted);
    withdraw(dir, ref.id, 'withdraw-conflicted-copy');

    expect(() => shareEntry(dir, ref.id)).toThrow(`team entries refused: ${copy.path} is not marked withdrawn`);
    expect(readFileSync(copy.path, 'utf-8')).toBe(conflicted);
  });

  it('marks the copy of an entry that an earlier merge archived, after a second merge, with the memory switch off', () => {
    delete process.env.OMC_MEMORY;
    process.env.OMC_WIKI_HISTORY = '1';
    const dir = project('merged-twice');
    const first = createEntry(dir, { title: 'Port rule', body: BODY, decidedOn: '2027-01-10' });
    const copy = shareEntry(dir, first.id);
    const second = createEntry(dir, { title: 'Port rule two', body: 'Reservations keep port 9090.', decidedOn: '2027-01-10' });
    runWikiLifecycle(dir, { action: 'merge', page: second.id, other: first.id, requestId: 'merge-first-into-second', reason: 'duplicate' });
    const third = createEntry(dir, { title: 'Port rule three', body: 'Reservations keep port 7070.', decidedOn: '2027-01-10' });
    runWikiLifecycle(dir, { action: 'merge', page: third.id, other: second.id, requestId: 'merge-second-into-third', reason: 'duplicate' });

    const marked = shareEntry(dir, third.id);

    expect(marked.updated).toEqual([{ id: copy.id, path: copy.path }]);
    expect(readFileSync(copy.path, 'utf-8')).toContain('lifecycle: superseded');
  });

  itIgnoresCase('removes the copy, the approval and the recall state of an entry that is named in another letter case', () => {
    const dir = project('purge-letter-case');
    const ref = createEntry(dir, { title: 'JWT', body: BODY, decidedOn: '2027-01-10' });
    renameSync(ref.path, join(ref.path, '..', 'JWT.md'));
    const copy = shareEntry(dir, 'JWT.md');
    const sha256 = entryOf(dir, 'JWT.md').sha256;
    approveEntry(dir, 'JWT.md', sha256);
    const recall = join(dir, '.omc', 'state', 'memory-recall.json');
    mkdirSync(join(dir, '.omc', 'state'), { recursive: true });
    writeFileSync(recall, JSON.stringify({ injected: { 'wiki:JWT': { turn: 2, sha256: 'a'.repeat(64), preview: BODY } } }));

    expect(() => planPurge(dir, 'jwt.md')).toThrow(PurgeNameError);
    expect(() => planPurge(dir, 'jwt.md')).toThrow('named JWT.md on disk');
    expect(existsSync(copy.path)).toBe(true);
    expect(existsSync(join(getWikiDir(dir), 'JWT.md'))).toBe(true);
    expect(isApproved(dir, 'JWT.md', sha256)).toBe(true);

    const plan = planPurge(dir, 'JWT.md');
    expect(plan.items.map(item => item.kind)).toEqual(expect.arrayContaining(['shared', 'page', 'recall', 'approval']));
    expect(purgeEntry(plan).remaining).toEqual([]);

    expect(existsSync(copy.path)).toBe(false);
    expect(existsSync(join(getWikiDir(dir), 'JWT.md'))).toBe(false);
    expect(isApproved(dir, 'JWT.md', sha256)).toBe(false);
    expect(readFileSync(recall, 'utf-8')).not.toContain('wiki:JWT');
  });
});
