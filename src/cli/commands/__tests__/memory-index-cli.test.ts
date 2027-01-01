import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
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
import { approveGlobalEntry } from '../../../features/memory/approvals.js';
import { readEntry } from '../../../features/memory/entries.js';
import { globalWikiOf } from '../../../features/memory/global.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { clearSecurityConfigCache } from '../../../lib/security-config.js';

const ENV_KEYS = [
  'OMC_HOME', 'OMC_MEMORY', 'OMC_MEMORY_INDEX', 'OMC_MEMORY_SCOPE', 'OMC_TEST_SQLITE_NO_FTS5', 'OMC_EMBED_URL', 'OMC_EMBED_MODEL', 'OMC_EMBED_KEY_ENV',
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
    clearSecurityConfigCache();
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

  it('status adds the switches, places, counts and missing pieces, names waiting entries, and ends with the vector line', async () => {
    page('deploy-plan.md', []);
    writePage(root, {
      filename: 'use-pnpm.md',
      frontmatter: {
        title: 'use-pnpm', tags: [], created: '2026-01-02T00:00:00.000Z', updated: '2026-01-02T00:00:00.000Z',
        sources: [], links: [], category: 'reference', confidence: 'medium', schemaVersion: WIKI_SCHEMA_VERSION,
        recall: true, recall_summary: 'Use pnpm here.',
      },
      content: '\nBody.\n',
    });
    // Waiting entries are counted under OMC_MEMORY=1 only: every unapproved page waits, whatever its recall flag.
    // OMC_MEMORY=1 also turns on the index, so the index switch is set off explicitly.
    process.env.OMC_MEMORY = '1';
    process.env.OMC_MEMORY_INDEX = '0';
    process.env.OMC_TEST_SQLITE_NO_FTS5 = '1';
    const out = capture();

    await memoryStatusCommand(root, out.logger);

    const text = out.lines.join('\n');
    expect(text).toContain('switches:');
    expect(text).toContain('OMC_MEMORY_INDEX: off');
    expect(text).toContain('wiki pages: 2');
    expect(text).toContain('waiting for consent: 2');
    expect(out.lines).toContain('    deploy-plan.md');
    expect(out.lines).toContain('    use-pnpm.md');
    expect(text).toContain('missing:');
    expect(text).toContain('  sqlite: ');
    expect(out.lines[out.lines.length - 1]).toMatch(/^vectors: /);
  });

  it('status lists the global library apart from the project, with its waiting pages, under OMC_MEMORY=1 only', async () => {
    const omcHome = realpathSync(mkdtempSync(join(tmpdir(), 'memory-cli-omc-')));
    process.env.OMC_HOME = omcHome;
    try {
      page('deploy-plan.md', []);
      writePage(globalWikiOf(root), {
        filename: 'use-pnpm.md',
        frontmatter: {
          title: 'use-pnpm', tags: [], created: '2026-01-02T00:00:00.000Z', updated: '2026-01-02T00:00:00.000Z',
          sources: [], links: [], category: 'reference', confidence: 'medium', schemaVersion: WIKI_SCHEMA_VERSION,
        },
        content: '\nBody.\n',
      });
      const off = capture();
      await memoryStatusCommand(root, off.logger);
      expect(off.lines.join('\n')).not.toContain('global library pages');

      process.env.OMC_MEMORY = '1';
      process.env.OMC_MEMORY_INDEX = '0';
      process.env.OMC_TEST_SQLITE_NO_FTS5 = '1';
      const waiting = capture();
      await memoryStatusCommand(root, waiting.logger);
      expect(waiting.lines).toContain('  waiting for consent: 1');
      expect(waiting.lines).toContain('  global library pages: 1');
      expect(waiting.lines).toContain('  global library waiting for consent: 1');
      expect(waiting.lines).toContain('    use-pnpm.md');

      const entry = readEntry(globalWikiOf(root), 'use-pnpm.md');
      if (entry === null) throw new Error('no library entry use-pnpm.md');
      approveGlobalEntry('use-pnpm.md', entry.sha256);
      const approved = capture();
      await memoryStatusCommand(root, approved.logger);
      expect(approved.lines).toContain('  global library waiting for consent: 0');
    } finally {
      rmSync(omcHome, { recursive: true, force: true });
    }
  });

  it('status keeps the project counts and shows an unreadable global library as unknown, with its reason as a gap', async () => {
    const omcHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-cli-omc-')));
    process.env.OMC_HOME = omcHome;
    try {
      page('deploy-plan.md', []);
      // A file where the library directory belongs: the library cannot be listed.
      const library = globalWikiOf(root).wikiDir;
      mkdirSync(dirname(library), { recursive: true });
      writeFileSync(library, 'not a directory');
      process.env.OMC_MEMORY = '1';
      process.env.OMC_MEMORY_INDEX = '0';
      process.env.OMC_TEST_SQLITE_NO_FTS5 = '1';
      const out = capture();

      await memoryStatusCommand(root, out.logger);

      expect(out.lines).toContain('  wiki pages: 1');
      expect(out.lines).toContain('  waiting for consent: 1');
      expect(out.lines).toContain('  global library pages: unknown');
      expect(out.lines).toContain('  global library waiting for consent: unknown');
      expect(out.lines.some(line => line.startsWith('  library: '))).toBe(true);
      expect(out.lines.some(line => line.startsWith('    effect: The global library cannot be read'))).toBe(true);
    } finally {
      rmSync(omcHome, { recursive: true, force: true });
    }
  });

  it('status names the security switch when a remote embedder is blocked by disableExternalLLM', async () => {
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(join(root, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
    process.env.OMC_EMBED_URL = 'https://embed.example.com';
    process.env.OMC_EMBED_MODEL = 'model-one';
    const out = capture();

    await memoryStatusCommand(root, out.logger);

    expect(out.lines).toContain('vectors: off (security.disableExternalLLM blocks the remote embedder)');
  });

  it('status does not name the security switch for a remote embedder when the switch is not set', async () => {
    process.env.OMC_EMBED_URL = 'https://embed.example.com';
    process.env.OMC_EMBED_MODEL = 'model-one';
    const out = capture();

    await memoryStatusCommand(root, out.logger);

    expect(out.lines.join('\n')).not.toContain('blocks the remote embedder');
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
    const { hits } = JSON.parse(out.lines.join('\n')) as { vector_paused: boolean; hits: Array<{ id: string; kind: string }> };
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

  it('forget deletes the index file once it has removed pages, and keeps it when it removes none', async () => {
    page('only-s1.md', ['s1']);
    page('s1-and-s2.md', ['s1', 's2']);
    await memoryIndexCommand(root, {}, capture().logger);
    expect(existsSync(indexPath())).toBe(true);

    await memoryForgetCommand(root, { session: 'nobody' }, capture().logger);
    expect(existsSync(indexPath())).toBe(true);

    await memoryForgetCommand(root, { session: 's1' }, capture().logger);
    expect(readPage(root, 'only-s1.md')).toBeNull();
    expect(existsSync(indexPath())).toBe(false);
  });

  it('reset removes the index journal and the temporary copies a rebuild leaves behind', async () => {
    page('a-page.md', []);
    await memoryIndexCommand(root, {}, capture().logger);
    const leftovers = [
      `${indexPath()}-journal`,
      `${indexPath()}.123.abcd1234.tmp`,
      `${indexPath()}.123.abcd1234.tmp-journal`,
    ];
    for (const file of leftovers) writeFileSync(file, 'leftover');

    await memoryResetCommand(root, capture().logger);

    for (const file of [indexPath(), ...leftovers]) expect(existsSync(file), file).toBe(false);
  });

  it('status prints the scopes that search reads, not the raw OMC_MEMORY_SCOPE value', async () => {
    process.env.OMC_MEMORY_SCOPE = 'project-taged';
    const typo = capture();
    await memoryStatusCommand(root, typo.logger);
    expect(typo.lines).toContain('scope: project');

    process.env.OMC_MEMORY_SCOPE = 'project-tagged';
    const tagged = capture();
    await memoryStatusCommand(root, tagged.logger);
    expect(tagged.lines).toContain('scope: project, global');
  });

  it('search --json reports vector_paused when the stored model differs from the configured one', async () => {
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
      page('deploy-plan.md', []);
      await memoryIndexCommand(root, {}, capture().logger);

      process.env.OMC_EMBED_MODEL = 'model-two';
      const out = capture();
      await memorySearchCommand(root, 'deploy', { json: true }, out.logger);

      const result = JSON.parse(out.lines.join('\n')) as { vector_paused: boolean; hits: unknown[] };
      expect(result.vector_paused).toBe(true);
      expect(result.hits.length).toBeGreaterThan(0);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('search prints titles and ids without escape sequences, C1 controls or line breaks', async () => {
    writePage(root, {
      filename: 'deploy-hook.md',
      frontmatter: {
        title: 'deploy\x1b]52;c;ZWNobyBoaQ==\x07 now\nnext\x9b31m', tags: [], created: new Date().toISOString(),
        updated: new Date().toISOString(), sources: [], links: [], category: 'reference', confidence: 'medium',
        schemaVersion: WIKI_SCHEMA_VERSION,
      },
      content: '\nBody mentions the hook.\n',
    });
    const out = capture();

    await memorySearchCommand(root, 'deploy', {}, out.logger);

    for (const line of out.lines) expect(line).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    expect(out.lines.find(line => line.startsWith('wiki  '))).toContain('deploy now next');
  });

  it('memory search and forget from a git subdirectory use the project wiki and create no .omc there', async () => {
    const subdir = join(root, 'packages', 'app');
    mkdirSync(subdir, { recursive: true });
    writePage(root, {
      filename: 'deploy-plan.md',
      frontmatter: {
        title: 'deploy-plan', tags: [], created: new Date().toISOString(),
        updated: new Date().toISOString(), sources: ['s1'], links: [], category: 'reference', confidence: 'medium',
        schemaVersion: WIKI_SCHEMA_VERSION,
      },
      content: '\nDeploy steps for the project.\n',
    });
    const savedStateDir = process.env.OMC_STATE_DIR;
    const savedSkip = process.env.OMC_CLI_SKIP_PARSE;
    delete process.env.OMC_STATE_DIR;
    process.env.OMC_CLI_SKIP_PARSE = '1';
    process.chdir(subdir);
    clearWorktreeCache();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { buildProgram } = await import('../../index.js');

      await buildProgram().parseAsync(['memory', 'search', 'deploy'], { from: 'user' });
      expect(log.mock.calls.map(call => String(call[0])).join('\n')).toContain('deploy-plan');

      await buildProgram().parseAsync(['memory', 'forget', '--session', 's1'], { from: 'user' });
      expect(log.mock.calls.map(call => String(call[0])).join('\n')).toContain('deleted deploy-plan.md');
      expect(readPage(root, 'deploy-plan.md')).toBeNull();
      expect(existsSync(join(subdir, '.omc'))).toBe(false);
    } finally {
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
      if (savedSkip === undefined) delete process.env.OMC_CLI_SKIP_PARSE;
      else process.env.OMC_CLI_SKIP_PARSE = savedSkip;
    }
  });
});
