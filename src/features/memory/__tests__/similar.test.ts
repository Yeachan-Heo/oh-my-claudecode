// Similar entries of a draft (src/features/memory/similar.ts): wiki entries and the notes of Claude Code. Every home, config
// and project directory is temporary. The date is fixed; no test depends on the real date or on the speed of the machine.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeMemoryDir } from '../../../../scripts/lib/native-memory-dir.mjs';
import { sha256Hex } from '../../../hooks/wiki/history.js';
import { runWikiLifecycle } from '../../../hooks/wiki/lifecycle.js';
import { createEntry, type EntryRecord, readEntry, replaceEntry } from '../entries.js';
import { findSimilar } from '../similar.js';

const KEYS = [
  'HOME',
  'USERPROFILE',
  'OMC_HOME',
  'OMC_MEMORY',
  'OMC_WIKI_HISTORY',
  'OMC_MEMORY_GUARD',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
  'CLAUDE_CODE_PROJECT_DIR_NAME',
] as const;
const saved: Record<string, string | undefined> = {};
const WHEN = new Date('2026-12-30T12:00:00Z');
const CANCEL_TITLE = 'Cancellation fee for berth bookings';
const CANCEL_BODY = 'Cancelling less than 48 hours before arrival costs half the berth fee.';
const TIDE_TITLE = 'Tide table import on Mondays';
const TIDE_BODY = 'A cron job imports the tide table CSV every Monday at 06:00.';
const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'tests', 'fixtures', 'memory-eval');
const LANGUAGES = ['en', 'pl', 'de', 'es', 'tr', 'ar', 'ja', 'zh'] as const;

interface FixtureEntry {
  id: string;
  project: string;
  title: string;
  body: string;
  tags?: string[];
  created: string;
  validFrom?: string;
}

interface FixtureQuery {
  id: string;
  project: string;
  text: string;
  kind: string;
  expected: string[];
  split: string;
}

interface Fixture {
  language: string;
  entries: FixtureEntry[];
  queries: FixtureQuery[];
}

let base: string;

beforeEach(() => {
  for (const key of KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'similar-')));
  process.env.HOME = join(base, 'home');
  process.env.USERPROFILE = join(base, 'home');
  process.env.OMC_HOME = join(base, 'omc-home');
  process.env.CLAUDE_CONFIG_DIR = join(base, 'claude-config');
  mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  // Entries run with the memory switch on, which also turns the wiki history on, so a replacement can be made.
  process.env.OMC_MEMORY = '1';
  // Only Date is faked: the tests name days up to 2027-01-15 and do not depend on the real date.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2027, 0, 15, 12));
});

afterEach(() => {
  vi.useRealTimers();
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(base, { recursive: true, force: true });
});

function project(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function readRequired(dir: string, id: string): EntryRecord {
  const entry = readEntry(dir, id);
  if (entry === null) throw new Error(`no entry ${id}`);
  return entry;
}

function writeNote(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  utimesSync(file, WHEN, WHEN);
}

function loadFixture(language: string): Fixture {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, `${language}.json`), 'utf-8')) as Fixture;
}

