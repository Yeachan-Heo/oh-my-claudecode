import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import Database from 'better-sqlite3';
import {
  wikiAddIndexTool,
  wikiAddTool,
  wikiIngestIndexTool,
  wikiIngestTool,
  wikiLookupTool,
  wikiQueryIndexTool,
  wikiQueryTool,
  wikiReadIndexTool,
  wikiToolsFor,
} from '../../../tools/wiki-tools.js';
import { notepadWriteWorkingTool } from '../../../tools/notepad-tools.js';
import { clearWorktreeCache, folderProjectMemoryPath } from '../../../lib/worktree-paths.js';
import { ingestKnowledge } from '../ingest.js';
import { readPage, resolvePageFilename, serializePage, writePage } from '../storage.js';
import { WIKI_SCHEMA_VERSION, type WikiPage, type WikiPageFrontmatter } from '../types.js';
import {
  collectMemoryDocs,
  foldText,
  globalIndexPath,
  MEMORY_INDEX_SCHEMA_VERSION,
  memoryIndexPath,
  memoryVectorState,
  refreshIndex,
  searchMemoryWiki,
  tokensOf,
} from '../memory-index.js';
import { CALIBRATION_PAIRS } from '../../../features/memory/calibration.js';
import { thresholdStorePath, writeModelThreshold } from '../../../features/memory/calibration-store.js';
import { loadProjectMemory, readableMemoryPath, saveProjectMemory } from '../../project-memory/storage.js';
import { memoryEgress } from '../../../lib/external-policy.js';
import { acquireFileLockSync, releaseFileLockSync } from '../../../lib/file-lock.js';
import { setOffRecord } from '../../../../scripts/lib/off-record-gate.mjs';
import { nativeMemoryDir } from '../../../../scripts/lib/native-memory-dir.mjs';

const ENV_KEYS = [
  'OMC_MEMORY_INDEX', 'OMC_TEST_SQLITE_NO_FTS5', 'OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE', 'OMC_STATE_DIR',
  'OMC_MEMORY_MMR', 'OMC_MEMORY_WEIGHT_STATED', 'OMC_MEMORY_WEIGHT_UNKNOWN',
  'OMC_EMBED_URL', 'OMC_EMBED_MODEL', 'OMC_EMBED_KEY_ENV', 'OMC_MEMORY_SCOPE', 'OMC_HOME', 'OMC_WIKI_HISTORY',
  'OMC_OFF_RECORD', 'OMC_JEV_LOG_DIR', 'CLAUDE_CODE_SESSION_ID', 'OMC_MEMORY',
] as const;

/** 1-based first and last line of the entry holding the marker: from the `    {` above it to the `    }` or `    },` below it. */
function entryLinesIn(lines: string[], marker: string): { line_start: number; line_end: number } {
  const at = lines.findIndex(line => line.includes(marker));
  expect(at).toBeGreaterThanOrEqual(0);
  let open = at;
  while (lines[open] !== '    {') open--;
  let close = at;
  while (!/^    \},?$/.test(lines[close])) close++;
  return { line_start: open + 1, line_end: close + 1 };
}

/**
 * Overwrites the page of the documents table with bytes that no SQLite page can hold. The metadata table keeps its page, so the file still
 * reads as an index of this schema, and only its data is damaged.
 */
function damageDocumentsPage(dbPath: string): void {
  const db = new Database(dbPath, { readonly: true });
  const { rootpage } = db.prepare("SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = 'documents'").get() as { rootpage: number };
  const { page_size: pageSize } = db.prepare('PRAGMA page_size').get() as { page_size: number };
  db.close();
  const bytes = readFileSync(dbPath);
  bytes.fill(0x5a, (rootpage - 1) * pageSize, rootpage * pageSize);
  writeFileSync(dbPath, bytes);
}

describe('memory index: FTS5 store, folding and switch', () => {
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

  it('folds the hamza and madda of Arabic letters in the index and in the query alike', async () => {
    process.env.OMC_MEMORY_INDEX = '1';
    expect(foldText('أحمد')).toBe('احمد');
    expect(tokensOf('إلى')).toEqual(tokensOf('الى'));
    await add('أحمد', 'Kontakt do gościa.');

    const result = await query('احمد');

    expect(titles(result.content[0].text)).toEqual(['أحمد']);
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

  it('rebuilds an index file that is not a database, instead of failing every query', async () => {
    process.env.OMC_MEMORY_INDEX = '1';
    await addThreePages();
    mkdirSync(join(root, '.omc', 'state', 'index'), { recursive: true });
    writeFileSync(join(root, '.omc', 'state', 'index', 'memory.db'), 'the file was cut off mid-write');

    const result = await query('deploy');

    expect(result.isError).toBeUndefined();
    expect(titles(result.content[0].text)).toEqual(expect.arrayContaining(['Deploy produkcja', 'Deploy staging']));
  });

  it('keeps the derived index in rollback-journal mode, so it has no -wal sidecar to pair with a replaced file', async () => {
    process.env.OMC_MEMORY_INDEX = '1';
    await addThreePages();
    await query('deploy');
    const indexFile = join(root, '.omc', 'state', 'index', 'memory.db');

    const db = new Database(indexFile, { readonly: true });
    try {
      expect(db.pragma('journal_mode', { simple: true })).toBe('delete');
    } finally {
      db.close();
    }
  });
});

describe('memory index: score and reasons, typos, empty answers, age and Claude Code notes', () => {
  // A fixed clock for the searches, so that no result depends on the day the test runs.
  const NOW = Date.parse('2026-12-31T12:00:00Z');
  const NOTE_DAY = new Date('2026-12-01T12:00:00Z');
  const OWN_KEYS = ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR'] as const;
  const ownSaved: Record<string, string | undefined> = {};
  let root: string;
  let box: string;
  let originalCwd: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    originalCwd = process.cwd();
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    for (const key of OWN_KEYS) ownSaved[key] = process.env[key];
    box = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-index-e-')));
    process.env.HOME = join(box, 'home');
    process.env.USERPROFILE = join(box, 'home');
    process.env.CLAUDE_CONFIG_DIR = join(box, 'claude');
    process.env.OMC_HOME = join(box, 'omc-home');
    process.env.OMC_MEMORY_INDEX = '1';
    root = realpathSync.native(mkdtempSync(join(box, 'repo-')));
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
    for (const key of OWN_KEYS) {
      if (ownSaved[key] === undefined) delete process.env[key];
      else process.env[key] = ownSaved[key];
    }
    vi.restoreAllMocks();
    rmSync(box, { recursive: true, force: true });
  });

  const page = (filename: string, title: string, text: string, day: string) => ({
    filename,
    frontmatter: {
      title, tags: [], created: day, updated: day, sources: [], links: [],
      category: 'reference' as const, confidence: 'medium' as const, schemaVersion: WIKI_SCHEMA_VERSION,
    },
    content: `\n# ${title}\n\n${text}\n`,
  });

  // A Claude Code note is written into its memory folder, dated in the past so that it is in force at NOW.
  function writeNativeNote(name: string, text: string): void {
    const dir = nativeMemoryDir(root) as string;
    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);
    writeFileSync(file, text);
    utimesSync(file, NOTE_DAY, NOTE_DAY);
  }

  it('finds a page for a query with a typo, and reports the fragment that matched as its reason', async () => {
    writePage(root, page('deploy-produkcja.md', 'Deploy produkcja', 'Krok wdrożenia na produkcję.', '2025-12-31'));

    const match = (await searchMemoryWiki(root, 'deplyo', { kinds: ['wiki'], limit: 5, now: NOW }))?.matches[0];

    expect(match?.doc.title).toBe('Deploy produkcja');
    expect(match?.score).toBeGreaterThan(0);
    expect(match?.reasons).toEqual({ words: [], fragments: ['deplyo'], meaning: null });
  });

  it('returns no match, and no page in the reply, for a query that no page shares a word or a fragment with', async () => {
    writePage(root, page('deploy-produkcja.md', 'Deploy produkcja', 'Krok wdrożenia na produkcję.', '2025-12-31'));

    const search = await searchMemoryWiki(root, 'zzqxw', { kinds: ['wiki'], limit: 5, now: NOW });
    const reply = await wikiQueryIndexTool.handler({ query: 'zzqxw', workingDirectory: root });

    expect(search).not.toBeNull();
    expect(search?.matches).toEqual([]);
    expect(reply.content[0].text).not.toMatch(/^### \d+\./m);
  });

  it('weighs a word by the whole index: three of thirty pages with a title word are returned for a long question', async () => {
    for (let i = 1; i <= 30; i++) {
      if (i <= 3) writePage(root, page(`deploy-${i}.md`, `Deploy runbook ${i}`, 'Steps to ship the release.', '2025-12-31'));
      else writePage(root, page(`coffee-${i}.md`, `Coffee note ${i}`, 'Coffee beans roast daily in the bakery.', '2025-12-31'));
    }

    const search = await searchMemoryWiki(root, 'deploy zqxjvk plinthic fornax quillbrook wendrowic kazmierz', { kinds: ['wiki'], limit: 5, now: NOW });

    expect(search?.matches.map(match => match.doc.title).sort()).toEqual(['Deploy runbook 1', 'Deploy runbook 2', 'Deploy runbook 3']);
  });

  it('weighs a CJK word by the whole index, counting its characters and bigrams over the pages', async () => {
    for (let i = 1; i <= 30; i++) {
      if (i <= 3) writePage(root, page(`kanji-${i}.md`, `話題 ${i}`, 'Steps to ship the release.', '2025-12-31'));
      else writePage(root, page(`coffee-${i}.md`, `Coffee note ${i}`, 'Coffee beans roast daily in the bakery.', '2025-12-31'));
    }

    const search = await searchMemoryWiki(root, '話題 zqxjvk plinthic fornax quillbrook wendrowic kazmierz', { kinds: ['wiki'], limit: 5, now: NOW });

    expect(search?.matches.map(match => match.doc.title).sort()).toEqual(['話題 1', '話題 2', '話題 3']);
  });

  it('scores a decision the same a year later: a wiki page loses no score with age', async () => {
    writePage(root, page('rollout-decision.md', 'Rollout decision', 'Rollout goes through the billing service on Fridays.', '2025-12-31'));
    const scoreAt = async (now: number) =>
      (await searchMemoryWiki(root, 'rollout', { kinds: ['wiki'], limit: 5, now }))?.matches[0]?.score;

    const written = await scoreAt(Date.parse('2025-12-31T12:00:00Z'));
    const year = await scoreAt(NOW);

    expect(written).toBeGreaterThan(0);
    expect(year).toBe(written);
  });

  it('lowers the score of a working note with age, so the same note scores less a year later', async () => {
    await saveProjectMemory(root, {
      version: '1.0.0',
      lastScanned: NOW,
      projectRoot: root,
      techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
      build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
      conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
      structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
      customNotes: [{ timestamp: Date.parse('2025-12-31T12:00:00Z'), source: 'manual', category: 'env', content: 'Rollout uses pnpm.' }],
      directoryMap: {},
      hotPaths: [],
      userDirectives: [],
    } as never);
    const scoreAt = async (now: number) =>
      (await searchMemoryWiki(root, 'rollout', { kinds: ['note'], limit: 5, now }))?.matches[0]?.score;

    const written = await scoreAt(Date.parse('2025-12-31T12:00:00Z'));
    const year = await scoreAt(NOW);

    expect(written).toBeGreaterThan(0);
    expect(year).toBeGreaterThan(0);
    expect(year).toBeLessThan(written as number);
  });

  it('indexes a Claude Code note as the native kind only under OMC_MEMORY=1', async () => {
    writeNativeNote('deploy-rule.md', '---\nname: "Deploy rule"\n---\n\nDeploy the API with blue green swaps.\n');
    const native = async () => {
      const search = await searchMemoryWiki(root, 'swaps', { kinds: ['native'], limit: 5, now: NOW });
      expect(search).not.toBeNull();
      return search?.matches.map((match) => ({ kind: match.doc.kind, title: match.doc.title })) ?? [];
    };

    expect(await native()).toEqual([]);

    process.env.OMC_MEMORY = '1';

    expect(await native()).toEqual([{ kind: 'native', title: 'Deploy rule' }]);
  });
});

