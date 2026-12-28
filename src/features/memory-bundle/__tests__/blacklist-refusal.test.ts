import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getMemoryPath, loadProjectMemory } from '../../../hooks/project-memory/storage.js';
import { getWikiDir, readPage, writePage } from '../../../hooks/wiki/storage.js';
import type { WikiPage, WikiPageFrontmatter } from '../../../hooks/wiki/types.js';
import { addBlacklistEntry } from '../../../lib/memory-guard/blacklist.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { restoreMemoryBackup, runMemoryBackup } from '../backup.js';
import { buildMemoryBundle } from '../collect.js';
import { importMemoryBundle } from '../import.js';
import { type ImportItem, storeImported } from '../imported.js';
import { syncMemory } from '../sync.js';
import { note, tempDir, writeProjectMemory } from './test-helpers.js';

const items: ImportItem[] = [
  { key: 'ok-1', title: 'clean page', tags: ['imported'], content: 'clean text', source: 'import:watch:aaaaaaaaaaaa' },
  { key: 'bad-1', title: 'bad page', tags: ['imported'], content: 'this text has forbidden-phrase inside', source: 'import:watch:bbbbbbbbbbbb' },
];

describe('import refused by the memory blacklist', () => {
  let project: string;
  let previous: string | undefined;

  beforeEach(() => {
    previous = process.env.OMC_MEMORY_GUARD;
    process.env.OMC_MEMORY_GUARD = '1';
    project = mkdtempSync(join(tmpdir(), 'omc-blacklist-import-'));
    addBlacklistEntry(project, { pattern: 'forbidden-phrase', kind: 'substring', reason: 'test' });
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.OMC_MEMORY_GUARD;
    else process.env.OMC_MEMORY_GUARD = previous;
    rmSync(project, { recursive: true, force: true });
  });

  it('refuses the whole watch import when one text is blacklisted, with no partial write', () => {
    expect(() => storeImported(project, 'watch', items)).toThrow(/^BLACKLISTED:bl-[0-9a-f]{8} in import item import:watch:bbbbbbbbbbbb$/);
    expect(existsSync(getWikiDir(project))).toBe(false);
    expect(existsSync(join(getOmcRoot(project), 'state', 'memory-import', 'watch.json'))).toBe(false);
  });

  it('stores the same items when the guard is off', () => {
    delete process.env.OMC_MEMORY_GUARD;
    expect(storeImported(project, 'watch', items).written).toBe(2);
  });
});

const FORBIDDEN = 'forbidden-phrase';
const AT = new Date('2026-12-20T10:00:00.000Z');

function page(filename: string, content: string, extra: Partial<WikiPageFrontmatter> = {}): WikiPage {
  return {
    filename,
    frontmatter: {
      title: filename, tags: [], created: '2026-12-01T00:00:00.000Z', updated: '2026-12-01T00:00:00.000Z',
      sources: [], links: [], category: 'reference', confidence: 'high', schemaVersion: 1, ...extra,
    },
    content,
  };
}

/** The memory file, the wiki pages and the import journal of a project as text: a refused write must leave them as they were. */
function stateOf(project: string): string {
  const wikiDir = getWikiDir(project);
  const wiki = existsSync(wikiDir)
    ? readdirSync(wikiDir).sort().map((name) => `${name}\n${readFileSync(join(wikiDir, name), 'utf8')}`)
    : [];
  const memory = existsSync(getMemoryPath(project)) ? readFileSync(getMemoryPath(project), 'utf8') : null;
  const journal = existsSync(join(getOmcRoot(project), 'state', 'memory-import', 'bundles.json'));
  return JSON.stringify({ memory, wiki, journal });
}

