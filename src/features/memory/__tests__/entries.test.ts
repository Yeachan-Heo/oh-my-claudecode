import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { sha256Hex } from '../../../hooks/wiki/history.js';
import { runWikiLifecycle } from '../../../hooks/wiki/lifecycle.js';
import { parseFrontmatter, serializePage } from '../../../hooks/wiki/storage.js';
import { WIKI_SCHEMA_VERSION } from '../../../hooks/wiki/types.js';
import { addBlacklistEntry } from '../../../lib/memory-guard/blacklist.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { createEntry, EntryChangedError, listEntries, readEntry, replaceEntry, type EntryRecord, type ReplaceOptions } from '../entries.js';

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
let savedMemory: string | undefined;
let savedHistory: string | undefined;
let savedGuard: string | undefined;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'entries-')));
  savedHome = process.env.HOME;
  savedUserProfile = process.env.USERPROFILE;
  savedStateDir = process.env.OMC_STATE_DIR;
  savedMemory = process.env.OMC_MEMORY;
  savedHistory = process.env.OMC_WIKI_HISTORY;
  savedGuard = process.env.OMC_MEMORY_GUARD;
  process.env.HOME = join(base, 'home');
  process.env.USERPROFILE = process.env.HOME;
  mkdirSync(process.env.HOME, { recursive: true });
  delete process.env.OMC_STATE_DIR;
  // Memory entries run with the memory switch on, which also turns the wiki history on.
  process.env.OMC_MEMORY = '1';
  delete process.env.OMC_WIKI_HISTORY;
  delete process.env.OMC_MEMORY_GUARD;
  failure.on = null;
  clearWorktreeCache();
  // Only Date is faked: the tests name days up to 2027-01-15 and do not depend on the real date.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2027, 0, 15, 12));
});

