import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'child_process';
import { createServer } from 'node:http';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import Database from 'better-sqlite3';
import { wikiAddTool, wikiQueryTool } from '../../../tools/wiki-tools.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { acquireFileLock, acquireFileLockSync, releaseFileLockSync } from '../../../lib/file-lock.js';
import { memoryEgress } from '../../../lib/external-policy.js';
import { loadSqliteEngine, sqliteErrorCode } from '../../../../scripts/lib/sqlite-engine.mjs';
import { serializePage } from '../storage.js';
import { WIKI_SCHEMA_VERSION } from '../types.js';
import {
  globalIndexPath,
  MEMORY_INDEX_SCHEMA_VERSION,
  memoryIndexPath,
  searchGlobalLibrary,
  searchMemoryWiki,
} from '../memory-index.js';

// The lock functions are pass-through spies: a test can act at the moment a build takes its lock, and every other call is real.
vi.mock('../../../lib/file-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/file-lock.js')>();
  return {
    ...actual,
    acquireFileLock: vi.fn(actual.acquireFileLock),
    acquireFileLockSync: vi.fn(actual.acquireFileLockSync),
  };
});

const ENV_KEYS = [
  'OMC_HOME', 'OMC_MEMORY_SCOPE', 'OMC_MEMORY', 'OMC_EMBED_URL', 'OMC_EMBED_MODEL', 'OMC_MEMORY_INDEX',
  'OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE',
] as const;
/** node:sqlite is built in from Node 22; the library index runs on it when better-sqlite3 does not load. */
const MUST_LOAD_NODE_SQLITE = Number(process.versions.node.split('.')[0]) >= 22;
/** The child processes load the TypeScript sources through tsx, from the repository's own install. */
const TSX_LOADER = new URL('../../../../node_modules/tsx/dist/loader.mjs', import.meta.url).href;
const MEMORY_INDEX_URL = new URL('../memory-index.ts', import.meta.url).href;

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

