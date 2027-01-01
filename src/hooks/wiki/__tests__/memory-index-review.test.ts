import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { wikiAddIndexTool, wikiLookupTool } from '../../../tools/wiki-tools.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { WIKI_SCHEMA_VERSION } from '../types.js';
import { writePage } from '../storage.js';
import { collectMemoryDocs, findMemoryDoc, memoryIndexPath, memoryIndexProbe, memoryVectorState, searchMemoryWiki } from '../memory-index.js';
import { openFtsDatabase } from '../../../lib/fts-store.js';
import { loadProjectMemory, readableMemoryPath, saveProjectMemory } from '../../project-memory/storage.js';
import { memoryEgress } from '../../../lib/external-policy.js';

const probeHooks = vi.hoisted(() => ({ beforeOpen: null as null | ((path: string) => void) }));

// Lets a test run code at the moment the probe opens its file; every other call passes straight through.
vi.mock('../../../lib/fts-store.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../lib/fts-store.js')>();
  return {
    ...actual,
    openFtsDatabase: (path: string, journalMode?: 'WAL' | 'DELETE') => {
      probeHooks.beforeOpen?.(path);
      return actual.openFtsDatabase(path, journalMode);
    },
  };
});

const ENV_KEYS = [
  'OMC_MEMORY_INDEX', 'OMC_STATE_DIR', 'OMC_EMBED_URL', 'OMC_EMBED_MODEL', 'OMC_EMBED_KEY_ENV',
  'OMC_MEMORY_SCOPE', 'OMC_HOME', 'HOME', 'USERPROFILE',
] as const;

