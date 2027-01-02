import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { nativeMemoryDir } from '../../../scripts/lib/native-memory-dir.mjs';
import { approveEntry, approveGlobalEntry } from '../../features/memory/approvals.js';
import { createEntry, listEntries, readEntry, replaceEntry } from '../../features/memory/entries.js';
import { encodeEntryRef, type EntryRef, parseEntryRef } from '../../features/memory/entry-ref.js';
import { globalWikiOf } from '../../features/memory/global.js';
import { grantProjectConsent, resolveProject, revokeProjectConsent, setNotesConsent } from '../../features/memory/projects.js';
import { teamSharedFolderOf } from '../../features/memory/team.js';
import { noteId } from '../../hooks/project-memory/note-id.js';
import { getMemoryPath } from '../../hooks/project-memory/storage.js';
import { NEIGHBOR_LIMIT } from '../../hooks/wiki/graph.js';
import { globalWikiDir } from '../../hooks/wiki/memory-index.js';
import { deletePage, readPage } from '../../hooks/wiki/storage.js';
import { clearWorktreeCache, getOmcRoot } from '../../lib/worktree-paths.js';
import { memoryEntryTool } from '../memory-entry.js';
import { recallSearch } from '../recall-tools.js';

// The write gate is another step's module; these tests only set what it answers.
const gate = vi.hoisted(() => ({ refusal: null as string | null }));
vi.mock('../../features/memory/write-gate.js', () => ({
  memoryWriteRefusal: () => gate.refusal,
}));

const REFUSAL = 'Memory writes are off. Turn them on with omc memory on, then start a new session.';

let base: string;
let saved: Record<string, string | undefined>;
const KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_MEMORY', 'OMC_WIKI_HISTORY', 'OMC_WIKI_GRAPH', 'OMC_MEMORY_GUARD', 'OMC_STATE_DIR', 'CLAUDE_CODE_PROJECT_DIR_NAME', 'CLAUDE_CONFIG_DIR'] as const;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map(key => [key, process.env[key]]));
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-entry-')));
  process.env.HOME = join(base, 'home');
  process.env.USERPROFILE = process.env.HOME;
  process.env.OMC_HOME = join(base, 'omc-home');
  mkdirSync(process.env.HOME, { recursive: true });
  // Memory entries run with the memory switch on, which also turns the wiki history on.
  process.env.OMC_MEMORY = '1';
  delete process.env.OMC_WIKI_HISTORY;
  // Explicit links must work without the graph switch.
  delete process.env.OMC_WIKI_GRAPH;
  delete process.env.OMC_MEMORY_GUARD;
  delete process.env.OMC_STATE_DIR;
  // A project name variable of a running Claude Code session names another memory folder, so the claude-note ref would find none.
  delete process.env.CLAUDE_CODE_PROJECT_DIR_NAME;
  gate.refusal = null;
  clearWorktreeCache();
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(base, { recursive: true, force: true });
});