describe('memory index: match modes, wiki_lookup and aliases', () => {
  let root: string;
  let originalCwd: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    originalCwd = process.cwd();
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    process.env.OMC_MEMORY_INDEX = '1';
    root = realpathSync(mkdtempSync(join(tmpdir(), 'memory-index-b-')));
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
    rmSync(root, { recursive: true, force: true });
  });

  const titles = (text: string) => [...text.matchAll(/^### \d+\. (.*?) \(/gm)].map(m => m[1]);

  it('wiki_lookup returns the page whose alias matches the name, ignoring case', async () => {
    await wikiAddIndexTool.handler({
      title: 'Kubernetes',
      content: 'Cluster orchestration notes.',
      aliases: ['k8s'],
      workingDirectory: root,
    });

    const result = await wikiLookupTool.handler({ name: 'K8S', workingDirectory: root });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('## Kubernetes');
    expect(result.content[0].text).toContain('Cluster orchestration notes.');
  });

  it('wiki_lookup finds a page by its exact title and reports a miss', async () => {
    await wikiAddIndexTool.handler({ title: 'Deploy produkcja', content: 'Steps.', workingDirectory: root });

    expect((await wikiLookupTool.handler({ name: 'deploy produkcja', workingDirectory: root })).content[0].text)
      .toContain('## Deploy produkcja');
    expect((await wikiLookupTool.handler({ name: 'nieistnieje', workingDirectory: root })).content[0].text)
      .toContain('No wiki page matches "nieistnieje".');
  });

  it('phrase mode does not match words that sit in separate sentences; all mode does', async () => {
    await wikiAddIndexTool.handler({
      title: 'Restart notes',
      content: 'Rolling restarts are slow. Every update needs approval.',
      workingDirectory: root,
    });

    const phrase = await wikiQueryIndexTool.handler({ query: 'rolling update', mode: 'phrase', workingDirectory: root });
    const all = await wikiQueryIndexTool.handler({ query: 'rolling update', mode: 'all', workingDirectory: root });

    expect(phrase.content[0].text).toContain('No wiki pages match "rolling update".');
    expect(titles(all.content[0].text)).toEqual(['Restart notes']);
  });

  it('any mode, the default, matches a page with either word', async () => {
    await wikiAddIndexTool.handler({ title: 'Rolling', content: 'Only rolling here.', workingDirectory: root });
    await wikiAddIndexTool.handler({ title: 'Update', content: 'Only update here.', workingDirectory: root });

    const result = await wikiQueryIndexTool.handler({ query: 'rolling update', workingDirectory: root });

    expect(titles(result.content[0].text).sort()).toEqual(['Rolling', 'Update']);
  });

  it('keeps aliases on the page after wiki_add and after a later ingest into the same page', async () => {
    await wikiAddIndexTool.handler({
      title: 'Cache layer',
      content: 'Memoised reads.',
      aliases: ['memo'],
      workingDirectory: root,
    });
    const filename = resolvePageFilename(root, 'Cache layer');
    expect(readPage(root, filename)?.frontmatter.aliases).toEqual(['memo']);

    ingestKnowledge(root, { title: 'Cache layer', content: 'More notes.', tags: [], category: 'reference' });

    expect(readPage(root, filename)?.frontmatter.aliases).toEqual(['memo']);
  });

  it('wiki_ingest takes aliases with the switch on, merges them into an existing page, and drops blanks and repeats', async () => {
    await wikiAddIndexTool.handler({
      title: 'Cache layer',
      content: 'Memoised reads.',
      aliases: ['memo'],
      workingDirectory: root,
    });

    const result = await wikiIngestIndexTool.handler({
      title: 'Cache layer',
      content: 'More notes.',
      tags: [],
      category: 'reference',
      aliases: ['mem', ' memo ', 'MEM', '  '],
      workingDirectory: root,
    });

    expect(result.isError).toBeUndefined();
    expect(readPage(root, 'cache-layer.md')?.frontmatter.aliases).toEqual(['memo', 'mem']);
    expect(Object.keys(wikiIngestTool.schema)).not.toContain('aliases');
  });

  it('stores an alias trimmed, so wiki_lookup finds it by the trimmed name', async () => {
    await wikiAddIndexTool.handler({
      title: 'Kubernetes',
      content: 'Cluster orchestration.',
      aliases: [' k8s '],
      workingDirectory: root,
    });

    expect(readPage(root, 'kubernetes.md')?.frontmatter.aliases).toEqual(['k8s']);
    expect((await wikiLookupTool.handler({ name: 'k8s', workingDirectory: root })).content[0].text)
      .toContain('## Kubernetes');
  });

  it('ranks a page holding both query words above one repeating a single word: repeats add no weight', async () => {
    await wikiAddIndexTool.handler({ title: 'Spam page', content: 'alpha alpha alpha alpha alpha alpha alpha alpha', workingDirectory: root });
    await wikiAddIndexTool.handler({ title: 'Pair page', content: 'alpha beta notes', workingDirectory: root });
    for (let i = 0; i < 9; i++) {
      await wikiAddIndexTool.handler({ title: `Note ${i}`, content: 'beta note filler', workingDirectory: root });
    }

    const found = titles((await wikiQueryIndexTool.handler({ query: 'alpha beta', workingDirectory: root })).content[0].text);

    expect(found).toEqual(['Pair page', 'Spam page']);
  });

  it('weights the title above the body: a page titled with the query word beats one repeating it six times in its body', async () => {
    await wikiAddIndexTool.handler({ title: 'Deploy', content: 'Steps.', workingDirectory: root });
    await wikiAddIndexTool.handler({ title: 'Release log', content: 'deploy deploy deploy deploy deploy deploy', workingDirectory: root });
    for (let i = 0; i < 3; i++) {
      await wikiAddIndexTool.handler({ title: `Lunch ${i}`, content: 'Soup.', workingDirectory: root });
    }

    const found = titles((await wikiQueryIndexTool.handler({ query: 'deploy', workingDirectory: root })).content[0].text);

    expect(found).toEqual(['Deploy', 'Release log']);
  });

  it('weights an alias above the body: a page with the query word as its alias beats one repeating it six times in its body', async () => {
    await wikiAddIndexTool.handler({ title: 'Ship', content: 'Steps.', aliases: ['deploy'], workingDirectory: root });
    await wikiAddIndexTool.handler({ title: 'Release log', content: 'deploy deploy deploy deploy deploy deploy', workingDirectory: root });
    for (let i = 0; i < 3; i++) {
      await wikiAddIndexTool.handler({ title: `Lunch ${i}`, content: 'Soup.', workingDirectory: root });
    }

    const found = titles((await wikiQueryIndexTool.handler({ query: 'deploy', workingDirectory: root })).content[0].text);

    expect(found).toEqual(['Ship', 'Release log']);
  });

  it('applies the tag filter before the candidate pool is cut, so a rare tag is found among many matches', async () => {
    const dated = new Date().toISOString();
    const frontmatter = (title: string, tags: string[]) => ({
      title, tags, created: dated, updated: dated, sources: [], links: [], category: 'reference' as const,
      confidence: 'medium' as const, schemaVersion: WIKI_SCHEMA_VERSION,
    });
    writePage(root, {
      filename: 'rare-ops.md',
      frontmatter: frontmatter('Rare ops', ['ops']),
      content: '\nOne deploy note for the rotation.\n',
    });
    const wikiDir = join(root, '.omc', 'wiki');
    for (let i = 0; i < 60; i++) {
      writeFileSync(join(wikiDir, `bulk-${i}.md`), serializePage({
        filename: `bulk-${i}.md`,
        frontmatter: frontmatter(`Bulk ${i}`, ['bulk']),
        content: '\nDeploy config, config rollout deploy config.\n',
      }));
    }
    for (let i = 0; i < 139; i++) {
      writeFileSync(join(wikiDir, `neutral-${i}.md`), serializePage({
        filename: `neutral-${i}.md`,
        frontmatter: frontmatter(`Neutral ${i}`, []),
        content: '\nLunch menu and soup.\n',
      }));
    }

    const result = await wikiQueryIndexTool.handler({
      query: 'deploy config', tags: ['ops'], limit: 5, workingDirectory: root,
    });

    expect(titles(result.content[0].text)).toEqual(['Rare ops']);
  });

  it('registers wiki_lookup and the mode argument only when OMC_MEMORY_INDEX is on', () => {
    const names = (memoryIndex: boolean) => wikiToolsFor(false, memoryIndex).map(tool => tool.name);

    expect(names(false)).not.toContain('wiki_lookup');
    expect(names(true)).toContain('wiki_lookup');
    const queryTool = wikiToolsFor(false, true).find(tool => tool.name === 'wiki_query');
    expect(Object.keys(queryTool?.schema ?? {})).toContain('mode');
    expect(Object.keys(wikiQueryTool.schema)).not.toContain('mode');
  });
});

