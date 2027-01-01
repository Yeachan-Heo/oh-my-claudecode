import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { secretsDir, setSecret } from '../../../../scripts/lib/secret-store.mjs';
import { addBlacklistEntry } from '../../../lib/memory-guard/blacklist.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { createEntry, type EntryRecord, type EntryRef, readEntry, replaceEntry } from '../entries.js';
import { readTeamEntries, shareEntry } from '../team.js';

// The AWS example key is a fixed, public test value; it matches the secret mask.
const SECRET = 'AKIAIOSFODNN7EXAMPLE';
const BODY = 'Reservations keep port 8080.';
// Stored as a secret value; its shape matches no credential pattern, so only the stored-value mask can hide it.
const STORED_VALUE = 'plum-harbor-4471';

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

function seed(dir: string, body = BODY): EntryRef {
  return createEntry(dir, { title: 'Port rule', body, decidedOn: '2027-01-10' });
}

function entryOf(dir: string, id: string): EntryRecord {
  const entry = readEntry(dir, id);
  if (entry === null) throw new Error(`no entry ${id}`);
  return entry;
}

function sharedFileOf(dir: string, id: string): string {
  return join(dir, '.omc', 'wiki-shared', id);
}

describe('team entries', () => {
  it('shares nothing without the share command', () => {
    const dir = project('nothing-shared');
    seed(dir);

    expect(readTeamEntries(dir)).toEqual([]);
    expect(existsSync(join(dir, '.omc', 'wiki-shared'))).toBe(false);
  });

  it('writes the copy into .omc/wiki-shared, marked with origin team', () => {
    const dir = project('copy');
    const ref = seed(dir);

    const shared = shareEntry(dir, ref.id);

    expect(shared.id).toBe(ref.id);
    expect(shared.path).toBe(sharedFileOf(dir, ref.id));
    const text = readFileSync(shared.path, 'utf-8');
    expect(text).toContain('origin: team');
    expect(text).toContain(BODY);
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
    shareEntry(dir, ref.id);

    const entries = readTeamEntries(dir);

    expect(entries).toHaveLength(1);
    const [entry] = entries;
    expect(entry).toMatchObject({
      id: ref.id,
      path: sharedFileOf(dir, ref.id),
      title: 'Port rule',
      category: 'decision',
      tags: ['ports'],
      evidence: 'Ticket 42',
      about: ['ports.ts'],
      validFrom: '2027-01-10',
      lifecycle: 'active',
    });
    expect(entry?.content).toContain(BODY);
  });

  it('masks the secrets of the text before it is written', () => {
    const dir = project('masked');
    const ref = createEntry(dir, { title: 'Port rule', body: `Gate key ${SECRET} stays with ops.`, decidedOn: '2027-01-10' });

    shareEntry(dir, ref.id);

    const text = readFileSync(sharedFileOf(dir, ref.id), 'utf-8');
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

    shareEntry(dir, ref.id);

    const text = readFileSync(sharedFileOf(dir, ref.id), 'utf-8');
    expect(text).not.toContain('Acme');
    expect(text).not.toContain('40 EUR');
    expect(text).toContain('Ops owns the port.');
    expect(text).toContain('Ticket 42');
  });

  it('masks a stored secret value before it is written', () => {
    const dir = project('stored-secret');
    setSecret(secretsDir(), { name: 'SHARE_TEST_TOKEN', kind: 'protected', value: STORED_VALUE });
    const ref = createEntry(dir, { title: 'Port rule', body: `The gate answers to ${STORED_VALUE} at noon.`, decidedOn: '2027-01-10' });

    shareEntry(dir, ref.id);

    const text = readFileSync(sharedFileOf(dir, ref.id), 'utf-8');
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

    shareEntry(dir, ref.id);

    const text = readFileSync(sharedFileOf(dir, ref.id), 'utf-8');
    expect(text).not.toContain('recall');
    expect(text).not.toContain('Always show the port');
  });

  it('drops the recall fields of a team file on read', () => {
    const dir = project('team-recall');
    const shared = join(dir, '.omc', 'wiki-shared');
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
    const shared = join(dir, '.omc', 'wiki-shared');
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

  it('skips a team file that does not parse and a file that is not a page', () => {
    const dir = project('skips');
    const shared = join(dir, '.omc', 'wiki-shared');
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, 'broken.md'), 'no frontmatter here\n');
    writeFileSync(join(shared, 'notes.txt'), 'not a page\n');
    const ref = seed(dir);
    shareEntry(dir, ref.id);

    expect(readTeamEntries(dir).map(entry => entry.id)).toEqual([ref.id]);
  });

  it('refuses an entry that is not there', () => {
    const dir = project('missing');
    seed(dir);

    expect(() => shareEntry(dir, 'missing.md')).toThrow('no entry named missing.md');
    expect(existsSync(join(dir, '.omc', 'wiki-shared'))).toBe(false);
  });

  it('refuses an entry that is superseded', () => {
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
    expect(existsSync(sharedFileOf(dir, first.id))).toBe(false);
  });

  it('refuses a text that the memory blacklist names, with the guard on', () => {
    const dir = project('blacklisted');
    const ref = seed(dir);
    const entry = addBlacklistEntry(dir, { pattern: 'port 8080', kind: 'substring', reason: 'test' });
    process.env.OMC_MEMORY_GUARD = '1';

    expect(() => shareEntry(dir, ref.id)).toThrow(`BLACKLISTED:${entry.id}`);
    expect(existsSync(sharedFileOf(dir, ref.id))).toBe(false);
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
    const shared = join(dir, '.omc', 'wiki-shared');
    mkdirSync(shared, { recursive: true });
    symlinkSync(personal, join(shared, ref.id), 'file');
    const personalBefore = readFileSync(personal, 'utf-8');

    expect(() => shareEntry(dir, ref.id)).toThrow('is a link');
    expect(readFileSync(personal, 'utf-8')).toBe(personalBefore);
    expect(() => readTeamEntries(dir)).toThrow('is a link');
  });
});