describe('bundle import with a blacklisted text', () => {
  let source: string;
  let target: string;
  let files: Map<string, string>;
  let previous: string | undefined;

  beforeEach(async () => {
    previous = process.env.OMC_MEMORY_GUARD;
    delete process.env.OMC_MEMORY_GUARD;
    source = tempDir('omc-blacklist-bundle-src-');
    target = tempDir('omc-blacklist-bundle-dst-');
    await writeProjectMemory(source, [note('clean note'), note(`note with ${FORBIDDEN} inside`, Date.UTC(2026, 11, 2))]);
    writePage(source, page('clean-page.md', 'clean page text\n'));
    files = await buildMemoryBundle({ projectRoot: source, bundleId: 'blacklist-bundle', now: AT });
    await writeProjectMemory(target, [note('local note')]);
    writePage(target, page('local.md', 'local page text\n'));
    addBlacklistEntry(target, { pattern: FORBIDDEN, kind: 'substring', reason: 'test' });
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.OMC_MEMORY_GUARD;
    else process.env.OMC_MEMORY_GUARD = previous;
  });

  it('refuses the whole bundle, dry run included, and writes nothing when one text matches', async () => {
    process.env.OMC_MEMORY_GUARD = '1';
    const before = stateOf(target);
    expect((await importMemoryBundle({ projectRoot: target, files, dryRun: true })).code).toBe(2);
    const report = await importMemoryBundle({ projectRoot: target, files });
    expect(report.code).toBe(2);
    expect(report.refused).toMatch(/BLACKLISTED:bl-[0-9a-f]{8}/);
    expect(report.written).toBe(0);
    expect(stateOf(target)).toBe(before);
    expect(readPage(target, 'clean-page.md')).toBeNull();
  });

  it('imports the same bundle when the guard is off', async () => {
    const report = await importMemoryBundle({ projectRoot: target, files });
    expect(report.code).toBe(0);
    expect(report.refused).toBeUndefined();
    expect((await loadProjectMemory(target))?.customNotes.map((entry) => entry.content)).toContain(`note with ${FORBIDDEN} inside`);
    expect(readPage(target, 'clean-page.md')).not.toBeNull();
  });
});

describe('sync with a blacklisted text', () => {
  let previous: string | undefined;

  beforeEach(() => {
    previous = process.env.OMC_MEMORY_GUARD;
    process.env.OMC_MEMORY_GUARD = '1';
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.OMC_MEMORY_GUARD;
    else process.env.OMC_MEMORY_GUARD = previous;
  });

  it('refuses a device bundle with a blacklisted text before it writes any conflict copy', async () => {
    const source = tempDir('omc-blacklist-sync-src-');
    await writeProjectMemory(source, [note(`note with ${FORBIDDEN} inside`, Date.UTC(2026, 11, 2))]);
    // The same page differs on both sides, so the plan of this sync has a conflict copy to write.
    writePage(source, page('kept.md', `kept ${FORBIDDEN} text\n`, { updated: '2026-12-02T00:00:00.000Z' }));
    const files = await buildMemoryBundle({ projectRoot: source, bundleId: 'blacklist-sync', now: AT });
    const shared = tempDir('omc-blacklist-sync-shared-');
    for (const [path, text] of files) {
      mkdirSync(dirname(join(shared, 'other-device', path)), { recursive: true });
      writeFileSync(join(shared, 'other-device', path), text);
    }
    const target = tempDir('omc-blacklist-sync-dst-');
    await writeProjectMemory(target, [note('local note')]);
    writePage(target, page('kept.md', 'local page text\n'));
    addBlacklistEntry(target, { pattern: FORBIDDEN, kind: 'substring', reason: 'test' });
    const report = await syncMemory({ projectRoot: target, dir: shared, pull: true, push: false, now: AT });
    expect(report.rejected).toEqual([expect.objectContaining({ device: 'other-device', reason: expect.stringMatching(/^BLACKLISTED:bl-/) })]);
    expect(existsSync(join(getOmcRoot(target), 'state', 'memory-sync', 'conflicts'))).toBe(false);
  });
});

