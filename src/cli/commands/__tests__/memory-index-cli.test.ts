import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import Database from 'better-sqlite3';
import {
  memoryDiagnoseCommand,
  memoryForgetCommand,
  memoryIndexCommand,
  memoryResetCommand,
  memorySearchCommand,
  memoryStatusCommand,
} from '../memory.js';
import { readPage, serializePage, writePage } from '../../../hooks/wiki/storage.js';
import { globalIndexPath, openMemoryIndex, searchGlobalLibrary } from '../../../hooks/wiki/memory-index.js';
import { memoryEgress } from '../../../lib/external-policy.js';
import { WIKI_SCHEMA_VERSION } from '../../../hooks/wiki/types.js';
import { saveProjectMemory } from '../../../hooks/project-memory/storage.js';
import { approveGlobalEntry } from '../../../features/memory/approvals.js';
import { readEntry } from '../../../features/memory/entries.js';
import { globalWikiOf } from '../../../features/memory/global.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { clearSecurityConfigCache } from '../../../lib/security-config.js';

vi.mock('../../../hooks/wiki/memory-index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../hooks/wiki/memory-index.js')>();
  return { ...actual, openMemoryIndex: vi.fn(actual.openMemoryIndex) };
});

const ENV_KEYS = [
  'OMC_HOME', 'OMC_MEMORY', 'OMC_MEMORY_INDEX', 'OMC_MEMORY_SCOPE', 'OMC_MEMORY_HISTORY', 'OMC_TEST_SQLITE_NO_FTS5', 'OMC_EMBED_URL', 'OMC_EMBED_MODEL', 'OMC_EMBED_KEY_ENV',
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

/** A page of the global library, written by hand under the given OMC_HOME: the library is read-only for OMC. */
function addLibraryPage(home: string): void {
  const dir = join(home, 'global-memory', 'wiki');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'shared-runbook.md'), serializePage({
    filename: 'shared-runbook.md',
    frontmatter: {
      title: 'Shared runbook', tags: [], created: '2027-01-01T00:00:00.000Z', updated: '2027-01-01T00:00:00.000Z',
      sources: [], links: [], category: 'reference', confidence: 'medium', schemaVersion: WIKI_SCHEMA_VERSION,
    },
    content: '\nRotate the shared gateway token quarterly.\n',
  }));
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

  it('index returns 1 and says the index is busy while another process holds its file', async () => {
    page('a-page.md', []);
    await memoryIndexCommand(root, {}, capture().logger);
    expect(existsSync(indexPath())).toBe(true);
    const holder = new Database(indexPath());
    holder.exec('BEGIN EXCLUSIVE');
    const out = capture();
    try {
      const code = await memoryIndexCommand(root, {}, out.logger);

      expect(code).toBe(1);
      expect(out.errors.join('\n')).toContain('memory index is busy');
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
    }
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

  it('index --dry-run counts the documents, writes no index file and sends no embedding request', async () => {
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.url ?? '');
      req.resume();
      res.writeHead(500);
      res.end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      process.env.OMC_EMBED_URL = `http://127.0.0.1:${port}`;
      process.env.OMC_EMBED_MODEL = 'model-one';
      page('a-page.md', []);
      const out = capture();

      expect(await memoryIndexCommand(root, { dryRun: true }, out.logger)).toBe(0);

      expect(out.lines.join('\n')).toContain('1 documents');
      expect(out.lines.join('\n')).toContain('no embedding request is sent');
      expect(existsSync(indexPath())).toBe(false);
      expect(requests).toEqual([]);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('index --dry-run leaves an existing index file as it is, though the pages have changed', async () => {
    page('a-page.md', []);
    await memoryIndexCommand(root, {}, capture().logger);
    const before = readFileSync(indexPath());
    page('b-page.md', []);
    const out = capture();

    expect(await memoryIndexCommand(root, { dryRun: true }, out.logger)).toBe(0);

    expect(out.lines.join('\n')).toContain('2 documents');
    expect(readFileSync(indexPath()).equals(before)).toBe(true);
  });

  const TEXTS_TO_SEND = 'texts to send to the vector endpoint: ';

  /** The number on the texts-to-send line of a dry run. */
  const textsToSendOf = (lines: string[]): number => {
    const line = lines.find(text => text.startsWith(TEXTS_TO_SEND));
    expect(line).toBeDefined();
    return Number(line?.slice(TEXTS_TO_SEND.length));
  };

  /** A fake embedding endpoint: it answers each request with one vector per text, and records how many texts each request holds. */
  async function fakeEmbeddingEndpoint(): Promise<{ requests: number[]; close: () => Promise<void> }> {
    const requests: number[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const { input } = JSON.parse(body) as { input: string[] };
        requests.push(input.length);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0, 0] })) }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    process.env.OMC_EMBED_URL = `http://127.0.0.1:${port}`;
    process.env.OMC_EMBED_MODEL = 'model-one';
    return { requests, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
  }

  it('index --dry-run counts the texts a build sends, through a first build, an unchanged build, a change and a forced rebuild', async () => {
    const endpoint = await fakeEmbeddingEndpoint();
    try {
      page('a-page.md', []);
      page('b-page.md', []);
      /** Dry run, then the build with the same options: the build must send exactly the texts the dry run counted. */
      const dryRunThenBuild = async (options: { force?: boolean }): Promise<number> => {
        const out = capture();
        expect(await memoryIndexCommand(root, { ...options, dryRun: true }, out.logger)).toBe(0);
        const counted = textsToSendOf(out.lines);
        const mark = endpoint.requests.length;
        expect(await memoryIndexCommand(root, options, capture().logger)).toBe(0);
        expect(endpoint.requests.slice(mark).reduce((sum, count) => sum + count, 0)).toBe(counted);
        return counted;
      };

      const first = await dryRunThenBuild({});
      expect(first).toBeGreaterThan(0);
      expect(await dryRunThenBuild({})).toBe(0);
      page('c-page.md', []);
      const changed = await dryRunThenBuild({});
      expect(changed).toBeGreaterThan(0);
      const forced = await dryRunThenBuild({ force: true });
      expect(forced).toBeGreaterThan(changed);
    } finally {
      await endpoint.close();
    }
  });

  it('index --dry-run counts no texts after a model change without --force, and all of them with --force', async () => {
    const endpoint = await fakeEmbeddingEndpoint();
    try {
      page('a-page.md', []);
      expect(await memoryIndexCommand(root, {}, capture().logger)).toBe(0);
      process.env.OMC_EMBED_MODEL = 'model-two';
      const dryRunThenBuild = async (options: { force?: boolean }): Promise<number> => {
        const out = capture();
        expect(await memoryIndexCommand(root, { ...options, dryRun: true }, out.logger)).toBe(0);
        const counted = textsToSendOf(out.lines);
        const mark = endpoint.requests.length;
        expect(await memoryIndexCommand(root, options, capture().logger)).toBe(0);
        expect(endpoint.requests.slice(mark).reduce((sum, count) => sum + count, 0)).toBe(counted);
        return counted;
      };

      expect(await dryRunThenBuild({})).toBe(0);
      expect(await dryRunThenBuild({ force: true })).toBeGreaterThan(0);
    } finally {
      await endpoint.close();
    }
  });

  it('index --dry-run counts the library texts with --force, as the build sends them', async () => {
    const endpoint = await fakeEmbeddingEndpoint();
    const omcHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-cli-omc-')));
    process.env.OMC_HOME = omcHome;
    try {
      page('a-page.md', []);
      addLibraryPage(omcHome);
      const out = capture();
      expect(await memoryIndexCommand(root, { force: true, dryRun: true }, out.logger)).toBe(0);
      const counted = textsToSendOf(out.lines);
      const mark = endpoint.requests.length;

      expect(await memoryIndexCommand(root, { force: true }, capture().logger)).toBe(0);

      expect(endpoint.requests.slice(mark).reduce((sum, count) => sum + count, 0)).toBe(counted);
      expect(counted).toBeGreaterThanOrEqual(2);
    } finally {
      await endpoint.close();
      rmSync(omcHome, { recursive: true, force: true });
    }
  });

  it('index --dry-run counts no texts while no vector endpoint is configured', async () => {
    page('a-page.md', []);
    const out = capture();

    expect(await memoryIndexCommand(root, { dryRun: true }, out.logger)).toBe(0);

    expect(textsToSendOf(out.lines)).toBe(0);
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

  it('reset says that only the project index is removed, and leaves the library index in place', async () => {
    const omcHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-cli-omc-')));
    process.env.OMC_HOME = omcHome;
    try {
      page('keep-me.md', []);
      addLibraryPage(omcHome);
      expect(await memoryIndexCommand(root, { force: true }, capture().logger)).toBe(0);
      expect(existsSync(globalIndexPath())).toBe(true);
      const out = capture();

      expect(await memoryResetCommand(root, out.logger)).toBe(0);

      expect(out.lines).toEqual([
        `removed the project index ${indexPath()}. Only the project index is reset: the global library, its index and the wiki pages stay.`,
      ]);
      expect(existsSync(indexPath())).toBe(false);
      expect(existsSync(globalIndexPath())).toBe(true);
    } finally {
      rmSync(omcHome, { recursive: true, force: true });
    }
  });

  it('status under OMC_MEMORY=1 gives the library index path, absent until it is built and then its size', async () => {
    const omcHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-cli-omc-')));
    process.env.OMC_HOME = omcHome;
    try {
      page('deploy-plan.md', []);
      addLibraryPage(omcHome);
      process.env.OMC_MEMORY = '1';

      const before = capture();
      await memoryStatusCommand(root, before.logger);
      expect(before.lines).toContain(`  global library index: ${globalIndexPath()} (absent)`);

      expect(await memoryIndexCommand(root, {}, capture().logger)).toBe(0);

      const after = capture();
      await memoryStatusCommand(root, after.logger);
      expect(after.lines).toContain(
        `  global library index: ${globalIndexPath()} (present, ${statSync(globalIndexPath()).size} bytes)`,
      );
    } finally {
      rmSync(omcHome, { recursive: true, force: true });
    }
  });

  it('index under OMC_MEMORY=1 refreshes the library index together with the project index', async () => {
    const omcHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-cli-omc-')));
    process.env.OMC_HOME = omcHome;
    try {
      page('deploy-plan.md', []);
      addLibraryPage(omcHome);
      process.env.OMC_MEMORY = '1';
      const out = capture();

      expect(await memoryIndexCommand(root, {}, out.logger)).toBe(0);

      expect(out.lines.some(line => /^indexed \d+ documents at /.test(line))).toBe(true);
      expect(out.lines.some(line => /^library index: indexed \d+ documents at /.test(line))).toBe(true);
      expect(existsSync(globalIndexPath())).toBe(true);
    } finally {
      rmSync(omcHome, { recursive: true, force: true });
    }
  });

  it('index without OMC_MEMORY=1 leaves the library and its index alone', async () => {
    const omcHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-cli-omc-')));
    process.env.OMC_HOME = omcHome;
    try {
      page('deploy-plan.md', []);
      addLibraryPage(omcHome);
      const out = capture();

      expect(await memoryIndexCommand(root, {}, out.logger)).toBe(0);

      expect(existsSync(globalIndexPath())).toBe(false);
      expect(out.lines.some(line => line.startsWith('library index'))).toBe(false);
    } finally {
      rmSync(omcHome, { recursive: true, force: true });
    }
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

  it('status lists every store of the register with its state, under OMC_MEMORY=1 only', async () => {
    page('deploy-plan.md', []);
    const off = capture();
    await memoryStatusCommand(root, off.logger);
    expect(off.lines).not.toContain('stores:');

    process.env.OMC_MEMORY = '1';
    process.env.OMC_MEMORY_INDEX = '0';
    process.env.OMC_TEST_SQLITE_NO_FTS5 = '1';
    const on = capture();
    await memoryStatusCommand(root, on.logger);

    expect(on.lines).toContain('stores:');
    expect(on.lines.some((line) => line.startsWith('  claude-memory-history (computer): disabled: OMC_MEMORY_HISTORY is not 1; '))).toBe(true);
    expect(on.lines.some((line) => /^  wiki \(project\): \d+ items \(files and folders\) at /.test(line))).toBe(true);
    expect(on.lines.some((line) => line.startsWith('    consent: under OMC_MEMORY=1 a page is recalled only'))).toBe(true);
    expect(off.lines.some((line) => line.startsWith('    consent: '))).toBe(false);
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

  it('index --force rebuilds the library index too, and clears its vector pause', async () => {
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
    const omcHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-cli-omc-')));
    process.env.OMC_HOME = omcHome;
    try {
      addLibraryPage(omcHome);
      process.env.OMC_EMBED_URL = `http://127.0.0.1:${port}`;
      process.env.OMC_EMBED_MODEL = 'model-one';
      page('a-page.md', []);
      await searchGlobalLibrary('gateway', { limit: 5, egress: memoryEgress(root, root) });

      process.env.OMC_EMBED_MODEL = 'model-two';
      const before = capture();
      await memoryStatusCommand(root, before.logger);
      expect(before.lines).toContain('library vectors: paused (stored model-one, configured model-two)');

      const out = capture();
      expect(await memoryIndexCommand(root, { force: true }, out.logger)).toBe(0);
      expect(out.lines.some(line => line.startsWith('library index: indexed '))).toBe(true);
      const after = capture();
      await memoryStatusCommand(root, after.logger);
      expect(after.lines).toContain('library vectors: model-two');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(omcHome, { recursive: true, force: true });
    }
  });

  it('index --force names the library index as busy, and still reports the project index', async () => {
    const omcHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-cli-omc-')));
    process.env.OMC_HOME = omcHome;
    try {
      addLibraryPage(omcHome);
      page('a-page.md', []);
      await searchGlobalLibrary('gateway', { limit: 5 });
      const holder = new Database(globalIndexPath());
      holder.exec('BEGIN EXCLUSIVE');
      try {
        const out = capture();
        expect(await memoryIndexCommand(root, { force: true }, out.logger)).toBe(1);
        expect(out.lines.some(line => line.startsWith('indexed '))).toBe(true);
        expect(out.errors.some(line => line.startsWith('library index is busy: '))).toBe(true);
      } finally {
        holder.exec('ROLLBACK');
        holder.close();
      }
    } finally {
      rmSync(omcHome, { recursive: true, force: true });
    }
  });

  it('index --force names the project index when its document count fails, and still rebuilds the library', async () => {
    const omcHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-cli-omc-')));
    process.env.OMC_HOME = omcHome;
    try {
      addLibraryPage(omcHome);
      page('a-page.md', []);
      const counting = { db: { prepare: () => ({ get: () => { throw new Error('database is locked'); } }) }, close: vi.fn() };
      vi.mocked(openMemoryIndex).mockImplementationOnce(async () => counting as never);
      const out = capture();
      expect(await memoryIndexCommand(root, { force: true }, out.logger)).toBe(1);
      expect(out.errors.some(line => line.startsWith('memory index failed while counting its documents: '))).toBe(true);
      expect(out.lines.some(line => line.startsWith('library index: indexed '))).toBe(true);
    } finally {
      rmSync(omcHome, { recursive: true, force: true });
    }
  });

  it('search says the global library was not searched, as text and in --json, when its index cannot be opened', async () => {
    const omcHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-cli-omc-')));
    process.env.OMC_HOME = omcHome;
    process.env.OMC_MEMORY_SCOPE = 'project-tagged';
    try {
      page('a-page.md', []);
      // A directory where the library's index file belongs: the library cannot be opened, so its pages are missing from the answer.
      mkdirSync(globalIndexPath(), { recursive: true });
      const text = capture();
      expect(await memorySearchCommand(root, 'body', {}, text.logger)).toBe(0);
      expect(text.lines).toContain('not searched: global library');
      const json = capture();
      expect(await memorySearchCommand(root, 'body', { json: true }, json.logger)).toBe(0);
      expect(JSON.parse(json.lines.join('\n'))).toMatchObject({ unanswered: ['global'] });
    } finally {
      rmSync(omcHome, { recursive: true, force: true });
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
