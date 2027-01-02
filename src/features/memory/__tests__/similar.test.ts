// Similar entries of a draft (src/features/memory/similar.ts): wiki entries, the notes of Claude Code, the rules, notes and notepad of the project. Every home, config
// and project directory is temporary. The date is fixed; no test depends on the real date or on the speed of the machine.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeMemoryDir } from '../../../../scripts/lib/native-memory-dir.mjs';
import { setOffRecord } from '../../../../scripts/lib/off-record-gate.mjs';
import { getNotepadPath } from '../../../hooks/notepad/index.js';
import { getMemoryPath } from '../../../hooks/project-memory/storage.js';
import type { CustomNote, UserDirective } from '../../../hooks/project-memory/types.js';
import { sha256Hex } from '../../../hooks/wiki/history.js';
import { runWikiLifecycle } from '../../../hooks/wiki/lifecycle.js';
import { type Approvable, approvableOf } from '../approvable.js';
import { approveEntry } from '../approvals.js';
import { createEntry, type EntryRecord, readEntry, replaceEntry } from '../entries.js';
import { globalWikiOf } from '../global.js';
import { findSimilar, type UnavailableSource } from '../similar.js';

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
  'CLAUDE_CODE_SESSION_ID',
  'OMC_OFF_RECORD',
] as const;
const saved: Record<string, string | undefined> = {};
const WHEN = new Date('2026-12-30T12:00:00Z');
const CANCEL_TITLE = 'Cancellation fee for berth bookings';
const CANCEL_BODY = 'Cancelling less than 48 hours before arrival costs half the berth fee.';
const TIDE_TITLE = 'Tide table import on Mondays';
const TIDE_BODY = 'A cron job imports the tide table CSV every Monday at 06:00.';
const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'tests', 'fixtures', 'memory-eval');
const LANGUAGES = ['en', 'pl', 'de', 'es', 'tr', 'ar', 'ja', 'zh'] as const;
/**
 * Replacements the ranker does not find yet, by draft id, with the reason. Each one is asserted as a miss in its own test, so
 * the known limitation stays visible and a change that finds the entry turns that test red.
 */
const KNOWN_MISSES = new Map<string, string>([
  ['ar-e51', 'one of three title words is in the draft, and no title or tag word admits the entry alone'],
  ['tr-e51', 'only "Site" of the replaced title is in the draft, and it is too common in the project to admit the entry alone'],
]);

