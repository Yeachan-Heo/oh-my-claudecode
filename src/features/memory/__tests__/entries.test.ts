import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parseFrontmatter, serializePage, titleToSlug } from '../../../hooks/wiki/storage.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { createEntry, listEntries, readEntry, replaceEntry, type EntryRecord } from '../entries.js';

const JOURNAL = '.entry-replace.json';

// Makes the next write to a file whose path ends with `failure.on` throw, once.
const failure = vi.hoisted(() => ({ on: null as string | null }));
vi.mock('../../../lib/atomic-write.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../lib/atomic-write.js')>();
  return {
    ...actual,
    atomicWriteFileSync: (filePath: string, content: string | Uint8Array) => {
      const name = failure.on;
      if (name !== null && filePath.endsWith(name)) {
        failure.on = null;
        throw new Error(`interrupted writing ${name}`);
      }
      actual.atomicWriteFileSync(filePath, content);
    },
  };
});

// Frontmatter as serializePage wrote it before the origin, evidence and about fields existed.
const OLD_PAGE = [
  '---',
  'title: "Old decision"',
  'tags: ["ops"]',
  'created: 2026-01-01T00:00:00.000Z',
  'updated: 2026-01-01T00:00:00.000Z',
  'sources: []',
  'links: []',
  'category: decision',
  'confidence: medium',
  'schemaVersion: 1',
  '---',
  '',
  '# Old decision',
  '',
  'Keep the old text.',
  '',
].join('\n');

const holds = (entry: EntryRecord, day: string): boolean =>
  (entry.validFrom === undefined || day >= entry.validFrom) &&
  (entry.validUntil === undefined || day < entry.validUntil);

let base: string;
let savedHome: string | undefined;
let savedUserProfile: string | undefined;
let savedStateDir: string | undefined;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'entries-')));
  savedHome = process.env.HOME;
  savedUserProfile = process.env.USERPROFILE;
  savedStateDir = process.env.OMC_STATE_DIR;
  process.env.HOME = join(base, 'home');
  process.env.USERPROFILE = process.env.HOME;
  mkdirSync(process.env.HOME, { recursive: true });
  delete process.env.OMC_STATE_DIR;
  failure.on = null;
  clearWorktreeCache();
});