describe('memory index: age, origin weight and MMR ranking', () => {
  let root: string;
  let originalCwd: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    originalCwd = process.cwd();
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    process.env.OMC_MEMORY_INDEX = '1';
    root = realpathSync(mkdtempSync(join(tmpdir(), 'memory-index-c-')));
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

  const files = (text: string) => [...text.matchAll(/\*\*File:\*\* (\S+)/g)].map(m => m[1]);
  const query = (text: string, limit?: number) =>
    wikiQueryIndexTool.handler({ query: text, limit, workingDirectory: root });
  const DAY = 86_400_000;

  it('keeps the score of a decision written 400 days before the search, the same as one written that day', async () => {
    const NOW = Date.parse('2026-12-31T12:00:00Z');
    const page = (filename: string, day: string) => ({
      filename,
      frontmatter: {
        title: 'Rollout checklist', tags: [], created: day, updated: day, sources: [], links: [],
        category: 'reference' as const, confidence: 'medium' as const, schemaVersion: WIKI_SCHEMA_VERSION,
      },
      content: '\n# Rollout checklist\n\nRollout checklist for the billing service.\n',
    });
    writePage(root, page('a-old-checklist.md', '2025-11-26'));
    writePage(root, page('z-new-checklist.md', '2026-12-31'));

    const matches = (await searchMemoryWiki(root, 'rollout', { kinds: ['wiki'], limit: 5, now: NOW }))?.matches ?? [];
    const scoreOf = (file: string) => matches.find(match => match.doc.path.endsWith(file))?.score;

    expect(scoreOf('a-old-checklist.md')).toBeGreaterThan(0);
    expect(scoreOf('a-old-checklist.md')).toBe(scoreOf('z-new-checklist.md'));
  });

  it('lowers the score of a working note a year later, and keeps the score of a wiki page with the same text', async () => {
    const NOW = Date.parse('2026-12-31T12:00:00Z');
    const WRITTEN = Date.parse('2025-11-26T12:00:00Z');
    writePage(root, {
      filename: 'rollout-pnpm.md',
      frontmatter: {
        title: 'Rollout pnpm', tags: [], created: '2025-11-26', updated: '2025-11-26', sources: [], links: [],
        category: 'reference' as const, confidence: 'medium' as const, schemaVersion: WIKI_SCHEMA_VERSION,
      },
      content: '\n# Rollout pnpm\n\nRollout uses pnpm.\n',
    });
    await saveProjectMemory(root, {
      version: '1.0.0',
      lastScanned: NOW,
      projectRoot: root,
      techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
      build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
      conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
      structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
      customNotes: [{ timestamp: WRITTEN, source: 'manual', category: 'env', content: 'Rollout uses pnpm.' }],
      directoryMap: {},
      hotPaths: [],
      userDirectives: [],
    } as never);
    const scoreOf = async (kind: 'wiki' | 'note', now: number) =>
      (await searchMemoryWiki(root, 'rollout', { kinds: [kind], limit: 5, now }))?.matches[0]?.score;

    const pageWritten = await scoreOf('wiki', WRITTEN);
    const noteWritten = await scoreOf('note', WRITTEN);

    expect(pageWritten).toBeGreaterThan(0);
    expect(noteWritten).toBeGreaterThan(0);
    expect(await scoreOf('wiki', NOW)).toBe(pageWritten);
    expect(await scoreOf('note', NOW)).toBeLessThan(noteWritten ?? 0);
  });

  it('ranks an auto-captured page below an identical hand-written page, and an env weight can flip it', async () => {
    await wikiAddIndexTool.handler({ title: 'Hand notes', content: 'Cache eviction order.', workingDirectory: root });
    await wikiAddIndexTool.handler({
      title: 'Captured notes', content: 'Cache eviction order.', tags: ['auto-captured'], workingDirectory: root,
    });

    const byDefault = files((await query('eviction')).content[0].text);
    process.env.OMC_MEMORY_WEIGHT_UNKNOWN = '1.5';
    const withOverride = files((await query('eviction')).content[0].text);

    expect(byDefault[0]).toBe('hand-notes.md');
    expect(withOverride[0]).toBe('captured-notes.md');
  });

  it('keeps one of two near-identical pages and the different page at limit 2, and both near-identical pages with MMR off', async () => {
    await wikiAddIndexTool.handler({
      title: 'Retry backoff policy',
      content: 'Retry with exponential backoff and jitter for each outbound payment call made by the service.',
      workingDirectory: root,
    });
    await wikiAddIndexTool.handler({
      title: 'Retry backoff policies',
      content: 'Retry with exponential backoff and jitter for each outbound payment call made by this service.',
      workingDirectory: root,
    });
    await wikiAddIndexTool.handler({
      title: 'Retry budget',
      content: 'Retry budget limits how many retries a client may spend on outbound payment calls within each rolling window of traffic, so a slow dependency cannot multiply the load.',
      workingDirectory: root,
    });

    const backoff = (list: string[]) => list.filter(f => f.startsWith('retry-backoff-polic')).length;
    const withMmr = files((await query('retry', 2)).content[0].text);
    expect(withMmr).toHaveLength(2);
    expect(backoff(withMmr)).toBe(1);
    expect(withMmr.some(f => f.startsWith('retry-budget'))).toBe(true);

    process.env.OMC_MEMORY_MMR = '0';
    const withoutMmr = files((await query('retry', 2)).content[0].text);
    expect(backoff(withoutMmr)).toBe(2);
  });

  it('gives a manual note and a directive stated weight and a learned note inferred weight in the index', async () => {
    await saveProjectMemory(root, {
      version: '1.0.0',
      lastScanned: Date.now(),
      projectRoot: root,
      techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
      build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
      conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
      structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
      customNotes: [
        { timestamp: 1, source: 'manual', category: 'env', content: 'Use pnpm.' },
        { timestamp: 2, source: 'learned', category: 'env', content: 'Tests need Node 20.' },
      ],
      directoryMap: {},
      hotPaths: [],
      userDirectives: [{ timestamp: 3, directive: 'Keep the API stable', context: '', source: 'explicit', priority: 'high' }],
    } as never);

    const docs = await collectMemoryDocs(root);
    const origin = (id: string) => docs.find(doc => doc.id === id)?.origin;

    expect(origin('note:1')).toBe('stated');
    expect(origin('note:2')).toBe('inferred');
    expect(origin('directive:3')).toBe('stated');
  });

  it('takes the origin of a wiki page from its origin field, then its imported tag, then its auto-captured tag', async () => {
    const page = (filename: string, tags: string[], origin?: WikiPageFrontmatter['origin']) => writePage(root, {
      filename,
      frontmatter: {
        title: filename, tags, created: '2026-12-01', updated: '2026-12-01', sources: [], links: [],
        category: 'reference' as const, confidence: 'medium' as const, schemaVersion: WIKI_SCHEMA_VERSION,
        ...(origin ? { origin } : {}),
      },
      content: `\n# ${filename}\n\nCache eviction order.\n`,
    });
    page('imported-page.md', [], 'imported');
    page('tagged-import-page.md', ['imported']);
    page('tagged-owner-page.md', ['imported'], 'owner');
    page('agent-page.md', ['auto-captured'], 'agent');
    page('owner-page.md', [], 'owner');
    page('captured-page.md', ['auto-captured']);
    page('hand-page.md', []);

    const docs = await collectMemoryDocs(root);
    const origin = (id: string) => docs.find(doc => doc.id === id)?.origin;

    expect(origin('wiki:imported-page')).toBe('imported');
    expect(origin('wiki:tagged-import-page')).toBe('imported');
    expect(origin('wiki:tagged-owner-page')).toBe('stated');
    expect(origin('wiki:agent-page')).toBe('inferred');
    expect(origin('wiki:owner-page')).toBe('stated');
    expect(origin('wiki:captured-page')).toBe('unknown');
    expect(origin('wiki:hand-page')).toBe('stated');
  });

  it('rebuilds an index of the schema before the origin change, which stored an import as stated', async () => {
    writePage(root, {
      filename: 'imported-page.md',
      frontmatter: {
        title: 'Imported page', tags: [], created: '2026-12-01', updated: '2026-12-01', sources: [], links: [],
        category: 'reference' as const, confidence: 'medium' as const, schemaVersion: WIKI_SCHEMA_VERSION,
        origin: 'imported',
      },
      content: '\n# Imported page\n\nCache eviction order.\n',
    });
    expect((await searchMemoryWiki(root, 'eviction', { limit: 5 }))?.matches[0]?.doc.origin).toBe('imported');

    const previous = new Database(memoryIndexPath(root));
    previous.prepare("UPDATE documents SET origin = 'stated' WHERE id = ?").run('wiki:imported-page');
    previous.pragma('user_version = 11');
    previous.close();

    expect((await searchMemoryWiki(root, 'eviction', { limit: 5 }))?.matches[0]?.doc.origin).toBe('imported');
  });

  it('rebuilds when a page is replaced by a copy with an older mtime, though the file count and newest mtime are unchanged', async () => {
    const dated = (time: string) => ({
      title: '', tags: [], created: time, updated: time, sources: [], links: [], category: 'reference' as const,
      confidence: 'medium' as const, schemaVersion: WIKI_SCHEMA_VERSION,
    });
    const now = new Date().toISOString();
    const old = new Date(Date.now() - 3 * DAY).toISOString();
    writePage(root, {
      filename: 'a-page.md',
      frontmatter: { ...dated(old), title: 'Alpha page' },
      content: '\n# Alpha page\n\nOld wording.\n',
    });
    writePage(root, {
      filename: 'b-page.md',
      frontmatter: { ...dated(now), title: 'Beta page' },
      content: '\n# Beta page\n\nSteady.\n',
    });
    expect(files((await query('wording')).content[0].text)).toEqual(['a-page.md']);

    const aPath = join(root, '.omc', 'wiki', 'a-page.md');
    writeFileSync(aPath, serializePage({
      filename: 'a-page.md',
      frontmatter: { ...dated(old), title: 'Alpha page' },
      content: '\n# Alpha page\n\nRestored copy.\n',
    }));
    const past = new Date(Date.now() - 3 * DAY);
    utimesSync(aPath, past, past);

    expect(files((await query('restored')).content[0].text)).toEqual(['a-page.md']);
  });

  it('stops returning a directive once its expiry has passed, with no source file changing', async () => {
    const expiresAt = Date.now() + 60_000;
    await saveProjectMemory(root, {
      version: '1.0.0',
      lastScanned: Date.now(),
      projectRoot: root,
      techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
      build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
      conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
      structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
      customNotes: [],
      directoryMap: {},
      hotPaths: [],
      userDirectives: [{
        timestamp: 9, directive: 'Freeze deploys', context: 'release week', source: 'explicit', priority: 'high', expiresAt,
      }],
    } as never);
    const ids = async () => (await searchMemoryWiki(root, 'freeze', { kinds: ['directive'], limit: 5 }))?.matches
      .map(match => match.doc.id);
    expect(await ids()).toEqual(['directive:9']);

    vi.spyOn(Date, 'now').mockReturnValue(expiresAt + 1);

    expect(await ids()).toEqual([]);
    expect((await wikiReadIndexTool.handler({ id: 'directive:9', workingDirectory: root })).isError).toBe(true);
  });

  it('runs the next test on the real clock', () => {
    expect(vi.isMockFunction(Date.now)).toBe(false);
  });
});