describe('memory library index: its own file, hand-over and one ranking', () => {
  let home: string;
  let root: string;
  let originalCwd: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    originalCwd = process.cwd();
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    home = realpathSync.native(mkdtempSync(join(tmpdir(), 'library-index-home-')));
    process.env.OMC_HOME = join(home, 'omc');
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'library-index-repo-')));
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
    rmSync(home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  const add = (title: string, content: string) => wikiAddTool.handler({ title, content, workingDirectory: root });

  /** A page in the global library, written by hand: the library is read-only for OMC. */
  function addLibraryPage(filename: string, title: string, body: string): void {
    const dir = join(process.env.OMC_HOME as string, 'global-memory', 'wiki');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, filename), serializePage({
      filename,
      frontmatter: {
        title, tags: [], created: '2027-01-01T00:00:00.000Z', updated: '2027-01-01T00:00:00.000Z',
        sources: [], links: [], category: 'reference', confidence: 'medium', schemaVersion: WIKI_SCHEMA_VERSION,
      },
      content: `\n${body}\n`,
    }));
  }

  const titlesOf = (result: { matches: Array<{ doc: { title: string } }> } | null) => (result?.matches ?? []).map(match => match.doc.title);

  it('keeps the library pages out of the project index', async () => {
    addLibraryPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');
    await add('Project deploy', 'Deploy from this project.');

    await searchMemoryWiki(root, 'gateway', { limit: 5, scopes: ['project'] });

    const index = new Database(memoryIndexPath(root), { readonly: true });
    const scopes = (index.prepare('SELECT DISTINCT scope FROM documents').all() as Array<{ scope: string }>).map(row => row.scope);
    index.close();
    expect(scopes).toEqual(['project']);
  });

  it('keeps the library index in its own file beside the library, and searches it without a project', async () => {
    addLibraryPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');

    const result = await searchGlobalLibrary('gateway', { limit: 5 });

    expect(titlesOf(result)).toEqual(['Shared runbook']);
    expect(result?.matches[0]?.doc.scope).toBe('global');
    expect(result?.meaningMin).toBeNull();
    expect(globalIndexPath()).toBe(join(process.env.OMC_HOME as string, 'global-memory', 'state', 'index', `memory.db.v${MEMORY_INDEX_SCHEMA_VERSION}`));
    expect(existsSync(globalIndexPath())).toBe(true);
    expect(readFileSync(join(process.env.OMC_HOME as string, 'global-memory', 'state', '.gitignore'), 'utf8')).toBe('*\n');
    expect(existsSync(memoryIndexPath(root))).toBe(false);
  });

  it('ranks the project pages and the library pages together, each hit once', async () => {
    addLibraryPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');
    await add('Gateway runbook', 'The project gateway runs on port 8443.');

    const result = await searchMemoryWiki(root, 'gateway', { limit: 8, scopes: ['project', 'global'] });

    expect(titlesOf(result).sort()).toEqual(['Gateway runbook', 'Shared runbook']);
    expect(result?.matches.map(match => match.doc.scope).sort()).toEqual(['global', 'project']);
  });

  it('hands the library vectors over to the library index before the project index is rebuilt without them', async () => {
    addLibraryPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');
    await searchGlobalLibrary('gateway', { limit: 5 });
    const library = new Database(globalIndexPath(), { readonly: true });
    const sha = (library.prepare('SELECT text_sha256 AS sha FROM documents').get() as { sha: string }).sha;
    library.close();

    await add('Project deploy', 'Deploy from this project.');
    await searchMemoryWiki(root, 'deploy', { limit: 5, scopes: ['project'] });
    // An index of the previous layout: the library page is in the project index, with a vector made by model-one.
    const previous = new Database(memoryIndexPath(root));
    previous.prepare(`INSERT INTO documents (key, id, kind, scope, title, aliases, tags, tag_keys, content, category, confidence, origin,
        sha256, text_sha256, path, line_start, line_end, updated_at, expires_at, about, valid_from, valid_until)
      VALUES ('global:shared-runbook', 'global:shared-runbook', 'wiki', 'global', 'Shared runbook', '[]', '[]', '[]',
        'Rotate the shared gateway token quarterly.', NULL, NULL, 'stated', 'legacy', ?, 'legacy.md', 1, NULL, 0, NULL, '[]', NULL, NULL)`).run(sha);
    previous.prepare("INSERT INTO vectors (text_sha256, model, dim, vec) VALUES (?, 'model-one', 2, ?)")
      .run(sha, Buffer.from(new Float32Array([1, 0]).buffer));
    previous.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('embed_model', 'model-one')").run();
    previous.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('embed_dim', '2')").run();
    previous.close();

    await add('Project runbook', 'A second project page makes the index stale.');
    await searchMemoryWiki(root, 'deploy', { limit: 5, scopes: ['project'] });

    const index = new Database(memoryIndexPath(root), { readonly: true });
    const scopes = (index.prepare('SELECT DISTINCT scope FROM documents').all() as Array<{ scope: string }>).map(row => row.scope);
    index.close();
    expect(scopes).toEqual(['project']);
    const handed = new Database(globalIndexPath(), { readonly: true });
    const count = (handed.prepare("SELECT COUNT(*) AS n FROM vectors WHERE text_sha256 = ? AND model = 'model-one'").get(sha) as { n: number }).n;
    const model = (handed.prepare("SELECT value FROM meta WHERE key = 'embed_model'").get() as { value: string }).value;
    handed.close();
    expect(count).toBe(1);
    expect(model).toBe('model-one');
  });

  it('sends no request to the model for a library page whose vector the project index handed over', async () => {
    addLibraryPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');
    await searchGlobalLibrary('gateway', { limit: 5 });
    const library = new Database(globalIndexPath(), { readonly: true });
    const sha = (library.prepare('SELECT text_sha256 AS sha FROM documents').get() as { sha: string }).sha;
    library.close();
    await add('Project deploy', 'Deploy from this project.');
    await searchMemoryWiki(root, 'deploy', { limit: 5, scopes: ['project'] });
    // The previous layout: the project index holds the library page and a vector of it, made by model-one.
    const previous = new Database(memoryIndexPath(root));
    previous.prepare(`INSERT INTO documents (key, id, kind, scope, title, aliases, tags, tag_keys, content, category, confidence, origin,
        sha256, text_sha256, path, line_start, line_end, updated_at, expires_at, about, valid_from, valid_until)
      VALUES ('global:shared-runbook', 'global:shared-runbook', 'wiki', 'global', 'Shared runbook', '[]', '[]', '[]',
        'Rotate the shared gateway token quarterly.', NULL, NULL, 'stated', 'legacy', ?, 'legacy.md', 1, NULL, 0, NULL, '[]', NULL, NULL)`).run(sha);
    previous.prepare("INSERT INTO vectors (text_sha256, model, dim, vec) VALUES (?, 'model-one', 2, ?)")
      .run(sha, Buffer.from(new Float32Array([1, 0]).buffer));
    previous.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('embed_model', 'model-one')").run();
    previous.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('embed_dim', '2')").run();
    previous.close();
    await add('Project runbook', 'A second project page makes the index stale.');
    // No egress: the project index is rebuilt and hands the library vector over without a request.
    await searchMemoryWiki(root, 'deploy', { limit: 5, scopes: ['project'] });

    // From here on the endpoint answers, and every text that is missing a vector is sent to it.
    process.env.OMC_EMBED_URL = 'http://127.0.0.1:1';
    process.env.OMC_EMBED_MODEL = 'model-one';
    const egress = memoryEgress(root, root);
    const requested: string[] = [];
    vi.spyOn(egress, 'fetch').mockImplementation(async (_url, init) => {
      const body = String(init?.body ?? '');
      requested.push(body);
      const { input } = JSON.parse(body) as { input: string[] };
      return new Response(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [0, 1] })) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    await searchMemoryWiki(root, 'deploy', { limit: 5, scopes: ['project', 'global'], egress });

    // The project's own texts are sent, so the endpoint was reached; the library page's text is not.
    expect(requested.some(body => body.includes('Deploy from this project.'))).toBe(true);
    expect(requested.filter(body => body.includes('Rotate the shared gateway token quarterly.'))).toEqual([]);
  });

  it('hands the vectors over to a library that another process holds busy, without waiting for its build lock', async () => {
    addLibraryPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');
    await searchGlobalLibrary('gateway', { limit: 5 });
    const library = new Database(globalIndexPath(), { readonly: true });
    const sha = (library.prepare('SELECT text_sha256 AS sha FROM documents').get() as { sha: string }).sha;
    library.close();
    await add('Project deploy', 'Deploy from this project.');
    await searchMemoryWiki(root, 'deploy', { limit: 5, scopes: ['project'] });
    // A project index of the previous layout holds the library page, so the next search has rows to hand over.
    const previous = new Database(memoryIndexPath(root));
    previous.prepare(`INSERT INTO documents (key, id, kind, scope, title, aliases, tags, tag_keys, content, category, confidence, origin,
        sha256, text_sha256, path, line_start, line_end, updated_at, expires_at, about, valid_from, valid_until)
      VALUES ('global:shared-runbook', 'global:shared-runbook', 'wiki', 'global', 'Shared runbook', '[]', '[]', '[]',
        'Rotate the shared gateway token quarterly.', NULL, NULL, 'stated', 'legacy', ?, 'legacy.md', 1, NULL, 0, NULL, '[]', NULL, NULL)`).run(sha);
    previous.close();
    await add('Project runbook', 'A second project page makes the index stale.');
    // The library index is gone and its build lock is held by another process.
    rmSync(globalIndexPath(), { force: true });
    mkdirSync(dirname(globalIndexPath()), { recursive: true });
    const holder = acquireFileLockSync(`${globalIndexPath()}.build.lock`);
    expect(holder).not.toBeNull();
    vi.mocked(acquireFileLock).mockClear();
    try {
      await searchMemoryWiki(root, 'deploy', { limit: 5, scopes: ['project', 'global'] });
    } finally {
      if (holder) releaseFileLockSync(holder);
    }

    // The first request for the library's build lock is the hand-over's: it gets one attempt, not the search's wait.
    const libraryLock = `${globalIndexPath()}.build.lock`;
    const requests = vi.mocked(acquireFileLock).mock.calls.filter(([lockPath]) => lockPath === libraryLock);
    expect(requests[0]?.[1]).toEqual({ timeoutMs: 0 });
  });

  it('answers a library search from its readable index at once while another process holds the build lock', async () => {
    addLibraryPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');
    await searchGlobalLibrary('gateway', { limit: 5 });
    addLibraryPage('new-runbook.md', 'New runbook', 'Rotate the new gateway key monthly.');
    const holder = acquireFileLockSync(`${globalIndexPath()}.build.lock`);
    expect(holder).not.toBeNull();
    vi.mocked(acquireFileLock).mockClear();
    try {
      // The index is stale and its refresh cannot take the lock: the search answers from the index it has, and does not wait.
      expect(titlesOf(await searchGlobalLibrary('gateway', { limit: 5 }))).toEqual(['Shared runbook']);
    } finally {
      if (holder) releaseFileLockSync(holder);
    }
    expect(vi.mocked(acquireFileLock)).toHaveBeenCalledWith(`${globalIndexPath()}.build.lock`, { timeoutMs: 0 });
    // The next open, with the lock free, refreshes the index.
    expect(titlesOf(await searchGlobalLibrary('monthly', { limit: 5 }))).toEqual(['New runbook']);
  });

  /** One child process that searches the library from no project. It answers when it exits, so a test waits for the exit, not a delay. */
  function searchInChild(): Promise<{ code: number | null; stdout: string; stderr: string }> {
    const script = `
      const { searchGlobalLibrary } = await import(process.argv[1]);
      const result = await searchGlobalLibrary('gateway', { limit: 5 });
      process.stdout.write(JSON.stringify((result?.matches ?? []).map(match => match.doc.title)));
    `;
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', TSX_LOADER, '--input-type=module', '-e', script, MEMORY_INDEX_URL], {
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', chunk => { stdout += String(chunk); });
      child.stderr?.on('data', chunk => { stderr += String(chunk); });
      child.once('error', reject);
      child.once('close', code => resolve({ code, stdout, stderr }));
    });
  }

  it('six processes that open a missing library index at once each answer with its page', async () => {
    addLibraryPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');

    const runs = await Promise.all(Array.from({ length: 6 }, () => searchInChild()));

    expect(runs.map(run => run.code)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(runs.map(run => JSON.parse(run.stdout))).toEqual(Array.from({ length: 6 }, () => ['Shared runbook']));
    expect(existsSync(globalIndexPath())).toBe(true);
  });

  it('updates a library index that another handle holds open in place, without replacing the file', async () => {
    addLibraryPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');
    await searchGlobalLibrary('gateway', { limit: 5 });
    const reader = new Database(globalIndexPath(), { readonly: true });
    try {
      const inode = statSync(globalIndexPath()).ino;
      addLibraryPage('new-runbook.md', 'New runbook', 'Rotate the new gateway key monthly.');

      expect(titlesOf(await searchGlobalLibrary('monthly', { limit: 5 }))).toEqual(['New runbook']);
      expect(statSync(globalIndexPath()).ino).toBe(inode);
      expect((reader.prepare('SELECT COUNT(*) AS n FROM documents').get() as { n: number }).n).toBe(2);
    } finally {
      reader.close();
    }
  });

  it('builds a damaged library index again and answers the search', async () => {
    addLibraryPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');
    await searchGlobalLibrary('gateway', { limit: 5 });
    // Only the documents page is damaged: the metadata still reads as this schema, so the damage is found by the search itself.
    damageDocumentsPage(globalIndexPath());

    expect(titlesOf(await searchGlobalLibrary('gateway', { limit: 5 }))).toEqual(['Shared runbook']);
  });

  it('names the read-only and cannot-open codes that node:sqlite reports by number', () => {
    expect(sqliteErrorCode({ errcode: 8, message: 'attempt to write a readonly database' })).toBe('SQLITE_READONLY');
    expect(sqliteErrorCode({ errcode: 14, message: 'unable to open database file' })).toBe('SQLITE_CANTOPEN');
  });

  it('two projects share one library index, and each finds its own pages next to the library pages', async () => {
    addLibraryPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');
    await add('Gateway runbook', 'The gateway of this project runs on port 8443.');
    const other = realpathSync.native(mkdtempSync(join(tmpdir(), 'library-index-other-')));
    try {
      execFileSync('git', ['init', '-q'], { cwd: other });
      // wiki_add resolves its project from the working directory, so the other project is the current one while its page is added.
      process.chdir(other);
      clearWorktreeCache();
      try {
        const added = await wikiAddTool.handler({ title: 'Gateway notes', content: 'The gateway of the other project retries twice.', workingDirectory: other });
        expect(added.isError).toBeUndefined();
      } finally {
        process.chdir(root);
        clearWorktreeCache();
      }

      const first = await searchMemoryWiki(root, 'gateway', { limit: 8, scopes: ['project', 'global'] });
      const second = await searchMemoryWiki(other, 'gateway', { limit: 8, scopes: ['project', 'global'] });

      expect(titlesOf(first).sort()).toEqual(['Gateway runbook', 'Shared runbook']);
      expect(titlesOf(second).sort()).toEqual(['Gateway notes', 'Shared runbook']);
      const library = new Database(globalIndexPath(), { readonly: true });
      try {
        expect((library.prepare("SELECT COUNT(*) AS n FROM documents WHERE scope = 'global'").get() as { n: number }).n).toBe(1);
      } finally {
        library.close();
      }
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('keeps the vectors that another process stores for the library while this one waits for the build lock', async () => {
    addLibraryPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');
    await searchGlobalLibrary('gateway', { limit: 5 });
    const library = new Database(globalIndexPath());
    const sha = (library.prepare('SELECT text_sha256 AS sha FROM documents').get() as { sha: string }).sha;
    library.prepare("INSERT INTO vectors (text_sha256, model, dim, vec) VALUES (?, 'model-one', 2, ?)")
      .run(sha, Buffer.from(new Float32Array([1, 0]).buffer));
    library.close();
    // This search finds no index. Before it takes the build lock, another process stores the index (a copy of this one).
    const stored = join(home, 'stored-library-index.db');
    copyFileSync(globalIndexPath(), stored);
    rmSync(globalIndexPath());
    const actual = await vi.importActual<typeof import('../../../lib/file-lock.js')>('../../../lib/file-lock.js');
    vi.mocked(acquireFileLock).mockImplementationOnce((lockPath, opts) => {
      copyFileSync(stored, globalIndexPath());
      return actual.acquireFileLock(lockPath, opts);
    });

    expect(titlesOf(await searchGlobalLibrary('gateway', { limit: 5 }))).toEqual(['Shared runbook']);

    const after = new Database(globalIndexPath(), { readonly: true });
    try {
      expect((after.prepare('SELECT COUNT(*) AS n FROM vectors WHERE text_sha256 = ?').get(sha) as { n: number }).n).toBe(1);
    } finally {
      after.close();
    }
  });

  it('leaves a library index that another process holds busy as it is, and answers no hit for that search', async () => {
    addLibraryPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');
    await searchGlobalLibrary('gateway', { limit: 5 });
    const holder = new Database(globalIndexPath());
    holder.exec('BEGIN EXCLUSIVE');
    try {
      expect(await searchGlobalLibrary('gateway', { limit: 5 })).toBeNull();
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
    }

    expect(titlesOf(await searchGlobalLibrary('gateway', { limit: 5 }))).toEqual(['Shared runbook']);
  });

  it('keeps the project results when the library is held busy after it was opened, and names the library', async () => {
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
    addLibraryPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');
    await add('Gateway runbook', 'The project gateway runs on port 8443.');
    await searchGlobalLibrary('gateway', { limit: 5 });
    process.env.OMC_EMBED_URL = `http://127.0.0.1:${port}`;
    process.env.OMC_EMBED_MODEL = 'model-one';
    const { acquireFileLockSync: realLock } = await vi.importActual<typeof import('../../../lib/file-lock.js')>('../../../lib/file-lock.js');
    const libraryVectors = `${globalIndexPath()}.vectors.lock`;
    const holder: { db?: Database.Database } = {};
    // The library's vector fill takes its lock here: from then on another process holds the library file busy, after it was opened.
    vi.mocked(acquireFileLockSync).mockImplementation((path: string) => {
      if (path === libraryVectors) {
        holder.db = new Database(globalIndexPath());
        holder.db.exec('BEGIN EXCLUSIVE');
      }
      return realLock(path);
    });
    try {
      const result = await searchMemoryWiki(root, 'gateway', { limit: 5, scopes: ['project', 'global'], egress: memoryEgress(root, root) });

      expect(titlesOf(result)).toEqual(['Gateway runbook']);
      expect(result?.unanswered).toEqual(['global']);
    } finally {
      vi.mocked(acquireFileLockSync).mockImplementation(realLock);
      holder.db?.exec('ROLLBACK');
      holder.db?.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('takes over a build lock left by a process that died, once it is thirty seconds old', async () => {
    addLibraryPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');
    const lock = `${globalIndexPath()}.build.lock`;
    mkdirSync(dirname(globalIndexPath()), { recursive: true });
    writeFileSync(lock, '');
    const stale = new Date(Date.now() - 40_000);
    utimesSync(lock, stale, stale);

    expect(titlesOf(await searchGlobalLibrary('gateway', { limit: 5 }))).toEqual(['Shared runbook']);
    expect(existsSync(lock)).toBe(false);
  });

  it('a project that cannot be indexed makes the combined search null, and the library alone still answers', async () => {
    addLibraryPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');
    await add('Gateway runbook', 'The project gateway runs on port 8443.');
    // A directory where the project's index file belongs: the project cannot be indexed.
    mkdirSync(memoryIndexPath(root), { recursive: true });

    expect(await searchMemoryWiki(root, 'gateway', { limit: 5, scopes: ['project', 'global'] })).toBeNull();
    expect(titlesOf(await searchGlobalLibrary('gateway', { limit: 5 }))).toEqual(['Shared runbook']);
  });

  it('a library that cannot be indexed leaves the project results in place', async () => {
    addLibraryPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');
    await add('Gateway runbook', 'The project gateway runs on port 8443.');
    // A directory where the library's index file belongs: the library cannot be opened, nor replaced.
    mkdirSync(globalIndexPath(), { recursive: true });

    const result = await searchMemoryWiki(root, 'gateway', { limit: 5, scopes: ['project', 'global'] });

    expect(titlesOf(result)).toEqual(['Gateway runbook']);
    expect(await searchGlobalLibrary('gateway', { limit: 5 })).toBeNull();
  });

  it('names the library as a scope that did not answer when its index cannot be opened', async () => {
    addLibraryPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');
    await add('Gateway runbook', 'The project gateway runs on port 8443.');
    // A directory where the library's index file belongs: the library cannot be opened, so its pages are missing from the answer.
    mkdirSync(globalIndexPath(), { recursive: true });

    const result = await searchMemoryWiki(root, 'gateway', { limit: 5, scopes: ['project', 'global'] });

    expect(titlesOf(result)).toEqual(['Gateway runbook']);
    expect(result?.unanswered).toEqual(['global']);
  });

  it('wiki_query names the library as not searched, and keeps the project hit', async () => {
    process.env.OMC_MEMORY_INDEX = '1';
    process.env.OMC_MEMORY_SCOPE = 'project-tagged';
    await add('Gateway runbook', 'The project gateway runs on port 8443.');
    // A directory where the library's index file belongs: the library cannot be opened, while the project index still answers.
    mkdirSync(globalIndexPath(), { recursive: true });

    const result = await wikiQueryTool.handler({ query: 'gateway', workingDirectory: root });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('not searched: global library');
    expect(result.content[0].text).toContain('### 1. Gateway runbook');
  });

  it('wiki_query names the library as not searched when no page matches either', async () => {
    process.env.OMC_MEMORY_INDEX = '1';
    process.env.OMC_MEMORY_SCOPE = 'project-tagged';
    await add('Gateway runbook', 'The project gateway runs on port 8443.');
    mkdirSync(globalIndexPath(), { recursive: true });

    const result = await wikiQueryTool.handler({ query: 'zebra', workingDirectory: root });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('not searched: global library\n\nNo wiki pages match "zebra".');
  });

  it('reports no unanswered scope when both indexes answer', async () => {
    addLibraryPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');
    await add('Gateway runbook', 'The project gateway runs on port 8443.');

    const result = await searchMemoryWiki(root, 'gateway', { limit: 5, scopes: ['project', 'global'] });

    expect(result).not.toHaveProperty('unanswered');
  });

  it('reports the vectors paused when the library holds another model, though the project index can take the query', async () => {
    addLibraryPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');
    await searchGlobalLibrary('gateway', { limit: 5 });
    const library = new Database(globalIndexPath());
    library.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('embed_model', 'model-two')").run();
    library.close();
    await add('Gateway runbook', 'The project gateway runs on port 8443.');
    // Nothing listens on this port: the query embedding fails, and the library's model still shows as paused.
    process.env.OMC_EMBED_URL = 'http://127.0.0.1:1';
    process.env.OMC_EMBED_MODEL = 'model-one';

    const result = await searchMemoryWiki(root, 'gateway', { limit: 5, scopes: ['project', 'global'], egress: memoryEgress(root, root) });

    expect(result?.vectorPaused).toBe(true);
    expect(titlesOf(result).sort()).toEqual(['Gateway runbook', 'Shared runbook']);
  });

  it.skipIf(!MUST_LOAD_NODE_SQLITE)('builds and searches the library index on node:sqlite as well', async () => {
    addLibraryPage('shared-runbook.md', 'Shared runbook', 'Rotate the shared gateway token quarterly.');
    process.env.OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE = '1';
    try {
      expect(loadSqliteEngine().engine).toBe('node:sqlite');
      expect(titlesOf(await searchGlobalLibrary('gateway', { limit: 5 }))).toEqual(['Shared runbook']);
      damageDocumentsPage(globalIndexPath());
      expect(titlesOf(await searchGlobalLibrary('gateway', { limit: 5 }))).toEqual(['Shared runbook']);
    } finally {
      delete process.env.OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE;
    }
  });
});
