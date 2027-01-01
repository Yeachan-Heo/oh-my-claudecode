/**
 * `omc memory export --jsonl|--history` and `omc memory import --from jsonl` against temporary projects. The preview writes nothing, a
 * repeat import stores nothing new, dates are kept with origin `imported` and no recall approval, and a bad line is reported with its
 * number and reason.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bundleFromJson } from '../../../features/memory-bundle/bundle.js';
import { formatMemoryJsonl, type MemoryEntry, parseMemoryJsonl } from '../../../features/memory-bundle/jsonl.js';
import { getWikiDir, readAllPages, readPage, updateIndexUnsafe, withWikiLock, writePageUnsafe } from '../../../hooks/wiki/storage.js';
import type { WikiPage, WikiPageFrontmatter } from '../../../hooks/wiki/types.js';
import { memoryExportCommand, memoryImportFromCommand } from '../memory-bundle.js';

const CREATED = '2026-04-10T09:00:00.000Z';

let root: string;

function makeProject(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir);
  execFileSync('git', ['init', '-q', dir]);
  return dir;
}

function putPage(dir: string, filename: string, title: string, content: string, overrides: Partial<WikiPageFrontmatter> = {}): void {
  const page: WikiPage = {
    filename,
    frontmatter: {
      title,
      tags: [],
      created: CREATED,
      updated: CREATED,
      sources: [],
      links: [],
      category: 'reference',
      confidence: 'high',
      schemaVersion: 1,
      origin: 'owner',
      ...overrides,
    },
    content,
  };
  withWikiLock(dir, () => {
    writePageUnsafe(dir, page);
    updateIndexUnsafe(dir);
  });
}

function entry(overrides: Partial<MemoryEntry> & Pick<MemoryEntry, 'id'>): MemoryEntry {
  return { origin: 'owner', title: `Title ${overrides.id}`, body: `Body of ${overrides.id}.`, ...overrides };
}

function writeFile(name: string, text: string): string {
  const file = join(root, name);
  writeFileSync(file, text);
  return file;
}

function logged(): string {
  return vi.mocked(console.log).mock.calls.map((call) => String(call[0])).join('\n');
}

function errored(): string {
  return vi.mocked(console.error).mock.calls.map((call) => String(call[0])).join('\n');
}

function bundleText(file: string): string {
  return [...bundleFromJson(readFileSync(file, 'utf8')).values()].join('\n');
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-memory-jsonl-')));
  vi.stubEnv('HOME', root);
  vi.stubEnv('USERPROFILE', root);
  vi.stubEnv('OMC_HOME', join(root, 'omc-home'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('memory export --jsonl', () => {
  it('writes each current page as one entry with its dates, origin and category', async () => {
    const project = makeProject('project');
    putPage(project, 'billing.md', 'Billing', 'Billing is monthly.\n', { tags: ['ops'], category: 'decision' });
    const file = join(root, 'memory.jsonl');

    expect(await memoryExportCommand({ project, jsonl: file })).toBe(0);

    const read = parseMemoryJsonl(readFileSync(file));
    expect(read.bad).toEqual([]);
    expect(read.entries).toHaveLength(1);
    expect(read.entries[0]).toMatchObject({
      id: 'billing',
      origin: 'owner',
      title: 'Billing',
      category: 'decision',
      created: '2026-04-10',
      updated: '2026-04-10',
      tags: ['ops'],
    });
    expect(read.entries[0]?.body).toBe(readPage(project, 'billing.md')?.content);
  });

  it('leaves out a page that cannot be an entry, names it with the reason, and keeps the other pages', async () => {
    const project = makeProject('project');
    putPage(project, 'good.md', 'Good', 'Good.\n');
    putPage(project, 'bad-date.md', 'Bad date', 'Bad.\n', { created: '2026-02-30T00:00:00.000Z' });
    const file = join(root, 'memory.jsonl');

    expect(await memoryExportCommand({ project, jsonl: file })).toBe(0);

    expect(parseMemoryJsonl(readFileSync(file)).entries.map((item) => item.id)).toEqual(['good']);
    expect(errored()).toContain('skipped: bad-date.md');
    expect(errored()).toContain('created must be a date as YYYY-MM-DD');
  });

  it('does not replace a file that holds lines which are not memory entries', async () => {
    const project = makeProject('project');
    putPage(project, 'good.md', 'Good', 'Good.\n');
    const file = writeFile('notes.txt', 'not an entry\n');

    expect(await memoryExportCommand({ project, jsonl: file })).toBe(1);
    expect(readFileSync(file, 'utf8')).toBe('not an entry\n');
  });

  it('replaces the file of an earlier export with the pages as they are now', async () => {
    const project = makeProject('project');
    putPage(project, 'first.md', 'First', 'First.\n');
    const file = join(root, 'memory.jsonl');
    expect(await memoryExportCommand({ project, jsonl: file })).toBe(0);
    putPage(project, 'second.md', 'Second', 'Second.\n');

    expect(await memoryExportCommand({ project, jsonl: file })).toBe(0);

    expect(parseMemoryJsonl(readFileSync(file)).entries.map((item) => item.id).sort()).toEqual(['first', 'second']);
  });

  it('refuses --history together with --jsonl and writes nothing', async () => {
    const project = makeProject('project');
    putPage(project, 'good.md', 'Good', 'Good.\n');
    const file = join(root, 'memory.jsonl');

    expect(await memoryExportCommand({ project, jsonl: file, history: true })).toBe(1);
    expect(existsSync(file)).toBe(false);
  });
});

describe('memory export --history', () => {
  it('keeps the earlier versions in the bundle only when asked', async () => {
    vi.stubEnv('OMC_WIKI_HISTORY', '1');
    const project = makeProject('project');
    putPage(project, 'cache.md', 'Cache', 'Cache lifetime is five minutes.\n');
    putPage(project, 'cache.md', 'Cache', 'Cache lifetime is nine minutes.\n');
    const plain = join(root, 'plain.json');
    const withHistory = join(root, 'history.json');

    expect(await memoryExportCommand({ project, jsonFile: plain })).toBe(0);
    expect(await memoryExportCommand({ project, jsonFile: withHistory, history: true })).toBe(0);

    expect(bundleText(plain)).toContain('nine minutes');
    expect(bundleText(plain)).not.toContain('five minutes');
    expect(bundleText(withHistory)).toContain('five minutes');
  });
});

describe('memory import --from jsonl', () => {
  it('the preview writes nothing and creates no wiki folder', async () => {
    const project = makeProject('project');
    const file = writeFile('in.jsonl', formatMemoryJsonl([entry({ id: 'alpha', created: '2026-04-10' }), entry({ id: 'beta', created: '2026-04-10' })]));

    expect(await memoryImportFromCommand('jsonl', { project, file })).toBe(0);

    expect(logged()).toContain('would write 2, unchanged 0, conflicts 0, refused 0; nothing written');
    expect(existsSync(getWikiDir(project))).toBe(false);
    expect(readAllPages(project)).toEqual([]);
  });

  it('keeps the dates, stores the entries with origin imported and no recall approval', async () => {
    const project = makeProject('project');
    const file = writeFile('in.jsonl', formatMemoryJsonl([
      entry({
        id: 'alpha',
        created: '2026-04-10',
        updated: '2026-04-11',
        valid_from: '2026-04-01',
        tags: ['ops'],
        recall: true,
        recall_summary: 'Alpha is approved.',
      }),
    ]));

    expect(await memoryImportFromCommand('jsonl', { project, file, apply: true })).toBe(0);

    const page = readPage(project, 'alpha.md');
    expect(page?.frontmatter.origin).toBe('imported');
    expect(page?.frontmatter.created.slice(0, 10)).toBe('2026-04-10');
    expect(page?.frontmatter.updated.slice(0, 10)).toBe('2026-04-11');
    expect(page?.frontmatter.valid_from).toBe('2026-04-01');
    expect(page?.frontmatter.tags).toEqual(['ops']);
    expect(page?.frontmatter.recall).toBeUndefined();
    expect(page?.frontmatter.recall_summary).toBeUndefined();
    expect(page?.content).toContain('Body of alpha.');
  });

  it('a repeat import stores nothing new, including a line without dates', async () => {
    const project = makeProject('project');
    const file = writeFile('in.jsonl', formatMemoryJsonl([
      entry({ id: 'alpha', created: '2026-04-10', tags: ['ops'] }),
      entry({ id: 'beta' }),
    ]));
    expect(await memoryImportFromCommand('jsonl', { project, file, apply: true })).toBe(0);

    expect(await memoryImportFromCommand('jsonl', { project, file, apply: true })).toBe(0);

    expect(logged()).toContain('written 0, unchanged 2, conflicts 0, refused 0');
    expect(readAllPages(project)).toHaveLength(2);
  });

  it('a line that cannot be read is reported with its number and reason, and the other lines still load', async () => {
    const project = makeProject('project');
    const file = writeFile('in.jsonl', [
      formatMemoryJsonl([entry({ id: 'alpha', created: '2026-04-10' })]),
      '{"v":1,"id":"torn",\n',
      formatMemoryJsonl([entry({ id: 'beta', created: '2026-04-10' })]),
    ].join(''));

    expect(await memoryImportFromCommand('jsonl', { project, file, apply: true })).toBe(1);

    expect(errored()).toContain('line 2: not valid JSON');
    expect(logged()).toContain('written 2, unchanged 0, conflicts 0, refused 0');
    expect(readAllPages(project).map((page) => page.filename).sort()).toEqual(['alpha.md', 'beta.md']);
  });

  it('an id stored with other content is reported as a conflict and the stored page stays', async () => {
    const project = makeProject('project');
    putPage(project, 'alpha.md', 'Alpha', 'Stored text.\n');
    const file = writeFile('in.jsonl', formatMemoryJsonl([
      entry({ id: 'alpha', title: 'Alpha', body: 'Other text.', created: '2026-04-10', confidence: 'high' }),
    ]));

    expect(await memoryImportFromCommand('jsonl', { project, file, apply: true })).toBe(0);

    expect(logged()).toContain('conflict alpha: differs in body; not written');
    expect(readPage(project, 'alpha.md')?.content).toContain('Stored text.');
  });

  it('a page file that exists but cannot be read is refused and not overwritten', async () => {
    const project = makeProject('project');
    mkdirSync(getWikiDir(project), { recursive: true });
    writeFileSync(join(getWikiDir(project), 'torn.md'), 'no frontmatter here\n');
    const file = writeFile('in.jsonl', formatMemoryJsonl([entry({ id: 'torn', created: '2026-04-10' })]));

    expect(await memoryImportFromCommand('jsonl', { project, file, apply: true })).toBe(1);

    expect(errored()).toContain('refused torn:');
    expect(readFileSync(join(getWikiDir(project), 'torn.md'), 'utf8')).toBe('no frontmatter here\n');
  });

  it('refuses --apply together with --dry-run', async () => {
    const project = makeProject('project');
    const file = writeFile('in.jsonl', formatMemoryJsonl([entry({ id: 'alpha', created: '2026-04-10' })]));

    expect(await memoryImportFromCommand('jsonl', { project, file, apply: true, dryRun: true })).toBe(1);
    expect(readAllPages(project)).toEqual([]);
  });

  it('entries exported from one project are imported into another, and a second import adds nothing', async () => {
    const source = makeProject('source');
    putPage(source, 'billing.md', 'Billing', 'Billing is monthly.\n', { tags: ['ops'], category: 'decision' });
    const file = join(root, 'memory.jsonl');
    expect(await memoryExportCommand({ project: source, jsonl: file })).toBe(0);
    const target = makeProject('target');

    expect(await memoryImportFromCommand('jsonl', { project: target, file, apply: true })).toBe(0);
    expect(await memoryImportFromCommand('jsonl', { project: target, file, apply: true })).toBe(0);

    const page = readPage(target, 'billing.md');
    expect(page?.frontmatter.title).toBe('Billing');
    expect(page?.frontmatter.origin).toBe('imported');
    expect(page?.content).toBe(readPage(source, 'billing.md')?.content);
    expect(logged()).toContain('written 0, unchanged 1, conflicts 0, refused 0');
  });
});