describe('memory index: preview, citation and wiki_read by id', () => {
  let root: string;
  let originalCwd: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    originalCwd = process.cwd();
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    process.env.OMC_MEMORY_INDEX = '1';
    root = realpathSync(mkdtempSync(join(tmpdir(), 'memory-index-d-')));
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
    rmSync(root, { recursive: true, force: true });
  });

  it('previews a 2000-character page around a hit at its end and cites the file by its disk sha256', async () => {
    // 1993 characters of filler, a space, then the hit: the hit starts at offset 1994 and the page is 2000 long.
    const content = 'lorem ipsum '.repeat(200).slice(0, 1993) + ' needle';
    expect(content).toHaveLength(2000);
    writePage(root, {
      filename: 'long-page.md',
      frontmatter: {
        title: 'Long page', tags: [], created: new Date().toISOString(), updated: new Date().toISOString(),
        sources: [], links: [], category: 'reference', confidence: 'medium', schemaVersion: WIKI_SCHEMA_VERSION,
      },
      content,
    });
    const pageText = readFileSync(join(root, '.omc', 'wiki', 'long-page.md'));
    const diskSha = createHash('sha256').update(pageText).digest('hex');

    const result = await wikiQueryIndexTool.handler({ query: 'needle', workingDirectory: root });
    const text = result.content[0].text;

    expect(text).toContain('**Truncated:** true | **Full length:** 2000');
    const preview = /\*\*Preview:\*\* (.*)/.exec(text)?.[1] ?? '';
    expect(preview).toContain('needle');
    expect(preview.length).toBeLessThanOrEqual(502);
    const citation = JSON.parse(/\*\*Citation:\*\* (.*)/.exec(text)?.[1] ?? 'null');
    expect(citation.sha256).toBe(diskSha);
    expect(citation.path).toMatch(/long-page\.md$/);
    expect(citation.snippet.length).toBeLessThanOrEqual(480);
    expect(citation.snippet.startsWith('needle')).toBe(true);
    expect(citation.offset).toBe(1994);
  });

  it('reads a wiki page by id and a project note by its note id through wiki_read', async () => {
    await wikiAddIndexTool.handler({ title: 'Cache layer', content: 'Memoised reads.', workingDirectory: root });
    await saveProjectMemory(root, {
      version: '1.0.0',
      lastScanned: Date.now(),
      projectRoot: root,
      techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
      build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
      conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
      structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
      customNotes: [{ timestamp: 5, source: 'manual', category: 'env', content: 'Use pnpm.' }],
      directoryMap: {},
      hotPaths: [],
      userDirectives: [],
    } as never);

    const page = await wikiReadIndexTool.handler({ id: 'wiki:cache-layer', workingDirectory: root });
    const note = await wikiReadIndexTool.handler({ id: 'note:5', workingDirectory: root });
    const missing = await wikiReadIndexTool.handler({ id: 'note:999', workingDirectory: root });
    const neither = await wikiReadIndexTool.handler({ workingDirectory: root });

    expect(page.content[0].text).toContain('Memoised reads.');
    expect(note.content[0].text).toContain('Use pnpm.');
    expect(missing.isError).toBe(true);
    expect(neither.isError).toBe(true);
  });
});

/** Page for the about, origin and validity tests: a wiki page with the given frontmatter fields. */
const pageOf = (filename: string, title: string, content: string, extra: Partial<WikiPageFrontmatter>): WikiPage => ({
  filename,
  frontmatter: {
    title,
    tags: [],
    created: '2026-01-10T00:00:00.000Z',
    updated: '2026-01-10T00:00:00.000Z',
    sources: [],
    links: [],
    category: 'decision',
    confidence: 'high',
    schemaVersion: WIKI_SCHEMA_VERSION,
    ...extra,
  },
  content,
});

/** Stores the threshold a calibration gives for a model and dimension, where readModelThreshold reads it back. */
function storeThreshold(model: string, dimension: number, threshold: number): void {
  writeModelThreshold({
    model,
    dimension,
    pairsVersion: CALIBRATION_PAIRS.version,
    threshold,
    similarMin: 0.9,
    dissimilarMax: 0.1,
  });
}

describe('memory index: about, validity days, the previous schema and read-only search', () => {
  let root: string;
  let libraryHome: string;
  let originalCwd: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    originalCwd = process.cwd();
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    libraryHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-index-f-home-')));
    process.env.OMC_HOME = libraryHome;
    root = realpathSync(mkdtempSync(join(tmpdir(), 'memory-index-f-')));
    execFileSync('git', ['init', '-q'], { cwd: root });
    process.chdir(root);
    clearWorktreeCache();
    process.env.OMC_MEMORY_INDEX = '1';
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
    rmSync(libraryHome, { recursive: true, force: true });
  });

  const cache = () => pageOf('cache.md', 'Cache TTL', 'Cache entries live 60 seconds.', {
    origin: 'owner',
    about: ['src/cache.ts'],
    valid_from: '2026-03-04T10:00:00.000Z',
    valid_until: '2027-03-04',
  });
  const queue = () => pageOf('queue.md', 'Queue TTL', 'Queue entries live 60 seconds.', {
    origin: 'owner',
    about: ['src/queue.ts'],
  });

  /** A page of the read-only global library, written by hand under the temporary OMC_HOME. */
  function addLibraryPage(): void {
    const dir = join(libraryHome, 'global-memory', 'wiki');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'shared-cache.md'), serializePage({
      filename: 'shared-cache.md',
      frontmatter: {
        title: 'Shared cache', tags: [], created: new Date().toISOString(), updated: new Date().toISOString(),
        sources: [], links: [], category: 'reference', confidence: 'medium', schemaVersion: WIKI_SCHEMA_VERSION,
      },
      content: '\nShared cache entries live 60 seconds too.\n',
    }));
  }

  it('carries origin, about and validity days to each hit, and searches by about exactly', async () => {
    writePage(root, cache());
    writePage(root, queue());

    const matches = (await searchMemoryWiki(root, 'seconds', { limit: 5 }))?.matches ?? [];
    const hit = matches.find(match => match.doc.title === 'Cache TTL');

    expect(hit?.doc).toMatchObject({
      origin: 'stated',
      about: ['src/cache.ts'],
      validFrom: '2026-03-04',
      validUntil: '2027-03-04',
    });
    expect(matches.find(match => match.doc.title === 'Queue TTL')?.doc).toMatchObject({
      about: ['src/queue.ts'],
      validFrom: null,
      validUntil: null,
    });
    const about = await searchMemoryWiki(root, 'seconds', { limit: 5, about: ['src/cache.ts'] });
    expect(about?.matches.map(match => match.doc.title)).toEqual(['Cache TTL']);
    expect((await searchMemoryWiki(root, 'seconds', { limit: 5, about: ['src/Cache.ts'] }))?.matches).toEqual([]);
  });

  it('rebuilds an index of the previous schema, which has no about or validity columns', async () => {
    writePage(root, cache());
    expect((await searchMemoryWiki(root, 'seconds', { limit: 5 }))?.matches).toHaveLength(1);
    const previous = new Database(memoryIndexPath(root));
    previous.pragma('user_version = 10');
    previous.close();

    const match = (await searchMemoryWiki(root, 'seconds', { limit: 5 }))?.matches[0];

    expect(match?.doc.about).toEqual(['src/cache.ts']);
    const rebuilt = new Database(memoryIndexPath(root), { readonly: true });
    try {
      expect(rebuilt.pragma('user_version', { simple: true })).toBe(MEMORY_INDEX_SCHEMA_VERSION);
      expect((rebuilt.pragma('table_info(documents)') as Array<{ name: string }>).map(column => column.name))
        .toEqual(expect.arrayContaining(['about', 'valid_from', 'valid_until']));
    } finally {
      rebuilt.close();
    }
  });

  it('keeps a version 12 index that holds the words of type tags, and finds no page by such a word', async () => {
    writePage(root, pageOf('release-plan.md', 'Release plan', 'Gradual rollout through the regional gateway.', { tags: ['type:project'] }));
    expect((await searchMemoryWiki(root, 'rollout', { limit: 5 }))?.matches).toHaveLength(1);
    const previous = new Database(memoryIndexPath(root));
    previous.exec("UPDATE memory_fts SET tags = 'type project'");
    previous.close();

    expect((await searchMemoryWiki(root, 'project', { limit: 5 }))?.matches).toEqual([]);
    expect((await searchMemoryWiki(root, 'rollout', { limit: 5 }))?.matches.map(match => match.doc.title)).toEqual(['Release plan']);

    // The version 12 index is read as it is, not rebuilt: it still holds the words of the type tag.
    const kept = new Database(memoryIndexPath(root), { readonly: true });
    try {
      expect(kept.pragma('user_version', { simple: true })).toBe(12);
      const tags = (kept.prepare('SELECT tags FROM memory_fts').all() as Array<{ tags: string }>).map(row => row.tags);
      expect(tags).toEqual(['type project']);
    } finally {
      kept.close();
    }
  });

  it('readOnly reads an index in WAL mode and leaves its bytes as they are', async () => {
    writePage(root, cache());
    expect((await searchMemoryWiki(root, 'seconds', { limit: 5 }))?.matches).toHaveLength(1);
    const index = new Database(memoryIndexPath(root));
    index.pragma('journal_mode = WAL');
    index.close();
    const before = readFileSync(memoryIndexPath(root));

    const found = await searchMemoryWiki(root, 'seconds', { limit: 5, readOnly: true });
    const none = await searchMemoryWiki(root, 'zzqxw', { limit: 5, readOnly: true });

    expect(found?.matches.map(match => match.doc.title)).toEqual(['Cache TTL']);
    expect(none?.matches).toEqual([]);
    expect(readFileSync(memoryIndexPath(root)).equals(before)).toBe(true);
  });

  it('readOnly on a project with no index creates neither the index nor its folder', async () => {
    writePage(root, cache());

    const result = await searchMemoryWiki(root, 'seconds', { limit: 5, readOnly: true });

    expect(result).toEqual({ matches: [], vectorPaused: false, searched: 0, meaningMin: null });
    expect(existsSync(dirname(memoryIndexPath(root)))).toBe(false);
  });

  it('readOnly on a project whose index data is damaged gives null, not the pages of the library alone', async () => {
    addLibraryPage();
    writePage(root, cache());
    expect((await searchMemoryWiki(root, 'seconds', { limit: 5, scopes: ['project', 'global'] }))?.matches.map(match => match.doc.title))
      .toEqual(expect.arrayContaining(['Cache TTL', 'Shared cache']));
    damageDocumentsPage(memoryIndexPath(root));

    expect(await searchMemoryWiki(root, 'seconds', { limit: 5, scopes: ['project', 'global'], readOnly: true })).toBeNull();
  });

  it('asks the endpoint for the query vector once when a damaged project index is built again', async () => {
    const queries: string[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const { input } = JSON.parse(body) as { input: string[] };
        if (input.length === 1 && input[0] === 'seconds') queries.push(input[0]);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0, 0] })) }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    process.env.OMC_EMBED_URL = `http://127.0.0.1:${port}`;
    process.env.OMC_EMBED_MODEL = 'model-one';
    try {
      writePage(root, cache());
      const options = { limit: 5, scopes: ['project' as const], egress: memoryEgress(root, root) };
      expect(await searchMemoryWiki(root, 'seconds', options)).not.toBeNull();
      damageDocumentsPage(memoryIndexPath(root));
      // The vector lock is held, so the fill does not run and the search finds the damage itself and builds the index again.
      const holder = acquireFileLockSync(`${memoryIndexPath(root)}.vectors.lock`);
      queries.length = 0;
      try {
        const result = await searchMemoryWiki(root, 'seconds', options);
        expect(result?.queryVectorFailed).toBeUndefined();
        expect(result?.matches.length).toBeGreaterThan(0);
      } finally {
        if (holder) releaseFileLockSync(holder);
      }
      expect(queries).toHaveLength(1);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('a damaged project index that another process holds busy gives null, not the pages of the library alone', async () => {
    addLibraryPage();
    writePage(root, cache());
    expect((await searchMemoryWiki(root, 'seconds', { limit: 5, scopes: ['project', 'global'] }))?.matches.map(match => match.doc.title))
      .toEqual(expect.arrayContaining(['Cache TTL', 'Shared cache']));
    damageDocumentsPage(memoryIndexPath(root));
    const holder = acquireFileLockSync(`${memoryIndexPath(root)}.build.lock`);
    expect(holder).not.toBeNull();
    try {
      // Its build cannot take the lock within the search's wait, so the damaged index is not built again and the search gives null.
      expect(await searchMemoryWiki(root, 'seconds', { limit: 5, scopes: ['project', 'global'] })).toBeNull();
    } finally {
      if (holder) releaseFileLockSync(holder);
    }
  });
});

