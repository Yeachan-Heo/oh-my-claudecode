/**
 * Obsidian publication: one note per wiki page under `<vault>/OMC/<source>/`, an optional project folder, existing notes never replaced,
 * and the refusals of the vault, the export folder, the page count and the source label.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryPublishObsidianCommand } from '../../../cli/commands/memory-publish.js';
import { writePage } from '../../../hooks/wiki/storage.js';
import { publishObsidianPages } from '../obsidian.js';
import { projectSegment } from '../queue.js';

let root: string;
let vault: string;
let project: string;

function page(key: string, body = `Body of ${key}.\n`) {
  return { key, title: `Title ${key}`, project: 'demo', body, tags: [], sources: [], created: '2026-12-18T00:00:00.000Z' };
}

function storeWikiPage(filename = 'auth.md'): void {
  writePage(project, { filename, frontmatter: { title: 'Auth', tags: [], created: '2026-12-18T00:00:00.000Z', updated: '2026-12-18T00:00:00.000Z', sources: [], links: [], category: 'reference', confidence: 'high', schemaVersion: 1 }, content: 'Tokens.\n' });
}

/** Everything the command printed or reported, for the refusal messages. */
function output(): string {
  return [...vi.mocked(console.error).mock.calls, ...vi.mocked(console.log).mock.calls].flat().join(' ');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-obsidian-'));
  vault = join(root, 'vault');
  mkdirSync(join(vault, '.obsidian'), { recursive: true });
  project = join(root, 'project');
  mkdirSync(project);
  execFileSync('git', ['init', '-q', project]);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('publishObsidianPages', () => {
  it('writes two pages and reports both as created', () => {
    const result = publishObsidianPages(vault, 'laptop', [page('auth.md'), page('billing.md')]);
    expect(result).toEqual({ created: ['auth.md', 'billing.md'], skipped: [] });
    expect(existsSync(join(vault, 'OMC', 'laptop', 'auth.md'))).toBe(true);
    expect(existsSync(join(vault, 'OMC', 'laptop', 'billing.md'))).toBe(true);
  });

  it('writes a page into its project folder when one is given', () => {
    publishObsidianPages(vault, 'laptop', [{ ...page('auth.md'), projectFolder: 'demo-1a2b3c4d' }]);
    expect(existsSync(join(vault, 'OMC', 'laptop', 'demo-1a2b3c4d', 'auth.md'))).toBe(true);
  });

  it('refuses a project folder that is not a plain label, before writing anything', () => {
    expect(() => publishObsidianPages(vault, 'laptop', [page('a.md'), { ...page('b.md'), projectFolder: '../escape' }])).toThrow(/project folder/);
    expect(existsSync(join(vault, 'OMC'))).toBe(false);
  });

  it('skips both pages on a repeat and keeps an edit made in Obsidian', () => {
    publishObsidianPages(vault, 'laptop', [page('auth.md'), page('billing.md')]);
    const edited = join(vault, 'OMC', 'laptop', 'auth.md');
    writeFileSync(edited, 'my own note\n');
    const again = publishObsidianPages(vault, 'laptop', [page('auth.md'), page('billing.md')]);
    expect(again).toEqual({ created: [], skipped: ['auth.md', 'billing.md'] });
    expect(readFileSync(edited, 'utf8')).toBe('my own note\n');
  });

  it('keeps embeds and links inside the fenced block and quotes the title', () => {
    publishObsidianPages(vault, 'laptop', [page('embed.md', '![x](http://a)\n[[Secret]]\n')]);
    const text = readFileSync(join(vault, 'OMC', 'laptop', 'embed.md'), 'utf8');
    expect(text).toContain('title: "Title embed.md"');
    expect(text).toContain('source: "laptop"');
    expect(text).toMatch(/```+text\n!\[x\]\(http:\/\/a\)\n\[\[Secret\]\]\n```+\n/);
  });

  it('refuses a vault without a .obsidian directory', () => {
    rmSync(join(vault, '.obsidian'), { recursive: true });
    expect(() => publishObsidianPages(vault, 'laptop', [page('a.md')])).toThrow(/\.obsidian/);
  });

  it('refuses an export folder that is a link', () => {
    const target = join(root, 'elsewhere');
    mkdirSync(target);
    symlinkSync(target, join(vault, 'OMC'));
    expect(() => publishObsidianPages(vault, 'laptop', [page('a.md')])).toThrow(/link/);
  });

  it('refuses a relative vault path', () => {
    expect(() => publishObsidianPages('vault', 'laptop', [page('a.md')])).toThrow(/absolute/);
  });
});

describe('memoryPublishObsidianCommand', () => {
  it('publishes the wiki pages it is given with exit 0', async () => {
    storeWikiPage();
    const code = await memoryPublishObsidianCommand({ vault, source: 'laptop', project });
    expect(code).toBe(0);
    expect(existsSync(join(vault, 'OMC', 'laptop', projectSegment(project), 'auth.md'))).toBe(true);
    expect(existsSync(join(vault, 'OMC', 'laptop', 'auth.md'))).toBe(false);
  });

  it('exits 1 and writes nothing when the vault has no .obsidian directory', async () => {
    storeWikiPage();
    rmSync(join(vault, '.obsidian'), { recursive: true });
    expect(await memoryPublishObsidianCommand({ vault, source: 'laptop', project, pages: 'auth.md' })).toBe(1);
    expect(existsSync(join(vault, 'OMC'))).toBe(false);
  });

  it('exits 1 when the export folder is a link', async () => {
    storeWikiPage();
    const target = join(root, 'elsewhere');
    mkdirSync(target);
    symlinkSync(target, join(vault, 'OMC'));
    expect(await memoryPublishObsidianCommand({ vault, source: 'laptop', project, pages: 'auth.md' })).toBe(1);
  });

  it('refuses more than 100 pages, although the first of them is stored and would publish', async () => {
    storeWikiPage('page-0.md');
    const pages = Array.from({ length: 101 }, (_, index) => `page-${index}.md`).join(',');
    expect(await memoryPublishObsidianCommand({ vault, source: 'laptop', project, pages })).toBe(1);
    expect(existsSync(join(vault, 'OMC'))).toBe(false);
    expect(output()).toMatch(/100/);
  });

  it('refuses a source label outside lowercase letters, digits, underscores and hyphens', async () => {
    storeWikiPage();
    expect(await memoryPublishObsidianCommand({ vault, source: 'Laptop Main', project, pages: 'auth.md' })).toBe(1);
    expect(existsSync(join(vault, 'OMC'))).toBe(false);
    expect(output()).toMatch(/lowercase/);
  });

  it('refuses a source label that climbs out of the vault, and writes nothing outside it', async () => {
    storeWikiPage();
    expect(await memoryPublishObsidianCommand({ vault, source: '../..', project, pages: 'auth.md' })).toBe(1);
    expect(existsSync(join(vault, 'OMC'))).toBe(false);
    expect(existsSync(join(root, 'OMC'))).toBe(false);
  });
});
