import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  memoryDiagnoseCommand,
  memoryForgetCommand,
  memoryIndexCommand,
  memoryResetCommand,
  memorySearchCommand,
  memoryStatusCommand,
} from '../memory.js';
import { readPage, writePage } from '../../../hooks/wiki/storage.js';
import { WIKI_SCHEMA_VERSION } from '../../../hooks/wiki/types.js';
import { saveProjectMemory } from '../../../hooks/project-memory/storage.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';

const ENV_KEYS = [
  'OMC_MEMORY_INDEX', 'OMC_TEST_SQLITE_NO_FTS5', 'OMC_EMBED_URL', 'OMC_EMBED_MODEL', 'OMC_EMBED_KEY_ENV',
] as const;

interface Captured {
  lines: string[];
  errors: string[];
  logger: { log: (message?: unknown) => void; error: (message?: unknown) => void };
}

function capture(): Captured {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    lines,
    errors,
    logger: {
      log: (message?: unknown) => { lines.push(String(message ?? '')); },
      error: (message?: unknown) => { errors.push(String(message ?? '')); },
    },
  };
}

describe('omc memory subcommands', () => {
  let root: string;
  let originalCwd: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    originalCwd = process.cwd();
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    root = realpathSync(mkdtempSync(join(tmpdir(), 'memory-cli-')));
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

  const indexPath = () => join(root, '.omc', 'state', 'index', 'memory.db');
  const page = (filename: string, sources: string[]) => writePage(root, {
    filename,
    frontmatter: {
      title: filename.replace(/\.md$/, ''), tags: [], created: new Date().toISOString(),
      updated: new Date().toISOString(), sources, links: [], category: 'reference', confidence: 'medium',
      schemaVersion: WIKI_SCHEMA_VERSION,
    },
    content: `\nBody of ${filename}.\n`,
  });

  it('forget --dry-run lists only the pages whose sources are only that session, and removes nothing', async () => {
    page('only-s1.md', ['s1']);
    page('s1-and-s2.md', ['s1', 's2']);
    const out = capture();

    const code = await memoryForgetCommand(root, { session: 's1', dryRun: true }, out.logger);

    expect(code).toBe(0);
    expect(out.lines.join('\n')).toContain('only-s1.md');
    expect(out.lines.join('\n')).not.toContain('s1-and-s2.md');
    expect(readPage(root, 'only-s1.md')).not.toBeNull();
    expect(readPage(root, 's1-and-s2.md')).not.toBeNull();
  });

  it('forget without --dry-run deletes the page whose only source is that session and keeps the others', async () => {
    page('only-s1.md', ['s1']);
    page('s1-and-s2.md', ['s1', 's2']);
    const out = capture();

    await memoryForgetCommand(root, { session: 's1' }, out.logger);

    expect(readPage(root, 'only-s1.md')).toBeNull();
    expect(readPage(root, 's1-and-s2.md')).not.toBeNull();
  });

  it('forget writes a delete entry to log.md for each page it removes', async () => {
    page('only-s1.md', ['s1']);
    const out = capture();

    await memoryForgetCommand(root, { session: 's1' }, out.logger);

    expect(readFileSync(join(root, '.omc', 'wiki', 'log.md'), 'utf-8')).toContain('Deleted page "only-s1.md"');
  });

  it('index returns 1 with a pointer to diagnose, and does not throw, when FTS5 is missing', async () => {
    process.env.OMC_TEST_SQLITE_NO_FTS5 = '1';
    page('a-page.md', []);
    const out = capture();

    const code = await memoryIndexCommand(root, {}, out.logger);

    expect(code).toBe(1);
    expect(out.errors.join('\n')).toContain('omc memory diagnose');
  });

  it('status and diagnose report the index as unavailable, and do not throw, when memory.db exists and FTS5 is missing', async () => {
    page('a-page.md', []);
    await memoryIndexCommand(root, {}, capture().logger);
    expect(existsSync(indexPath())).toBe(true);
    process.env.OMC_TEST_SQLITE_NO_FTS5 = '1';
    process.env.OMC_EMBED_URL = 'http://127.0.0.1:9';
    process.env.OMC_EMBED_MODEL = 'model-one';
    const status = capture();
    const diagnose = capture();

    expect(await memoryStatusCommand(root, status.logger)).toBe(0);
    expect(status.lines.join('\n')).toContain('vectors: unavailable');
    expect(await memoryDiagnoseCommand(root, diagnose.logger)).toBe(1);
    expect(diagnose.lines.join('\n')).toContain('better-sqlite3 or FTS5: no');
    expect(diagnose.lines.join('\n')).toContain('vectors: unavailable (model model-one)');
  });

  it('search rejects an unknown kind with exit code 2, naming the valid kinds', async () => {
    const out = capture();

    const code = await memorySearchCommand(root, 'deploy', { kinds: ['notes'] }, out.logger);

    expect(code).toBe(2);
    expect(out.errors.join('\n')).toContain('wiki, note, directive, notepad');
    expect(out.lines.join('\n')).not.toContain('No memory matches');
  });

  it('search rejects a limit that is not a positive integer, with exit code 2', async () => {
    const out = capture();

    expect(await memorySearchCommand(root, 'deploy', { limit: Number.NaN }, out.logger)).toBe(2);
    expect(await memorySearchCommand(root, 'deploy', { limit: 0 }, out.logger)).toBe(2);
    expect(out.errors.join('\n')).toContain('--limit');
  });

  it('index without --force fills the vectors that a build made without the endpoint left out', async () => {
    page('a-page.md', []);
    const out = capture();
    await memoryIndexCommand(root, {}, out.logger);
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const { input } = JSON.parse(body) as { input: string[] };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0, 0] })) }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      process.env.OMC_EMBED_URL = `http://127.0.0.1:${port}`;
      process.env.OMC_EMBED_MODEL = 'model-one';

      await memoryIndexCommand(root, {}, out.logger);
      await memoryStatusCommand(root, out.logger);

      expect(out.lines[out.lines.length - 1]).toBe('vectors: model-one');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('reset removes the memory index database and leaves the wiki pages in place', async () => {
    page('keep-me.md', []);
    const out = capture();
    await memoryIndexCommand(root, {}, out.logger);
    expect(existsSync(indexPath())).toBe(true);

    await memoryResetCommand(root, out.logger);

    expect(existsSync(indexPath())).toBe(false);
    expect(readPage(root, 'keep-me.md')).not.toBeNull();
  });

  it('status prints the switch, the index path and the vector state', async () => {
    const out = capture();

    await memoryStatusCommand(root, out.logger);

    const text = out.lines.join('\n');
    expect(text).toContain('OMC_MEMORY_INDEX: off');
    expect(text).toContain(join('.omc', 'state', 'index', 'memory.db'));
    expect(text).toContain('vectors: off');
  });

  it('search --json covers notes as well as wiki pages, and reports the kind of each hit', async () => {
    page('deploy-notes.md', []);
    await saveProjectMemory(root, {
      version: '1.0.0',
      lastScanned: Date.now(),
      projectRoot: root,
      techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
      build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
      conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
      structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
      customNotes: [{ timestamp: 7, source: 'manual', category: 'env', content: 'Use pnpm for deploy-notes.' }],
      directoryMap: {},
      hotPaths: [],
      userDirectives: [],
    } as never);
    const out = capture();

    const code = await memorySearchCommand(root, 'deploy', { json: true }, out.logger);

    expect(code).toBe(0);
    const hits = JSON.parse(out.lines.join('\n')) as Array<{ id: string; kind: string }>;
    expect(hits.map(hit => `${hit.kind}:${hit.id}`).sort()).toEqual(['note:note:7', 'wiki:wiki:deploy-notes']);
  });

  it('diagnose reports FTS5 as missing when the build has no FTS5, and never prints the key', async () => {
    process.env.OMC_TEST_SQLITE_NO_FTS5 = '1';
    process.env.OMC_EMBED_URL = 'http://127.0.0.1:9';
    process.env.OMC_EMBED_MODEL = 'model-one';
    process.env.OMC_EMBED_KEY_ENV = 'SOME_KEY_VARIABLE';
    process.env.SOME_KEY_VARIABLE = 'secret-value-123';
    const out = capture();

    await memoryDiagnoseCommand(root, out.logger);

    const text = out.lines.join('\n');
    expect(text).toMatch(/FTS5: no/);
    expect(text).toContain('npm rebuild better-sqlite3');
    expect(text).not.toContain('secret-value-123');
    delete process.env.SOME_KEY_VARIABLE;
  });

  it('index --force rebuilds after a model change and clears the vector pause', async () => {
    const server = await import('node:http').then(({ createServer }) => createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const { input } = JSON.parse(body) as { input: string[] };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0, 0] })) }));
      });
    }));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      process.env.OMC_EMBED_URL = `http://127.0.0.1:${port}`;
      process.env.OMC_EMBED_MODEL = 'model-one';
      page('a-page.md', []);
      const out = capture();
      await memoryIndexCommand(root, {}, out.logger);

      process.env.OMC_EMBED_MODEL = 'model-two';
      await memoryStatusCommand(root, out.logger);
      expect(out.lines.join('\n')).toContain('vectors: paused');

      await memoryIndexCommand(root, { force: true }, out.logger);
      await memoryStatusCommand(root, out.logger);
      expect(out.lines.slice(-6).join('\n')).toContain('vectors: model-two');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