interface FixtureEntry {
  id: string;
  project: string;
  title: string;
  body: string;
  tags?: string[];
  created: string;
  validFrom?: string;
  supersedes?: string;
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

/** The drafts of a fixture, and the page id of each entry that is not a draft, created in the project the fixture names. */
function seedFixture(language: string): { drafts: FixtureEntry[]; pages: Map<string, string> } {
  const fixture = loadFixture(language);
  // A changed decision is the draft. It is not in the wiki yet, so the entry it replaces is the one that must be found.
  const drafts = fixture.entries.filter((entry) => entry.supersedes !== undefined);
  expect(drafts.length).toBeGreaterThan(0);
  const pages = new Map<string, string>();
  for (const entry of fixture.entries) {
    if (drafts.includes(entry)) continue;
    const ref = createEntry(project(`${language}-${entry.project}`), {
      title: entry.title,
      body: entry.body,
      tags: entry.tags,
      decidedOn: entry.validFrom ?? entry.created,
    });
    pages.set(entry.id, ref.id);
  }
  return { drafts, pages };
}

function replacedOf(language: string, draft: FixtureEntry, pages: Map<string, string>): string {
  const replaced = draft.supersedes === undefined ? undefined : pages.get(draft.supersedes);
  if (replaced === undefined) throw new Error(`fixture ${language} names no entry for ${draft.id}`);
  return replaced;
}

function foundFor(language: string, draft: FixtureEntry): string[] {
  const found = findSimilar(project(`${language}-${draft.project}`), { title: draft.title, content: draft.body });
  return found.map((entry) => entry.id);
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

  it.each(LANGUAGES)('finds the decision that a changed decision replaces, in the %s fixture', (language) => {
    const { drafts, pages } = seedFixture(language);
    for (const draft of drafts) {
      // A known miss is asserted as a miss in its own test below.
      if (KNOWN_MISSES.has(draft.id)) continue;
      expect(foundFor(language, draft)).toContain(replacedOf(language, draft, pages));
    }
  });

  it.each([...KNOWN_MISSES])('does not find %s yet, a known limitation: %s', (id) => {
    const language = id.slice(0, id.indexOf('-'));
    const { drafts, pages } = seedFixture(language);
    const draft = drafts.find((entry) => entry.id === id);
    if (draft === undefined) throw new Error(`fixture ${language} has no draft ${id}`);
    expect(foundFor(language, draft)).not.toContain(replacedOf(language, draft, pages));
  });

  it('finds the entry of a short name that a changed value replaces', () => {
    const dir = project('short-names');
    const entry = createEntry(dir, { title: 'API TTL is 30 s', body: 'API TTL is 30 s.', decidedOn: '2026-12-01' });

    const found = findSimilar(dir, { title: 'API TTL is 60 s', content: 'API TTL is 60 s.' });

    expect(found.map((item) => item.id)).toEqual([entry.id]);
  });

  it('keeps the right entry when a draft adds short common words', () => {
    const dir = project('short');
    const entry = createEntry(dir, { title: CANCEL_TITLE, body: CANCEL_BODY, decidedOn: '2026-12-01' });

    const withShort = findSimilar(dir, { title: `on tak nie ${CANCEL_TITLE}`, content: `${CANCEL_BODY} on tak nie` });

    expect(withShort.map((found) => found.id)).toContain(entry.id);
  });

  it('finds nothing for a draft of short words that no entry has', () => {
    const dir = project('short-only');
    createEntry(dir, { title: CANCEL_TITLE, body: CANCEL_BODY, decidedOn: '2026-12-01' });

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
        origin: note,
        change: `memory_save replaces=user_role.md expected_sha256=${sha256Hex(CANCEL_BODY)}`,
        replaceable: true,
      },
    ]);
  });

  it('leaves out a note that an active entry replaced, until the note changes', () => {
    const dir = project('replaced-note');
    const note = join(nativeMemoryDir(dir) as string, 'user_role.md');
    writeNote(note, `---\nname: Berth fee rule\n---\n${CANCEL_BODY}\n`);
    const draft = { title: CANCEL_TITLE, content: CANCEL_BODY };
    expect(findSimilar(dir, draft).map((entry) => entry.id)).toContain('user_role.md');

    createEntry(dir, {
      title: 'Cancellation fee moved to 72 hours',
      body: 'Cancelling less than 72 hours before arrival costs half the berth fee from September.',
      decidedOn: '2027-01-10',
      replacesNote: { path: note, sha256: sha256Hex(CANCEL_BODY) },
    });
    expect(findSimilar(dir, draft).map((entry) => entry.id)).not.toContain('user_role.md');

    writeNote(note, `---\nname: Berth fee rule\n---\n${CANCEL_BODY} It changed after the replacement.\n`);
    expect(findSimilar(dir, draft).map((entry) => entry.id)).toContain('user_role.md');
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

  it('reads the memory switch from the environment it is given, and does not take a note for a page with the same file name', () => {
    // The process has no memory switch, so the wiki is read as without one. The environment given to findSimilar has it on.
    delete process.env.OMC_MEMORY;
    const dir = project('env-switch');
    const page = createEntry(dir, { title: 'Thanks message', body: 'Thanks message for the payment page.', decidedOn: '2026-12-01' });
    const env: NodeJS.ProcessEnv = { ...process.env, OMC_MEMORY: '1' };
    // The note has the file name of the page, so the two share an id.
    writeNote(join(nativeMemoryDir(dir, env) as string, page.id), '---\nname: Gardening notes\n---\nWatering schedule for the garden.\n');

    const found = findSimilar(dir, { title: 'Thanks message', content: '감사합니다' }, env);

    expect(found.map((item) => [item.source, item.id])).toEqual([['wiki', page.id]]);
  });

  it('admits by the memory switch of the given environment what the process environment does not', () => {
    delete process.env.OMC_MEMORY;
    const dir = project('env-korean');
    const page = createEntry(dir, { title: 'Notes', body: '결제 변경 안내 문서', decidedOn: '2026-12-01' });
    const draft = { title: '결제', content: '변경합니다' };

    expect(findSimilar(dir, draft)).toEqual([]);
    expect(findSimilar(dir, draft, { ...process.env, OMC_MEMORY: '1' }).map((item) => item.id)).toEqual([page.id]);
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

const DEPLOY_TEXT = 'Deploy only on Fridays';
const RUNTIME_TEXT = 'Node 20 pinned for the build runner';
const NOTEPAD_TEXT = [
  '# Notepad',
  '',
  '## Priority Context',
  'Cancellation fee is half the berth fee for late bookings.',
  '',
  '## Working Memory',
  '',
  '### 2027-01-14 09:00',
  '<!-- S:session-a -->',
  'Berth fee question still open.',
  '',
  '### 2027-01-14 10:00',
  '<!-- S:session-b -->',
  'Tide table import runs on Mondays.',
  '',
  '## MANUAL',
  '',
].join('\n');

/** Writes the project memory file of a project, with the rules and notes that the memory keeps. */
function writeProjectMemory(dir: string, memory: { userDirectives?: UserDirective[]; customNotes?: CustomNote[] }): void {
  const file = getMemoryPath(dir);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: '1.0.0', lastScanned: WHEN.getTime(), projectRoot: dir, ...memory }));
}

function directiveOf(text: string, extra: Partial<UserDirective> = {}): UserDirective {
  return { timestamp: WHEN.getTime(), directive: text, context: '', source: 'explicit', priority: 'normal', ...extra };
}

function noteOf(content: string, extra: Partial<CustomNote> = {}): CustomNote {
  return { timestamp: WHEN.getTime(), source: 'manual', category: 'pattern', content, ...extra };
}

/** Gives this computer's approval to the text of a rule or a note, as the review of the memory gives it. */
function approve(dir: string, approvable: Approvable): void {
  approveEntry(dir, approvable.entryId, approvable.sha256);
}

describe('findSimilar over the rules, notes, notepad and off-record sessions', () => {
  it('finds a rule only while this computer approves its text, and names the command that changes it', () => {
    const dir = project('rule');
    const directive = directiveOf(DEPLOY_TEXT);
    writeProjectMemory(dir, { userDirectives: [directive] });
    const draft = { title: DEPLOY_TEXT, content: DEPLOY_TEXT };

    expect(findSimilar(dir, draft)).toEqual([]);

    approve(dir, approvableOf({ kind: 'directive', directive }));
    expect(findSimilar(dir, draft)).toEqual([
      expect.objectContaining({
        source: 'directive',
        title: DEPLOY_TEXT,
        replaceable: false,
        change: expect.stringMatching(/^project_memory_remove_directive id=/),
      }),
    ]);
  });

  it('without OMC_MEMORY=1 the rules, notes and notepad of the project are not searched', () => {
    const dir = project('switch-off');
    const directive = directiveOf(DEPLOY_TEXT);
    writeProjectMemory(dir, { userDirectives: [directive] });
    approve(dir, approvableOf({ kind: 'directive', directive }));
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.OMC_MEMORY;

    expect(findSimilar(dir, { title: DEPLOY_TEXT, content: DEPLOY_TEXT }, env)).toEqual([]);
  });

  it('leaves out an expired rule, even when this computer approves it', () => {
    const dir = project('expired-rule');
    const directive = directiveOf(DEPLOY_TEXT, { expiresAt: Date.UTC(2027, 0, 2) });
    writeProjectMemory(dir, { userDirectives: [directive] });
    approve(dir, approvableOf({ kind: 'directive', directive }));

    expect(findSimilar(dir, { title: DEPLOY_TEXT, content: DEPLOY_TEXT })).toEqual([]);
  });

  it('leaves out a manual note that this computer does not approve, and finds an automatic note without approval', () => {
    const dir = project('note');
    const manual = noteOf(CANCEL_BODY);
    const automatic = noteOf(RUNTIME_TEXT, { source: 'learned', category: 'runtime' });
    writeProjectMemory(dir, { customNotes: [manual, automatic] });
    const cancel = { title: CANCEL_TITLE, content: CANCEL_BODY };

    expect(findSimilar(dir, cancel)).toEqual([]);
    expect(findSimilar(dir, { title: RUNTIME_TEXT, content: RUNTIME_TEXT })).toEqual([
      expect.objectContaining({ source: 'note', replaceable: false, change: 'project_memory_write' }),
    ]);

    approve(dir, approvableOf({ kind: 'note', note: manual }));
    expect(findSimilar(dir, cancel)).toEqual([expect.objectContaining({ source: 'note', change: 'project_memory_write' })]);
  });

  it('finds the Priority Context and this session Working Memory entries of the notepad, and not the entries of other sessions', () => {
    const dir = project('notepad');
    const file = getNotepadPath(dir);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, NOTEPAD_TEXT);
    process.env.CLAUDE_CODE_SESSION_ID = 'session-a';

    const priority = findSimilar(dir, { title: CANCEL_TITLE, content: CANCEL_BODY });
    expect(priority).toContainEqual(expect.objectContaining({ source: 'notepad', id: 'priority', change: 'notepad_write_priority' }));

    const working = findSimilar(dir, { title: 'Berth fee question', content: 'Berth fee question still open.' });
    expect(working).toContainEqual(expect.objectContaining({ source: 'notepad', id: 'working', change: 'notepad_prune' }));

    expect(findSimilar(dir, { title: 'Tide table import', content: 'Tide table import runs on Mondays.' })).toEqual([]);
  });

  it('an off-record session finds nothing from any source', () => {
    const dir = project('off-session');
    const page = createEntry(dir, { title: CANCEL_TITLE, body: CANCEL_BODY, decidedOn: '2026-12-01' });
    const directive = directiveOf(DEPLOY_TEXT);
    writeProjectMemory(dir, { userDirectives: [directive], customNotes: [noteOf(TIDE_BODY)] });
    approve(dir, approvableOf({ kind: 'directive', directive }));
    approve(dir, approvableOf({ kind: 'note', note: noteOf(TIDE_BODY) }));
    writeNote(join(nativeMemoryDir(dir) as string, 'user_role.md'), `---\nname: Berth fee rule\n---\n${CANCEL_BODY}\n`);
    const file = getNotepadPath(dir);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, NOTEPAD_TEXT);
    const cancel = { title: CANCEL_TITLE, content: CANCEL_BODY };
    const deploy = { title: DEPLOY_TEXT, content: DEPLOY_TEXT };
    const tide = { title: 'Tide table import', content: TIDE_BODY };

    process.env.CLAUDE_CODE_SESSION_ID = 'session-a';
    // Before the switch each draft finds its entries. The cancellation draft matches several sources and the ranker keeps three,
    // so only that it finds some is asserted.
    expect(findSimilar(dir, cancel).length).toBeGreaterThan(0);
    expect(findSimilar(dir, deploy).map((entry) => entry.source)).toEqual(['directive']);
    expect(findSimilar(dir, tide).map((entry) => entry.source)).toEqual(['note']);

    process.env.CLAUDE_CODE_SESSION_ID = 'off-session';
    setOffRecord({ sessionId: 'off-session', offRecord: true });
    expect(findSimilar(dir, cancel)).toEqual([]);
    expect(findSimilar(dir, deploy)).toEqual([]);
    expect(findSimilar(dir, tide)).toEqual([]);
  });

  it('leaves out a wiki entry that names an off-record session as its source, and keeps the others', () => {
    const dir = project('off-source');
    const kept = createEntry(dir, { title: TIDE_TITLE, body: TIDE_BODY, decidedOn: '2026-12-01' });
    const left = createEntry(dir, { title: CANCEL_TITLE, body: CANCEL_BODY, decidedOn: '2026-12-01', sources: ['source-off-session'] });
    setOffRecord({ sessionId: 'source-off-session', offRecord: true });

    expect(findSimilar(dir, { title: CANCEL_TITLE, content: CANCEL_BODY }).map((entry) => entry.id)).not.toContain(left.id);
    expect(findSimilar(dir, { title: TIDE_TITLE, content: TIDE_BODY }).map((entry) => entry.id)).toContain(kept.id);
  });

  it('a project memory file that cannot be read is named, and the other sources are still searched', () => {
    const dir = project('broken-memory');
    const page = createEntry(dir, { title: CANCEL_TITLE, body: CANCEL_BODY, decidedOn: '2026-12-01' });
    mkdirSync(dirname(getMemoryPath(dir)), { recursive: true });
    writeFileSync(getMemoryPath(dir), '{not json');
    const unavailable = new Set<UnavailableSource>();

    const found = findSimilar(dir, { title: CANCEL_TITLE, content: CANCEL_BODY }, process.env, unavailable);

    expect(found.map((entry) => entry.id)).toEqual([page.id]);
    expect([...unavailable]).toEqual(['project-memory']);
  });

  it('a directory in no project finds no rule, note or notepad of any project', () => {
    const dir = project('no-project');
    const directive = directiveOf(DEPLOY_TEXT);
    writeProjectMemory(dir, { userDirectives: [directive] });
    approve(dir, approvableOf({ kind: 'directive', directive }));

    expect(findSimilar(globalWikiOf(dir), { title: DEPLOY_TEXT, content: DEPLOY_TEXT })).toEqual([]);
  });

  it('every command or tool that a result names is defined in the code', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
    const definitions: Array<[string, string, string]> = [
      ['omc memory edit', 'src/cli/commands/memory-entry.ts', "command('edit <id>')"],
      ['memory_save', 'src/tools/memory-save.ts', "name: 'memory_save'"],
      ['project_memory_remove_directive', 'src/tools/memory-tools.ts', "name: 'project_memory_remove_directive'"],
      ['project_memory_write', 'src/tools/memory-tools.ts', "name: 'project_memory_write'"],
      ['notepad_write_priority', 'src/tools/notepad-tools.ts', "name: 'notepad_write_priority'"],
      ['notepad_prune', 'src/tools/notepad-tools.ts', "name: 'notepad_prune'"],
    ];
    for (const [command, file, definition] of definitions) {
      expect(readFileSync(join(root, file), 'utf-8'), command).toContain(definition);
    }
  });
});
