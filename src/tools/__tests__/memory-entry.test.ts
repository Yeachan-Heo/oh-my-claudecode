import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { nativeMemoryDir } from '../../../scripts/lib/native-memory-dir.mjs';
import { createEntry, listEntries, readEntry } from '../../features/memory/entries.js';
import { encodeEntryRef, type EntryRef, parseEntryRef } from '../../features/memory/entry-ref.js';
import { globalWikiOf } from '../../features/memory/global.js';
import { grantProjectConsent, resolveProject, revokeProjectConsent } from '../../features/memory/projects.js';
import { teamSharedFolderOf } from '../../features/memory/team.js';
import { noteId } from '../../hooks/project-memory/note-id.js';
import { getMemoryPath } from '../../hooks/project-memory/storage.js';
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
const KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_MEMORY', 'OMC_WIKI_HISTORY', 'OMC_WIKI_GRAPH', 'OMC_MEMORY_GUARD', 'OMC_STATE_DIR', 'CLAUDE_CODE_PROJECT_DIR_NAME'] as const;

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

  it('the wiki own Relations table decides what a link may use, and a page without the from tag is refused', async () => {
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

    expect(builtIn.isError).toBe(true);
    expect(textOf(builtIn)).toContain('relation type not in schema: CAUSES');
    expect(own.isError).toBeUndefined();
    expect(readPage(dir, from)?.frontmatter.relations).toEqual([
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

  it('link refuses a missing argument, a self link, an unknown relation, a quote not in the entry, and a missing entry', async () => {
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
    expect(textOf(unknown)).toContain('relation type not in schema: RELATED_TO');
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

    expect(textOf(inLibrary)).toBe(`- ${id} | Cache TTL | active | revision 1`);
    expect(textOf(inProject)).toContain(`- ${id} | Cache TTL | active | revision 1`);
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

  it('link and unlink with scope global are refused, and the library entry does not change', async () => {
    const { dir, id } = seedBoth('links-global');
    const other = createEntry(globalWikiOf(dir), { title: 'Cache Warmup', body: 'Warm the cache at boot.', decidedOn: '2026-03-04' }).id;
    const before = readFileSync(libraryFile(id));

    const linked = await memoryEntryTool.handler({
      action: 'link', scope: 'global', id, relation: 'supports', to: other, evidence: 'Use 90 seconds everywhere.', workingDirectory: dir,
    });
    const unlinked = await memoryEntryTool.handler({
      action: 'unlink', scope: 'global', id, relation: 'supports', to: other, workingDirectory: dir,
    });

    for (const result of [linked, unlinked]) {
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('link and unlink do not work on the global library');
    }
    expect(readFileSync(libraryFile(id))).toEqual(before);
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