describe('memory index: vectors behind OMC_EMBED_URL', () => {
  let root: string;
  let originalCwd: string;
  let omcHome: string;
  let server: Server;
  let url: string;
  let requests: number;
  let failing: boolean;
  let attempts: number;
  let longestInput: number;
  let refusedRequests: number;
  let sentTexts: string[];
  let wideVectors: boolean;
  const saved: Record<string, string | undefined> = {};
  /** A text containing this marker is refused with HTTP 400, as an endpoint does for an input it cannot take. */
  const REFUSED_TEXT = 'REFUSED-TEXT';

  /** Deterministic vectors: text about a rollout sits near the query word "canary"; anything else is far. */
  function vectorFor(text: string): number[] {
    if (/rollout/i.test(text)) return [1, 0, 0];
    if (/canary/i.test(text)) return [0.9, 0.1, 0];
    return [0, 1, 0];
  }

  beforeEach(async () => {
    originalCwd = process.cwd();
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    requests = 0;
    attempts = 0;
    longestInput = 0;
    refusedRequests = 0;
    sentTexts = [];
    wideVectors = false;
    failing = false;
    server = createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        attempts++;
        if (failing) {
          res.writeHead(500, { 'content-type': 'text/plain' });
          res.end('overloaded');
          return;
        }
        requests++;
        const { input } = JSON.parse(body) as { input: string[] };
        sentTexts.push(...input);
        if (input.some(text => text.includes(REFUSED_TEXT))) {
          refusedRequests++;
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end('{"error":"input is too long"}');
          return;
        }
        longestInput = Math.max(longestInput, ...input.map(text => text.length));
        const data = input.map((text, index) => ({ index, embedding: wideVectors ? [...vectorFor(text), 0] : vectorFor(text) }));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    process.env.OMC_MEMORY_INDEX = '1';
    process.env.OMC_EMBED_URL = url;
    process.env.OMC_EMBED_MODEL = 'model-one';
    omcHome = realpathSync(mkdtempSync(join(tmpdir(), 'memory-index-e-home-')));
    process.env.OMC_HOME = join(omcHome, 'omc');
    storeThreshold('model-one', 3, 0.5);
    root = realpathSync(mkdtempSync(join(tmpdir(), 'memory-index-e-')));
    execFileSync('git', ['init', '-q'], { cwd: root });
    process.chdir(root);
    clearWorktreeCache();
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    clearWorktreeCache();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(omcHome, { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  const titles = (text: string) => [...text.matchAll(/^### \d+\. (.*?) \(/gm)].map(m => m[1]);
  const addPages = async () => {
    await wikiAddIndexTool.handler({ title: 'Release plan', content: 'Gradual rollout through the regional gateway.', workingDirectory: root });
    await wikiAddIndexTool.handler({ title: 'Lunch menu', content: 'Soup and bread.', workingDirectory: root });
  };

  it('a vector makes a hit on its own only when the model has a calibrated threshold', async () => {
    await addPages();
    rmSync(thresholdStorePath(), { force: true });

    const uncalibrated = await searchMemoryWiki(root, 'canary', { limit: 5, egress: memoryEgress(root, root) });
    expect(uncalibrated?.matches).toEqual([]);

    storeThreshold('model-one', 3, 0.5);
    const calibrated = await searchMemoryWiki(root, 'canary', { limit: 5, egress: memoryEgress(root, root) });
    expect(calibrated?.matches[0]?.doc.title).toBe('Release plan');
    expect(calibrated?.matches[0]?.reasons).toMatchObject({ words: [], fragments: [] });
  });

  it('a threshold of another model or of another dimension gives a vector alone no hit', async () => {
    await addPages();
    rmSync(thresholdStorePath(), { force: true });
    storeThreshold('model-two', 3, 0.5);
    storeThreshold('model-one', 8, 0.5);

    const result = await searchMemoryWiki(root, 'canary', { limit: 5, egress: memoryEgress(root, root) });

    expect(result?.matches).toEqual([]);
  });

  it('meaningMin raises the similarity a vector needs, so a search can ask for more than the calibrated threshold', async () => {
    await addPages();
    const egress = memoryEgress(root, root);

    expect((await searchMemoryWiki(root, 'canary', { limit: 5, egress }))?.matches[0]?.doc.title).toBe('Release plan');
    expect((await searchMemoryWiki(root, 'canary', { limit: 5, egress, meaningMin: 0.999 }))?.matches).toEqual([]);
  });

  it('a vector alone makes no hit in the all-words mode', async () => {
    await addPages();

    const result = await searchMemoryWiki(root, 'canary', { limit: 5, mode: 'all', egress: memoryEgress(root, root) });

    expect(result?.matches).toEqual([]);
  });

  it('puts the page whose body has the query word before the page close in meaning, at limit 1', async () => {
    await addPages();
    await wikiAddIndexTool.handler({ title: 'Deploy checklist', content: 'Canary deploy checklist.', workingDirectory: root });

    const result = await searchMemoryWiki(root, 'canary', { limit: 1, egress: memoryEgress(root, root) });

    expect(result?.matches.map(match => match.doc.title)).toEqual(['Deploy checklist']);
  });

  it('keeps the page whose body has the query word first among three results, ahead of the page close in meaning', async () => {
    await addPages();
    await wikiAddIndexTool.handler({ title: 'Deploy checklist', content: 'Canary deploy checklist.', workingDirectory: root });

    const result = await searchMemoryWiki(root, 'canary', { limit: 3, egress: memoryEgress(root, root) });

    expect(result?.matches.map(match => match.doc.title)).toEqual(['Deploy checklist', 'Release plan']);
  });

  it('keeps the page whose body has the query word first at limit 1 when the origin weight is low', async () => {
    process.env.OMC_MEMORY_WEIGHT_STATED = '0.01';
    await addPages();
    await wikiAddIndexTool.handler({ title: 'Deploy checklist', content: 'Canary deploy checklist.', workingDirectory: root });

    const result = await searchMemoryWiki(root, 'canary', { limit: 1, egress: memoryEgress(root, root) });

    expect(result?.matches.map(match => match.doc.title)).toEqual(['Deploy checklist']);
  });

  it('memoryVectorState reads an index in WAL mode and leaves its bytes as they are', async () => {
    await addPages();
    await searchMemoryWiki(root, 'rollout', { limit: 5, egress: memoryEgress(root, root) });
    const index = new Database(memoryIndexPath(root));
    index.pragma('journal_mode = WAL');
    index.close();
    const before = readFileSync(memoryIndexPath(root));

    expect(memoryVectorState(root, memoryEgress(root, root))).toEqual({ state: 'ok', model: 'model-one', configuredModel: 'model-one' });
    expect(readFileSync(memoryIndexPath(root)).equals(before)).toBe(true);
  });

  it('finds a page by a close vector when the query shares no word with it', async () => {
    await addPages();

    const result = await wikiQueryIndexTool.handler({ query: 'canary', workingDirectory: root });

    expect(titles(result.content[0].text)[0]).toBe('Release plan');
  });

  // Runs before the tests that make the endpoint fail: the one warning per process is spent here.
  it('answers with keyword results only, and warns once per process, when the endpoint answers 500', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    failing = true;
    await addPages();

    const keyword = await wikiQueryIndexTool.handler({ query: 'rollout', workingDirectory: root });
    const vector = await wikiQueryIndexTool.handler({ query: 'canary', workingDirectory: root });

    expect(titles(keyword.content[0].text)).toEqual(['Release plan']);
    expect(vector.content[0].text).toContain('No wiki pages match "canary".');
    expect(vector.content[0].text).not.toContain('vector_paused');
    const lines = warn.mock.calls.map(call => String(call[0])).filter(line => line.includes('embedding'));
    expect(lines).toHaveLength(1);
  });

  it('with the endpoint down, a calibrated search still answers with the words of the query', async () => {
    failing = true;
    await addPages();

    const words = await searchMemoryWiki(root, 'rollout', { limit: 5, egress: memoryEgress(root, root) });
    const vector = await searchMemoryWiki(root, 'canary', { limit: 5, egress: memoryEgress(root, root) });

    expect(words?.matches.map(match => match.doc.title)).toEqual(['Release plan']);
    expect(vector?.matches).toEqual([]);
  });

  it('fills the vectors of an index built while the endpoint failed, once the endpoint answers again', async () => {
    failing = true;
    await addPages();
    await wikiQueryIndexTool.handler({ query: 'rollout', workingDirectory: root });
    failing = false;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60_000);

    const result = await wikiQueryIndexTool.handler({ query: 'canary', workingDirectory: root });

    expect(titles(result.content[0].text)[0]).toBe('Release plan');
  });

  it('localOnly makes no request to the vector service, while building the index or answering the query', async () => {
    await addPages();
    const before = attempts;

    const local = await searchMemoryWiki(root, 'canary', { limit: 5, localOnly: true, egress: memoryEgress(root, root) });

    // 'canary' shares no word with a page: only a vector would find it, and none is asked for.
    expect(local?.matches).toEqual([]);
    expect(attempts).toBe(before);

    const vector = await searchMemoryWiki(root, 'canary', { limit: 5, egress: memoryEgress(root, root) });

    expect(vector?.matches[0]?.doc.title).toBe('Release plan');
    expect(attempts).toBeGreaterThan(before);
  });

  it('fills the vectors of an index built before OMC_EMBED_URL was set', async () => {
    delete process.env.OMC_EMBED_URL;
    delete process.env.OMC_EMBED_MODEL;
    await addPages();
    await wikiQueryIndexTool.handler({ query: 'rollout', workingDirectory: root });
    process.env.OMC_EMBED_URL = url;
    process.env.OMC_EMBED_MODEL = 'model-one';

    const result = await wikiQueryIndexTool.handler({ query: 'canary', workingDirectory: root });

    expect(titles(result.content[0].text)[0]).toBe('Release plan');
  });

  it('skips the one text the endpoint refuses with 400, fills the other vectors, and does not send that text again', async () => {
    await addPages();
    await wikiAddIndexTool.handler({ title: 'Refused page', content: `${REFUSED_TEXT} Gradual notes.`, workingDirectory: root });

    const result = await wikiQueryIndexTool.handler({ query: 'canary', workingDirectory: root });

    expect(titles(result.content[0].text)[0]).toBe('Release plan');
    const refusedSoFar = refusedRequests;
    expect(refusedSoFar).toBeGreaterThan(0);

    await wikiQueryIndexTool.handler({ query: 'rollout', workingDirectory: root });

    expect(refusedRequests).toBe(refusedSoFar);
  });

  it('records a text the endpoint refuses alone as rejected, without pausing the endpoint', async () => {
    await addPages();
    await wikiQueryIndexTool.handler({ query: 'rollout', workingDirectory: root });
    await wikiAddIndexTool.handler({ title: 'Refused page', content: `${REFUSED_TEXT} Gradual notes.`, workingDirectory: root });

    const result = await wikiQueryIndexTool.handler({ query: 'canary', workingDirectory: root });

    expect(titles(result.content[0].text)[0]).toBe('Release plan');
    expect(result.content[0].text).not.toContain('vector_paused');
    const refusedSoFar = refusedRequests;
    expect(refusedSoFar).toBeGreaterThan(0);

    await wikiQueryIndexTool.handler({ query: 'rollout', workingDirectory: root });

    expect(refusedRequests).toBe(refusedSoFar);
  });

  it('drops the vectors of texts no page holds only when they outnumber the pages', async () => {
    const orphanVectors = (): number => {
      const db = new Database(memoryIndexPath(root), { readonly: true });
      try {
        return (db.prepare('SELECT COUNT(*) AS n FROM vectors WHERE text_sha256 NOT IN (SELECT text_sha256 FROM documents)').get() as { n: number }).n;
      } finally {
        db.close();
      }
    };
    // wiki_ingest appends to a page, so each rewrite leaves the vector of its old text without a page.
    const rewrite = (title: string, content: string) => wikiIngestIndexTool.handler({
      title, content, tags: [], category: 'reference', workingDirectory: root,
    });
    await addPages();
    await wikiQueryIndexTool.handler({ query: 'rollout', workingDirectory: root });

    // One orphan does not outnumber the two pages, so it stays.
    await rewrite('Release plan', 'Canary notes.');
    await wikiQueryIndexTool.handler({ query: 'canary', workingDirectory: root });
    expect(orphanVectors()).toBe(1);

    // Two orphans do not outnumber the two pages either.
    await rewrite('Lunch menu', 'Pasta.');
    await wikiQueryIndexTool.handler({ query: 'canary', workingDirectory: root });
    expect(orphanVectors()).toBe(2);

    // Three orphans outnumber the two pages: they are dropped, and the texts the pages hold now keep their vectors.
    await rewrite('Release plan', 'More canary notes.');
    await wikiQueryIndexTool.handler({ query: 'canary', workingDirectory: root });
    expect(orphanVectors()).toBe(0);
  });

  it('sends at most 6000 characters of each text to the endpoint', async () => {
    await wikiAddIndexTool.handler({ title: 'Long runbook', content: 'rollout '.repeat(5000), workingDirectory: root });

    await wikiQueryIndexTool.handler({ query: 'canary', workingDirectory: root });

    expect(longestInput).toBeGreaterThan(0);
    expect(longestInput).toBeLessThanOrEqual(6000);
  });

  it('sends no page text to the endpoint when only the type tag of the page changes', async () => {
    const body = 'Gradual rollout through the regional gateway.';
    writePage(root, pageOf('release-plan.md', 'Release plan', body, { tags: ['type:project'] }));
    await wikiQueryIndexTool.handler({ query: 'rollout', workingDirectory: root });
    expect(sentTexts.some(text => text.includes('Release plan'))).toBe(true);
    const sentBefore = sentTexts.length;

    writePage(root, pageOf('release-plan.md', 'Release plan', body, { tags: ['type:reference'] }));
    await wikiQueryIndexTool.handler({ query: 'rollout', workingDirectory: root });

    expect(sentTexts.slice(sentBefore).some(text => text.includes('Release plan'))).toBe(false);
  });

  it('reports a query whose vector the endpoint failed to compute', async () => {
    failing = true;
    await addPages();

    const search = await searchMemoryWiki(root, 'canary', { limit: 5, egress: memoryEgress(root, root) });

    expect(attempts).toBeGreaterThan(0);
    expect(search?.queryVectorFailed).toBe(true);
  });

  it('does not report a query vector when the endpoint answers it', async () => {
    await addPages();

    const search = await searchMemoryWiki(root, 'canary', { limit: 5, egress: memoryEgress(root, root) });

    expect(search).not.toHaveProperty('queryVectorFailed');
  });

  it('builds a project index again when its data is damaged under the vectors, and still answers', async () => {
    await addPages();
    await wikiQueryIndexTool.handler({ query: 'rollout', workingDirectory: root });
    damageDocumentsPage(memoryIndexPath(root));

    const search = await searchMemoryWiki(root, 'rollout', { limit: 5, scopes: ['project'], egress: memoryEgress(root, root) });

    expect(search?.matches.map(match => match.doc.title)).toEqual(['Release plan']);
  });

  it('does not report a query vector when no endpoint is configured', async () => {
    delete process.env.OMC_EMBED_URL;
    await addPages();

    const search = await searchMemoryWiki(root, 'canary', { limit: 5 });

    expect(search).not.toHaveProperty('queryVectorFailed');
  });

  it('does not report a query vector while vector search is paused, and calls no endpoint', async () => {
    await addPages();
    await wikiQueryIndexTool.handler({ query: 'rollout', workingDirectory: root });
    process.env.OMC_EMBED_MODEL = 'model-two';
    failing = true;
    const before = attempts;

    const search = await searchMemoryWiki(root, 'canary', { limit: 5, egress: memoryEgress(root, root) });

    expect(search?.vectorPaused).toBe(true);
    expect(search).not.toHaveProperty('queryVectorFailed');
    expect(attempts).toBe(before);
  });

  it('does not call a failing endpoint again within the retry window, so queries do not each wait for it', async () => {
    failing = true;
    await addPages();
    await wikiQueryIndexTool.handler({ query: 'rollout', workingDirectory: root });
    const afterFirst = attempts;

    await wikiQueryIndexTool.handler({ query: 'rollout', workingDirectory: root });
    await wikiQueryIndexTool.handler({ query: 'canary', workingDirectory: root });

    expect(afterFirst).toBeGreaterThan(0);
    expect(attempts).toBe(afterFirst);
  });

  it('says in the tool description that vectors are used when the endpoint is configured', () => {
    const description = (vectors: boolean) =>
      wikiToolsFor(false, true, vectors).find(tool => tool.name === 'wiki_query')?.description ?? '';

    expect(description(true)).not.toContain('NO vector embeddings');
    expect(description(false)).toContain('NO vector embeddings');
  });

  it('reports vector_paused after the model changes, and keyword search keeps working', async () => {
    await addPages();
    await wikiQueryIndexTool.handler({ query: 'rollout', workingDirectory: root });
    const before = requests;

    process.env.OMC_EMBED_MODEL = 'model-two';
    const paused = await wikiQueryIndexTool.handler({ query: 'canary', workingDirectory: root });
    const keyword = await wikiQueryIndexTool.handler({ query: 'rollout', workingDirectory: root });

    expect(paused.content[0].text).toContain('vector_paused: true');
    expect(requests).toBe(before);
    expect(titles(keyword.content[0].text)).toEqual(['Release plan']);
  });

  it('keeps vector search paused after the endpoint changes the vector size, and stops calling it', async () => {
    await addPages();
    await wikiQueryIndexTool.handler({ query: 'rollout', workingDirectory: root });
    wideVectors = true;
    await wikiAddIndexTool.handler({ title: 'Canary notes', content: 'Canary runbook.', workingDirectory: root });

    const first = await wikiQueryIndexTool.handler({ query: 'zzzqqq', workingDirectory: root });
    const sent = requests;
    const second = await wikiQueryIndexTool.handler({ query: 'zzzqqq', workingDirectory: root });

    expect(first.content[0].text).toContain('vector_paused: true');
    expect(second.content[0].text).toContain('vector_paused: true');
    expect(requests).toBe(sent);
    expect(memoryVectorState(root, memoryEgress(root, root)).state).toBe('paused');
  });

  it('uses keyword search only, with a warning, when OMC_EMBED_URL is not https or loopback', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    process.env.OMC_EMBED_URL = 'http://example.com:8080';
    await addPages();

    const result = await wikiQueryIndexTool.handler({ query: 'rollout', workingDirectory: root });

    expect(titles(result.content[0].text)).toEqual(['Release plan']);
    expect(requests).toBe(0);
    expect(warn.mock.calls.map(call => String(call[0])).some(line => line.includes('https'))).toBe(true);
  });

  it('sends nothing to the endpoint in an off-record session, and answers from keyword search alone', async () => {
    const session = 'session-off-record-memory';
    process.env.OMC_OFF_RECORD = '1';
    process.env.OMC_JEV_LOG_DIR = join(root, 'jev-logs');
    process.env.CLAUDE_CODE_SESSION_ID = session;
    setOffRecord({ sessionId: session, offRecord: true });

    await addPages();
    const keyword = await wikiQueryIndexTool.handler({ query: 'rollout', workingDirectory: root });
    const vector = await wikiQueryIndexTool.handler({ query: 'canary', workingDirectory: root });

    expect(attempts).toBe(0);
    expect(titles(keyword.content[0].text)).toEqual(['Release plan']);
    expect(vector.content[0].text).toContain('No wiki pages match "canary".');
    expect(vector.content[0].text).not.toContain('vector_paused');
    expect(memoryVectorState(root, memoryEgress(root, root)).state).toBe('off');

    // Control: once the session is on record again, the same endpoint is called and the vector finds the page.
    setOffRecord({ sessionId: session, offRecord: false });
    const onRecord = await wikiQueryIndexTool.handler({ query: 'canary', workingDirectory: root });

    expect(attempts).toBeGreaterThan(0);
    expect(titles(onRecord.content[0].text)[0]).toBe('Release plan');
  });
});

describe('memory index: scopes project, global and project-tagged', () => {
  let root: string;
  let globalHome: string;
  let originalCwd: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    originalCwd = process.cwd();
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    process.env.OMC_MEMORY_INDEX = '1';
    globalHome = realpathSync(mkdtempSync(join(tmpdir(), 'memory-index-g-home-')));
    process.env.OMC_HOME = globalHome;
    root = realpathSync(mkdtempSync(join(tmpdir(), 'memory-index-g-')));
    execFileSync('git', ['init', '-q'], { cwd: root });
    process.chdir(root);
    clearWorktreeCache();
    writePage(root, {
      filename: 'project-note.md',
      frontmatter: {
        title: 'Project note', tags: [], created: new Date().toISOString(), updated: new Date().toISOString(),
        sources: [], links: [], category: 'reference', confidence: 'medium', schemaVersion: WIKI_SCHEMA_VERSION,
      },
      content: '\nLocal deploy steps for this repository.\n',
    });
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
    rmSync(globalHome, { recursive: true, force: true });
  });

  /** A page in the global library, written by hand: the library is read-only for OMC. */
  function addGlobalPage(filename: string, title: string, body: string, lifecycle?: 'withdrawn'): void {
    const dir = join(globalHome, 'global-memory', 'wiki');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, filename), serializePage({
      filename,
      frontmatter: {
        title, tags: [], created: new Date().toISOString(), updated: new Date().toISOString(),
        sources: [], links: [], category: 'reference', confidence: 'medium', schemaVersion: WIKI_SCHEMA_VERSION,
        ...(lifecycle ? { lifecycle } : {}),
      },
      content: `\n${body}\n`,
    }));
  }

  const files = (text: string) => [...text.matchAll(/\*\*File:\*\* (\S+)/g)].map(m => m[1]);
  const query = (text: string) => wikiQueryIndexTool.handler({ query: text, workingDirectory: root });

  it('finds a global-library page with project-tagged, and does not find it with project', async () => {
    addGlobalPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');

    process.env.OMC_MEMORY_SCOPE = 'project-tagged';
    expect(files((await query('gateway')).content[0].text)).toEqual(['shared-runbook.md']);

    process.env.OMC_MEMORY_SCOPE = 'project';
    expect((await query('gateway')).content[0].text).toContain('No wiki pages match "gateway".');
    delete process.env.OMC_MEMORY_SCOPE;
    expect((await query('gateway')).content[0].text).toContain('No wiki pages match "gateway".');
  });

  it('with global, returns only the library page; the project page is left out', async () => {
    addGlobalPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');
    process.env.OMC_MEMORY_SCOPE = 'global';

    expect(files((await query('gateway')).content[0].text)).toEqual(['shared-runbook.md']);
    expect((await query('deploy')).content[0].text).toContain('No wiki pages match "deploy".');
  });

  it('sees a library page added after the index was built, because the library index has its own fingerprint', async () => {
    process.env.OMC_MEMORY_SCOPE = 'project-tagged';
    expect((await query('gateway')).content[0].text).toContain('No wiki pages match "gateway".');

    addGlobalPage('late-runbook.md', 'Late runbook', 'The gateway was moved to the new cluster.');

    expect(files((await query('gateway')).content[0].text)).toEqual(['late-runbook.md']);
  });

  it('updates the project index in place: the file keeps its identity when a page is added', async () => {
    process.env.OMC_MEMORY_SCOPE = 'project';
    await query('zzzunmatched');
    const before = statSync(memoryIndexPath(root)).ino;

    await wikiAddTool.handler({ title: 'Second deploy', content: 'Deploy notes for the second service.', workingDirectory: root });

    expect((await query('second')).content[0].text).toContain('Second deploy');
    expect(statSync(memoryIndexPath(root)).ino).toBe(before);
  });

  it('leaves a withdrawn library page out of the index with the history switch on', async () => {
    addGlobalPage('retired-runbook.md', 'Retired runbook', 'The gateway token was rotated monthly.', 'withdrawn');
    addGlobalPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');
    process.env.OMC_MEMORY_SCOPE = 'global';
    process.env.OMC_WIKI_HISTORY = '1';

    expect(files((await query('gateway')).content[0].text)).toEqual(['shared-runbook.md']);
    const ids = (await collectMemoryDocs(root)).map(doc => doc.id);
    expect(ids).toContain('global:shared-runbook');
    expect(ids).not.toContain('global:retired-runbook');
  });

  it('a project memory note with a time Date cannot show keeps the project and library pages in the answer', async () => {
    addGlobalPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');
    await wikiAddTool.handler({ title: 'Gateway runbook', content: 'The project gateway runs on port 8443.', workingDirectory: root });
    await saveProjectMemory(root, {
      version: '1.0.0',
      lastScanned: Date.now(),
      projectRoot: root,
      techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
      build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
      conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
      structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
      customNotes: [{ timestamp: 1e20, source: 'manual', category: 'env', content: 'The gateway note has a time no Date holds.' }],
      directoryMap: {},
      hotPaths: [],
      userDirectives: [],
    } as never);

    const result = await searchMemoryWiki(root, 'gateway', { kinds: ['wiki', 'note'], limit: 5, scopes: ['project', 'global'] });

    expect(result?.unanswered).toBeUndefined();
    expect(result?.matches.map(match => match.doc.title)).toEqual(expect.arrayContaining(['Gateway runbook', 'Shared runbook']));
  });
});