/** A project: a git repository, so its memory is in the repository and not in the folder memory of a directory outside git. */
function project(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

/** An entry with one decision day in the past, so the tests do not depend on the date they run on. */
function seedEntry(dir: string, body = 'Use 30 seconds.'): string {
  return createEntry(dir, { title: 'Cache TTL', body, decidedOn: '2026-03-04' }).id;
}

function textOf(result: { content: Array<{ type: 'text'; text: string }> }): string {
  return result.content.map(item => item.text).join('\n');
}

/** The list line of one entry, or undefined when the list has none. */
function listLineOf(result: { content: Array<{ type: 'text'; text: string }> }, id: string): string | undefined {
  return textOf(result).split('\n').find(line => line.startsWith(`- ${id} | `));
}

describe('memory_entry', () => {
  it('edit keeps the file name and the title, and stores a new version', async () => {
    const dir = project('edit');
    const id = seedEntry(dir);

    const result = await memoryEntryTool.handler({
      action: 'edit',
      id,
      content: 'Use 60 seconds.',
      expected_revision: 1,
      request_id: 'req-edit-1',
      reason: 'typo in the TTL',
      workingDirectory: dir,
    });

    expect(result.isError).toBeUndefined();
    expect(listEntries(dir).map(entry => entry.id)).toEqual([id]);
    const entry = readEntry(dir, id);
    expect(entry).toMatchObject({ id, title: 'Cache TTL', revision: 2, lifecycle: 'active' });
    expect(entry?.content).toContain('Use 60 seconds.');
    expect(entry?.content).not.toContain('Use 30 seconds.');
  });

  it('a stale expected revision is refused, and the entry does not change', async () => {
    const dir = project('stale');
    const id = seedEntry(dir);
    await memoryEntryTool.handler({
      action: 'edit',
      id,
      content: 'Use 45 seconds.',
      expected_revision: 1,
      request_id: 'req-edit-first',
      reason: 'first change',
      workingDirectory: dir,
    });
    const before = readFileSync(join(dir, '.omc', 'wiki', id));

    const result = await memoryEntryTool.handler({
      action: 'edit',
      id,
      content: 'Use 60 seconds.',
      expected_revision: 1,
      request_id: 'req-edit-stale',
      reason: 'based on an old view',
      workingDirectory: dir,
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/revision_mismatch/);
    expect(readFileSync(join(dir, '.omc', 'wiki', id))).toEqual(before);
    expect(readEntry(dir, id)?.revision).toBe(2);
  });

  it('undo restores the text an edit replaced', async () => {
    const dir = project('undo');
    const id = seedEntry(dir);
    const original = readEntry(dir, id);
    if (original === null) throw new Error('the seeded entry is missing');
    await memoryEntryTool.handler({
      action: 'edit',
      id,
      content: 'Use 60 seconds.',
      expected_revision: 1,
      request_id: 'req-edit-undo',
      reason: 'typo in the TTL',
      workingDirectory: dir,
    });

    const result = await memoryEntryTool.handler({
      action: 'undo',
      target: 'req-edit-undo',
      request_id: 'req-undo-edit',
      reason: 'wrong edit',
      workingDirectory: dir,
    });

    expect(result.isError).toBeUndefined();
    const entry = readEntry(dir, id);
    expect(entry?.content).toBe(original.content);
    expect(entry?.title).toBe('Cache TTL');
    expect(listEntries(dir).map(item => item.id)).toEqual([id]);
  });

  it('withdraw stops serving the entry, and its file stays with its text in the history', async () => {
    const dir = project('withdraw');
    const id = seedEntry(dir);
    const before = readFileSync(join(dir, '.omc', 'wiki', id));

    const result = await memoryEntryTool.handler({
      action: 'withdraw',
      id,
      expected_revision: 1,
      request_id: 'req-withdraw-1',
      reason: 'no longer true',
      workingDirectory: dir,
    });

    expect(result.isError).toBeUndefined();
    expect(readEntry(dir, id)?.lifecycle).toBe('withdrawn');
    expect(readFileSync(join(dir, '.omc', 'wiki', id))).not.toEqual(before);
    expect(listEntries(dir).map(item => item.id)).toEqual([id]);
    const history = await memoryEntryTool.handler({ action: 'history', id, workingDirectory: dir });
    expect(textOf(history)).toContain('req-withdraw-1');
  });

  it('reads still work while memory writes are refused, and a write changes nothing', async () => {
    const dir = project('refused');
    const id = seedEntry(dir);
    gate.refusal = REFUSAL;
    const before = readFileSync(join(dir, '.omc', 'wiki', id));

    const shown = await memoryEntryTool.handler({ action: 'show', id, workingDirectory: dir });
    const listed = await memoryEntryTool.handler({ action: 'list', workingDirectory: dir });
    expect(shown.isError).toBeUndefined();
    expect(textOf(shown)).toContain('Use 30 seconds.');
    expect(listed.isError).toBeUndefined();
    expect(textOf(listed)).toContain(id);

    const edited = await memoryEntryTool.handler({
      action: 'edit',
      id,
      content: 'Use 60 seconds.',
      expected_revision: 1,
      request_id: 'req-refused-edit',
      reason: 'typo in the TTL',
      workingDirectory: dir,
    });
    const withdrawn = await memoryEntryTool.handler({
      action: 'withdraw',
      id,
      expected_revision: 1,
      request_id: 'req-refused-withdraw',
      reason: 'no longer true',
      workingDirectory: dir,
    });
    const undone = await memoryEntryTool.handler({
      action: 'undo',
      target: 'req-refused-edit',
      request_id: 'req-refused-undo',
      reason: 'mistake',
      workingDirectory: dir,
    });

    for (const result of [edited, withdrawn, undone]) {
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(REFUSAL);
    }
    expect(readFileSync(join(dir, '.omc', 'wiki', id))).toEqual(before);
    expect(readEntry(dir, id)?.lifecycle).toBe('active');
  });

  it('an unknown action gives a clear error, and nothing is removed', async () => {
    const dir = project('unknown');
    const id = seedEntry(dir);

    const result = await memoryEntryTool.handler({
      action: 'delete' as unknown as 'show',
      id,
      workingDirectory: dir,
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Unknown memory_entry action: delete');
    expect(textOf(result)).toContain('Entries are never deleted');
    expect(listEntries(dir).map(item => item.id)).toEqual([id]);
  });

  it('edit without expected_revision is refused before anything is written', async () => {
    const dir = project('no-revision');
    const id = seedEntry(dir);

    const result = await memoryEntryTool.handler({
      action: 'edit',
      id,
      content: 'Use 60 seconds.',
      reason: 'typo in the TTL',
      workingDirectory: dir,
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('edit needs expected_revision');
    expect(readEntry(dir, id)?.revision).toBe(1);
  });
});

describe('memory_entry link and unlink', () => {
  function seed(dir: string, title: string, body: string, tags: string[] = []): string {
    return createEntry(dir, { title, body, decidedOn: '2026-03-04', tags }).id;
  }

  function relationsOf(dir: string, id: string): unknown {
    return readPage(dir, id)?.frontmatter.relations ?? [];
  }

  it.each([
    ['causes', 'CAUSES'],
    ['supports', 'SUPPORTS'],
    ['contradicts', 'CONTRADICTS'],
    ['depends_on', 'DEPENDS_ON'],
  ])('link stores %s as %s without the graph switch, and leaves the other entry unchanged', async (relation, stored) => {
    const dir = project(`link-${relation}`);
    const from = seed(dir, 'Cache TTL', 'Use 30 seconds.');
    const to = seed(dir, 'Cache Warmup', 'Warm the cache at boot.');
    const targetBefore = readFileSync(join(dir, '.omc', 'wiki', to));

    const result = await memoryEntryTool.handler({
      action: 'link',
      id: from,
      relation,
      to,
      evidence: 'Use 30 seconds.',
      workingDirectory: dir,
    });

    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toBe(`Linked ${from} -[${stored}]-> ${to}.`);
    expect(readPage(dir, from)?.frontmatter.relations).toEqual([
      { rel: stored, to, source: 'memory_entry', evidence: 'Use 30 seconds.' },
    ]);
    expect(readFileSync(join(dir, '.omc', 'wiki', to))).toEqual(targetBefore);
  });

  it('a link may name a relation the wiki table lacks, and a table relation keeps the tags of its table', async () => {
    const dir = project('own-schema');
    const from = seed(dir, 'Cache TTL', 'Use 30 seconds.', ['decision']);
    const to = seed(dir, 'Cache Warmup', 'Warm the cache at boot.', ['service']);
    const plain = seed(dir, 'Plain Note', 'A plain note.');
    writeFileSync(join(dir, '.omc', 'wiki', 'SCHEMA.md'), [
      '# Wiki Schema',
      '',
      '## Relations',
      '',
      '| Relation | From (tag) | To (tag) | Notes |',
      '|---|---|---|---|',
      '| CONTRIBUTED_TO | decision | service | |',
      '',
    ].join('\n'));

    const builtIn = await memoryEntryTool.handler({
      action: 'link', id: from, relation: 'causes', to, evidence: 'Use 30 seconds.', workingDirectory: dir,
    });
    const own = await memoryEntryTool.handler({
      action: 'link', id: from, relation: 'contributed_to', to, evidence: 'Use 30 seconds.', workingDirectory: dir,
    });
    const wrongDomain = await memoryEntryTool.handler({
      action: 'link', id: plain, relation: 'contributed_to', to, evidence: 'A plain note.', workingDirectory: dir,
    });

    expect(builtIn.isError).toBeUndefined();
    expect(own.isError).toBeUndefined();
    expect(readPage(dir, from)?.frontmatter.relations).toEqual([
      { rel: 'CAUSES', to, source: 'memory_entry', evidence: 'Use 30 seconds.' },
      { rel: 'CONTRIBUTED_TO', to, source: 'memory_entry', evidence: 'Use 30 seconds.' },
    ]);
    expect(wrongDomain.isError).toBe(true);
    expect(textOf(wrongDomain)).toContain('domain: subject page lacks tag decision');
    expect(relationsOf(dir, plain)).toEqual([]);
  });

  it('a deleted target leaves the entry readable, and its dangling relation can be removed', async () => {
    const dir = project('deleted-target');
    const from = seed(dir, 'Cache TTL', 'Use 30 seconds.');
    const to = seed(dir, 'Cache Warmup', 'Warm the cache at boot.');
    await memoryEntryTool.handler({
      action: 'link', id: from, relation: 'depends_on', to, evidence: 'Use 30 seconds.', workingDirectory: dir,
    });
    expect(deletePage(dir, to)).toBe(true);

    const shown = await memoryEntryTool.handler({ action: 'show', id: from, workingDirectory: dir });
    expect(shown.isError).toBeUndefined();
    expect(textOf(shown)).toContain('Use 30 seconds.');
    const relinked = await memoryEntryTool.handler({
      action: 'link', id: from, relation: 'causes', to, evidence: 'Use 30 seconds.', workingDirectory: dir,
    });
    expect(relinked.isError).toBe(true);
    expect(textOf(relinked)).toContain('target page not found');

    const unlinked = await memoryEntryTool.handler({
      action: 'unlink', id: from, relation: 'depends_on', to, workingDirectory: dir,
    });
    expect(unlinked.isError).toBeUndefined();
    expect(textOf(unlinked)).toContain('1 relation removed');
    expect(relationsOf(dir, from)).toEqual([]);
  });

  it('link and unlink are refused first while memory writes are off, and change nothing', async () => {
    const dir = project('refused-links');
    const from = seed(dir, 'Cache TTL', 'Use 30 seconds.');
    const to = seed(dir, 'Cache Warmup', 'Warm the cache at boot.');
    await memoryEntryTool.handler({
      action: 'link', id: from, relation: 'causes', to, evidence: 'Use 30 seconds.', workingDirectory: dir,
    });
    const before = readFileSync(join(dir, '.omc', 'wiki', from));
    gate.refusal = REFUSAL;

    const otherLink = await memoryEntryTool.handler({
      action: 'link', id: from, relation: 'supports', to, evidence: 'Use 30 seconds.', workingDirectory: dir,
    });
    // The refusal comes before the argument checks, so a link without its evidence is refused the same way.
    const incomplete = await memoryEntryTool.handler({
      action: 'link', id: from, relation: 'supports', to, workingDirectory: dir,
    });
    const unlinked = await memoryEntryTool.handler({
      action: 'unlink', id: from, relation: 'causes', to, workingDirectory: dir,
    });

    for (const result of [otherLink, incomplete, unlinked]) {
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(REFUSAL);
    }
    expect(readFileSync(join(dir, '.omc', 'wiki', from))).toEqual(before);
    expect(readPage(dir, from)?.frontmatter.relations).toEqual([
      { rel: 'CAUSES', to, source: 'memory_entry', evidence: 'Use 30 seconds.' },
    ]);
  });

  it('a repeated link returns the same answer and writes nothing', async () => {
    const dir = project('repeat-link');
    const from = seed(dir, 'Cache TTL', 'Use 30 seconds.');
    const to = seed(dir, 'Cache Warmup', 'Warm the cache at boot.');
    const args = { action: 'link' as const, id: from, relation: 'supports', to, evidence: 'Use 30 seconds.', workingDirectory: dir };
    await memoryEntryTool.handler(args);
    const before = readFileSync(join(dir, '.omc', 'wiki', from));

    const again = await memoryEntryTool.handler(args);

    expect(again.isError).toBeUndefined();
    expect(textOf(again)).toContain('Already linked');
    expect(readFileSync(join(dir, '.omc', 'wiki', from))).toEqual(before);
  });

  it('link accepts any relation name, stores it in uppercase, and refuses a name that is not a word', async () => {
    const dir = project('any-relation');
    const from = seed(dir, 'Cache TTL', 'Use 30 seconds.');
    const to = seed(dir, 'Cache Warmup', 'Warm the cache at boot.');

    const linked = await memoryEntryTool.handler({
      action: 'link', id: from, relation: 'informs', to, evidence: 'Use 30 seconds.', workingDirectory: dir,
    });
    const spaced = await memoryEntryTool.handler({
      action: 'link', id: from, relation: 'depends on', to, evidence: 'Use 30 seconds.', workingDirectory: dir,
    });

    expect(linked.isError).toBeUndefined();
    expect(textOf(linked)).toBe(`Linked ${from} -[INFORMS]-> ${to}.`);
    expect(relationsOf(dir, from)).toEqual([{ rel: 'INFORMS', to, source: 'memory_entry', evidence: 'Use 30 seconds.' }]);
    expect(spaced.isError).toBe(true);
    expect(textOf(spaced)).toContain('relation name not allowed: DEPENDS ON');
  });

  it('link refuses a missing argument, a self link, a vague relation name, a quote not in the entry, and a missing entry', async () => {
    const dir = project('refused-link-input');
    const from = seed(dir, 'Cache TTL', 'Use 30 seconds.');
    const to = seed(dir, 'Cache Warmup', 'Warm the cache at boot.');
    const before = readFileSync(join(dir, '.omc', 'wiki', from));

    const missingRelation = await memoryEntryTool.handler({
      action: 'link', id: from, to, evidence: 'Use 30 seconds.', workingDirectory: dir,
    });
    const self = await memoryEntryTool.handler({
      action: 'link', id: from, relation: 'causes', to: from, evidence: 'Use 30 seconds.', workingDirectory: dir,
    });
    const unknown = await memoryEntryTool.handler({
      action: 'link', id: from, relation: 'related_to', to, evidence: 'Use 30 seconds.', workingDirectory: dir,
    });
    const quote = await memoryEntryTool.handler({
      action: 'link', id: from, relation: 'causes', to, evidence: 'Use 90 seconds.', workingDirectory: dir,
    });
    const missingEntry = await memoryEntryTool.handler({
      action: 'link', id: 'missing.md', relation: 'causes', to, evidence: 'Use 30 seconds.', workingDirectory: dir,
    });

    expect(textOf(missingRelation)).toContain('link needs relation');
    expect(textOf(self)).toContain('an entry cannot relate to itself');
    expect(textOf(unknown)).toContain('relation name not allowed: RELATED_TO');
    expect(textOf(quote)).toContain('evidence not found');
    expect(textOf(missingEntry)).toContain('entry not found: missing.md');
    for (const result of [missingRelation, self, unknown, quote, missingEntry]) expect(result.isError).toBe(true);
    expect(readFileSync(join(dir, '.omc', 'wiki', from))).toEqual(before);
  });

  it('unlink refuses a relation the entry does not have, and changes nothing', async () => {
    const dir = project('unlink-missing');
    const from = seed(dir, 'Cache TTL', 'Use 30 seconds.');
    const to = seed(dir, 'Cache Warmup', 'Warm the cache at boot.');
    const before = readFileSync(join(dir, '.omc', 'wiki', from));

    const result = await memoryEntryTool.handler({
      action: 'unlink', id: from, relation: 'causes', to, workingDirectory: dir,
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(`no relation CAUSES to ${to} on ${from}`);
    expect(readFileSync(join(dir, '.omc', 'wiki', from))).toEqual(before);
  });
});

describe('memory_entry neighbors', () => {
  type Letter = 'A' | 'B' | 'C' | 'D';

  /** Entries A to D in a project, each with the body "Step X holds.", by the id each got. */
  function entries(name: string): { dir: string; ids: Record<Letter, string> } {
    const dir = project(name);
    const letters: Letter[] = ['A', 'B', 'C', 'D'];
    const ids = Object.fromEntries(letters.map(letter => [
      letter,
      createEntry(dir, { title: `Step ${letter}`, body: `Step ${letter} holds.`, decidedOn: '2026-03-04' }).id,
    ])) as Record<Letter, string>;
    return { dir, ids };
  }

  /** A `causes` link from an entry, with its own quote as evidence. */
  async function causes(dir: string, from: string, fromLetter: Letter, to: string): Promise<void> {
    const linked = await memoryEntryTool.handler({
      action: 'link', id: from, relation: 'causes', to, evidence: `Step ${fromLetter} holds.`, workingDirectory: dir,
    });
    expect(linked.isError).toBeUndefined();
  }

  /** The line neighbors gives for a `causes` relation from an entry, listed at a hop. */
  function causesLine(hop: number, from: string, to: string, fromLetter: Letter): string {
    return `hop ${hop}: ${from} -[CAUSES]-> ${to} | source: memory_entry | evidence: "Step ${fromLetter} holds."`;
  }

  /** The lines neighbors gives, sorted: the order of the files is not part of the answer. */
  async function neighborLines(dir: string, id: string, hops?: number): Promise<string[]> {
    const result = await memoryEntryTool.handler({ action: 'neighbors', id, hops, workingDirectory: dir });
    expect(result.isError).toBeUndefined();
    return textOf(result).split('\n').sort();
  }

  /** Entries A to D with A causes B, B causes C and C causes D. */
  async function chain(name: string): Promise<{ dir: string; ids: Record<Letter, string> }> {
    const made = entries(name);
    await causes(made.dir, made.ids.A, 'A', made.ids.B);
    await causes(made.dir, made.ids.B, 'B', made.ids.C);
    await causes(made.dir, made.ids.C, 'C', made.ids.D);
    return made;
  }

  /** Approves the entry as the user does, which the neighbors answer needs before it shows the entry. */
  function approve(dir: string, id: string): void {
    const sha256 = readEntry(dir, id)?.sha256;
    if (sha256 === undefined) throw new Error('the entry is missing');
    approveEntry(dir, id, sha256);
  }

  it('one step lists the relations of an entry in both directions, and a call without hops walks one step', async () => {
    const { dir, ids } = await chain('neighbors-one-step');
    for (const id of [ids.A, ids.B, ids.C, ids.D]) approve(dir, id);

    expect(await neighborLines(dir, ids.B, 1)).toEqual([
      causesLine(1, ids.A, ids.B, 'A'),
      causesLine(1, ids.B, ids.C, 'B'),
    ].sort());
    const defaulted = await memoryEntryTool.handler({ action: 'neighbors', id: ids.A, workingDirectory: dir });
    expect(textOf(defaulted)).toBe(causesLine(1, ids.A, ids.B, 'A'));
  });

  it('two and three steps reach further, and a hop count past three is refused', async () => {
    const { dir, ids } = await chain('neighbors-steps');
    for (const id of [ids.A, ids.B, ids.C, ids.D]) approve(dir, id);

    expect(await neighborLines(dir, ids.A, 2)).toEqual([
      causesLine(1, ids.A, ids.B, 'A'),
      causesLine(2, ids.B, ids.C, 'B'),
    ].sort());
    expect(await neighborLines(dir, ids.A, 3)).toEqual([
      causesLine(1, ids.A, ids.B, 'A'),
      causesLine(2, ids.B, ids.C, 'B'),
      causesLine(3, ids.C, ids.D, 'C'),
    ].sort());
    const tooFar = await memoryEntryTool.handler({ action: 'neighbors', id: ids.A, hops: 4, workingDirectory: dir });
    expect(tooFar.isError).toBe(true);
  });

  it('a loop ends, and each relation is listed once', async () => {
    const { dir, ids } = entries('neighbors-loop');
    await causes(dir, ids.A, 'A', ids.B);
    await causes(dir, ids.B, 'B', ids.C);
    await causes(dir, ids.C, 'C', ids.A);
    for (const id of [ids.A, ids.B, ids.C]) approve(dir, id);

    expect(await neighborLines(dir, ids.A, 3)).toEqual([
      causesLine(1, ids.A, ids.B, 'A'),
      causesLine(1, ids.C, ids.A, 'C'),
      causesLine(2, ids.B, ids.C, 'B'),
    ].sort());
  });

  it('the list stops at the limit and says so', async () => {
    const dir = project('neighbors-limit');
    const hub = createEntry(dir, { title: 'Hub', body: 'The hub holds.', decidedOn: '2026-03-04' }).id;
    for (let i = 0; i <= NEIGHBOR_LIMIT; i++) {
      const spoke = createEntry(dir, { title: `Spoke ${i}`, body: `Spoke ${i} holds.`, decidedOn: '2026-03-04' }).id;
      const linked = await memoryEntryTool.handler({
        action: 'link', id: spoke, relation: 'supports', to: hub, evidence: `Spoke ${i} holds.`, workingDirectory: dir,
      });
      expect(linked.isError).toBeUndefined();
      approve(dir, spoke);
    }

    const lines = await neighborLines(dir, hub);
    expect(lines.filter(line => line.startsWith('hop 1: '))).toHaveLength(NEIGHBOR_LIMIT);
    expect(lines).toContain(`Limit of ${NEIGHBOR_LIMIT} relations reached: more neighbors exist and are not shown.`);
  });

  it('a withdrawn entry is neither listed nor walked through', async () => {
    const { dir, ids } = await chain('neighbors-withdrawn');
    for (const id of [ids.A, ids.B, ids.C, ids.D]) approve(dir, id);
    const withdrawn = await memoryEntryTool.handler({
      action: 'withdraw', id: ids.B, expected_revision: 1, reason: 'no longer true', workingDirectory: dir,
    });
    expect(withdrawn.isError).toBeUndefined();
    // The withdrawal changes the file, so B is approved again with its new text: only the withdrawal can hide it now.
    approve(dir, ids.B);

    expect(await neighborLines(dir, ids.A, 3)).toEqual([`No neighbors of ${ids.A} within 3 steps.`]);
    expect(await neighborLines(dir, ids.C, 3)).toEqual([causesLine(1, ids.C, ids.D, 'C')]);
  });

  it('an entry the user has not approved is neither listed nor walked through', async () => {
    const { dir, ids } = await chain('neighbors-unapproved');
    for (const id of [ids.A, ids.C, ids.D]) approve(dir, id);

    expect(await neighborLines(dir, ids.A, 3)).toEqual([`No neighbors of ${ids.A} within 3 steps.`]);

    approve(dir, ids.B);
    expect(await neighborLines(dir, ids.A, 3)).toEqual([
      causesLine(1, ids.A, ids.B, 'A'),
      causesLine(2, ids.B, ids.C, 'B'),
      causesLine(3, ids.C, ids.D, 'C'),
    ].sort());
  });

  it('neighbors of a missing entry is refused', async () => {
    const dir = project('neighbors-missing');

    const result = await memoryEntryTool.handler({ action: 'neighbors', id: 'missing.md', workingDirectory: dir });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('Entry not found: missing.md');
  });
});

describe('memory_entry on the global library', () => {
  /** A project and its global library, each with an entry under the same file name and a different text. */
  function seedBoth(name: string): { dir: string; id: string } {
    const dir = project(name);
    const id = createEntry(dir, { title: 'Cache TTL', body: 'Use 30 seconds.', decidedOn: '2026-03-04' }).id;
    const libraryId = createEntry(globalWikiOf(dir), { title: 'Cache TTL', body: 'Use 90 seconds everywhere.', decidedOn: '2026-03-04' }).id;
    expect(libraryId).toBe(id);
    return { dir, id };
  }

  /** The file of a library entry, as the library keeps it. */
  function libraryFile(id: string): string {
    return join(globalWikiDir(), id);
  }

  /** Approves the library entry as the user does. Call it after a link, which changes the entry text; neighbors shows only approved entries. */
  function approveLibrary(dir: string, id: string): void {
    const sha256 = readEntry(globalWikiOf(dir), id)?.sha256;
    if (sha256 === undefined) throw new Error('the library entry is missing');
    approveGlobalEntry(id, sha256);
  }

  it('show with scope global reads the library text, and without it the project text', async () => {
    const { dir, id } = seedBoth('show-scopes');

    const inProject = await memoryEntryTool.handler({ action: 'show', id, workingDirectory: dir });
    const inLibrary = await memoryEntryTool.handler({ action: 'show', id, scope: 'global', workingDirectory: dir });

    expect(inProject.isError).toBeUndefined();
    expect(textOf(inProject)).toContain('Use 30 seconds.');
    expect(textOf(inProject)).not.toContain('everywhere');
    expect(inLibrary.isError).toBeUndefined();
    expect(textOf(inLibrary)).toContain('Use 90 seconds everywhere.');
    expect(textOf(inLibrary)).not.toContain('Use 30 seconds.');
  });

  it('list with scope global names only library entries, and list without it only project entries', async () => {
    const { dir, id } = seedBoth('list-scopes');
    const bakery = createEntry(dir, { title: 'Bakery hours', body: 'Open at six.', decidedOn: '2026-03-04' }).id;

    const inLibrary = await memoryEntryTool.handler({ action: 'list', scope: 'global', workingDirectory: dir });
    const inProject = await memoryEntryTool.handler({ action: 'list', workingDirectory: dir });

    expect(listLineOf(inLibrary, id)).toMatch(/ \| Cache TTL \| \S+ \| - \| not approved \| revision 1$/);
    expect(listLineOf(inProject, id)).toMatch(/ \| Cache TTL \| \S+ \| - \| not approved \| revision 1$/);
    expect(textOf(inProject)).toContain(`- ${bakery} | Bakery hours`);
    expect(textOf(inLibrary)).not.toContain('Bakery hours');
  });

  it('edit with scope global changes only the library text, and keeps the identifier and the title', async () => {
    const { dir, id } = seedBoth('edit-global');
    const projectBefore = readFileSync(join(dir, '.omc', 'wiki', id));

    const result = await memoryEntryTool.handler({
      action: 'edit',
      id,
      scope: 'global',
      content: 'Use 120 seconds everywhere.',
      expected_revision: 1,
      request_id: 'req-global-edit',
      reason: 'new default',
      workingDirectory: dir,
    });

    expect(result.isError).toBeUndefined();
    expect(readEntry(globalWikiOf(dir), id)).toMatchObject({ id, title: 'Cache TTL', revision: 2, lifecycle: 'active' });
    expect(readEntry(globalWikiOf(dir), id)?.content).toContain('Use 120 seconds everywhere.');
    expect(readFileSync(join(dir, '.omc', 'wiki', id))).toEqual(projectBefore);
  });

  it('an edit without scope changes the project entry, and the library entry of the same name stays', async () => {
    const { dir, id } = seedBoth('edit-default');
    const libraryBefore = readFileSync(libraryFile(id));

    const result = await memoryEntryTool.handler({
      action: 'edit',
      id,
      content: 'Use 60 seconds.',
      expected_revision: 1,
      request_id: 'req-project-edit',
      reason: 'typo in the TTL',
      workingDirectory: dir,
    });

    expect(result.isError).toBeUndefined();
    expect(readEntry(dir, id)?.revision).toBe(2);
    expect(readEntry(dir, id)?.content).toContain('Use 60 seconds.');
    expect(readFileSync(libraryFile(id))).toEqual(libraryBefore);
  });

  it('a stale revision of a library entry is refused, and the library entry does not change', async () => {
    const { dir, id } = seedBoth('stale-global');
    await memoryEntryTool.handler({
      action: 'edit',
      id,
      scope: 'global',
      content: 'Use 45 seconds everywhere.',
      expected_revision: 1,
      request_id: 'req-global-first',
      reason: 'first change',
      workingDirectory: dir,
    });
    const before = readFileSync(libraryFile(id));

    const result = await memoryEntryTool.handler({
      action: 'edit',
      id,
      scope: 'global',
      content: 'Use 60 seconds everywhere.',
      expected_revision: 1,
      request_id: 'req-global-stale',
      reason: 'based on an old view',
      workingDirectory: dir,
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/revision_mismatch/);
    expect(readFileSync(libraryFile(id))).toEqual(before);
  });

  it('undo with scope global takes back the library edit, and the project entry stays', async () => {
    const { dir, id } = seedBoth('undo-global');
    await memoryEntryTool.handler({
      action: 'edit',
      id,
      scope: 'global',
      content: 'Use 120 seconds everywhere.',
      expected_revision: 1,
      request_id: 'req-global-undo',
      reason: 'new default',
      workingDirectory: dir,
    });
    const projectBefore = readFileSync(join(dir, '.omc', 'wiki', id));

    const result = await memoryEntryTool.handler({
      action: 'undo',
      scope: 'global',
      target: 'req-global-undo',
      request_id: 'req-global-undo-2',
      reason: 'wrong edit',
      workingDirectory: dir,
    });

    expect(result.isError).toBeUndefined();
    expect(readEntry(globalWikiOf(dir), id)?.content).toContain('Use 90 seconds everywhere.');
    expect(readEntry(globalWikiOf(dir), id)?.content).not.toContain('Use 120');
    expect(readFileSync(join(dir, '.omc', 'wiki', id))).toEqual(projectBefore);
  });

  it('withdraw with scope global stops serving the library entry, and history with scope global shows it', async () => {
    const { dir, id } = seedBoth('withdraw-global');

    const result = await memoryEntryTool.handler({
      action: 'withdraw',
      scope: 'global',
      id,
      expected_revision: 1,
      request_id: 'req-global-withdraw',
      reason: 'no longer true',
      workingDirectory: dir,
    });

    expect(result.isError).toBeUndefined();
    expect(readEntry(globalWikiOf(dir), id)?.lifecycle).toBe('withdrawn');
    expect(readEntry(dir, id)?.lifecycle).toBe('active');
    const libraryHistory = await memoryEntryTool.handler({ action: 'history', scope: 'global', id, workingDirectory: dir });
    expect(libraryHistory.isError).toBeUndefined();
    expect(textOf(libraryHistory)).toContain('req-global-withdraw');
    const projectHistory = await memoryEntryTool.handler({ action: 'history', id, workingDirectory: dir });
    expect(textOf(projectHistory)).not.toContain('req-global-withdraw');
  });

  it('link, unlink and neighbors with scope global work on the library, and leave the project entry of the same name alone', async () => {
    const { dir, id } = seedBoth('links-global');
    const other = createEntry(globalWikiOf(dir), { title: 'Cache Warmup', body: 'Warm the cache at boot.', decidedOn: '2026-03-04' }).id;

    const linked = await memoryEntryTool.handler({
      action: 'link', scope: 'global', id, relation: 'supports', to: other, evidence: 'Use 90 seconds everywhere.', workingDirectory: dir,
    });
    approveLibrary(dir, id);
    approveLibrary(dir, other);
    const around = await memoryEntryTool.handler({ action: 'neighbors', scope: 'global', id, workingDirectory: dir });
    const aroundProject = await memoryEntryTool.handler({ action: 'neighbors', id, workingDirectory: dir });
    const unlinked = await memoryEntryTool.handler({
      action: 'unlink', scope: 'global', id, relation: 'supports', to: other, workingDirectory: dir,
    });

    expect(linked.isError).toBeUndefined();
    expect(textOf(around)).toBe(`hop 1: ${id} -[SUPPORTS]-> ${other} | source: memory_entry | evidence: "Use 90 seconds everywhere."`);
    expect(textOf(aroundProject)).toBe(`No neighbors of ${id} within 1 step.`);
    expect(unlinked.isError).toBeUndefined();
    expect(textOf(unlinked)).toContain('1 relation removed');
    expect(readPage(dir, id)?.frontmatter.relations ?? []).toEqual([]);
  });

  it('a relation between a project entry and a library entry is refused in either direction, and nothing changes', async () => {
    const { dir, id } = seedBoth('cross-scope');
    const libraryOnly = createEntry(globalWikiOf(dir), { title: 'Library Only', body: 'Only the library has this.', decidedOn: '2026-03-04' }).id;
    const projectOnly = createEntry(dir, { title: 'Project Only', body: 'Only the project has this.', decidedOn: '2026-03-04' }).id;
    const projectBefore = readFileSync(join(dir, '.omc', 'wiki', id));
    const libraryBefore = readFileSync(libraryFile(id));

    const fromProject = await memoryEntryTool.handler({
      action: 'link', id, relation: 'supports', to: libraryOnly, evidence: 'Use 30 seconds.', workingDirectory: dir,
    });
    const fromLibrary = await memoryEntryTool.handler({
      action: 'link', scope: 'global', id, relation: 'supports', to: projectOnly, evidence: 'Use 90 seconds everywhere.', workingDirectory: dir,
    });

    for (const result of [fromProject, fromLibrary]) {
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe('A relation between a project entry and a global library entry is refused. Nothing changed.');
    }
    expect(readFileSync(join(dir, '.omc', 'wiki', id))).toEqual(projectBefore);
    expect(readFileSync(libraryFile(id))).toEqual(libraryBefore);
  });

  it('in a directory in no project, link and neighbors act on the global library', async () => {
    const home = join(base, 'home');
    const first = createEntry(globalWikiOf(home), { title: 'Library First', body: 'First library note.', decidedOn: '2026-03-04' }).id;
    const second = createEntry(globalWikiOf(home), { title: 'Library Second', body: 'Second library note.', decidedOn: '2026-03-04' }).id;

    const linked = await memoryEntryTool.handler({
      action: 'link', id: first, relation: 'causes', to: second, evidence: 'First library note.', workingDirectory: home,
    });
    approveLibrary(home, first);
    approveLibrary(home, second);
    const around = await memoryEntryTool.handler({ action: 'neighbors', id: second, workingDirectory: home });

    expect(linked.isError).toBeUndefined();
    expect(textOf(around)).toBe(`hop 1: ${first} -[CAUSES]-> ${second} | source: memory_entry | evidence: "First library note."`);
  });

  it('a write to the library is refused while off-record, and reads of the library still work', async () => {
    const { dir, id } = seedBoth('off-record-global');
    gate.refusal = REFUSAL;
    const before = readFileSync(libraryFile(id));

    const edited = await memoryEntryTool.handler({
      action: 'edit',
      id,
      scope: 'global',
      content: 'Use 120 seconds everywhere.',
      expected_revision: 1,
      request_id: 'req-global-refused',
      reason: 'typo in the TTL',
      workingDirectory: dir,
    });
    const shown = await memoryEntryTool.handler({ action: 'show', id, scope: 'global', workingDirectory: dir });

    expect(edited.isError).toBe(true);
    expect(textOf(edited)).toBe(REFUSAL);
    expect(shown.isError).toBeUndefined();
    expect(textOf(shown)).toContain('Use 90 seconds everywhere.');
    expect(readFileSync(libraryFile(id))).toEqual(before);
  });

  it('a global list from the home directory, which has no project, reads the library', async () => {
    const result = await memoryEntryTool.handler({ action: 'list', scope: 'global', workingDirectory: join(base, 'home') });

    expect(result.isError).toBeUndefined();
  });

  it('a global call from a repository git cannot read is refused with the reason', async () => {
    const foreign = join(base, 'foreign');
    mkdirSync(foreign);
    writeFileSync(join(foreign, '.git'), 'gitdir: /nonexistent-memory-entry-gitdir\n');
    const result = await memoryEntryTool.handler({ action: 'list', scope: 'global', workingDirectory: foreign });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('git cannot read the repository');
  });
});

describe('memory_entry show opens a ref that recall_search prints', () => {
  const slugOf = (id: string) => id.replace(/\.md$/, '');

  /** A linked worktree of `dir` on a new branch. git adds a worktree only to a repository with a commit, so the repository gets an empty one. */
  function linkedWorktree(dir: string, branch: string, name: string): string {
    const path = join(base, name);
    const identity = ['-c', 'user.name=memory-entry', '-c', 'user.email=memory-entry@example.invalid', '-c', 'commit.gpgsign=false'];
    execFileSync('git', [...identity, 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir });
    execFileSync('git', ['worktree', 'add', '-q', '-b', branch, path], { cwd: dir });
    return path;
  }

  /** The project memory file of a project, with the notes and the directives given. */
  function seedProjectMemory(dir: string, entries: { customNotes?: unknown[]; userDirectives?: unknown[] }): void {
    const path = getMemoryPath(dir);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({
      version: '1.0.0',
      lastScanned: Date.now(),
      projectRoot: dir,
      techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
      build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
      conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
      structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
      customNotes: entries.customNotes ?? [],
      directoryMap: {},
      hotPaths: [],
      userDirectives: entries.userDirectives ?? [],
    }));
  }

  it('opens a page of this project by its ref, and the same page by its file name', async () => {
    const dir = project('ref-own');
    const id = seedEntry(dir);

    const byRef = await memoryEntryTool.handler({ action: 'show', id: `project:${slugOf(id)}`, workingDirectory: dir });
    const byName = await memoryEntryTool.handler({ action: 'show', id, workingDirectory: dir });

    expect(byRef.isError).toBeUndefined();
    expect(textOf(byRef)).toBe(textOf(byName));
    expect(textOf(byRef)).toContain('Use 30 seconds.');
  });

  it('opens a library page by its library ref from a project', async () => {
    const dir = project('ref-library');
    const library = createEntry(globalWikiOf(dir), { title: 'Library cache', body: 'Every project reads this page.', decidedOn: '2026-03-04' });

    const result = await memoryEntryTool.handler({ action: 'show', id: `library:${slugOf(library.id)}`, workingDirectory: dir });

    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('Every project reads this page.');
  });

  it('opens a team entry by its team ref', async () => {
    const dir = project('ref-team');
    const entry = createEntry({ wikiDir: teamSharedFolderOf(dir), project: dir }, { title: 'Team rule', body: 'The team reviews every migration.', decidedOn: '2026-03-04' });

    const result = await memoryEntryTool.handler({ action: 'show', id: encodeEntryRef({ kind: 'team', slug: slugOf(entry.id) }), workingDirectory: dir });

    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('The team reviews every migration.');
  });

  it('opens a page of a linked worktree by its branch ref, and refuses a branch no worktree has', async () => {
    const dir = project('ref-branch');
    const worktree = linkedWorktree(dir, 'feature/cache-ttl', 'ref-branch-wt');
    const page = createEntry({ wikiDir: join(getOmcRoot(worktree), 'wiki'), project: worktree }, { title: 'Branch cache', body: 'The branch caches for five minutes.', decidedOn: '2026-03-04' });
    const refOf = (branch: string) => encodeEntryRef({ kind: 'branch', branch, slug: slugOf(page.id) });

    const shown = await memoryEntryTool.handler({ action: 'show', id: refOf('feature/cache-ttl'), workingDirectory: dir });
    expect(shown.isError).toBeUndefined();
    expect(textOf(shown)).toContain('The branch caches for five minutes.');

    const missing = await memoryEntryTool.handler({ action: 'show', id: refOf('no-such-branch'), workingDirectory: dir });
    expect(missing.isError).toBe(true);
  });

  it('opens a note of the project memory by its note ref', async () => {
    const dir = project('ref-note');
    const note = { timestamp: 1767225600000, source: 'manual', category: 'decision', content: 'Deploy on Thursdays.' };
    seedProjectMemory(dir, { customNotes: [note] });

    const result = await memoryEntryTool.handler({ action: 'show', id: encodeEntryRef({ kind: 'note', id: noteId(note) }), workingDirectory: dir });

    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('Deploy on Thursdays.');
  });

  it('opens a directive of the project memory by its directive ref', async () => {
    const dir = project('ref-directive');
    seedProjectMemory(dir, {
      userDirectives: [{ id: 'deploy-thursday', timestamp: 1767225600000, directive: 'Only deploy on Thursday.', context: 'the owner asked', source: 'explicit', priority: 'high' }],
    });

    const result = await memoryEntryTool.handler({ action: 'show', id: encodeEntryRef({ kind: 'directive', id: 'deploy-thursday' }), workingDirectory: dir });

    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('Only deploy on Thursday.');
  });

  it('opens a note of the Claude Code memory by its claude-note ref', async () => {
    const dir = project('ref-claude-note');
    const memory = nativeMemoryDir(dir, process.env);
    if (memory === null) throw new Error('the Claude Code memory of the project is off');
    mkdirSync(memory, { recursive: true });
    writeFileSync(join(memory, 'deploy-habit.md'), '---\nname: Deploy habit\n---\nWe deploy to staging on Mondays.\n');

    const result = await memoryEntryTool.handler({ action: 'show', id: encodeEntryRef({ kind: 'claude-note', id: 'native:deploy-habit.md' }), workingDirectory: dir });

    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('Deploy habit');
    expect(textOf(result)).toContain('We deploy to staging on Mondays.');
  });

  it('refuses every ref whose name would leave its wiki folder, and every text that is not a ref', async () => {
    const dir = project('ref-escape');
    seedEntry(dir);

    for (const ref of ['project:..', 'project:.hidden', 'project:..%2F..%2Fsecret', 'library:a%2Fb', 'team:%2Fetc%2Fpasswd', 'project:%ZZ', 'nope:cache-ttl']) {
      const result = await memoryEntryTool.handler({ action: 'show', id: ref, workingDirectory: dir });
      expect(result.isError, ref).toBe(true);
      expect(textOf(result), ref).toContain('Not a memory ref');
    }
  });

  it('opens a page of another consented project only while that project stays consented', async () => {
    const dir = project('ref-consent-own');
    const other = project('ref-consent-other');
    const page = createEntry(other, { title: 'Other rule', body: 'The other project keeps this rule.', decidedOn: '2026-03-04' });
    grantProjectConsent(other);
    const registered = resolveProject(other);
    if (registered === null) throw new Error('the other project is not registered');
    const ref = `other:${encodeURIComponent(registered.id)}:${slugOf(page.id)}`;
    const show = () => memoryEntryTool.handler({ action: 'show', id: ref, workingDirectory: dir });

    const granted = await show();
    expect(granted.isError).toBeUndefined();
    expect(textOf(granted)).toContain('The other project keeps this rule.');

    revokeProjectConsent(other);
    const revoked = await show();
    expect(revoked.isError).toBe(true);
    expect(textOf(revoked)).toContain('not consented');
  });

  it('leaves the private blocks out of the text only with OMC_PRIVATE_TAGS=1', async () => {
    const dir = project('ref-private');
    const page = createEntry(dir, { title: 'Gate rule', body: 'Open the gate. <private>gate-code-7</private>', decidedOn: '2026-03-04' });
    const ref = `project:${slugOf(page.id)}`;

    const kept = await memoryEntryTool.handler({ action: 'show', id: ref, workingDirectory: dir });
    expect(textOf(kept)).toContain('gate-code-7');

    process.env.OMC_PRIVATE_TAGS = '1';
    try {
      const hidden = await memoryEntryTool.handler({ action: 'show', id: ref, workingDirectory: dir });
      expect(textOf(hidden)).not.toContain('gate-code-7');
      expect(textOf(hidden)).toContain('Open the gate.');
    } finally {
      delete process.env.OMC_PRIVATE_TAGS;
    }
  });

  it('refuses a page of another consented project once its owner withdraws it', async () => {
    const dir = project('ref-withdrawn-own');
    const other = project('ref-withdrawn-other');
    const page = createEntry(other, { title: 'Other rule', body: 'The other project keeps this rule.', decidedOn: '2026-03-04' });
    grantProjectConsent(other);
    const registered = resolveProject(other);
    if (registered === null) throw new Error('the other project is not registered');
    const ref = `other:${encodeURIComponent(registered.id)}:${slugOf(page.id)}`;

    const before = await memoryEntryTool.handler({ action: 'show', id: ref, workingDirectory: dir });
    expect(before.isError).toBeUndefined();

    const withdrawn = await memoryEntryTool.handler({
      action: 'withdraw',
      id: page.id,
      expected_revision: 1,
      request_id: 'req-other-withdraw',
      reason: 'no longer true',
      workingDirectory: other,
    });
    expect(withdrawn.isError).toBeUndefined();

    const after = await memoryEntryTool.handler({ action: 'show', id: ref, workingDirectory: dir });
    expect(after.isError).toBe(true);
    expect(textOf(after)).not.toContain('The other project keeps this rule.');
  });

  it('refuses a branch ref that two linked worktrees answer to, and opens neither page', async () => {
    const dir = project('ref-branch-twin');
    const branchTree = linkedWorktree(dir, 'fix', 'ref-twin-branch');
    // A detached checkout is named by its folder, so this folder is called fix too.
    const folderTree = join(base, 'ref-twin-folder', 'fix');
    mkdirSync(dirname(folderTree), { recursive: true });
    execFileSync('git', ['worktree', 'add', '-q', '--detach', folderTree], { cwd: dir });
    const onBranch = createEntry({ wikiDir: join(getOmcRoot(branchTree), 'wiki'), project: branchTree }, { title: 'Twin cache', body: 'Cache lives in the branch tree.', decidedOn: '2026-03-04' });
    createEntry({ wikiDir: join(getOmcRoot(folderTree), 'wiki'), project: folderTree }, { title: 'Twin cache', body: 'Cache lives in the folder tree.', decidedOn: '2026-03-04' });

    const shown = await memoryEntryTool.handler({ action: 'show', id: encodeEntryRef({ kind: 'branch', branch: 'fix', slug: slugOf(onBranch.id) }), workingDirectory: dir });

    expect(shown.isError).toBe(true);
    expect(textOf(shown)).not.toContain('Cache lives in');
  });

  it('opens every wiki page and note that recall_search prints for a query, by the ref the hit carries', async () => {
    const dir = project('ref-recall');
    const id = seedEntry(dir, 'Cache lives 30 seconds.');
    const note = { timestamp: 1767225600000, source: 'manual', category: 'decision', content: 'Cache TTL is a deploy rule.' };
    seedProjectMemory(dir, { customNotes: [note] });
    // recall_search trusts the repository of the session, so the test runs inside the project.
    const previous = process.cwd();
    process.chdir(dir);
    clearWorktreeCache();
    try {
      const result = await recallSearch({ query: 'cache ttl', scopes: ['wiki', 'project-memory'], workingDirectory: dir });

      expect(result.hits.map((hit) => hit.ref)).toEqual(expect.arrayContaining([
        `project:${slugOf(id)}`,
        encodeEntryRef({ kind: 'note', id: noteId(note) }),
      ]));
      for (const hit of result.hits) {
        const shown = await memoryEntryTool.handler({ action: 'show', id: hit.ref, workingDirectory: dir });
        expect(shown.isError, hit.ref).toBeUndefined();
      }
    } finally {
      // Windows cannot remove the current directory, so leave it before afterEach does.
      process.chdir(previous);
      clearWorktreeCache();
    }
  });

  it('edit stores the fields of memory_save, and the type as one tag', async () => {
    const dir = project('edit-fields');
    const id = seedEntry(dir);

    const edited = await memoryEntryTool.handler({
      action: 'edit',
      id,
      type: 'decision',
      tags: ['cache', 'ttl'],
      aliases: ['TTL rule'],
      source: 'session-9',
      confidence: 'high',
      about: ['src/cache.ts'],
      movedFromNote: 'note:7',
      expected_revision: 1,
      request_id: 'req-edit-fields',
      reason: 'record the fields',
      workingDirectory: dir,
    });

    expect(edited.isError).toBeUndefined();
    expect(readEntry(dir, id)).toMatchObject({
      revision: 2,
      tags: ['type:decision', 'cache', 'ttl'],
      aliases: ['TTL rule'],
      sources: ['session-9', 'moved-note:note:7'],
      confidence: 'high',
      about: ['src/cache.ts'],
      movedFromNote: 'note:7',
    });
  });

  it('a type tag given among the tags is refused, and a type field replaces the type the entry had', async () => {
    const dir = project('edit-type-tag');
    const id = createEntry(dir, { title: 'Cache TTL', body: 'Use 30 seconds.', tags: ['type:decision', 'cache'], decidedOn: '2026-03-04' }).id;

    const refused = await memoryEntryTool.handler({
      action: 'edit', id, tags: ['type:episode'], expected_revision: 1, request_id: 'req-type-refused', reason: 'wrong way', workingDirectory: dir,
    });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain('set with type, not with a type: tag');
    expect(readEntry(dir, id)?.revision).toBe(1);

    const retyped = await memoryEntryTool.handler({
      action: 'edit', id, type: 'feedback', expected_revision: 1, request_id: 'req-type-replaced', reason: 'retype', workingDirectory: dir,
    });
    expect(retyped.isError).toBeUndefined();
    expect(readEntry(dir, id)?.tags).toEqual(['type:feedback', 'cache']);
  });

  it('an episode is four named parts of the text, typed episode; a partial episode and content with an episode are refused', async () => {
    const dir = project('episode');
    const id = seedEntry(dir);

    const partial = await memoryEntryTool.handler({
      action: 'edit', id, episode_situation: 'Deploy cleared the cache', expected_revision: 1, request_id: 'req-episode-partial', reason: 'partial', workingDirectory: dir,
    });
    expect(partial.isError).toBe(true);
    expect(textOf(partial)).toContain('an episode needs all four parts');

    const edited = await memoryEntryTool.handler({
      action: 'edit',
      id,
      episode_situation: 'Deploy cleared the cache',
      episode_action: 'Warmed it by hand',
      episode_outcome: 'Latency back in five minutes',
      episode_preemptive: 'Warm the cache in the deploy script',
      expected_revision: 1,
      request_id: 'req-episode-full',
      reason: 'record the episode',
      workingDirectory: dir,
    });
    expect(edited.isError).toBeUndefined();
    const entry = readEntry(dir, id);
    expect(entry?.tags).toContain('type:episode');
    expect(entry?.content).toContain('## Situation\n\nDeploy cleared the cache');
    expect(entry?.content).toContain('## Preemptive\n\nWarm the cache in the deploy script');
    expect(entry?.content).not.toContain('Use 30 seconds.');

    const both = await memoryEntryTool.handler({
      action: 'edit',
      id,
      content: 'Plain text.',
      episode_situation: 'a',
      episode_action: 'b',
      episode_outcome: 'c',
      episode_preemptive: 'd',
      expected_revision: 2,
      request_id: 'req-episode-both',
      reason: 'both',
      workingDirectory: dir,
    });
    expect(both.isError).toBe(true);
    expect(textOf(both)).toContain('not both');
    expect(readEntry(dir, id)?.revision).toBe(2);
  });

  it('an edit that names neither content nor a field is refused; a field edit keeps the text', async () => {
    const dir = project('edit-fields-only');
    const id = seedEntry(dir);

    const empty = await memoryEntryTool.handler({ action: 'edit', id, expected_revision: 1, request_id: 'req-edit-empty', reason: 'nothing', workingDirectory: dir });
    expect(empty.isError).toBe(true);
    expect(textOf(empty)).toContain('edit needs content, episode parts, or a field to change');

    const tagged = await memoryEntryTool.handler({
      action: 'edit', id, tags: ['cache'], expected_revision: 1, request_id: 'req-edit-tags', reason: 'tag it', workingDirectory: dir,
    });
    expect(tagged.isError).toBeUndefined();
    expect(readEntry(dir, id)).toMatchObject({ revision: 2, title: 'Cache TTL', tags: ['cache'] });
    expect(readEntry(dir, id)?.content).toContain('Use 30 seconds.');
  });

  it('a moved note is set by a value and cleared by an empty one', async () => {
    const dir = project('edit-moved-note');
    const id = seedEntry(dir);

    await memoryEntryTool.handler({
      action: 'edit', id, movedFromNote: 'note:3', expected_revision: 1, request_id: 'req-moved-set', reason: 'moved', workingDirectory: dir,
    });
    expect(readEntry(dir, id)).toMatchObject({ movedFromNote: 'note:3', sources: ['moved-note:note:3'] });

    await memoryEntryTool.handler({
      action: 'edit', id, movedFromNote: '', expected_revision: 2, request_id: 'req-moved-clear', reason: 'not moved', workingDirectory: dir,
    });
    expect(readEntry(dir, id)?.movedFromNote).toBeUndefined();
  });

  it('an unknown field is refused by its name, and nothing is written', async () => {
    const dir = project('unknown-field');
    const id = seedEntry(dir);

    const refused = await memoryEntryTool.handler({
      action: 'edit', id, content: 'Use 60 seconds.', expected_revision: 1, reason: 'typo', tag: 'cache', workingDirectory: dir,
    } as never);

    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain('unknown field "tag"');
    expect(readEntry(dir, id)?.revision).toBe(1);
  });

  it('show gives every field, the approval, and the replacement in both directions', async () => {
    const dir = project('show-fields');
    const old = createEntry(dir, {
      title: 'Cache TTL',
      body: 'Use 30 seconds.',
      tags: ['type:decision', 'cache'],
      aliases: ['TTL rule'],
      sources: ['session-1'],
      confidence: 'high',
      evidence: 'Cache TTL 30',
      decidedOn: '2026-03-04',
    });

    const shownOld = textOf(await memoryEntryTool.handler({ action: 'show', id: old.id, workingDirectory: dir }));
    expect(shownOld).toContain('approval: not approved');
    expect(shownOld).toContain('created: ');
    expect(shownOld).toContain('tags: type:decision, cache');
    expect(shownOld).toContain('aliases: TTL rule');
    expect(shownOld).toContain('sources: session-1');
    expect(shownOld).toContain('confidence: high');
    expect(shownOld).toContain('evidence: Cache TTL 30');

    const before = readEntry(dir, old.id);
    if (before === null) throw new Error('the entry is missing');
    const replacement = replaceEntry(dir, old.id, { title: 'Cache TTL daily', body: 'Use 60 seconds.', decidedOn: '2026-03-10' }, {
      expectedRevision: 1,
      expectedSha256: before.sha256,
      requestId: 'req-show-replace',
    });

    const replaced = textOf(await memoryEntryTool.handler({ action: 'show', id: old.id, workingDirectory: dir }));
    expect(replaced).toContain('state: superseded');
    expect(replaced).toContain(`replaced by: ${replacement.id}`);
    const successor = textOf(await memoryEntryTool.handler({ action: 'show', id: replacement.id, workingDirectory: dir }));
    expect(successor).toContain(`replaces: ${old.id}`);
  });

  it('the review leaves out withdrawn entries, and shows an entry as approved only with its approval of this text', async () => {
    const dir = project('list-approval');
    const kept = seedEntry(dir);
    const withdrawn = createEntry(dir, { title: 'Old rule', body: 'Never.', decidedOn: '2026-03-04' }).id;
    const withdrew = await memoryEntryTool.handler({
      action: 'withdraw', id: withdrawn, expected_revision: 1, request_id: 'req-withdraw-review', reason: 'no longer true', workingDirectory: dir,
    });
    expect(withdrew.isError).toBeUndefined();
    const sha256 = readEntry(dir, kept)?.sha256;
    if (sha256 === undefined) throw new Error('the entry is missing');
    approveEntry(dir, kept, sha256);

    const listed = await memoryEntryTool.handler({ action: 'list', workingDirectory: dir });
    expect(textOf(listed)).toContain('1 active entry.');
    expect(textOf(listed)).not.toContain('Old rule');
    expect(listLineOf(listed, kept)).toMatch(/ \| approved \| revision 1$/);
    const shownWithdrawn = textOf(await memoryEntryTool.handler({ action: 'show', id: withdrawn, workingDirectory: dir }));
    expect(shownWithdrawn).toContain('state: withdrawn');
  });

  it('list without a filter starts with the counts, the top tags and the newest entries; a filter narrows and pages them', async () => {
    const dir = project('list-review');
    const older = createEntry(dir, { title: 'Queue retries', body: 'Retry twice.', tags: ['type:decision', 'cache'], decidedOn: '2026-03-01' }).id;
    const episode = createEntry(dir, { title: 'Cache miss after deploy', body: '## Situation\n\nCold cache.', tags: ['type:episode', 'cache'], decidedOn: '2026-06-05' }).id;
    const plain = createEntry(dir, { title: 'Bakery hours', body: 'Open at six.', decidedOn: '2026-01-10' }).id;

    const overview = textOf(await memoryEntryTool.handler({ action: 'list', workingDirectory: dir }));
    expect(overview).toContain('3 active entries.');
    expect(overview).toContain('Types: decision 1, episode 1, untyped 1.');
    expect(overview).toContain('Top tags: cache 2.');
    const ids = overview.split('\n').filter(line => line.startsWith('- ')).map(line => line.slice(2).split(' | ')[0]);
    expect(ids).toEqual([episode, older, plain]);

    const episodes = textOf(await memoryEntryTool.handler({ action: 'list', type: 'episode', workingDirectory: dir }));
    expect(episodes).not.toContain('Types:');
    expect(episodes.split('\n').filter(line => line.startsWith('- '))).toEqual([
      `- ${episode} | Cache miss after deploy | 2026-06-05 | episode | not approved | revision 1`,
    ]);

    const cached = textOf(await memoryEntryTool.handler({ action: 'list', tags: ['cache'], workingDirectory: dir }));
    expect(cached.split('\n').filter(line => line.startsWith('- '))).toHaveLength(2);

    const secondPage = textOf(await memoryEntryTool.handler({ action: 'list', limit: 1, offset: 1, workingDirectory: dir }));
    expect(secondPage).toContain('Entries 2-2 of 3, newest first:');
    expect(secondPage).toContain(`- ${older} | Queue retries | 2026-03-01 | decision | not approved | revision 1`);

    const pastEnd = textOf(await memoryEntryTool.handler({ action: 'list', limit: 1, offset: 5, workingDirectory: dir }));
    expect(pastEnd).toContain('No entries on this page.');
    expect(textOf(await memoryEntryTool.handler({ action: 'list', type: 'feedback', workingDirectory: dir }))).toBe('No entries match.');
  });

  it('an empty project lists no entries, and an entry without the new fields reads as before', async () => {
    const dir = project('list-empty');
    expect(textOf(await memoryEntryTool.handler({ action: 'list', workingDirectory: dir }))).toBe('No memory entries.');

    const id = seedEntry(dir);
    const shown = textOf(await memoryEntryTool.handler({ action: 'show', id, workingDirectory: dir }));
    expect(shown).toContain('title: Cache TTL');
    expect(shown).toContain('approval: not approved');
    expect(shown).not.toContain('tags:');
    expect(shown).not.toContain('aliases:');
    expect(shown).not.toContain('moved from note:');
    expect(shown.endsWith('Use 30 seconds.')).toBe(true);
    expect(listLineOf(await memoryEntryTool.handler({ action: 'list', workingDirectory: dir }), id))
      .toMatch(/ \| - \| not approved \| revision 1$/);
  });

  it('gives each kind of source its own ref, and parses each ref back to the source it names', () => {
    const sources: EntryRef[] = [
      { kind: 'project', slug: 'a' },
      { kind: 'library', slug: 'a' },
      { kind: 'team', slug: 'a' },
      { kind: 'branch', branch: 'a', slug: 'a' },
      { kind: 'other', project: 'a', slug: 'a' },
      { kind: 'note', id: 'a' },
      { kind: 'directive', id: 'a' },
      { kind: 'claude-note', id: 'a' },
      { kind: 'branch', branch: 'feature/x:y%', slug: 'page-1' },
    ];
    const refs = sources.map((source) => encodeEntryRef(source));

    expect(new Set(refs).size).toBe(sources.length);
    for (const [index, source] of sources.entries()) {
      expect(parseEntryRef(refs[index] ?? '')).toEqual(source);
    }
  });
});

describe('memory_entry shows a note of an allowed Claude Code notes folder, and changes none', () => {
  const NOTE_FOLDER = '-home-me-app';

  beforeEach(() => {
    // The notes folders of the test are under this directory, so the machine's own Claude Code folders are not read.
    process.env.CLAUDE_CONFIG_DIR = join(base, 'claude');
  });

  /** A notes folder of the test's Claude Code config directory, holding the notes given by file name. Returns its memory folder. */
  function notesFolder(name: string, notes: Record<string, string>): string {
    const dir = join(base, 'claude', 'projects', name, 'memory');
    mkdirSync(dir, { recursive: true });
    for (const [file, body] of Object.entries(notes)) {
      writeFileSync(join(dir, file), `---\nname: Port note\n---\n\n${body}\n`);
    }
    return dir;
  }

  /** The hits recall_search gives for the query, run inside the project as its own session runs it. */
  async function searchFrom(dir: string) {
    const previous = process.cwd();
    process.chdir(dir);
    clearWorktreeCache();
    try {
      return await recallSearch({ query: 'reservations port', workingDirectory: dir });
    } finally {
      // Windows cannot remove the current directory, so leave it before afterEach does.
      process.chdir(previous);
      clearWorktreeCache();
    }
  }

  const notesRef = (id: string) => encodeEntryRef({ kind: 'notes', folder: NOTE_FOLDER, id });

  it('opens a note by the ref that recall_search prints for it, once its folder is allowed', async () => {
    const dir = project('note-open');
    notesFolder(NOTE_FOLDER, { 'port.md': 'Reservations keep port 5555.' });
    setNotesConsent(NOTE_FOLDER, true);

    const hit = (await searchFrom(dir)).hits.find(item => item.text.includes('5555'));
    expect(hit?.ref).toBe(notesRef('port.md'));

    const shown = await memoryEntryTool.handler({ action: 'show', id: notesRef('port.md'), workingDirectory: dir });
    expect(shown.isError).toBeUndefined();
    expect(textOf(shown)).toContain('Reservations keep port 5555.');
  });

  it.skipIf(process.platform === 'win32')('opens a note whose file name holds a colon, by its ref', async () => {
    const dir = project('note-colon');
    notesFolder(NOTE_FOLDER, { 'port:2.md': 'Reservations keep port 6666.' });
    setNotesConsent(NOTE_FOLDER, true);

    const shown = await memoryEntryTool.handler({ action: 'show', id: notesRef('port:2.md'), workingDirectory: dir });

    expect(shown.isError).toBeUndefined();
    expect(textOf(shown)).toContain('Reservations keep port 6666.');
  });

  it('refuses a note whose folder is not allowed, and does not read its text', async () => {
    const dir = project('note-refused');
    notesFolder(NOTE_FOLDER, { 'port.md': 'Reservations keep port 7777.' });

    const shown = await memoryEntryTool.handler({ action: 'show', id: notesRef('port.md'), workingDirectory: dir });

    expect(shown.isError).toBe(true);
    expect(textOf(shown)).toContain('not allowed on this computer');
    expect(textOf(shown)).not.toContain('7777');
  });

  it('stops opening a note whose folder is withdrawn after the search printed its ref', async () => {
    const dir = project('note-withdrawn');
    notesFolder(NOTE_FOLDER, { 'port.md': 'Reservations keep port 8888.' });
    setNotesConsent(NOTE_FOLDER, true);
    const hit = (await searchFrom(dir)).hits.find(item => item.text.includes('8888'));
    expect(hit?.ref).toBe(notesRef('port.md'));
    const before = await memoryEntryTool.handler({ action: 'show', id: hit?.ref ?? '', workingDirectory: dir });
    expect(before.isError).toBeUndefined();

    setNotesConsent(NOTE_FOLDER, false);
    const after = await memoryEntryTool.handler({ action: 'show', id: hit?.ref ?? '', workingDirectory: dir });

    expect(after.isError).toBe(true);
    expect(textOf(after)).not.toContain('8888');
  });

  it('refuses to edit, withdraw or link a note, and leaves the note file and the entries as they were', async () => {
    const dir = project('note-write');
    const memory = notesFolder(NOTE_FOLDER, { 'port.md': 'Reservations keep port 9999.' });
    setNotesConsent(NOTE_FOLDER, true);
    const before = readFileSync(join(memory, 'port.md'));
    const ref = notesRef('port.md');

    const edited = await memoryEntryTool.handler({ action: 'edit', id: ref, content: 'Changed.', expected_revision: 1, reason: 'try', workingDirectory: dir });
    const withdrawn = await memoryEntryTool.handler({ action: 'withdraw', id: ref, expected_revision: 1, reason: 'try', workingDirectory: dir });
    const linked = await memoryEntryTool.handler({ action: 'link', id: ref, relation: 'supports', to: 'cache-ttl.md', evidence: 'Reservations', workingDirectory: dir });

    for (const result of [edited, withdrawn, linked]) {
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('read only');
    }
    expect(readFileSync(join(memory, 'port.md'))).toEqual(before);
    expect(listEntries(dir)).toEqual([]);
  });
});

describe('memory_entry edit changes the mirror of an entry', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = project('mirror-edit');
    mkdirSync(join(dir, 'docs'), { recursive: true });
    file = join(dir, 'docs', 'spec.md');
    writeFileSync(file, 'Refunds go to the card.\n');
  });

  it('adds a mirror, changes it, and removes it, and keeps the source the entry has', async () => {
    const id = seedEntry(dir);

    const added = await memoryEntryTool.handler({ action: 'edit', id, source: 'session-9', mirrors: file, expected_revision: 1, reason: 'mirror the spec', workingDirectory: dir });
    expect(added.isError).toBeUndefined();
    expect(readEntry(dir, id)?.sources).toEqual(['session-9', `mirror:${file}`]);
    expect(textOf(await memoryEntryTool.handler({ action: 'show', id, workingDirectory: dir }))).toContain(`mirror: ${file} (present)`);

    const other = join(dir, 'docs', 'other.md');
    writeFileSync(other, 'Refunds go to the card within 30 days.\n');
    const changed = await memoryEntryTool.handler({ action: 'edit', id, mirrors: other, expected_revision: 2, reason: 'point at the newer spec', workingDirectory: dir });
    expect(changed.isError).toBeUndefined();
    expect(readEntry(dir, id)?.sources).toEqual(['session-9', `mirror:${other}`]);

    const removed = await memoryEntryTool.handler({ action: 'edit', id, mirrors: '', expected_revision: 3, reason: 'the spec is no longer mirrored', workingDirectory: dir });
    expect(removed.isError).toBeUndefined();
    expect(readEntry(dir, id)?.sources).toEqual(['session-9']);
    expect(textOf(await memoryEntryTool.handler({ action: 'show', id, workingDirectory: dir }))).not.toContain('mirror:');
  });

  it('removes the mirror of an entry moved from a note, and keeps the note it was moved from', async () => {
    const id = createEntry(dir, { title: 'Cache TTL', body: 'Use 30 seconds.', decidedOn: '2026-03-04', movedFromNote: 'note:5' }).id;

    const added = await memoryEntryTool.handler({ action: 'edit', id, mirrors: file, expected_revision: 1, reason: 'mirror the spec', workingDirectory: dir });
    expect(added.isError).toBeUndefined();
    expect(readEntry(dir, id)?.sources).toEqual([`mirror:${file}`, 'moved-note:note:5']);

    const removed = await memoryEntryTool.handler({ action: 'edit', id, mirrors: '', expected_revision: 2, reason: 'the spec is no longer mirrored', workingDirectory: dir });
    expect(removed.isError).toBeUndefined();
    expect(readEntry(dir, id)).toMatchObject({ movedFromNote: 'note:5', sources: ['moved-note:note:5'] });
    expect(textOf(await memoryEntryTool.handler({ action: 'show', id, workingDirectory: dir }))).not.toContain('mirror:');
  });

  it('refuses a file outside the project and a file that is not there, and changes nothing', async () => {
    const id = seedEntry(dir);
    const before = readEntry(dir, id);
    const outside = join(base, 'outside.md');
    writeFileSync(outside, 'Refunds go to the card.\n');

    const outsideResult = await memoryEntryTool.handler({ action: 'edit', id, mirrors: outside, expected_revision: 1, reason: 'mirror a file elsewhere', workingDirectory: dir });
    expect(outsideResult.isError).toBe(true);
    expect(textOf(outsideResult)).toContain('outside the project directory');

    const missingResult = await memoryEntryTool.handler({ action: 'edit', id, mirrors: join(dir, 'docs', 'gone.md'), expected_revision: 1, reason: 'mirror a missing file', workingDirectory: dir });
    expect(missingResult.isError).toBe(true);
    expect(textOf(missingResult)).toContain('does not exist');

    expect(readEntry(dir, id)).toEqual(before);
  });
});
