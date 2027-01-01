import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runWikiLifecycle } from '../../../hooks/wiki/lifecycle.js';
import { getWikiDir, writePage } from '../../../hooks/wiki/storage.js';
import { WIKI_SCHEMA_VERSION, type WikiPageFrontmatter } from '../../../hooks/wiki/types.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { entriesAt } from '../past.js';

let base: string;
let project: string;
let savedHome: string | undefined;
let savedUserProfile: string | undefined;
let savedOmcHome: string | undefined;
let savedMemory: string | undefined;
let savedHistory: string | undefined;

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-past-')));
  savedHome = process.env.HOME;
  savedUserProfile = process.env.USERPROFILE;
  savedOmcHome = process.env.OMC_HOME;
  savedMemory = process.env.OMC_MEMORY;
  savedHistory = process.env.OMC_WIKI_HISTORY;
  process.env.HOME = join(base, 'home');
  process.env.USERPROFILE = process.env.HOME;
  process.env.OMC_HOME = join(base, 'omc-home');
  mkdirSync(process.env.HOME, { recursive: true });
  // The memory switch on: it also turns the wiki history on.
  process.env.OMC_MEMORY = '1';
  delete process.env.OMC_WIKI_HISTORY;
  project = join(base, 'project');
  mkdirSync(project, { recursive: true });
  clearWorktreeCache();
  // Only Date is faked. The decision days in these tests are in the past of the fixed clock.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(noon('2027-01-15')));
});