describe('memory index: the history switch decides which pages are active', () => {
  let root: string;
  let originalCwd: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    originalCwd = process.cwd();
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    process.env.OMC_MEMORY_INDEX = '1';
    root = realpathSync(mkdtempSync(join(tmpdir(), 'memory-index-h-')));
    execFileSync('git', ['init', '-q'], { cwd: root });
    process.chdir(root);
    clearWorktreeCache();
    writePage(root, {
      filename: 'refund-rate.md',
      frontmatter: {
        title: 'Refund rate', tags: [], created: new Date().toISOString(), updated: new Date().toISOString(),
        sources: [], links: [], category: 'reference', confidence: 'medium', schemaVersion: WIKI_SCHEMA_VERSION,
        lifecycle: 'withdrawn',
      },
      content: '\nThe refund rate was set at four percent.\n',
    });
  });

  afterEach(() => {
    process.chdir(originalCwd);
    clearWorktreeCache();
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(root, { recursive: true, force: true });
  });

  const titles = (text: string) => [...text.matchAll(/^### \d+\. (.*?) \(/gm)].map(m => m[1]);
  const search = (text: string) => wikiQueryIndexTool.handler({ query: text, workingDirectory: root });

  it('never serves a withdrawn page, with the history switch on or off', async () => {
    // A withdrawn page is not active whatever the history switch says (isActivePage), so the index never holds it.
    expect(titles((await search('refund')).content[0].text)).toEqual([]);

    process.env.OMC_WIKI_HISTORY = '1';
    expect(titles((await search('refund')).content[0].text)).toEqual([]);

    delete process.env.OMC_WIKI_HISTORY;
    expect(titles((await search('refund')).content[0].text)).toEqual([]);
  });
});