describe('memory index: review findings on edge inputs', () => {
  let root: string;
  let home: string;
  let originalCwd: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    originalCwd = process.cwd();
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    home = realpathSync(mkdtempSync(join(tmpdir(), 'memory-index-r-home-')));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.OMC_MEMORY_INDEX = '1';
    root = realpathSync(mkdtempSync(join(tmpdir(), 'memory-index-r-')));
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
    rmSync(home, { recursive: true, force: true });
  });

  function writeProjectPage(filename: string, title: string, body: string): void {
    writePage(root, {
      filename,
      frontmatter: {
        title, tags: [], created: new Date().toISOString(), updated: new Date().toISOString(),
        sources: [], links: [], category: 'reference', confidence: 'medium', schemaVersion: WIKI_SCHEMA_VERSION,
      },
      content: `\n${body}\n`,
    });
  }

  function memoryFile(projectRoot: string, notes: Array<{ timestamp: number; content: string }>, directives: Array<{ timestamp: number; directive: string }> = []) {
    return {
      version: '1.0.0',
      lastScanned: Date.now(),
      projectRoot,
      techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
      build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
      conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
      structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
      customNotes: notes.map(note => ({ source: 'learned', category: 'runtime', ...note })),
      directoryMap: {},
      hotPaths: [],
      userDirectives: directives.map(item => ({ context: '', source: 'explicit', priority: 'high', ...item })),
    };
  }

  it('keeps project search working when the global library holds an entry named *.md that is a directory', async () => {
    process.env.OMC_HOME = home;
    mkdirSync(join(home, 'global-memory', 'wiki', 'notes.md'), { recursive: true });
    writeProjectPage('deploy-steps.md', 'Deploy steps', 'Local deploy steps for this repository.');

    const result = await searchMemoryWiki(root, 'deploy', { limit: 5 });

    expect(result?.matches.map(match => match.doc.title)).toEqual(['Deploy steps']);
  });

  it('cites the token at a whole-word boundary, not inside a longer word that comes first', async () => {
    writeProjectPage('pad.md', 'Padding', `category\n${'pad '.repeat(120)}cat sat`);

    const result = await searchMemoryWiki(root, 'cat', { limit: 5 });
    const hit = result?.matches[0];

    expect(hit).toBeDefined();
    const expected = hit!.doc.content.indexOf('cat sat');
    expect(hit!.citation.offset).toBe(expected);
    expect(hit!.citation.snippet.startsWith('cat sat')).toBe(true);
  });

  it('reaches each of two notes and two directives that share a timestamp by its own id, and keeps the first id unchanged', async () => {
    await saveProjectMemory(root, memoryFile(
      root,
      [
        { timestamp: 1700000000000, content: 'Node.js v20.19.2' },
        { timestamp: 1700000000000, content: 'Python 3.11.2' },
      ],
      [
        { timestamp: 1700000000001, directive: 'Keep the API stable' },
        { timestamp: 1700000000001, directive: 'Never edit generated files' },
      ],
    ) as never);

    const docs = await collectMemoryDocs(root);
    const projectDocs = docs.filter(doc => doc.kind === 'note' || doc.kind === 'directive');
    expect(new Set(projectDocs.map(doc => doc.id)).size).toBe(4);
    expect(docs.find(doc => doc.content === 'Node.js v20.19.2')?.id).toBe('note:1700000000000');
    for (const doc of projectDocs) {
      expect((await findMemoryDoc(root, doc.id))?.content).toBe(doc.content);
    }
    const result = await searchMemoryWiki(root, 'Python', { limit: 5, kinds: ['note'] });
    const hit = result?.matches[0];
    expect(hit?.doc.content).toBe('Python 3.11.2');
    expect((await findMemoryDoc(root, hit!.doc.id))?.content).toBe('Python 3.11.2');
  });

  it('cites and fingerprints the legacy shared project memory file that supplied the notes', async () => {
    const solo = realpathSync(mkdtempSync(join(tmpdir(), 'memory-index-r-solo-')));
    try {
      process.chdir(solo);
      clearWorktreeCache();
      const legacy = join(home, '.omc', 'project-memory.json');
      mkdirSync(join(home, '.omc'), { recursive: true });
      const write = (content: string, mtimeSeconds: number) => {
        writeFileSync(legacy, JSON.stringify(memoryFile(solo, [{ timestamp: 1, content }])));
        utimesSync(legacy, mtimeSeconds, mtimeSeconds);
      };
      write('Use pnpm.', 1_700_000_000);

      const first = await searchMemoryWiki(solo, 'pnpm', { limit: 5, kinds: ['note'] });

      expect(first?.matches.map(match => match.doc.content)).toEqual(['Use pnpm.']);
      expect(first?.matches[0].citation.path).toBe(legacy);

      write('Use yarn.', 1_700_000_100);

      const second = await searchMemoryWiki(solo, 'yarn', { limit: 5, kinds: ['note'] });
      const stale = await searchMemoryWiki(solo, 'pnpm', { limit: 5, kinds: ['note'] });

      expect(second?.matches.map(match => match.doc.content)).toEqual(['Use yarn.']);
      expect(stale?.matches).toEqual([]);
    } finally {
      process.chdir(root);
      rmSync(solo, { recursive: true, force: true });
    }
  });

  it('reads the legacy shared project memory file from the path the index cites', async () => {
    const solo = realpathSync(mkdtempSync(join(tmpdir(), 'memory-index-r-solo-')));
    try {
      process.chdir(solo);
      clearWorktreeCache();
      const legacy = join(home, '.omc', 'project-memory.json');
      mkdirSync(join(home, '.omc'), { recursive: true });
      writeFileSync(legacy, JSON.stringify(memoryFile(solo, [{ timestamp: 1, content: 'Use bun.' }])));

      const loaded = await loadProjectMemory(solo);
      const indexed = await searchMemoryWiki(solo, 'bun', { limit: 5, kinds: ['note'] });

      expect(readableMemoryPath(solo)).toBe(legacy);
      expect(loaded?.customNotes.map(note => note.content)).toEqual(['Use bun.']);
      expect(indexed?.matches.map(match => match.doc.content)).toEqual(['Use bun.']);
      expect(indexed?.matches[0].citation.path).toBe(legacy);
    } finally {
      process.chdir(root);
      rmSync(solo, { recursive: true, force: true });
    }
  });

  it('keeps a memory.db that another process creates while the probe runs', () => {
    const indexPath = memoryIndexPath(root);
    probeHooks.beforeOpen = path => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(indexPath, 'written by another process');
    };
    try {
      memoryIndexProbe(root);
    } finally {
      probeHooks.beforeOpen = null;
    }

    expect(existsSync(indexPath)).toBe(true);
  });

  it('reports the vector state of an index file without a meta table, instead of throwing', () => {
    process.env.OMC_EMBED_URL = 'https://api.example.com/v1';
    process.env.OMC_EMBED_MODEL = 'model-one';
    openFtsDatabase(memoryIndexPath(root), 'DELETE').close();

    expect(memoryVectorState(root, memoryEgress(root, root)).state).toBe('empty');
  });

  it('does not print the password of a credentialed OMC_EMBED_URL in a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    process.env.OMC_EMBED_URL = 'http://user:s3cret@127.0.0.1:9/v1';
    process.env.OMC_EMBED_MODEL = 'model-one';
    writeProjectPage('deploy-steps.md', 'Deploy steps', 'Local deploy steps for this repository.');

    const result = await searchMemoryWiki(root, 'deploy', { limit: 5, egress: memoryEgress(root, root) });
    const printed = warn.mock.calls.map(call => String(call[0])).join('\n');

    expect(result?.matches).toHaveLength(1);
    expect(printed).toContain('username or password');
    expect(printed).not.toContain('s3cret');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  describe('wiki_lookup keeps a trailing .md on titles and aliases', () => {
    const lookup = async (name: string) => (await wikiLookupTool.handler({ name, workingDirectory: root })).content[0].text;

    it('finds a page by an alias that ends in .md', async () => {
      await wikiAddIndexTool.handler({ title: 'Notes', content: 'The readme.', aliases: ['README.md'], workingDirectory: root });

      expect(await lookup('README.md')).toContain('The readme.');
      expect(await lookup('notes.md')).toContain('The readme.');
    });

    it('finds a page by an exact title that ends in .md', async () => {
      await wikiAddIndexTool.handler({ title: 'README.md', content: 'Spec.', workingDirectory: root });

      expect(await lookup('README.md')).toContain('Spec.');
      expect(await lookup('readme-md')).toContain('Spec.');
    });

    it('reports both pages when the file stem of one and the alias of another match', async () => {
      await wikiAddIndexTool.handler({ title: 'Guide', content: 'Project guide.', workingDirectory: root });
      await wikiAddIndexTool.handler({ title: 'Notes', content: 'The readme.', aliases: ['Guide.md'], workingDirectory: root });

      expect(await lookup('Guide.md')).toContain('2 wiki pages match');
    });
  });
});
