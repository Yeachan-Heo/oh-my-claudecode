/**
 * Import of a memory bundle into a project: a wiki page that changes between the import's write and its read-back is not journaled as the
 * import's element, so a prune keeps that change.
 */
import { existsSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryExportCommand, memoryImportCommand } from '../../../cli/commands/memory-bundle.js';
import { deletePage, getWikiDir, readPage, writePage } from '../../../hooks/wiki/storage.js';
import { tempDir } from './test-helpers.js';

// While `edit` is set, the first read of the project's elements after the page is written changes the page first, as a user edit would.
const race = vi.hoisted(() => ({ dir: null as string | null, edit: null as null | (() => void) }));

vi.mock('../collect.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../collect.js')>();
  return {
    ...actual,
    collectElements: (...args: Parameters<typeof actual.collectElements>) => {
      if (race.edit !== null && race.dir !== null && existsSync(join(getWikiDir(race.dir), 'alpha.md'))) {
        const edit = race.edit;
        race.edit = null;
        edit();
      }
      return actual.collectElements(...args);
    },
  };
});

let src: string;
let target: string;
let logged: string[];
let errored: string[];

const tempProject = (prefix: string): string => realpathSync.native(tempDir(prefix));

const wikiPage = (filename: string, text: string) => ({
  filename,
  frontmatter: {
    title: filename, tags: [], created: '2026-12-01T10:00:00.000Z', updated: '2026-12-01T10:00:00.000Z', sources: [], links: [],
    category: 'reference' as const, confidence: 'high' as const, schemaVersion: 1,
  },
  content: `\n${text}\n`,
});

beforeEach(() => {
  src = tempProject('omc-import-src-');
  target = tempProject('omc-import-out-');
  rmSync(target, { recursive: true, force: true });
  logged = [];
  errored = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errored.push(args.map(String).join(' ')); });
});

afterEach(() => {
  race.dir = null;
  race.edit = null;
  vi.restoreAllMocks();
});

describe('memory bundle import: journal of the pages it wrote', () => {
  it('prunes a page the import wrote when nobody changed it afterwards', async () => {
    writePage(src, wikiPage('alpha.md', 'Alpha text'));
    writePage(src, wikiPage('keep.md', 'Keep text'));
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempProject('omc-import-control-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);

    expect(deletePage(src, 'alpha.md')).toBeTruthy();
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(logged.join('\n')).toContain('removed 1');
    expect(readPage(dest, 'alpha.md')).toBeNull();
  });

  it('does not journal a page that changed between its write and the read-back, so a prune keeps that change', async () => {
    writePage(src, wikiPage('alpha.md', 'Alpha text'));
    writePage(src, wikiPage('keep.md', 'Keep text'));
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempProject('omc-import-race-');
    race.dir = dest;
    race.edit = () => writePage(dest, wikiPage('alpha.md', 'Edited during the import'));
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    expect(race.edit).toBeNull();

    expect(deletePage(src, 'alpha.md')).toBeTruthy();
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(logged.join('\n')).toContain('removed 0');
    expect(readPage(dest, 'alpha.md')?.content).toBe('\nEdited during the import\n');
  });
});