describe('memory index: readOnly, now, refreshIndex and the memory location', () => {
  const DAY = 86_400_000;
  const ENV_AND_HOME = [...ENV_KEYS, 'HOME', 'USERPROFILE'] as const;
  let root: string;
  let home: string;
  let originalCwd: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    originalCwd = process.cwd();
    for (const key of ENV_AND_HOME) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    home = realpathSync(mkdtempSync(join(tmpdir(), 'memory-index-loc-home-')));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    root = realpathSync(mkdtempSync(join(tmpdir(), 'memory-index-loc-')));
    execFileSync('git', ['init', '-q'], { cwd: root });
    process.chdir(root);
    clearWorktreeCache();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    clearWorktreeCache();
    for (const key of ENV_AND_HOME) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  const add = (title: string, content: string, workingDirectory = root) => wikiAddTool.handler({ title, content, workingDirectory });
  const EMPTY = { matches: [], vectorPaused: false, searched: 0, meaningMin: null };

  it('readOnly answers empty and creates no index when there is none', async () => {
    process.env.OMC_MEMORY_INDEX = '1';
    await add('Deploy', 'Blue green deploy.');

    const result = await searchMemoryWiki(root, 'deploy', { limit: 5, readOnly: true });

    expect(result).toEqual(EMPTY);
    expect(existsSync(memoryIndexPath(root))).toBe(false);
  });

  it('readOnly searches the index on disk as it is: a later page is not in it, and the file keeps its bytes', async () => {
    process.env.OMC_MEMORY_INDEX = '1';
    await add('Deploy', 'Blue green deploy.');
    expect((await searchMemoryWiki(root, 'deploy', { limit: 5 }))?.matches).toHaveLength(1);
    const bytes = readFileSync(memoryIndexPath(root));
    await add('Rollback', 'Deploy rollback plan.');

    const stale = await searchMemoryWiki(root, 'rollback', { limit: 5, readOnly: true });

    expect(stale?.matches).toEqual([]);
    expect(readFileSync(memoryIndexPath(root)).equals(bytes)).toBe(true);
    expect((await searchMemoryWiki(root, 'rollback', { limit: 5 }))?.matches).toHaveLength(1);
  });

  it('refreshIndex builds the index of a root', async () => {
    process.env.OMC_MEMORY_INDEX = '1';
    await add('Deploy', 'Blue green deploy.');

    await refreshIndex(root);

    expect(existsSync(memoryIndexPath(root))).toBe(true);
  });

  it('refreshIndex builds the library index too when the scope asks for the library', async () => {
    process.env.OMC_MEMORY_INDEX = '1';
    process.env.OMC_HOME = join(home, 'omc');
    const libraryDir = join(home, 'omc', 'global-memory', 'wiki');
    mkdirSync(libraryDir, { recursive: true });
    writeFileSync(join(libraryDir, 'shared.md'), serializePage({
      filename: 'shared.md',
      frontmatter: {
        title: 'Shared runbook', tags: [], created: '2027-01-01T00:00:00.000Z', updated: '2027-01-01T00:00:00.000Z',
        sources: [], links: [], category: 'reference', confidence: 'medium', schemaVersion: WIKI_SCHEMA_VERSION,
      },
      content: '\nRotate the shared gateway token quarterly.\n',
    }));
    await add('Deploy', 'Blue green deploy.');

    await refreshIndex(root);
    expect(existsSync(globalIndexPath())).toBe(false);

    process.env.OMC_MEMORY_SCOPE = 'project-tagged';
    await refreshIndex(root);

    expect(existsSync(globalIndexPath())).toBe(true);
    const found = await searchMemoryWiki(root, 'gateway', { limit: 5, readOnly: true });
    expect(found?.matches.map(match => match.doc.title)).toEqual(['Shared runbook']);
  });

  it('reads age at now: a wiki page keeps its score a half-life later, the same as when it was written', async () => {
    process.env.OMC_MEMORY_INDEX = '1';
    const updated = Date.parse('2026-01-01T00:00:00.000Z');
    writePage(root, {
      filename: 'deploy.md',
      frontmatter: {
        title: 'Deploy', tags: [], created: new Date(updated).toISOString(), updated: new Date(updated).toISOString(),
        sources: [], links: [], category: 'reference', confidence: 'medium', schemaVersion: WIKI_SCHEMA_VERSION,
      },
      content: '\nBlue green deploy.\n',
    });
    const scoreAt = async (now: number) => (await searchMemoryWiki(root, 'deploy', { limit: 5, now }))?.matches[0]?.score;

    const fresh = await scoreAt(updated);
    const aged = await scoreAt(updated + 90 * DAY);

    expect(fresh).toBeGreaterThan(0);
    expect(aged).toBe(fresh);
  });

  it('with OMC_MEMORY=1 a folder that is no repository keeps its memory in its own .omc and sees no notes of the shared ~/.omc', async () => {
    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'memory-index-loc-plain-')));
    process.env.OMC_MEMORY = '1';
    const sharedNote = {
      version: '1.0.0', lastScanned: Date.now(), projectRoot: plain,
      techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
      build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
      conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
      structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
      customNotes: [{ timestamp: 1, source: 'learned', category: 'runtime', content: 'Shared library note.' }],
      directoryMap: {}, hotPaths: [], userDirectives: [],
    };
    try {
      // The session runs in the folder, as the notepad test does: a folder outside the trusted repository is refused otherwise.
      process.chdir(plain);
      clearWorktreeCache();
      const added = await add('Local deploy', 'Blue green deploy of this folder.', plain);
      expect(added.isError === true ? added.content : undefined).toBeUndefined();
      mkdirSync(join(home, '.omc'), { recursive: true });
      writeFileSync(join(home, '.omc', 'project-memory.json'), JSON.stringify(sharedNote));

      // Control: without OMC_MEMORY the folder falls back to the shared file, as before this change.
      delete process.env.OMC_MEMORY;
      process.env.OMC_MEMORY_INDEX = '1';
      const shared = await searchMemoryWiki(plain, 'shared', { limit: 5, kinds: ['note'] });
      expect(shared?.matches.map(match => match.doc.content)).toEqual(['Shared library note.']);

      delete process.env.OMC_MEMORY_INDEX;
      process.env.OMC_MEMORY = '1';
      expect(memoryIndexPath(plain)).toBe(join(plain, '.omc', 'state', 'index', 'memory.db'));
      const notes = await searchMemoryWiki(plain, 'shared', { limit: 5, kinds: ['note'] });
      const pages = await searchMemoryWiki(plain, 'deploy', { limit: 5 });

      expect(notes?.matches).toEqual([]);
      expect(pages?.matches.map(match => match.doc.title)).toEqual(['Local deploy']);
    } finally {
      process.chdir(root);
      clearWorktreeCache();
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('with OMC_MEMORY=1 a note the notepad tool writes in a folder that is no repository is found by the index', async () => {
    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'memory-index-loc-note-')));
    process.env.OMC_MEMORY = '1';
    // The session runs in the folder, as the notepad tool expects: its working directory is the folder itself.
    process.chdir(plain);
    clearWorktreeCache();
    try {
      const written = await notepadWriteWorkingTool.handler({ content: 'Blue green deploy notes.', workingDirectory: plain });
      expect(written.content[0].text).toContain('Successfully added entry to Working Memory');

      const notes = await searchMemoryWiki(plain, 'deploy', { limit: 5, kinds: ['notepad'] });
      expect(notes?.matches.map(match => match.doc.path)).toEqual([join(plain, '.omc', 'notepad.md')]);
    } finally {
      process.chdir(root);
      clearWorktreeCache();
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('with OMC_MEMORY=1 a folder that is no repository finds the project memory it kept before OMC_MEMORY, as reading it does', async () => {
    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'memory-index-loc-legacy-')));
    process.env.OMC_MEMORY = '1';
    try {
      // Only the file the folder had before OMC_MEMORY exists: no own memory file and no shared ~/.omc file.
      const legacy = folderProjectMemoryPath(plain);
      mkdirSync(dirname(legacy), { recursive: true });
      writeFileSync(legacy, JSON.stringify({
        version: '1.0.0', lastScanned: Date.now(), projectRoot: plain,
        techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
        build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
        conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
        structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
        customNotes: [{ timestamp: 1, source: 'learned', category: 'runtime', content: 'Legacy folder note.' }],
        directoryMap: {}, hotPaths: [], userDirectives: [],
      }));
      expect(readableMemoryPath(plain)).toBe(legacy);

      const read = (await loadProjectMemory(plain))?.customNotes.map(note => note.content);
      const found = (await searchMemoryWiki(plain, 'legacy', { limit: 5, kinds: ['note'] }))?.matches.map(match => match.doc.content);

      expect(read).toEqual(['Legacy folder note.']);
      expect(found).toEqual(['Legacy folder note.']);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('with OMC_MEMORY=1 a search in the home directory answers empty and does not throw', async () => {
    process.env.OMC_MEMORY = '1';

    await expect(searchMemoryWiki(home, 'deploy', { limit: 5 })).resolves.toEqual(EMPTY);
  });
});

