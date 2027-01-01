import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createEntry, listEntries, readEntry } from '../../features/memory/entries.js';
import { globalWikiOf } from '../../features/memory/global.js';
import { globalWikiDir } from '../../hooks/wiki/memory-index.js';
import { deletePage, readPage } from '../../hooks/wiki/storage.js';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';
import { memoryEntryTool } from '../memory-entry.js';

// The write gate is another step's module; these tests only set what it answers.
const gate = vi.hoisted(() => ({ refusal: null as string | null }));
vi.mock('../../features/memory/write-gate.js', () => ({
  memoryWriteRefusal: () => gate.refusal,
}));

const REFUSAL = 'Memory writes are off. Turn them on with omc memory on, then start a new session.';

let base: string;
let saved: Record<string, string | undefined>;
const KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_MEMORY', 'OMC_WIKI_HISTORY', 'OMC_WIKI_GRAPH', 'OMC_MEMORY_GUARD', 'OMC_STATE_DIR'] as const;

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