afterEach(() => {
  vi.useRealTimers();
  restoreEnv('HOME', savedHome);
  restoreEnv('USERPROFILE', savedUserProfile);
  restoreEnv('OMC_HOME', savedOmcHome);
  restoreEnv('OMC_MEMORY', savedMemory);
  restoreEnv('OMC_WIKI_HISTORY', savedHistory);
  rmSync(base, { recursive: true, force: true });
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/** A local noon: its local day is the same in every time zone. */
function noon(day: string): string {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(year, month - 1, date, 12).toISOString();
}

function seed(filename: string, title: string, extra: Partial<WikiPageFrontmatter> = {}): void {
  writePage(project, {
    filename,
    frontmatter: {
      title,
      tags: ['decision'],
      created: noon('2026-01-10'),
      updated: noon('2026-01-10'),
      sources: [],
      links: [],
      category: 'decision',
      confidence: 'medium',
      schemaVersion: WIKI_SCHEMA_VERSION,
      ...extra,
    },
    content: `\n# ${title}\n\n${title} text.\n`,
  });
}

/** The filenames of the decisions that held on a day. */
function filenamesOn(day: string): string[] {
  return entriesAt(project, day).entries.map(page => page.filename);
}

describe('decisions in force on a day (OMC_MEMORY=1)', () => {
  it('answers the replaced decision the day before a change, and only the new one on the day of the change and after', () => {
    seed('old.md', 'Old', { valid_from: '2026-01-01' });
    seed('new.md', 'New');

    runWikiLifecycle(project, {
      action: 'supersede',
      page: 'new.md',
      replaces: ['old.md'],
      decidedAt: '2026-03-10',
      expectedRevision: 1,
      requestId: 'req-supersede-change',
      reason: 'newer source',
    });

    expect(filenamesOn('2026-03-09')).toEqual(['old.md']);
    expect(filenamesOn('2026-03-10')).toEqual(['new.md']);
    expect(filenamesOn('2026-03-11')).toEqual(['new.md']);
  });

  it('ends a corrected decision on its decision day, and the new page starts on it', () => {
    seed('auth.md', 'Auth', { valid_from: '2026-01-01' });

    runWikiLifecycle(project, {
      action: 'correct',
      page: 'auth.md',
      title: 'Auth v2',
      content: 'new text',
      decidedAt: '2026-03-10',
      expectedRevision: 1,
      requestId: 'req-correct-change',
      reason: 'changed',
    });

    expect(filenamesOn('2026-03-09')).toEqual(['auth.md']);
    expect(filenamesOn('2026-03-10')).toEqual(['auth-v2.md']);
  });

  it('ends an undated replaced decision on the day it was replaced, and the successor starts on its own day', () => {
    seed('old.md', 'Old');
    seed('new.md', 'New', { created: noon('2026-03-10') });
    vi.setSystemTime(new Date(noon('2026-03-10')));

    runWikiLifecycle(project, {
      action: 'supersede',
      page: 'new.md',
      replaces: ['old.md'],
      expectedRevision: 1,
      requestId: 'req-supersede-undated',
      reason: 'newer source',
    });

    expect(filenamesOn('2026-03-09')).toEqual(['old.md']);
    expect(filenamesOn('2026-03-10')).toEqual(['new.md']);
  });

  it('ends an undated superseded decision on the successor valid_from when the successor has one', () => {
    seed('old.md', 'Old', { lifecycle: 'superseded', superseded_by: 'new.md', lifecycle_at: noon('2026-03-10') });
    seed('new.md', 'New', { valid_from: '2026-03-08' });

    expect(filenamesOn('2026-03-07')).toEqual(['old.md']);
    expect(filenamesOn('2026-03-08')).toEqual(['new.md']);
    expect(filenamesOn('2026-03-10')).toEqual(['new.md']);
  });

  it('answers an archived decision by its last stored version until the day it was archived', () => {
    seed('main.md', 'Main');
    seed('dup.md', 'Duplicate');
    vi.setSystemTime(new Date(noon('2026-03-10')));

    runWikiLifecycle(project, {
      action: 'merge',
      page: 'main.md',
      other: 'dup.md',
      requestId: 'req-merge-day',
      reason: 'same decision',
    });

    expect(filenamesOn('2026-03-09')).toEqual(['dup.md', 'main.md']);
    expect(filenamesOn('2026-03-10')).toEqual(['main.md']);
  });

  it('says nothing was recorded before the first decision day, and names a page whose file cannot be read', () => {
    seed('later.md', 'Later', { valid_from: '2026-03-10' });

    expect(entriesAt(project, '2026-03-09')).toEqual({ asOf: '2026-03-09', entries: [], recorded: false, unreadable: [] });

    writeFileSync(join(getWikiDir(project), 'broken.md'), 'no frontmatter here\n');

    expect(entriesAt(project, '2026-03-10')).toEqual({
      asOf: '2026-03-10',
      entries: [expect.objectContaining({ filename: 'later.md' })],
      recorded: true,
      unreadable: ['broken.md'],
    });
  });

  it('answers with no decision and nothing recorded when the project has no wiki yet', () => {
    expect(entriesAt(project, '2026-03-10')).toEqual({ asOf: '2026-03-10', entries: [], recorded: false, unreadable: [] });
  });

  it('refuses a day that is not YYYY-MM-DD or not a calendar day, and names the text it got', () => {
    seed('later.md', 'Later', { valid_from: '2026-03-10' });

    expect(() => entriesAt(project, '2026-3-1')).toThrow('asOf must be YYYY-MM-DD: 2026-3-1');
    expect(() => entriesAt(project, '2026-03-10T10:00:00Z')).toThrow('asOf must be YYYY-MM-DD: 2026-03-10T10:00:00Z');
    expect(() => entriesAt(project, '2026-02-30')).toThrow('asOf is not a calendar day: 2026-02-30');
  });

  it('counts a withdrawn decision as recorded but never lists it', () => {
    seed('gone.md', 'Gone', { lifecycle: 'withdrawn', valid_from: '2026-03-01', lifecycle_reason: 'wrong source' });

    expect(entriesAt(project, '2026-03-10')).toEqual({ asOf: '2026-03-10', entries: [], recorded: true, unreadable: [] });
  });

  it('answers nothing for a replacement an undo removed, and the decision it replaced holds again without a gap', () => {
    seed('auth.md', 'Auth', { valid_from: '2026-01-01' });
    vi.setSystemTime(new Date(noon('2026-03-05')));

    runWikiLifecycle(project, {
      action: 'correct',
      page: 'auth.md',
      title: 'Auth v2',
      content: 'new text',
      decidedAt: '2026-03-03',
      expectedRevision: 1,
      requestId: 'req-correct-backdated',
      reason: 'changed',
    });
    expect(filenamesOn('2026-03-03')).toEqual(['auth-v2.md']);

    vi.setSystemTime(new Date(noon('2026-03-20')));
    runWikiLifecycle(project, {
      action: 'undo',
      target: 'req-correct-backdated',
      requestId: 'req-undo-correct',
      reason: 'wrong day',
    });

    expect(filenamesOn('2026-03-02')).toEqual(['auth.md']);
    expect(entriesAt(project, '2026-03-10')).toEqual({
      asOf: '2026-03-10',
      entries: [expect.objectContaining({ filename: 'auth.md' })],
      recorded: true,
      unreadable: [],
    });
    expect(filenamesOn('2026-03-25')).toEqual(['auth.md']);
  });
});