afterEach(() => {
  restoreEnv('HOME', savedHome);
  restoreEnv('USERPROFILE', savedUserProfile);
  restoreEnv('OMC_STATE_DIR', savedStateDir);
  rmSync(base, { recursive: true, force: true });
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function project(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function wikiDirOf(dir: string): string {
  return join(dir, '.omc', 'wiki');
}

describe('memory entries', () => {
  it('reads and rewrites an old page byte for byte', () => {
    const dir = project('old');
    mkdirSync(wikiDirOf(dir), { recursive: true });
    writeFileSync(join(wikiDirOf(dir), 'old-decision.md'), OLD_PAGE);

    const parsed = parseFrontmatter(OLD_PAGE);
    expect(parsed).not.toBeNull();
    expect(serializePage({ filename: 'old-decision.md', ...parsed! })).toBe(OLD_PAGE);

    const entry = readEntry(dir, 'old-decision.md');
    expect(entry?.origin).toBeUndefined();
    expect(entry?.evidence).toBeUndefined();
    expect(entry?.about).toEqual([]);
    expect(entry?.lifecycle).toBe('active');
  });

  it('stores origin, evidence and about and reads them back', () => {
    const dir = project('fields');
    const ref = createEntry(dir, {
      title: 'Cache TTL',
      body: 'Use 60 seconds.',
      origin: 'owner',
      evidence: 'ticket 12 said so',
      about: ['src/cache.ts', 'ISSUE-12'],
      decidedOn: '2026-03-04',
    });

    const entry = readEntry(dir, ref.id);
    expect(entry).toMatchObject({
      origin: 'owner',
      evidence: 'ticket 12 said so',
      about: ['src/cache.ts', 'ISSUE-12'],
      validFrom: '2026-03-04',
      validUntil: undefined,
      lifecycle: 'active',
    });
    expect(entry?.content).toContain('Use 60 seconds.');
  });

  it('keeps colons, newlines, quotes and non-ASCII text in values', () => {
    const dir = project('escapes');
    const input = {
      title: 'Port: 8080 — zażółć 日本語',
      body: 'Zażółć ✓\nsecond line: "quoted" \\ back',
      origin: 'agent' as const,
      evidence: 'line one\nline "two": ✓ \\',
      about: ['src/a:b.ts', 'ISSUE #12: ok', 'módulo/ü'],
    };
    const ref = createEntry(dir, input);

    const entry = readEntry(dir, ref.id);
    expect(entry?.title).toBe(input.title);
    expect(entry?.evidence).toBe(input.evidence);
    expect(entry?.about).toEqual(input.about);
    expect(entry?.content).toContain(input.body);
  });

  it('refuses to create an entry over an existing page', () => {
    const dir = project('dup');
    createEntry(dir, { title: 'Same', body: 'one' });
    expect(() => createEntry(dir, { title: 'Same', body: 'two' })).toThrow('already exists');
  });

  it('ends the old entry and starts the new one on the decision day', () => {
    const dir = project('replace');
    const old = createEntry(dir, { title: 'Use port 8080', body: 'old', origin: 'owner', decidedOn: '2026-01-01' });
    const next = replaceEntry(dir, old.id, { title: 'Use port 9090', body: 'new', origin: 'owner', decidedOn: '2026-12-31' });

    const oldRecord = readEntry(dir, old.id);
    expect(oldRecord).toMatchObject({
      lifecycle: 'superseded',
      supersededBy: next.id,
      validFrom: '2026-01-01',
      validUntil: '2026-12-31',
    });

    const newRecord = readEntry(dir, next.id);
    expect(newRecord).toMatchObject({
      lifecycle: 'active',
      supersedes: [old.id],
      validFrom: '2026-12-31',
      validUntil: undefined,
    });
  });

  it('holds the old decision the day before the change and the new one from the change day', () => {
    const dir = project('days');
    const old = createEntry(dir, { title: 'Rate limit', body: 'old', decidedOn: '2026-01-01' });
    const next = replaceEntry(dir, old.id, { title: 'Rate limit v2', body: 'new', decidedOn: '2026-12-31' });
    const oldRecord = readEntry(dir, old.id)!;
    const newRecord = readEntry(dir, next.id)!;

    expect(holds(oldRecord, '2026-12-30')).toBe(true);
    expect(holds(newRecord, '2026-12-30')).toBe(false);
    expect(holds(oldRecord, '2026-12-31')).toBe(false);
    expect(holds(newRecord, '2026-12-31')).toBe(true);
    expect(holds(newRecord, '2027-01-01')).toBe(true);
  });

  it('defaults the decision day to today when none is given', () => {
    const dir = project('today');
    const ref = createEntry(dir, { title: 'Default day', body: 'x' });
    expect(readEntry(dir, ref.id)?.validFrom).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('refuses a decision day before the replaced entry holds, an impossible day, and a second replacement', () => {
    const dir = project('refuse-day');
    const old = createEntry(dir, { title: 'Pick db', body: 'x', decidedOn: '2026-06-01' });
    expect(() => replaceEntry(dir, old.id, { title: 'Pick db 2', body: 'y', decidedOn: '2026-05-31' })).toThrow('before');
    expect(() => replaceEntry(dir, old.id, { title: 'Pick db 2', body: 'y', decidedOn: '2026-02-30' })).toThrow('calendar');

    replaceEntry(dir, old.id, { title: 'Pick db 2', body: 'y', decidedOn: '2026-07-01' });
    expect(() => replaceEntry(dir, old.id, { title: 'Pick db 3', body: 'z', decidedOn: '2026-08-01' })).toThrow('already superseded');
  });

  it('keeps the old entry active when the replacement is interrupted before the journal is written', () => {
    const dir = project('interrupt-before');
    const old = createEntry(dir, { title: 'Old thing', body: 'x' });
    const newId = titleToSlug('New thing');
    failure.on = JOURNAL;

    expect(() => replaceEntry(dir, old.id, { title: 'New thing', body: 'y' })).toThrow('interrupted');
    expect(readEntry(dir, old.id)?.lifecycle).toBe('active');
    expect(readEntry(dir, newId)).toBeNull();
    expect(existsSync(join(wikiDirOf(dir), JOURNAL))).toBe(false);
  });

  it('completes the replacement on the next access when it is interrupted after the journal is written', () => {
    const dir = project('interrupt-after');
    const old = createEntry(dir, { title: 'Old thing', body: 'x', decidedOn: '2026-01-01' });
    const newId = titleToSlug('New thing');
    failure.on = old.id;

    expect(() => replaceEntry(dir, old.id, { title: 'New thing', body: 'y', decidedOn: '2026-12-31' })).toThrow('interrupted');

    const listed = listEntries(dir).map(entry => entry.id).sort();
    expect(listed).toEqual([old.id, newId].sort());
    expect(readEntry(dir, old.id)).toMatchObject({ lifecycle: 'superseded', supersededBy: newId, validUntil: '2026-12-31' });
    expect(readEntry(dir, newId)).toMatchObject({ lifecycle: 'active', supersedes: [old.id], validFrom: '2026-12-31' });
    expect(existsSync(join(wikiDirOf(dir), JOURNAL))).toBe(false);
  });

  it('refuses a damaged journal instead of guessing', () => {
    const dir = project('damaged');
    const ref = createEntry(dir, { title: 'Keep', body: 'x' });
    writeFileSync(join(wikiDirOf(dir), JOURNAL), '{"pages":"nope"}');
    expect(() => readEntry(dir, ref.id)).toThrow('damaged');
  });

  it('keeps directories outside git apart: each sees only its own entries', () => {
    const a = project('plain-a');
    const b = project('plain-b');
    const ref = createEntry(a, { title: 'Only in a', body: 'x' });

    expect(ref.path).toBe(join(wikiDirOf(a), ref.id));
    expect(existsSync(join(wikiDirOf(b), ref.id))).toBe(false);
    expect(listEntries(b)).toEqual([]);
    expect(readEntry(b, ref.id)).toBeNull();
    expect(listEntries(a).map(entry => entry.id)).toEqual([ref.id]);
  });

  it('writes from a linked worktree into the main repository', () => {
    const repo = project('repo');
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo });
    const worktree = join(base, 'worktree');
    execFileSync('git', ['worktree', 'add', '-q', worktree, '-b', 'feature'], { cwd: repo });

    const ref = createEntry(worktree, { title: 'From worktree', body: 'x' });
    expect(ref.path).toBe(join(repo, '.omc', 'wiki', ref.id));
    expect(readEntry(repo, ref.id)?.title).toBe('From worktree');
  });

  it('refuses a missing project, an empty path and the home directory', () => {
    const input = { title: 'Nowhere', body: 'x' };
    expect(() => createEntry('', input)).toThrow('project directory');
    expect(() => createEntry(join(base, 'missing'), input)).toThrow('existing project directory');
    expect(() => createEntry(process.env.HOME!, input)).toThrow('cannot use');
    expect(existsSync(join(process.env.HOME!, '.omc'))).toBe(false);
  });
});