describe('memory index: search tokens, tag case, project memory entries and fallback', () => {
  let root: string;
  let originalCwd: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    originalCwd = process.cwd();
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    process.env.OMC_MEMORY_INDEX = '1';
    root = realpathSync(mkdtempSync(join(tmpdir(), 'memory-index-f-')));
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

  const titles = (text: string) => [...text.matchAll(/^### \d+\. (.*?) \(/gm)].map(m => m[1]);
  const search = (text: string) => wikiQueryIndexTool.handler({ query: text, workingDirectory: root });

  it('finds Japanese and Korean text by a substring, as query.ts does', async () => {
    await wikiAddIndexTool.handler({ title: 'Auth', content: '認証設定を変更する', workingDirectory: root });
    await wikiAddIndexTool.handler({ title: 'Deploy', content: '배포를 중지한다', workingDirectory: root });

    expect(titles((await search('認証')).content[0].text)).toEqual(['Auth']);
    expect(titles((await search('배포')).content[0].text)).toEqual(['Deploy']);
  });

  it('matches a tag filter without regard to letter case, also for letters outside ASCII', async () => {
    await wikiAddIndexTool.handler({ title: 'Login', content: 'Session handling.', tags: ['Auth'], workingDirectory: root });
    await wikiAddIndexTool.handler({ title: 'Stadt', content: 'Session in der Stadt.', tags: ['Ärger'], workingDirectory: root });
    const byTag = (tags: string[]) => wikiQueryIndexTool.handler({ query: 'session', tags, workingDirectory: root });

    expect(titles((await byTag(['auth'])).content[0].text)).toEqual(['Login']);
    expect(titles((await byTag(['ärger'])).content[0].text)).toEqual(['Stadt']);
  });

  it('does not find a page by the word of its type tag, and the type filter still finds it', async () => {
    await wikiAddIndexTool.handler({ title: 'Login', content: 'Session handling.', tags: ['type:project'], workingDirectory: root });
    await wikiAddIndexTool.handler({ title: 'Stadt', content: 'Session in der Stadt.', tags: ['type:reference'], workingDirectory: root });
    const byType = (tags: string[]) => wikiQueryIndexTool.handler({ query: 'session', tags, workingDirectory: root });

    expect(titles((await search('project')).content[0].text)).toEqual([]);
    expect(titles((await search('reference')).content[0].text)).toEqual([]);
    expect(titles((await byType(['type:project'])).content[0].text)).toEqual(['Login']);
  });

  it('skips a project memory note without text and fills a missing timestamp, so the index still builds', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await wikiAddIndexTool.handler({ title: 'Deploy guide', content: 'Deploy with the blue green switch.', workingDirectory: root });
    await saveProjectMemory(root, {
      version: '1.0.0',
      lastScanned: Date.now(),
      projectRoot: root,
      techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
      build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
      conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
      structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
      customNotes: [
        { category: 'build', content: 'use pnpm' },
        { category: 'build', timestamp: 5 },
      ],
      directoryMap: {},
      hotPaths: [],
      userDirectives: [],
    } as never);

    const notes = (await searchMemoryWiki(root, 'pnpm', { kinds: ['note'], limit: 5 }))?.matches.map(match => match.doc.id);
    const pages = (await searchMemoryWiki(root, 'blue', { limit: 5 }))?.matches.map(match => match.doc.title);

    expect(notes).toHaveLength(1);
    expect(notes?.[0]).toMatch(/^note:/);
    expect(pages).toEqual(['Deploy guide']);
    expect(warn.mock.calls.some(call => String(call[0]).includes('project memory note 1 has no text'))).toBe(true);
  });

  it('cites a note and a directive by the sha256 of the memory file and the lines of their entries', async () => {
    await saveProjectMemory(root, {
      version: '1.0.0',
      lastScanned: Date.now(),
      projectRoot: root,
      techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
      build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
      conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
      structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
      customNotes: [
        { category: 'build', content: 'use pnpm', timestamp: 5 },
        { category: 'build', content: 'pnpm needs node twenty', timestamp: 6 },
      ],
      directoryMap: {},
      hotPaths: [],
      userDirectives: [{ directive: 'always pin pnpm', context: 'per team', timestamp: 7, source: 'stated' }],
    } as never);

    const file = readableMemoryPath(root);
    const bytes = readFileSync(file);
    const lines = bytes.toString('utf-8').split('\n');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const entryLinesOf = (marker: string) => entryLinesIn(lines, marker);

    const note = (await searchMemoryWiki(root, 'node', { kinds: ['note'], limit: 5 }))?.matches[0];
    expect(note?.citation).toMatchObject({ ...entryLinesOf('"pnpm needs node twenty"'), sha256, path: file });

    const directive = (await searchMemoryWiki(root, 'pin', { kinds: ['directive'], limit: 5 }))?.matches[0];
    expect(directive?.citation).toMatchObject({ ...entryLinesOf('"always pin pnpm"'), sha256, path: file });
  });

  it('cites the lines of the entries in a memory file saved with CRLF line endings', async () => {
    await saveProjectMemory(root, {
      version: '1.0.0',
      lastScanned: Date.now(),
      projectRoot: root,
      techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
      build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
      conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
      structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
      customNotes: [
        { category: 'build', content: 'use pnpm', timestamp: 5 },
        { category: 'build', content: 'pnpm needs node twenty', timestamp: 6 },
      ],
      directoryMap: {},
      hotPaths: [],
      userDirectives: [{ directive: 'always pin pnpm', context: 'per team', timestamp: 7, source: 'stated' }],
    } as never);

    // A hand-edited file may come back with CRLF line endings; the entries and their lines do not change.
    const file = readableMemoryPath(root);
    writeFileSync(file, readFileSync(file, 'utf-8').replace(/\n/g, '\r\n'));
    const bytes = readFileSync(file);
    const lines = bytes.toString('utf-8').replace(/\r\n/g, '\n').split('\n');
    const sha256 = createHash('sha256').update(bytes).digest('hex');

    const note = (await searchMemoryWiki(root, 'node', { kinds: ['note'], limit: 5 }))?.matches[0];
    expect(note?.citation).toMatchObject({ ...entryLinesIn(lines, '"pnpm needs node twenty"'), sha256, path: file });
    expect(note?.citation.line_start).toBeGreaterThan(1);

    const directive = (await searchMemoryWiki(root, 'pin', { kinds: ['directive'], limit: 5 }))?.matches[0];
    expect(directive?.citation).toMatchObject({ ...entryLinesIn(lines, '"always pin pnpm"'), sha256, path: file });
    expect(directive?.citation.line_start).toBeGreaterThan(1);
  });

  it('falls back to keyword search when the index directory cannot be created', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await wikiAddTool.handler({ title: 'Rollout', content: 'Gradual rollout.', workingDirectory: root });
    const indexDir = dirname(memoryIndexPath(root));
    mkdirSync(dirname(indexDir), { recursive: true });
    writeFileSync(indexDir, 'a file where the index directory belongs');

    // A warning is printed once per process under its key, and an earlier test in this file has already logged this one.
    // A fresh module graph starts with no warning logged, so this search prints it.
    vi.resetModules();
    const { wikiQueryIndexTool: freshQueryIndexTool } = await import('../../../tools/wiki-tools.js');
    const result = await freshQueryIndexTool.handler({ query: 'rollout', workingDirectory: root });

    expect(titles(result.content[0].text)).toEqual(['Rollout']);
    expect(warn.mock.calls.some(call => String(call[0]).includes('memory index unavailable'))).toBe(true);
  });

  it('removes temporary index files left by a dead build', async () => {
    await wikiAddTool.handler({ title: 'Rollout', content: 'Gradual rollout.', workingDirectory: root });
    await searchMemoryWiki(root, 'rollout', { limit: 5 });
    const stale = `${memoryIndexPath(root)}.999999999.abcdef12.tmp`;
    writeFileSync(stale, 'left by a build that was killed');
    await wikiAddTool.handler({ title: 'Lunch', content: 'Soup.', workingDirectory: root });

    const matches = (await searchMemoryWiki(root, 'soup', { limit: 5 }))?.matches ?? [];

    expect(matches.map(match => match.doc.title)).toEqual(['Lunch']);
    expect(existsSync(stale)).toBe(false);
  });
});