describe('snapshot restore with a blacklisted text', () => {
  let previous: string | undefined;

  beforeEach(() => {
    previous = process.env.OMC_MEMORY_GUARD;
    delete process.env.OMC_MEMORY_GUARD;
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.OMC_MEMORY_GUARD;
    else process.env.OMC_MEMORY_GUARD = previous;
  });

  it('refuses the restore before the pre-restore snapshot and leaves the current memory as it is', async () => {
    const project = tempDir('omc-blacklist-restore-');
    await writeProjectMemory(project, [note(`kept ${FORBIDDEN} text`)]);
    const snap = runMemoryBackup({ projectRoot: project, now: AT });
    await writeProjectMemory(project, [note('written after the snapshot')]);
    addBlacklistEntry(project, { pattern: FORBIDDEN, kind: 'substring', reason: 'test' });
    process.env.OMC_MEMORY_GUARD = '1';
    const before = stateOf(project);
    await expect(restoreMemoryBackup({ projectRoot: project, name: snap.name })).rejects.toThrow(/BLACKLISTED:bl-/);
    expect(stateOf(project)).toBe(before);
    expect(readdirSync(join(getOmcRoot(project), 'backups', 'memory')).some((name) => name.startsWith('pre-restore-'))).toBe(false);
  });

  it('restores a generated wiki log that holds a text the sweep left in it', async () => {
    const project = tempDir('omc-blacklist-restore-log-');
    await writeProjectMemory(project, [note('clean note')]);
    mkdirSync(getWikiDir(project), { recursive: true });
    writeFileSync(join(getWikiDir(project), 'log.md'), `ingested ${FORBIDDEN}\n`);
    const snap = runMemoryBackup({ projectRoot: project, now: AT });
    addBlacklistEntry(project, { pattern: FORBIDDEN, kind: 'substring', reason: 'test' });
    process.env.OMC_MEMORY_GUARD = '1';
    await restoreMemoryBackup({ projectRoot: project, name: snap.name });
    expect(readFileSync(join(getWikiDir(project), 'log.md'), 'utf8')).toContain(FORBIDDEN);
  });

  it('names the snapshot file that holds the blacklisted text', async () => {
    const project = tempDir('omc-blacklist-restore-file-');
    await writeProjectMemory(project, [note('clean note')]);
    writePage(project, page('kept.md', `kept ${FORBIDDEN} text\n`));
    const snap = runMemoryBackup({ projectRoot: project, now: AT });
    addBlacklistEntry(project, { pattern: FORBIDDEN, kind: 'substring', reason: 'test' });
    process.env.OMC_MEMORY_GUARD = '1';
    await expect(restoreMemoryBackup({ projectRoot: project, name: snap.name })).rejects.toThrow(/BLACKLISTED:bl-.*snapshot file .*kept\.md/);
  });
});

describe('bundle import of a wiki page with a recall approval', () => {
  it('gives a new page no approval and keeps the local approval of an existing page', async () => {
    const source = tempDir('omc-recall-src-');
    await writeProjectMemory(source, [note('source note')]);
    writePage(source, page('shared.md', 'bundle body\n', { recall: true, recall_summary: 'bundle summary' }));
    writePage(source, page('plain.md', 'plain body\n', { recall: true, recall_summary: 'plain summary' }));
    writePage(source, page('fresh.md', 'fresh body\n', { recall: true, recall_summary: 'fresh summary' }));
    const files = await buildMemoryBundle({ projectRoot: source, bundleId: 'recall-bundle', now: AT });

    const fresh = tempDir('omc-recall-fresh-');
    expect((await importMemoryBundle({ projectRoot: fresh, files })).code).toBe(0);
    expect(readPage(fresh, 'fresh.md')?.frontmatter.recall).toBeUndefined();
    expect(readPage(fresh, 'fresh.md')?.frontmatter.recall_summary).toBeUndefined();

    const local = tempDir('omc-recall-local-');
    writePage(local, page('shared.md', 'local body\n', { recall: true, recall_summary: 'local summary' }));
    writePage(local, page('plain.md', 'local plain body\n'));
    expect((await importMemoryBundle({ projectRoot: local, files })).code).toBe(0);
    expect(readPage(local, 'shared.md')?.frontmatter.recall).toBe(true);
    expect(readPage(local, 'shared.md')?.frontmatter.recall_summary).toBe('local summary');
    expect(readPage(local, 'plain.md')?.frontmatter.recall).toBeUndefined();
    expect(readPage(local, 'plain.md')?.frontmatter.recall_summary).toBeUndefined();
  });
});