describe('findSimilar', () => {
  it('finds a wiki entry whose tags and category the draft does not share', () => {
    const dir = project('berth');
    const entry = createEntry(dir, {
      title: CANCEL_TITLE,
      body: CANCEL_BODY,
      tags: ['ledger'],
      category: 'pattern',
      decidedOn: '2026-12-01',
    });

    const found = findSimilar(dir, { title: CANCEL_TITLE, content: CANCEL_BODY });

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      id: entry.id,
      source: 'wiki',
      title: CANCEL_TITLE,
      revision: 1,
      sha256: readRequired(dir, entry.id).sha256,
    });
    expect(found[0]?.reason).toContain('berth');
  });

  it.each(LANGUAGES)('finds the entries of the %s fixture by their own words', (language) => {
    const fixture = loadFixture(language);
    const pages = new Map<string, string>();
    for (const entry of fixture.entries) {
      const ref = createEntry(project(`${language}-${entry.project}`), {
        title: entry.title,
        body: entry.body,
        tags: entry.tags,
        decidedOn: entry.validFrom ?? entry.created,
      });
      pages.set(entry.id, ref.id);
    }

    for (const query of fixture.queries.filter((item) => item.kind === 'same-words')) {
      const target = fixture.entries.find((entry) => entry.id === query.expected[0]);
      if (target === undefined) throw new Error(`fixture ${language} names no entry for ${query.id}`);
      const found = findSimilar(project(`${language}-${target.project}`), {
        title: target.title,
        content: target.body,
      });
      expect(found.map((entry) => entry.id)).toContain(pages.get(target.id));
    }
  });

  it('gives short words no say in the result', () => {
    const dir = project('short');
    createEntry(dir, { title: CANCEL_TITLE, body: CANCEL_BODY, decidedOn: '2026-12-01' });

    const plain = findSimilar(dir, { title: CANCEL_TITLE, content: CANCEL_BODY });
    const withShort = findSimilar(dir, { title: `on tak nie ${CANCEL_TITLE}`, content: `${CANCEL_BODY} on tak nie` });

    expect(plain).toHaveLength(1);
    expect(withShort).toEqual(plain);
  });

  it('finds nothing for a draft that has only short words', () => {
    const dir = project('short-only');
    createEntry(dir, { title: 'Tak nie on', body: 'on tak nie', decidedOn: '2026-12-01' });

    expect(findSimilar(dir, { title: 'on tak nie', content: 'on tak nie' })).toEqual([]);
  });

  it('finds a note that Claude Code keeps for the project', () => {
    const dir = project('native');
    const note = join(nativeMemoryDir(dir) as string, 'user_role.md');
    writeNote(note, `---\nname: Berth fee rule\n---\n${CANCEL_BODY}\n`);

    expect(findSimilar(dir, { title: CANCEL_TITLE, content: CANCEL_BODY })).toEqual([
      {
        id: 'user_role.md',
        source: 'native',
        title: 'Berth fee rule',
        revision: null,
        sha256: sha256Hex(CANCEL_BODY),
        reason: expect.any(Array),
      },
    ]);
  });

  it('leaves out superseded and withdrawn entries', () => {
    const dir = project('lifecycle');
    const old = createEntry(dir, { title: CANCEL_TITLE, body: CANCEL_BODY, decidedOn: '2026-12-01' });
    const tide = createEntry(dir, { title: TIDE_TITLE, body: TIDE_BODY, decidedOn: '2026-12-01' });
    expect(findSimilar(dir, { title: CANCEL_TITLE, content: CANCEL_BODY }).map((entry) => entry.id)).toContain(old.id);
    expect(findSimilar(dir, { title: TIDE_TITLE, content: TIDE_BODY }).map((entry) => entry.id)).toContain(tide.id);

    replaceEntry(
      dir,
      old.id,
      {
        title: 'Cancellation fee moved to 72 hours',
        body: 'Cancelling less than 72 hours before arrival costs half the berth fee from September.',
        decidedOn: '2027-01-10',
      },
      { expectedRevision: readRequired(dir, old.id).revision, expectedSha256: readRequired(dir, old.id).sha256, requestId: 'req-replace' },
    );
    runWikiLifecycle(dir, {
      action: 'withdraw',
      page: tide.id,
      expectedRevision: readRequired(dir, tide.id).revision,
      requestId: 'req-withdraw',
      reason: 'by mistake',
    });

    expect(findSimilar(dir, { title: CANCEL_TITLE, content: CANCEL_BODY }).map((entry) => entry.id)).not.toContain(old.id);
    expect(findSimilar(dir, { title: TIDE_TITLE, content: TIDE_BODY }).map((entry) => entry.id)).not.toContain(tide.id);
  });

  it('returns at most three entries', () => {
    const dir = project('limit');
    for (const name of ['one', 'two', 'three', 'four']) {
      createEntry(dir, {
        title: `Berth allocation note ${name}`,
        body: `Berth allocation by vessel length, variant ${name}.`,
        decidedOn: '2026-12-01',
      });
    }

    const found = findSimilar(dir, { title: 'Berth allocation by vessel length', content: 'Berth allocation by vessel length.' });

    expect(found).toHaveLength(3);
  });

  it('returns nothing for an unrelated draft', () => {
    const dir = project('unrelated');
    createEntry(dir, { title: CANCEL_TITLE, body: CANCEL_BODY, decidedOn: '2026-12-01' });
    createEntry(dir, { title: TIDE_TITLE, body: TIDE_BODY, decidedOn: '2026-12-01' });

    expect(findSimilar(dir, { title: 'Gluten-free trays baked early', content: 'Sourdough loaves rise overnight.' })).toEqual([]);
  });
});