afterEach(() => {
  vi.useRealTimers();
  restoreEnv('HOME', savedHome);
  restoreEnv('USERPROFILE', savedUserProfile);
  restoreEnv('OMC_STATE_DIR', savedStateDir);
  restoreEnv('OMC_MEMORY', savedMemory);
  restoreEnv('OMC_WIKI_HISTORY', savedHistory);
  restoreEnv('OMC_MEMORY_GUARD', savedGuard);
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

/** What a replacement must still find: the revision and file bytes the entry had when it was read. */
function optionsFor(entry: EntryRecord, requestId: string): ReplaceOptions {
  return { expectedRevision: entry.revision, expectedSha256: entry.sha256, requestId };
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
    expect(entry?.revision).toBe(1);
    expect(entry?.sha256).toBe(sha256Hex(OLD_PAGE));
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

  it('lists a new entry in the index and records it in the log', () => {
    const dir = project('indexed');
    const ref = createEntry(dir, { title: 'Indexed', body: 'Listed at once.' });

    expect(readFileSync(join(wikiDirOf(dir), 'index.md'), 'utf-8')).toContain(`[Indexed](${ref.id})`);
    expect(readFileSync(join(wikiDirOf(dir), 'log.md'), 'utf-8')).toContain(`**Pages:** ${ref.id}`);
  });

  it('refuses to create an entry over an existing page', () => {
    const dir = project('dup');
    createEntry(dir, { title: 'Same', body: 'one' });
    expect(() => createEntry(dir, { title: 'Same', body: 'two' })).toThrow('already exists');
  });

  it('refuses a title whose page was saved under an older file name', () => {
    const dir = project('legacy');
    mkdirSync(wikiDirOf(dir), { recursive: true });
    writeFileSync(join(wikiDirOf(dir), 'za-jwt.md'), serializePage({
      filename: 'za-jwt.md',
      frontmatter: {
        title: 'Zażółć jwt',
        tags: [],
        created: '2026-01-01T00:00:00.000Z',
        updated: '2026-01-01T00:00:00.000Z',
        sources: [],
        links: [],
        category: 'decision',
        confidence: 'medium',
        schemaVersion: WIKI_SCHEMA_VERSION,
      },
      content: '\n# Zażółć jwt\n\nold\n',
    }));

    expect(() => createEntry(dir, { title: 'Zażółć jwt', body: 'x' })).toThrow('already exists: za-jwt.md');
  });

  it('refuses a decision day in the future, and writes nothing', () => {
    const dir = project('future');
    expect(() => createEntry(dir, { title: 'Later', body: 'x', decidedOn: '2999-01-01' })).toThrow('after today');
    expect(listEntries(dir)).toEqual([]);
  });

  it('ends the old entry and starts the new one on the decision day', () => {
    const dir = project('replace');
    const old = createEntry(dir, { title: 'Use port 8080', body: 'old', origin: 'owner', decidedOn: '2026-01-01' });
    const next = replaceEntry(dir, old.id, { title: 'Use port 9090', body: 'new', origin: 'owner', decidedOn: '2026-12-31' },
      optionsFor(readEntry(dir, old.id)!, 'req-replace-day'));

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

  it('does not carry the evidence, about or origin of the old decision onto the replacement', () => {
    const dir = project('no-carry');
    const old = createEntry(dir, {
      title: 'Pick db',
      body: 'sqlite',
      origin: 'owner',
      evidence: 'ticket 3',
      about: ['db.ts'],
      decidedOn: '2026-01-01',
    });
    const next = replaceEntry(dir, old.id, { title: 'Pick db 2', body: 'postgres', decidedOn: '2026-06-01' },
      optionsFor(readEntry(dir, old.id)!, 'req-no-carry'));

    expect(readEntry(dir, next.id)).toMatchObject({ origin: undefined, evidence: undefined, about: [] });
  });

  it('holds the old decision the day before the change and the new one from the change day', () => {
    const dir = project('days');
    const old = createEntry(dir, { title: 'Rate limit', body: 'old', decidedOn: '2026-01-01' });
    const next = replaceEntry(dir, old.id, { title: 'Rate limit v2', body: 'new', decidedOn: '2026-12-31' },
      optionsFor(readEntry(dir, old.id)!, 'req-days'));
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
    expect(() => replaceEntry(dir, old.id, { title: 'Pick db 2', body: 'y', decidedOn: '2026-05-31' },
      optionsFor(readEntry(dir, old.id)!, 'req-before'))).toThrow('before');
    expect(() => replaceEntry(dir, old.id, { title: 'Pick db 2', body: 'y', decidedOn: '2026-02-30' },
      optionsFor(readEntry(dir, old.id)!, 'req-calendar'))).toThrow('calendar');
    expect(readEntry(dir, old.id)?.lifecycle).toBe('active');

    replaceEntry(dir, old.id, { title: 'Pick db 2', body: 'y', decidedOn: '2026-07-01' },
      optionsFor(readEntry(dir, old.id)!, 'req-first'));
    expect(() => replaceEntry(dir, old.id, { title: 'Pick db 3', body: 'z', decidedOn: '2026-08-01' },
      optionsFor(readEntry(dir, old.id)!, 'req-second'))).toThrow('superseded, not active');
  });

  it('refuses a replacement made from an entry that was changed by hand after it was read', () => {
    const dir = project('manual');
    const old = createEntry(dir, { title: 'Keep text', body: 'first' });
    const read = readEntry(dir, old.id)!;
    writeFileSync(old.path, readFileSync(old.path, 'utf-8') + '\nAdded by hand.\n');

    expect(() => replaceEntry(dir, old.id, { title: 'Keep text v2', body: 'second', decidedOn: '2027-01-15' }, optionsFor(read, 'req-manual')))
      .toThrow(/hash_mismatch/);
    expect(existsSync(join(wikiDirOf(dir), 'keep-text-v2.md'))).toBe(false);
    expect(readFileSync(old.path, 'utf-8')).toContain('Added by hand.');
  });

  it('keeps the old entry active when the replacement is interrupted before it is written, and repeats cleanly', () => {
    const dir = project('interrupt-before');
    const old = createEntry(dir, { title: 'Old thing', body: 'x' });
    const options = optionsFor(readEntry(dir, old.id)!, 'req-interrupt-before');
    failure.on = 'new-thing.md';

    expect(() => replaceEntry(dir, old.id, { title: 'New thing', body: 'y', decidedOn: '2027-01-15' }, options)).toThrow('interrupted');
    expect(readEntry(dir, old.id)?.lifecycle).toBe('active');
    expect(readEntry(dir, 'new-thing.md')).toBeNull();

    replaceEntry(dir, old.id, { title: 'New thing', body: 'y', decidedOn: '2027-01-15' }, options);
    expect(readEntry(dir, old.id)?.lifecycle).toBe('superseded');
    expect(readEntry(dir, 'new-thing.md')?.lifecycle).toBe('active');
  });

  it('completes the replacement when the same request comes again after an interruption after the new entry was written', () => {
    const dir = project('interrupt-after');
    const old = createEntry(dir, { title: 'Old thing', body: 'x', decidedOn: '2026-01-01' });
    const options = optionsFor(readEntry(dir, old.id)!, 'req-interrupt-after');
    failure.on = old.id;

    expect(() => replaceEntry(dir, old.id, { title: 'New thing', body: 'y', decidedOn: '2026-12-31' }, options))
      .toThrow('interrupted');
    expect(readEntry(dir, old.id)?.lifecycle).toBe('active');
    expect(readEntry(dir, 'new-thing.md')?.lifecycle).toBe('active');

    replaceEntry(dir, old.id, { title: 'New thing', body: 'y', decidedOn: '2026-12-31' }, options);
    const listed = listEntries(dir).map(entry => entry.id).sort();
    expect(listed).toEqual([old.id, 'new-thing.md'].sort());
    expect(readEntry(dir, old.id)).toMatchObject({ lifecycle: 'superseded', supersededBy: 'new-thing.md', validUntil: '2026-12-31' });
    expect(readEntry(dir, 'new-thing.md')).toMatchObject({ lifecycle: 'active', supersedes: [old.id], validFrom: '2026-12-31' });
  });

  it('refuses to finish an interrupted replacement over an entry that was changed by hand', () => {
    const dir = project('interrupt-manual');
    const old = createEntry(dir, { title: 'Old thing', body: 'x' });
    const options = optionsFor(readEntry(dir, old.id)!, 'req-interrupt-manual');
    failure.on = old.id;
    expect(() => replaceEntry(dir, old.id, { title: 'New thing', body: 'y', decidedOn: '2027-01-15' }, options)).toThrow('interrupted');

    writeFileSync(old.path, readFileSync(old.path, 'utf-8') + '\nEdited by hand.\n');
    expect(() => replaceEntry(dir, old.id, { title: 'New thing', body: 'y', decidedOn: '2027-01-15' }, options)).toThrow(/hash_mismatch/);
    expect(readFileSync(old.path, 'utf-8')).toContain('Edited by hand.');
    expect(readEntry(dir, old.id)?.lifecycle).toBe('active');
  });

  it('a repeat of a replacement that succeeded returns the same entry, with the sources it was given and the note it replaced kept', () => {
    const dir = project('repeat-sources');
    const note = { path: join(base, 'claude', 'user_role.md'), sha256: sha256Hex('Refunds go to the card.') };
    const noteSource = `claude-note:${note.path}#sha256:${note.sha256}`;
    const old = createEntry(dir, {
      title: 'Repeat rule', body: 'Refunds go to the card.', decidedOn: '2026-06-01', replacesNote: note, sources: ['session-1'],
    });
    const options = optionsFor(readEntry(dir, old.id)!, 'req-repeat-sources');
    const input = { title: 'Repeat rule v2', body: 'Refunds go to the card within 30 days.', sources: ['session-2'], decidedOn: '2027-01-10' };

    const next = replaceEntry(dir, old.id, input, options);
    expect(replaceEntry(dir, old.id, input, options)).toEqual(next);
    expect(readEntry(dir, next.id)).toMatchObject({ lifecycle: 'active', replacedNote: note });
    expect(readEntry(dir, next.id)?.sources).toEqual(['session-2', noteSource]);

    // The same title is one edit of the entry, and its repeat returns the receipt too.
    const sameInput = { title: 'Repeat rule v2', body: 'Refunds go to the card within 60 days.', sources: ['session-3'], decidedOn: '2027-01-11' };
    const sameOptions = optionsFor(readEntry(dir, next.id)!, 'req-repeat-same');
    const same = replaceEntry(dir, next.id, sameInput, sameOptions);
    expect(replaceEntry(dir, next.id, sameInput, sameOptions)).toEqual(same);
    expect(readEntry(dir, same.id)).toMatchObject({ replacedNote: note });
    expect(readEntry(dir, same.id)?.sources).toEqual(['session-3', noteSource]);
  });

  it('completes a replacement with sources that an interruption stopped before its receipt, keeping the note it replaced', () => {
    const dir = project('cut-receipt');
    const note = { path: join(base, 'claude', 'user_role.md'), sha256: sha256Hex('Refunds go to the card.') };
    const noteSource = `claude-note:${note.path}#sha256:${note.sha256}`;
    const old = createEntry(dir, {
      title: 'Cut rule', body: 'Refunds go to the card.', decidedOn: '2026-06-01', replacesNote: note, sources: ['session-1'],
    });
    const options = optionsFor(readEntry(dir, old.id)!, 'req-cut-receipt');
    const input = { title: 'Cut rule v2', body: 'Refunds go to the card within 30 days.', sources: ['session-2'], decidedOn: '2027-01-10' };
    // The run wrote the replacement and superseded the old entry, then stopped before it wrote the receipt.
    failure.on = 'req-cut-receipt.json';
    expect(() => replaceEntry(dir, old.id, input, options)).toThrow('interrupted');
    expect(readEntry(dir, old.id)?.lifecycle).toBe('superseded');

    const next = replaceEntry(dir, old.id, input, options);
    expect(next.id).toBe('cut-rule-v2.md');
    expect(readEntry(dir, next.id)).toMatchObject({ lifecycle: 'active', supersedes: [old.id], replacedNote: note });
    expect(readEntry(dir, next.id)?.sources).toEqual(['session-2', noteSource]);
  });

  it('refuses a repeat of an interrupted replacement with other aliases, and completes it with the aliases it was first given', () => {
    const dir = project('cut-aliases');
    const old = createEntry(dir, { title: 'Old alias', body: 'x', decidedOn: '2026-01-01' });
    const options = optionsFor(readEntry(dir, old.id)!, 'req-cut-aliases');
    const input = { title: 'New alias', body: 'y', aliases: ['Other name'], decidedOn: '2027-01-15' };
    // The run wrote the replacement, then stopped before it superseded the old entry.
    failure.on = old.id;
    expect(() => replaceEntry(dir, old.id, input, options)).toThrow('interrupted');

    expect(() => replaceEntry(dir, old.id, { ...input, aliases: ['Changed name'] }, options)).toThrow('a page already exists');
    expect(readEntry(dir, old.id)?.lifecycle).toBe('active');

    replaceEntry(dir, old.id, input, options);
    expect(readEntry(dir, old.id)).toMatchObject({ lifecycle: 'superseded', supersededBy: 'new-alias.md' });
    expect(readEntry(dir, 'new-alias.md')).toMatchObject({ lifecycle: 'active', aliases: ['Other name'] });
  });

  it('a replacement under the same title drops the raw about it replaces and keeps the raw lines of another field', () => {
    const dir = project('same-title-raw');
    mkdirSync(wikiDirOf(dir), { recursive: true });
    const file = join(wikiDirOf(dir), 'raw-page.md');
    writeFileSync(file, [
      '---', 'title: "Raw page"', 'tags: ["ops"]', 'created: 2026-01-01T00:00:00.000Z', 'updated: 2026-01-01T00:00:00.000Z',
      'sources: []', 'links: []', 'category: decision', 'confidence: medium', 'schemaVersion: 1',
      'about:', '  - name: Alias', 'custom:', '  - name: Alias', '---', '', '# Raw page', '', 'Text.', '',
    ].join('\n'));

    replaceEntry(dir, 'raw-page.md', { title: 'Raw page', body: 'Second text.', decidedOn: '2027-01-10' },
      optionsFor(readEntry(dir, 'raw-page.md')!, 'req-raw-same'));

    const text = readFileSync(file, 'utf-8');
    expect(text).toContain('Second text.');
    expect(text).not.toContain('about:');
    expect(text).toContain('custom:\n  - name: Alias');
  });

  it('undo reverts both entries of a replacement', () => {
    const dir = project('undo');
    const old = createEntry(dir, { title: 'Use port 8080', body: 'old', decidedOn: '2026-01-01' });
    replaceEntry(dir, old.id, { title: 'Use port 9090', body: 'new', decidedOn: '2026-12-31' },
      optionsFor(readEntry(dir, old.id)!, 'req-undo-replace'));

    runWikiLifecycle(dir, { action: 'undo', target: 'req-undo-replace', requestId: 'req-undo-replace-undo', reason: 'by mistake' });

    expect(listEntries(dir).map(entry => entry.id)).toEqual([old.id]);
    expect(readEntry(dir, old.id)).toMatchObject({ lifecycle: 'active', validUntil: undefined, supersededBy: undefined });
  });

  it('refuses a blacklisted text in the evidence of a new or replacing entry, and writes nothing', () => {
    const dir = project('guard');
    const old = createEntry(dir, { title: 'Old guard', body: 'x' });
    const entry = addBlacklistEntry(dir, { pattern: 'forbidden phrase', kind: 'substring', reason: 'test' });
    process.env.OMC_MEMORY_GUARD = '1';

    expect(() => createEntry(dir, { title: 'Fresh', body: 'x', evidence: 'a forbidden phrase' })).toThrow(`BLACKLISTED:${entry.id}`);
    expect(() => replaceEntry(dir, old.id, { title: 'Newer', body: 'y', evidence: 'a forbidden phrase', decidedOn: '2027-01-15' },
      optionsFor(readEntry(dir, old.id)!, 'req-guard'))).toThrow(`BLACKLISTED:${entry.id}`);
    expect(existsSync(join(wikiDirOf(dir), 'fresh.md'))).toBe(false);
    expect(existsSync(join(wikiDirOf(dir), 'newer.md'))).toBe(false);
    expect(readEntry(dir, old.id)?.lifecycle).toBe('active');
  });

  it('keeps the wiki directory out of git from the first entry on', () => {
    const repo = project('ignored');
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const ref = createEntry(repo, { title: 'Private', body: 'x', evidence: 'a quote' });

    expect(() => execFileSync('git', ['check-ignore', '-q', join('.omc', 'wiki', ref.id)], { cwd: repo })).not.toThrow();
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

  it('refuses an empty path, a missing directory and the home directory, and writes nothing', () => {
    const input = { title: 'Nowhere', body: 'x', decidedOn: '2027-01-15' };
    const replacing = { expectedRevision: 1, expectedSha256: 'unused', requestId: 'req-nowhere' };
    const empty = 'memory entries need a project directory, not an empty path';
    expect(() => createEntry('', input)).toThrow(empty);
    expect(() => createEntry('   ', input)).toThrow(empty);
    expect(() => readEntry('', 'nowhere.md')).toThrow(empty);
    expect(() => listEntries('')).toThrow(empty);
    expect(() => replaceEntry('', 'nowhere.md', input, replacing)).toThrow(empty);
    expect(existsSync(join(process.cwd(), '.omc', 'wiki', 'nowhere.md'))).toBe(false);
    expect(() => createEntry(join(base, 'missing'), input)).toThrow(`${join(base, 'missing')}: cannot be read`);
    expect(() => createEntry(process.env.HOME!, input)).toThrow(`${process.env.HOME!}: a home directory or a filesystem root, not a project`);
    expect(existsSync(join(process.env.HOME!, '.omc'))).toBe(false);
  });

  it('a replacement under the same title keeps the tags and category it leaves out, and an empty tag list clears the tags', () => {
    const dir = project('same-title-fields');
    const old = createEntry(dir, { title: 'Keep fields', body: 'first', tags: ['ops'], category: 'reference', decidedOn: '2026-06-01' });
    const kept = replaceEntry(dir, old.id, { title: 'Keep fields', body: 'second', decidedOn: '2027-01-10' },
      optionsFor(readEntry(dir, old.id)!, 'req-keep-fields'));
    expect(readEntry(dir, kept.id)).toMatchObject({ tags: ['ops'], category: 'reference', content: expect.stringContaining('second') });

    replaceEntry(dir, kept.id, { title: 'Keep fields', body: 'third', tags: [], decidedOn: '2027-01-11' },
      optionsFor(readEntry(dir, kept.id)!, 'req-clear-tags'));
    expect(readEntry(dir, kept.id)?.tags).toEqual([]);
  });

  it('undo of a replacement under the same title writes the previous version back, with its note source', () => {
    const dir = project('same-title-undo');
    const note = { path: join(base, 'claude', 'user_role.md'), sha256: sha256Hex('Refunds go to the card.') };
    const old = createEntry(dir, { title: 'Refund policy', body: 'Refunds go to the card.', decidedOn: '2026-06-01', replacesNote: note });
    replaceEntry(dir, old.id, { title: 'Refund policy', body: 'Refunds go to the card within 30 days.', decidedOn: '2027-01-10' },
      optionsFor(readEntry(dir, old.id)!, 'req-refund-edit'));
    expect(readEntry(dir, old.id)).toMatchObject({ validFrom: '2027-01-10', replacedNote: note });

    runWikiLifecycle(dir, { action: 'undo', target: 'req-refund-edit', requestId: 'req-refund-undo', reason: 'wrong text' });
    expect(readEntry(dir, old.id)).toMatchObject({ lifecycle: 'active', validFrom: '2026-06-01', replacedNote: note });
    expect(readEntry(dir, old.id)?.content).toContain('Refunds go to the card.');
  });

  it('a page whose lifecycle this version does not know is neither read as active nor listed', () => {
    const dir = project('unknown-lifecycle');
    mkdirSync(wikiDirOf(dir), { recursive: true });
    writeFileSync(join(wikiDirOf(dir), 'future.md'), [
      '---', 'title: "Future decision"', 'tags: []', 'created: 2026-01-01T00:00:00.000Z', 'updated: 2026-01-01T00:00:00.000Z',
      'sources: []', 'links: []', 'category: decision', 'confidence: medium', 'schemaVersion: 1', 'lifecycle: parked',
      '---', '', '# Future decision', '', 'Text.', '',
    ].join('\n'));

    expect(readEntry(dir, 'future.md')).toBeNull();
    expect(listEntries(dir)).toEqual([]);
  });

  it('refuses a blank title for a new entry and for a replacement, and leaves the old entry active', () => {
    const dir = project('blank-title');
    const old = createEntry(dir, { title: 'Keep title', body: 'x', decidedOn: '2026-06-01' });
    expect(() => createEntry(dir, { title: '   ', body: 'y' })).toThrow('an entry needs a title');
    expect(() => replaceEntry(dir, old.id, { title: '   ', body: 'y', decidedOn: '2026-07-01' },
      optionsFor(readEntry(dir, old.id)!, 'req-blank-title'))).toThrow('an entry needs a title');
    expect(listEntries(dir).map(entry => entry.id)).toEqual([old.id]);
    expect(readEntry(dir, old.id)?.lifecycle).toBe('active');
  });

  it('repeats an interrupted replacement after midnight with the decision day it was given', () => {
    const dir = project('midnight');
    vi.setSystemTime(new Date(2027, 0, 14, 23, 59));
    const old = createEntry(dir, { title: 'Old night', body: 'x', decidedOn: '2026-01-01' });
    const options = optionsFor(readEntry(dir, old.id)!, 'req-midnight');
    const input = { title: 'New night', body: 'y', decidedOn: '2027-01-14' };
    failure.on = old.id;
    expect(() => replaceEntry(dir, old.id, input, options)).toThrow('interrupted');

    vi.setSystemTime(new Date(2027, 0, 15, 0, 1));
    replaceEntry(dir, old.id, input, options);
    expect(readEntry(dir, old.id)).toMatchObject({ lifecycle: 'superseded', supersededBy: 'new-night.md', validUntil: '2027-01-14' });
    expect(readEntry(dir, 'new-night.md')).toMatchObject({ lifecycle: 'active', supersedes: [old.id], validFrom: '2027-01-14' });
  });

  it('records the Claude Code note an entry replaced by its path and hash, and refuses a second entry for the same note text', () => {
    const dir = project('note-replaced');
    const notePath = join(base, 'claude', 'user_role.md');
    const noteHash = sha256Hex('Refunds go to the card.');
    const first = createEntry(dir, {
      title: 'Refund card',
      body: 'Refunds go to the card.',
      decidedOn: '2027-01-10',
      replacesNote: { path: notePath, sha256: noteHash },
    });
    expect(readEntry(dir, first.id)?.replacedNote).toEqual({ path: notePath, sha256: noteHash });

    const again = { title: 'Refund card again', body: 'Refunds go to the card.', decidedOn: '2027-01-10' };
    expect(() => createEntry(dir, { ...again, replacesNote: { path: notePath, sha256: noteHash } })).toThrow(EntryChangedError);
    expect(listEntries(dir).map(entry => entry.id)).toEqual([first.id]);
  });

  it('refuses a second entry for a note that another entry replaced, also under the same title, as EntryChangedError', () => {
    const dir = project('note-same-title');
    const notePath = join(base, 'claude', 'user_role.md');
    const note = { path: notePath, sha256: sha256Hex('Refunds go to the card.') };
    const first = createEntry(dir, { title: 'Refund card', body: 'Refunds go to the card.', decidedOn: '2027-01-10', replacesNote: note });

    // The second caller judged the note before the first entry was written, so it names the same title and the same note.
    expect(() => createEntry(dir, { title: 'Refund card', body: 'Refunds go to the card.', decidedOn: '2027-01-10', replacesNote: note }))
      .toThrow(EntryChangedError);
    expect(listEntries(dir).map(entry => entry.id)).toEqual([first.id]);
  });

  it('replaces a note again once its text has changed', () => {
    const dir = project('note-changed');
    const notePath = join(base, 'claude', 'user_role.md');
    createEntry(dir, {
      title: 'Refund card',
      body: 'Refunds go to the card.',
      decidedOn: '2027-01-10',
      replacesNote: { path: notePath, sha256: sha256Hex('Refunds go to the card.') },
    });
    const changed = createEntry(dir, {
      title: 'Refund card again',
      body: 'Refunds go to the card within 30 days.',
      decidedOn: '2027-01-11',
      replacesNote: { path: notePath, sha256: sha256Hex('Refunds go to the card within 30 days.') },
    });
    expect(readEntry(dir, changed.id)?.replacedNote?.sha256).toBe(sha256Hex('Refunds go to the card within 30 days.'));
    expect(listEntries(dir)).toHaveLength(2);
  });

  it('refuses a replacement whose expected revision is stale, and leaves the old entry as it was', () => {
    const dir = project('stale-revision');
    const old = createEntry(dir, { title: 'Stale old', body: 'Keep the old text.', decidedOn: '2026-06-01' });
    const current = readEntry(dir, old.id)!;
    const stale = { expectedRevision: current.revision + 3, expectedSha256: current.sha256, requestId: 'req-stale-revision' };

    expect(() => replaceEntry(dir, old.id, { title: 'Stale new', body: 'y', decidedOn: '2027-01-14' }, stale)).toThrow(EntryChangedError);
    expect(readEntry(dir, old.id)).toMatchObject({ lifecycle: 'active', revision: current.revision });
    expect(listEntries(dir).map(entry => entry.id)).toEqual([old.id]);
  });

  it('refuses a replacement whose expected file hash is stale, and leaves the old entry as it was', () => {
    const dir = project('stale-hash');
    const old = createEntry(dir, { title: 'Hash old', body: 'Keep the old text.', decidedOn: '2026-06-01' });
    const current = readEntry(dir, old.id)!;
    const stale = { expectedRevision: current.revision, expectedSha256: 'a'.repeat(64), requestId: 'req-stale-hash' };

    expect(() => replaceEntry(dir, old.id, { title: 'Hash new', body: 'y', decidedOn: '2027-01-14' }, stale)).toThrow(EntryChangedError);
    expect(readEntry(dir, old.id)).toMatchObject({ lifecycle: 'active', revision: current.revision });
    expect(listEntries(dir).map(entry => entry.id)).toEqual([old.id]);
  });

  it('refuses a replacement judged before another replacement of the same entry, as EntryChangedError, and writes nothing', () => {
    const dir = project('lost-race');
    const old = createEntry(dir, { title: 'Race old', body: 'Keep the old text.', decidedOn: '2026-06-01' });
    // Both callers read the entry before either of them writes.
    const judged = readEntry(dir, old.id);
    if (judged === null) throw new Error('the entry was not written');
    const winner = replaceEntry(dir, old.id, { title: 'Race winner', body: 'y', decidedOn: '2027-01-10' }, optionsFor(judged, 'req-race-winner'));

    expect(() => replaceEntry(dir, old.id, { title: 'Race loser', body: 'z', decidedOn: '2027-01-11' }, optionsFor(judged, 'req-race-loser')))
      .toThrow(EntryChangedError);
    expect(readEntry(dir, old.id)).toMatchObject({ lifecycle: 'superseded', supersededBy: winner.id });
    expect(listEntries(dir).map(entry => entry.id)).toEqual([old.id, winner.id].sort());
  });

  it('stores the sources, confidence and aliases an entry is given, and reads them back', () => {
    const dir = project('sources-confidence');
    const ref = createEntry(dir, {
      title: 'Cache policy', body: 'Use a TTL.', sources: ['session-1'], confidence: 'high', aliases: ['TTL policy'],
    });

    expect(readEntry(dir, ref.id)).toMatchObject({ sources: ['session-1'], confidence: 'high', aliases: ['TTL policy'] });
  });

  it('a replacement takes the sources and confidence it is given, and keeps the note its entry replaced', () => {
    const dir = project('replace-sources');
    const note = { path: join(base, 'claude', 'user_role.md'), sha256: sha256Hex('Refunds go to the card.') };
    const noteSource = `claude-note:${note.path}#sha256:${note.sha256}`;
    const old = createEntry(dir, {
      title: 'Refund rule', body: 'Refunds go to the card.', decidedOn: '2026-06-01', replacesNote: note, sources: ['session-1'],
    });

    const moved = replaceEntry(dir, old.id, {
      title: 'Refund rule v2', body: 'Refunds go to the card within 30 days.', sources: ['session-2'], confidence: 'low', decidedOn: '2027-01-10',
    }, optionsFor(readEntry(dir, old.id)!, 'req-sources-moved'));
    expect(readEntry(dir, moved.id)).toMatchObject({ confidence: 'low', replacedNote: note });
    expect(readEntry(dir, moved.id)?.sources).toEqual(['session-2', noteSource]);

    const same = replaceEntry(dir, moved.id, {
      title: 'Refund rule v2', body: 'Refunds go to the card within 60 days.', sources: ['session-3'], confidence: 'high', decidedOn: '2027-01-11',
    }, optionsFor(readEntry(dir, moved.id)!, 'req-sources-same'));
    expect(same.id).toBe(moved.id);
    expect(readEntry(dir, same.id)).toMatchObject({ confidence: 'high', replacedNote: note });
    expect(readEntry(dir, same.id)?.sources).toEqual(['session-3', noteSource]);
  });

  it('stores the note an entry was moved from as a source, and reads it back', () => {
    const dir = project('moved-note');
    const ref = createEntry(dir, { title: 'Moved rule', body: 'Use a TTL.', sources: ['session-1'], movedFromNote: 'note:1' });

    expect(readEntry(dir, ref.id)).toMatchObject({ movedFromNote: 'note:1', sources: ['session-1', 'moved-note:note:1'] });
  });

  it('a replacement under another title keeps the note an entry was moved from, and a replacement under the same title takes another one', () => {
    const dir = project('moved-replace');
    const old = createEntry(dir, { title: 'Moved first', body: 'First text.', movedFromNote: 'note:1', decidedOn: '2026-06-01' });
    const kept = replaceEntry(dir, old.id, { title: 'Moved second', body: 'Second text.', decidedOn: '2027-01-10' },
      optionsFor(readEntry(dir, old.id)!, 'req-moved-kept'));
    expect(readEntry(dir, kept.id)).toMatchObject({ movedFromNote: 'note:1', sources: ['moved-note:note:1'] });

    const moved = replaceEntry(dir, kept.id, { title: 'Moved second', body: 'Third text.', movedFromNote: 'note:2', decidedOn: '2027-01-11' },
      optionsFor(readEntry(dir, kept.id)!, 'req-moved-other'));
    expect(moved.id).toBe(kept.id);
    expect(readEntry(dir, moved.id)).toMatchObject({ movedFromNote: 'note:2', sources: ['moved-note:note:2'] });
  });

  it('undo of a replacement under the same title gives back the note the entry was moved from', () => {
    const dir = project('moved-undo');
    const old = createEntry(dir, { title: 'Moved undo', body: 'First text.', movedFromNote: 'note:1', decidedOn: '2026-06-01' });
    replaceEntry(dir, old.id, { title: 'Moved undo', body: 'Second text.', movedFromNote: 'note:2', decidedOn: '2027-01-10' },
      optionsFor(readEntry(dir, old.id)!, 'req-moved-undo-edit'));
    expect(readEntry(dir, old.id)?.movedFromNote).toBe('note:2');

    runWikiLifecycle(dir, { action: 'undo', target: 'req-moved-undo-edit', requestId: 'req-moved-undo', reason: 'wrong note' });
    expect(readEntry(dir, old.id)).toMatchObject({ movedFromNote: 'note:1', validFrom: '2026-06-01' });
  });

  it('a repeat with the same request id returns the stored replacement, and another note under that id is refused', () => {
    const dir = project('moved-repeat');
    const old = createEntry(dir, { title: 'Moved repeat', body: 'First text.', decidedOn: '2026-06-01' });
    const options = optionsFor(readEntry(dir, old.id)!, 'req-moved-repeat');
    const replacement = { title: 'Moved repeat', body: 'Second text.', movedFromNote: 'note:3', decidedOn: '2027-01-10' };
    replaceEntry(dir, old.id, replacement, options);
    replaceEntry(dir, old.id, replacement, options);
    expect(readEntry(dir, old.id)).toMatchObject({ movedFromNote: 'note:3', revision: 2 });

    expect(() => replaceEntry(dir, old.id, { ...replacement, movedFromNote: 'note:4' }, options))
      .toThrow(/requestId req-moved-repeat was already used for a different request/);
  });

  it('reads no moved note from an old page, and keeps a moved-note source it cannot read', () => {
    const dir = project('moved-read');
    mkdirSync(wikiDirOf(dir), { recursive: true });
    writeFileSync(join(wikiDirOf(dir), 'old-decision.md'), OLD_PAGE);
    expect(readEntry(dir, 'old-decision.md')?.movedFromNote).toBeUndefined();

    writeFileSync(join(wikiDirOf(dir), 'broken-moved.md'), OLD_PAGE.replace('sources: []', 'sources: ["moved-note:note 1"]'));
    expect(readEntry(dir, 'broken-moved.md')).toMatchObject({ movedFromNote: undefined, sources: ['moved-note:note 1'] });
  });

  it('refuses a moved note id that does not read back, and writes nothing', () => {
    const dir = project('moved-refuse');
    expect(() => createEntry(dir, { title: 'Moved refuse', body: 'x', movedFromNote: 'note 1' }))
      .toThrow('movedFromNote: use 1 to 128 characters');
    expect(() => createEntry(dir, { title: 'Moved raw', body: 'x', sources: ['moved-note:note:1'] }))
      .toThrow('is given as movedFromNote');
    expect(listEntries(dir)).toEqual([]);
  });

  it('a replacement under the same title keeps an aliases block this version cannot read', () => {
    const dir = project('same-title-aliases');
    mkdirSync(wikiDirOf(dir), { recursive: true });
    const file = join(wikiDirOf(dir), 'alias-page.md');
    writeFileSync(file, [
      '---', 'title: "Alias page"', 'tags: ["ops"]', 'created: 2026-01-01T00:00:00.000Z', 'updated: 2026-01-01T00:00:00.000Z',
      'sources: []', 'links: []', 'category: decision', 'confidence: medium', 'schemaVersion: 1',
      'aliases:', '  - name: Alias', '---', '', '# Alias page', '', 'Text.', '',
    ].join('\n'));

    replaceEntry(dir, 'alias-page.md', { title: 'Alias page', body: 'Second text.', decidedOn: '2027-01-10' },
      optionsFor(readEntry(dir, 'alias-page.md')!, 'req-alias-same'));

    const text = readFileSync(file, 'utf-8');
    expect(text).toContain('Second text.');
    expect(text).toContain('  - name: Alias');
  });

  it('replaces nothing on a page whose lifecycle this version does not know, under its own title or another one', () => {
    const dir = project('unknown-replace');
    mkdirSync(wikiDirOf(dir), { recursive: true });
    const file = join(wikiDirOf(dir), 'future.md');
    writeFileSync(file, [
      '---', 'title: "Future decision"', 'tags: []', 'created: 2026-01-01T00:00:00.000Z', 'updated: 2026-01-01T00:00:00.000Z',
      'sources: []', 'links: []', 'category: decision', 'confidence: medium', 'schemaVersion: 1', 'lifecycle: parked',
      '---', '', '# Future decision', '', 'Text.', '',
    ].join('\n'));
    const before = readFileSync(file, 'utf-8');
    const options = { expectedRevision: 1, expectedSha256: sha256Hex(before), requestId: 'req-unknown-other' };

    expect(() => replaceEntry(dir, 'future.md', { title: 'Future decision v2', body: 'Changed.', decidedOn: '2027-01-14' }, options))
      .toThrow(/not active/);
    expect(() => replaceEntry(dir, 'future.md', { title: 'Future', body: 'Changed.', decidedOn: '2027-01-14' }, { ...options, requestId: 'req-unknown-same' }))
      .toThrow(/not active/);
    expect(readFileSync(file, 'utf-8')).toBe(before);
    expect(listEntries(dir)).toEqual([]);
  });

  it('undoes two replacements under one title, newest first, and holds the first version again', () => {
    const dir = project('two-replacements');
    const old = createEntry(dir, { title: 'Two steps', body: 'First text.', decidedOn: '2026-01-01' });
    replaceEntry(dir, old.id, { title: 'Two steps', body: 'Second text.', decidedOn: '2026-06-01' },
      optionsFor(readEntry(dir, old.id)!, 'req-steps-a'));
    replaceEntry(dir, old.id, { title: 'Two steps', body: 'Third text.', decidedOn: '2026-12-01' },
      optionsFor(readEntry(dir, old.id)!, 'req-steps-b'));

    runWikiLifecycle(dir, { action: 'undo', target: 'req-steps-b', requestId: 'req-undo-steps-b', reason: 'wrong third' });
    runWikiLifecycle(dir, { action: 'undo', target: 'req-steps-a', requestId: 'req-undo-steps-a', reason: 'wrong second' });

    expect(readEntry(dir, old.id)).toMatchObject({ lifecycle: 'active', validFrom: '2026-01-01' });
    expect(readEntry(dir, old.id)?.content).toContain('First text.');
  });

  it('refuses a blacklisted alias or source of a new entry, and writes nothing', () => {
    const dir = project('guard-aliases');
    const entry = addBlacklistEntry(dir, { pattern: 'forbidden phrase', kind: 'substring', reason: 'test' });
    process.env.OMC_MEMORY_GUARD = '1';

    expect(() => createEntry(dir, { title: 'Alias guard', body: 'x', aliases: ['a forbidden phrase'] })).toThrow(`BLACKLISTED:${entry.id}`);
    expect(() => createEntry(dir, { title: 'Source guard', body: 'x', sources: ['a forbidden phrase'] })).toThrow(`BLACKLISTED:${entry.id}`);
    expect(listEntries(dir)).toEqual([]);
  });
});
