import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { wikiAddTool, wikiQueryTool } from '../../../tools/wiki-tools.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';

const ENV_KEYS = ['OMC_MEMORY_INDEX', 'OMC_TEST_SQLITE_NO_FTS5', 'OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE', 'OMC_STATE_DIR'] as const;

describe('memory index: FTS5 store, folding and switch (E03-01 a)', () => {
  let root: string;
  let originalCwd: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    originalCwd = process.cwd();
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    root = realpathSync(mkdtempSync(join(tmpdir(), 'memory-index-a-')));
    execFileSync('git', ['init', '-q'], { cwd: root });
    process.chdir(root);
    clearWorktreeCache();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    clearWorktreeCache();
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  const add = (title: string, content: string) => wikiAddTool.handler({ title, content, workingDirectory: root });
  const query = (text: string) => wikiQueryTool.handler({ query: text, workingDirectory: root });
  const titles = (text: string) => [...text.matchAll(/^### \d+\. (.*?) \(/gm)].map(m => m[1]);

  async function addThreePages(): Promise<void> {
    await add('Deploy produkcja', 'Krok wdrożenia na produkcję.');
    await add('Deploy staging', 'Środowisko testowe.');
    await add('Zażółć gęślą jaźń', 'Tekst bez słowa kluczowego.');
  }

  it('finds a page whose title has diacritics when the query is typed without them', async () => {
    process.env.OMC_MEMORY_INDEX = '1';
    await addThreePages();

    const result = await query('zazolc gesla jazn');

    expect(result.isError).toBeUndefined();
    expect(titles(result.content[0].text)[0]).toBe('Zażółć gęślą jaźń');
  });

  it('ranks a title match above a page that has the word only in its content', async () => {
    process.env.OMC_MEMORY_INDEX = '1';
    await add('Notatki o wydaniu', 'Ten deploy wykonuje się ręcznie.');
    await addThreePages();

    const found = titles((await query('deploy')).content[0].text);

    expect(found.slice(0, 2).sort()).toEqual(['Deploy produkcja', 'Deploy staging']);
    expect(found.indexOf('Notatki o wydaniu')).toBeGreaterThan(found.indexOf('Deploy produkcja'));
    expect(found.indexOf('Notatki o wydaniu')).toBeGreaterThan(found.indexOf('Deploy staging'));
  });

  it('keeps the switched-off answer: a query without folding finds nothing, as queryWiki does', async () => {
    await addThreePages();

    const result = await query('zazolc gesla jazn');

    expect(result.content[0].text).toContain('No wiki pages match "zazolc gesla jazn".');
  });

  it('does not append query rows to log.md for a hundred indexed queries', async () => {
    process.env.OMC_MEMORY_INDEX = '1';
    await addThreePages();
    await query('deploy');
    const logBefore = readFileSync(join(root, '.omc', 'wiki', 'log.md'), 'utf-8');

    for (let i = 0; i < 100; i++) await query('deploy');

    expect(readFileSync(join(root, '.omc', 'wiki', 'log.md'), 'utf-8')).toBe(logBefore);
  });

  it('falls back to the keyword search with exactly one warning line when FTS5 is missing', async () => {
    await addThreePages();
    const switchedOff = await query('deploy');
    process.env.OMC_MEMORY_INDEX = '1';
    process.env.OMC_TEST_SQLITE_NO_FTS5 = '1';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const first = await query('deploy');
    const second = await query('deploy');

    expect(first.content[0].text).toBe(switchedOff.content[0].text);
    expect(second.content[0].text).toBe(switchedOff.content[0].text);
    const lines = warn.mock.calls.map(call => String(call[0])).filter(line => line.includes('FTS5'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('npm rebuild better-sqlite3');
  });

  it('writes the index under .omc/state/index/memory.db', async () => {
    process.env.OMC_MEMORY_INDEX = '1';
    await addThreePages();

    await query('deploy');

    expect(existsSync(join(root, '.omc', 'state', 'index', 'memory.db'))).toBe(true);
  });
});
