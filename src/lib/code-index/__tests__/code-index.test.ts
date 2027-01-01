import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, appendFileSync, existsSync, statSync, symlinkSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from 'better-sqlite3';
import { openCodeIndex, refreshCodeIndex } from '../refresh.js';
import { enclosingAt, indexPath, lexicalSearch, searchCode } from '../graph.js';
import { calleesOf, callersOf, diagramOf, historyOf, impactOf, testGate, testsFor } from '../edges.js';
import {
  pointerBlock,
  pointerBlockWithin,
  POINTER_DEADLINE_MS,
  POINTER_HEADER,
  promptQuery,
  codePointersEnabled,
  codePointersAgentsEnabled,
} from '../pointers.js';
import { parseFileBatch } from '../parse.js';
import { listCodeFiles } from '../files.js';
import { codeIndexDbPath, defsNamed, fileStates, nameWords, refsNamed, skippedFileStates } from '../store.js';
import { isTestPath } from '../test-paths.js';
import { chunkSource } from '../../../features/semantic-index/chunker.js';
import type { SemanticSearchResult } from '../../../features/semantic-index/search.js';
import { buildToolWorker } from '../../../__tests__/helpers/tool-worker.js';
import { loadSqliteEngine } from '../../../../scripts/lib/sqlite-engine.mjs';

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
};

const RETRY_TS = `import { put } from './client';

export async function retryUpload(key: string, body: string, attempts = 3): Promise<void> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await put(key, body);
      return;
    } catch (error) {
      if (attempt === attempts) throw error;
    }
  }
}
`;

const CLIENT_TS = `export async function put(key: string, body: string): Promise<void> {
  void key;
  void body;
}
`;

const RETRY_TEST_TS = `import { retryUpload } from './retry';

it('retries the upload', async () => {
  await retryUpload('key', 'body');
});
`;

const README_MD = `# Project

## Uploads

\`retryUpload\` retries a failed upload and calls \`put\` from the client.
`;

let roots: string[] = [];
let worker: ReturnType<typeof buildToolWorker> | undefined;

// The parse task runs in the tool worker, built here from the current sources.
beforeAll(() => {
  worker = buildToolWorker();
  vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', worker.script);
}, 60_000);

afterAll(() => {
  vi.unstubAllEnvs();
  worker?.remove();
});

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, env: { ...process.env, ...GIT_ENV }, stdio: ['ignore', 'ignore', 'pipe'] });
}

function write(root: string, rel: string, content: string | Buffer): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
}

/** A git repository with the given files committed and indexed. The caller closes the returned database. */
async function indexedRepo(files: Record<string, string>): Promise<{ repo: string; repoDb: Database }> {
  const repo = mkdtempSync(join(tmpdir(), 'omc-code-index-'));
  roots.push(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  for (const [rel, content] of Object.entries(files)) write(repo, rel, content);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  await refreshCodeIndex(repo);
  return { repo, repoDb: openCodeIndex(repo) };
}

/** A git repository with two commits: retryUpload is defined in uploads/retry.ts and documented in README.md. */
function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'omc-code-index-'));
  roots.push(root);
  git(root, ['init', '-q', '-b', 'main']);
  write(root, 'uploads/retry.ts', RETRY_TS);
  write(root, 'uploads/client.ts', CLIENT_TS);
  write(root, 'uploads/retry.test.ts', RETRY_TEST_TS);
  write(root, 'README.md', README_MD);
  write(root, 'notes/backoff.txt', 'The retry backoff doubles after each attempt.\n');
  write(root, 'bin/data.dat', Buffer.from('\0backoff\n'));
  write(root, 'big/generated.ts', `export function bigFn(): number {\n  return 1;\n}\n// ${'x'.repeat(1_100_000)}\n`);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'add uploads']);
  // The second commit changes a line inside retryUpload, so its history has two entries.
  write(root, 'uploads/retry.ts', RETRY_TS.replace('attempts = 3', 'attempts = 4'));
  git(root, ['commit', '-q', '-am', 'raise attempts']);
  return root;
}

let root: string;
let db: Database;

beforeEach(async () => {
  root = makeRepo();
  // Untracked file: listed by git ls-files --others, so indexed too.
  write(root, 'uploads/fresh.ts', 'export function freshUpload(): void {}\n');
  await refreshCodeIndex(root);
  db = openCodeIndex(root);
});

afterEach(() => {
  db.close();
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
  roots = [];
});

describe('regressions of review round 2', () => {
  it('names the definition that overlaps a semantic chunk most, for a chunk from chunkSource', async () => {
    const [chunk] = await chunkSource('uploads/retry.ts', RETRY_TS);
    // The chunk starts on the import line, so its first line alone is outside every definition.
    expect(chunk.startLine).toBe(1);
    const fake = async (): Promise<SemanticSearchResult> =>
      ({
        state: 'ok',
        hits: [{ path: 'uploads/retry.ts', startLine: chunk.startLine, endLine: chunk.endLine, score: 0.9 }],
      }) as SemanticSearchResult;
    const answer = await searchCode(root, db, { query: 'upload', mode: 'semantic', limit: 5 }, { searchSemantic: fake });
    expect(answer.data[0]).toMatchObject({ path: 'uploads/retry.ts', name: 'retryUpload', kind: 'def', line: 3 });
  });

  it('a semantic chunk holding a method and the gap after it names the method, not the class around it', async () => {
    const { repo, repoDb } = await indexedRepo({
      'src/queue.ts': 'export class Queue {\n  push(x: number): void {\n    void x;\n  }\n\n  pop(): number {\n    return 1;\n  }\n}\n',
    });
    try {
      const fake = async (): Promise<SemanticSearchResult> =>
        ({ state: 'ok', hits: [{ path: 'src/queue.ts', startLine: 2, endLine: 5, score: 0.9 }] }) as SemanticSearchResult;
      const answer = await searchCode(repo, repoDb, { query: 'push', mode: 'semantic', limit: 5 }, { searchSemantic: fake });
      expect(answer.data[0]).toMatchObject({ path: 'src/queue.ts', name: 'push', kind: 'def', line: 2, endLine: 4 });
    } finally {
      repoDb.close();
    }
  });

  it('a semantic chunk holding a whole small class with its methods names the class, not a method', async () => {
    const { repo, repoDb } = await indexedRepo({
      'src/small.ts': 'export class Queue {\n  push(x: number): void {\n    void x;\n  }\n\n  pop(): number {\n    return 1;\n  }\n}\n',
    });
    try {
      const fake = async (): Promise<SemanticSearchResult> =>
        ({ state: 'ok', hits: [{ path: 'src/small.ts', startLine: 1, endLine: 9, score: 0.9 }] }) as SemanticSearchResult;
      const answer = await searchCode(repo, repoDb, { query: 'queue', mode: 'semantic', limit: 5 }, { searchSemantic: fake });
      expect(answer.data[0]).toMatchObject({ path: 'src/small.ts', name: 'Queue', line: 1, endLine: 9 });
    } finally {
      repoDb.close();
    }
  });

  it('a semantic chunk names the function it overlaps most, not a constant after it that the chunk holds whole', async () => {
    const { repo, repoDb } = await indexedRepo({
      'src/limits.ts': 'export function total(): number {\n  let sum = 0;\n  sum += 1;\n  sum += 2;\n  return sum;\n}\nexport const LIMIT = 5;\n',
    });
    try {
      const fake = async (): Promise<SemanticSearchResult> =>
        ({ state: 'ok', hits: [{ path: 'src/limits.ts', startLine: 3, endLine: 7, score: 0.9 }] }) as SemanticSearchResult;
      const answer = await searchCode(repo, repoDb, { query: 'limit', mode: 'semantic', limit: 5 }, { searchSemantic: fake });
      expect(answer.data[0]).toMatchObject({ path: 'src/limits.ts', name: 'total', kind: 'def', line: 1 });
    } finally {
      repoDb.close();
    }
  });

  it('hybrid mode lists a definition once when the lexical and the semantic list both find it', async () => {
    const fake = async (): Promise<SemanticSearchResult> =>
      ({ state: 'ok', hits: [{ path: 'uploads/retry.ts', startLine: 1, endLine: 12, score: 0.9 }] }) as SemanticSearchResult;
    const result = await searchCode(root, db, { query: 'retry upload', mode: 'hybrid', limit: 10 }, { searchSemantic: fake });
    expect(result.data.filter((item) => item.name === 'retryUpload')).toHaveLength(1);
  });

  it('code_callees and the diagram of a name with two definitions do not show the name calling itself', async () => {
    const { repo, repoDb } = await indexedRepo({
      'src/store.ts': 'export class Store {\n  remove(id: string): void {\n    void id;\n  }\n}\n',
      'src/service.ts': 'export class Service {\n  remove(id: string): void {\n    void id;\n  }\n}\n',
    });
    try {
      expect(calleesOf(repoDb, 'remove').data.callees).toEqual([]);
      expect(diagramOf(repoDb, 'remove', 1)).not.toContain('-->');
    } finally {
      repoDb.close();
    }
  });

  it('code_callees and the diagram of a recursive function with one definition do not show it calling itself', async () => {
    const { repo, repoDb } = await indexedRepo({
      'src/walk.ts': 'export function walk(n: number): void {\n  if (n > 0) walk(n - 1);\n}\n',
    });
    try {
      expect(calleesOf(repoDb, 'walk').data.callees).toEqual([]);
      expect(diagramOf(repoDb, 'walk', 1)).not.toContain('-->');
      expect(callersOf(repo, repoDb, 'walk').data.callers).toEqual([]);
    } finally {
      repoDb.close();
    }
  });

  it('code_callers and code_impact keep a caller written on the line of one of two definitions', async () => {
    const { repo, repoDb } = await indexedRepo({
      'src/store.ts': 'export class Store {\n  remove(id: string): void {\n    void id;\n  }\n}\n',
      'src/service.ts': 'export class Service {\n  remove(id: string): void { new Store().remove(id); }\n}\n',
      'src/service.test.ts': 'export class Fake {\n  remove(id: string): void { new Store().remove(id); }\n}\n',
    });
    try {
      const callers = callersOf(repo, repoDb, 'remove').data.callers;
      expect(callers).toContainEqual(expect.objectContaining({ kind: 'def', path: 'src/service.ts', name: 'remove' }));
      expect(impactOf(repo, repoDb, 'remove', 1).data.nodes.map((node) => node.path)).toContain('src/service.ts');
      expect(testsFor(repo, repoDb, 'remove').data.tests).toContain('src/service.test.ts');
      expect(diagramOf(repoDb, 'remove', 1)).toMatch(/(n\d+)\["remove"\] --> \1\["remove"\]/);
    } finally {
      repoDb.close();
    }
  });

  it('the diagram of a name reached in two steps keeps a call written on the line of one of two definitions', async () => {
    const { repoDb } = await indexedRepo({
      'src/store.ts': 'export class Store {\n  purge(id: string): void {\n    void id;\n  }\n}\n',
      'src/service.ts': 'export class Service {\n  purge(id: string): void { new Store().purge(id); remove(id); }\n}\n',
      'src/list.ts': 'export function remove(id: string): void {\n  void id;\n}\n',
    });
    try {
      expect(diagramOf(repoDb, 'remove', 2)).toMatch(/(n\d+)\["purge"\] --> \1\["purge"\]/);
    } finally {
      repoDb.close();
    }
  });

  it('code_callees keeps a call written on the line of a definition with two definitions', async () => {
    const { repo, repoDb } = await indexedRepo({
      'src/store.ts': 'export class Store {\n  remove(id: string): void {\n    void id;\n  }\n}\n',
      'src/service.ts': 'export class Service {\n  remove(id: string): void { new Store().remove(id); }\n}\n',
    });
    try {
      const callees = calleesOf(repoDb, 'remove').data.callees;
      expect(callees).toContainEqual(expect.objectContaining({ path: 'src/store.ts', name: 'remove' }));
    } finally {
      repoDb.close();
    }
  });

  it('two roots under one workspace marker keep separate indexes', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'omc-code-index-ws-'));
    roots.push(workspace);
    write(workspace, '.omc-workspace', '');
    const alpha = join(workspace, 'alpha');
    const beta = join(workspace, 'beta');
    for (const [repo, file, name] of [
      [alpha, 'alpha.ts', 'alphaOnly'],
      [beta, 'beta.ts', 'betaOnly'],
    ]) {
      mkdirSync(repo, { recursive: true });
      git(repo, ['init', '-q', '-b', 'main']);
      write(repo, file, `export function ${name}(): void {}\n`);
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-q', '-m', 'init']);
    }
    await refreshCodeIndex(alpha);
    await refreshCodeIndex(beta);
    expect(codeIndexDbPath(alpha)).not.toBe(codeIndexDbPath(beta));
    const alphaDb = openCodeIndex(alpha);
    try {
      expect(lexicalSearch(alphaDb, 'alpha only', { limit: 10, defsOnly: true }).map((hit) => hit.name)).toContain('alphaOnly');
    } finally {
      alphaDb.close();
    }
  });

  it('a path with ./ finds the same rows as the bare path', async () => {
    const answer = await searchCode(root, db, { query: 'retry upload', mode: 'lexical', limit: 10, path: './uploads' });
    expect(answer.data.map((item) => item.name)).toContain('retryUpload');
    expect(indexPath(root, join(root, 'uploads/retry.ts'))).toBe('uploads/retry.ts');
    expect(indexPath(root, './uploads/retry.ts')).toBe('uploads/retry.ts');
  });

  it('splits acronyms in name words', () => {
    expect(nameWords('retryUpload')).toBe('retry upload');
    expect(nameWords('HTTPServer')).toBe('http server');
    expect(nameWords('parseJSONResponse')).toBe('parse json response');
  });

  it('treats Python _test.py files as tests', () => {
    expect(isTestPath('pkg/upload_test.py')).toBe(true);
    expect(isTestPath('pkg/upload.py')).toBe(false);
  });

  it('a test that only calls a wrapper of the changed definition is a static_call test; ./ and absolute paths work', async () => {
    write(root, 'uploads/batch.ts', "import { retryUpload } from './retry';\n\nexport function uploadAll(): Promise<void> {\n  return retryUpload('key', 'body');\n}\n");
    write(root, 'uploads/batch.test.ts', "import { uploadAll } from './batch';\n\nit('uploads all', async () => {\n  await uploadAll();\n});\n");
    await refreshCodeIndex(root);
    const gate = testGate(root, db, ['./uploads/retry.ts']).data;
    expect(gate.tests).toContain('uploads/batch.test.ts');
    expect(gate.evidence).toContainEqual({ kind: 'static_call', test: 'uploads/batch.test.ts', symbol: 'retryUpload' });
    expect(gate.tests).toContain('uploads/retry.test.ts');
    expect(gate.incomplete).toBeNull();
    const absolute = testGate(root, db, [join(root, 'uploads/retry.ts')]).data;
    expect(absolute.tests).toContain('uploads/retry.test.ts');
  });

  it('a method that delegates to another definition of its name is a caller', async () => {
    write(
      root,
      'uploads/service.ts',
      'export class Store {\n  remove(id: string): void {\n    void id;\n  }\n}\n\nexport class Service {\n  remove(id: string): void {\n    new Store().remove(id);\n  }\n}\n',
    );
    await refreshCodeIndex(root);
    const callers = callersOf(root, db, 'remove').data.callers;
    expect(callers).toContainEqual(expect.objectContaining({ kind: 'def', path: 'uploads/service.ts', line: 8 }));
  });
});

describe('index contents', () => {
  it('indexes tracked and untracked files, skips files over 1 MB and binary files', () => {
    expect(lexicalSearch(db, 'fresh upload', { limit: 10, defsOnly: true }).map((hit) => hit.name)).toContain('freshUpload');
    expect(lexicalSearch(db, 'bigFn', { limit: 10, defsOnly: true })).toEqual([]);
    const backoff = lexicalSearch(db, 'backoff', { limit: 10 });
    expect(backoff.length).toBeGreaterThan(0);
    expect(new Set(backoff.map((hit) => hit.path))).toEqual(new Set(['notes/backoff.txt']));
  });

  it('rebuilds an index of the previous layout, whose reference rows held the path, and reads references by file', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'omc-code-index-old-'));
    roots.push(repo);
    git(repo, ['init', '-q', '-b', 'main']);
    write(repo, 'client.ts', 'export function put(a: number): number {\n  return a;\n}\n');
    write(repo, 'uses.ts', "import { put } from './client';\n\nexport function run(): number {\n  return put(1);\n}\n");
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'files']);

    const { Database: OldDatabase, reason } = loadSqliteEngine();
    if (!OldDatabase) throw new Error(reason ?? 'no SQLite engine is available');
    mkdirSync(dirname(codeIndexDbPath(repo)), { recursive: true });
    const old = new OldDatabase(codeIndexDbPath(repo));
    try {
      old.exec(`
        CREATE TABLE files (path TEXT PRIMARY KEY, sha256 TEXT NOT NULL, mtime_ms REAL NOT NULL, size INTEGER NOT NULL);
        CREATE TABLE skipped_files (path TEXT PRIMARY KEY, sha256 TEXT NOT NULL, mtime_ms REAL NOT NULL, size INTEGER NOT NULL);
        CREATE TABLE refs (id INTEGER PRIMARY KEY, path TEXT NOT NULL, line INTEGER NOT NULL, name TEXT NOT NULL);
        CREATE INDEX refs_by_path ON refs(path);
        PRAGMA user_version = 0;
      `);
      const stats = statSync(join(repo, 'client.ts'));
      const sha256 = createHash('sha256').update(readFileSync(join(repo, 'client.ts'))).digest('hex');
      old.prepare('INSERT INTO files (path, sha256, mtime_ms, size) VALUES (?, ?, ?, ?)').run('client.ts', sha256, stats.mtimeMs, stats.size);
    } finally {
      old.close();
    }

    expect(await refreshCodeIndex(repo)).toMatchObject({ parsed: 2, skipped: [] });
    const stored = openCodeIndex(repo);
    try {
      const columns = (stored.prepare('PRAGMA table_info(refs)').all() as Array<{ name: string }>).map((column) => column.name);
      expect(columns).toContain('file_id');
      expect(columns).not.toContain('path');
      expect(refsNamed(stored, 'put')).toContainEqual({ path: 'uses.ts', line: 4, name: 'put' });
    } finally {
      stored.close();
    }
  });

  it('a changed file is seen by the next query', async () => {
    appendFileSync(join(root, 'uploads/retry.ts'), 'export function retryDelay(): number {\n  return 1;\n}\n');
    await refreshCodeIndex(root);
    expect(lexicalSearch(db, 'retry delay', { limit: 10, defsOnly: true }).map((hit) => hit.name)).toContain('retryDelay');
  });

  it('does not list a symlink that points outside the repository, and keeps a symlink inside it', () => {
    const outside = mkdtempSync(join(tmpdir(), 'omc-code-index-outside-'));
    roots.push(outside);
    writeFileSync(join(outside, 'secret.txt'), 'outside secret marker\n');
    symlinkSync(join(outside, 'secret.txt'), join(root, 'docs-notes.txt'));
    symlinkSync('retry.ts', join(root, 'uploads/alias.ts'));
    const listed = listCodeFiles(root).map((file) => file.path);
    expect(listed).not.toContain('docs-notes.txt');
    expect(listed).toContain('uploads/alias.ts');
  });

  it('does not list a symlink whose target is ignored by git', () => {
    write(root, '.gitignore', 'private/\n');
    write(root, 'private/key.txt', 'ignored marker\n');
    symlinkSync(join(root, 'private/key.txt'), join(root, 'key-alias.txt'));
    expect(listCodeFiles(root).map((file) => file.path)).not.toContain('key-alias.txt');
  });

  it('does not list a tracked symlink to a file outside the repository', () => {
    const outside = mkdtempSync(join(tmpdir(), 'omc-code-index-outside-'));
    roots.push(outside);
    writeFileSync(join(outside, 'x.txt'), 'outside marker\n');
    symlinkSync(join(outside, 'x.txt'), join(root, 'tracked-out.txt'));
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', 'add link']);
    expect(listCodeFiles(root).map((file) => file.path)).not.toContain('tracked-out.txt');
  });

  it('lists a file with a merge conflict once', () => {
    git(root, ['checkout', '-q', '-b', 'other']);
    write(root, 'uploads/client.ts', `${CLIENT_TS}// other side\n`);
    git(root, ['commit', '-q', '-am', 'other side']);
    git(root, ['checkout', '-q', 'main']);
    write(root, 'uploads/client.ts', `${CLIENT_TS}// main side\n`);
    git(root, ['commit', '-q', '-am', 'main side']);
    expect(() => git(root, ['merge', '-q', 'other'])).toThrow();
    expect(listCodeFiles(root).map((file) => file.path).filter((path) => path === 'uploads/client.ts')).toHaveLength(1);
  });
});

describe('code_search and code_enclosing', () => {
  it('ranks the definition that matches both words first for "retry upload"', async () => {
    const result = await searchCode(root, db, { query: 'retry upload', mode: 'lexical', limit: 10 });
    const first = result.data[0];
    expect(first.name).toBe('retryUpload');
    expect(first.path).toBe('uploads/retry.ts');
    expect(first.line).toBe(3);
    expect(first.endLine).toBe(12);
    expect(first.epistemic).toBe('name-match');
  });

  it('returns the enclosing definition for a line in its body', () => {
    const hit = enclosingAt(db, 'uploads/retry.ts', 6);
    expect(hit?.name).toBe('retryUpload');
    expect(enclosingAt(db, 'notes/backoff.txt', 1)?.epistemic).toBe('text');
  });
});

describe('graph', () => {
  it('callers of put include retryUpload, and ambiguity is false for a unique name', () => {
    const result = callersOf(root, db, 'put');
    expect(result.data.callers.map((node) => node.name)).toContain('retryUpload');
    expect(result.data.ambiguous).toBe(false);
    expect(result.epistemic).toBe('name-match');
  });

  it('callees of retryUpload include put', () => {
    expect(calleesOf(db, 'retryUpload').data.callees.map((node) => node.name)).toContain('put');
  });

  it('impact to depth 2 reaches retryUpload and the test file', () => {
    const paths = impactOf(root, db, 'put', 2).data.nodes.map((node) => `${node.path}`);
    expect(impactOf(root, db, 'put', 2).data.nodes.map((node) => node.name)).toContain('retryUpload');
    expect(paths).toContain('uploads/retry.test.ts');
  });

  it('tests_for retryUpload gives the test file', () => {
    expect(testsFor(root, db, 'retryUpload').data.tests).toEqual(['uploads/retry.test.ts']);
  });

  it('documented_in gives the Markdown section that names the symbol in backticks', () => {
    const documented = callersOf(root, db, 'retryUpload').data.documented_in;
    expect(documented).toEqual([expect.objectContaining({ path: 'README.md', heading: 'Uploads', line: 5 })]);
  });

  it('history lists both commits that changed the definition', () => {
    expect(historyOf(root, db, 'retryUpload').data.commits).toHaveLength(2);
  });

  it('history follows an indented method by the lines the index holds for it', async () => {
    write(root, 'uploads/repo.ts', 'export class Repo {\n  save(): void {\n    return;\n  }\n}\n');
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', 'add repo']);
    await refreshCodeIndex(root);
    expect(historyOf(root, db, 'save').data.commits).toHaveLength(1);
  });

  it('history of an untracked definition says that it has no committed history', () => {
    expect(() => historyOf(root, db, 'freshUpload')).toThrow(/untracked/);
  });

  it('history of a short name follows its own definition, not an earlier name that contains it', async () => {
    write(root, 'uploads/cache.ts', 'export function reloadAll(): number {\n  return 1;\n}\n\nexport function load(): number {\n  return 2;\n}\n');
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', 'add cache']);
    write(root, 'uploads/cache.ts', 'export function reloadAll(): number {\n  return 3;\n}\n\nexport function load(): number {\n  return 2;\n}\n');
    git(root, ['commit', '-q', '-am', 'change reloadAll only']);
    await refreshCodeIndex(root);
    expect(historyOf(root, db, 'load').data.commits).toHaveLength(1);
  });

  it('history refuses a file with uncommitted edits above the symbol, instead of following shifted lines', async () => {
    const lines = Array.from({ length: 10 }, (_, index) => `// added line ${index + 1}`).join('\n');
    write(root, 'uploads/retry.ts', `${lines}\n${RETRY_TS}`);
    await refreshCodeIndex(root);
    expect(() => historyOf(root, db, 'retryUpload')).toThrow(/uncommitted/);
  });

  it('diagram is Mermaid source with the symbol as a node', () => {
    const source = diagramOf(db, 'put', 1);
    expect(source.startsWith('graph LR')).toBe(true);
    expect(source).toContain('retryUpload');
  });
});

describe('test gate', () => {
  it('reports a changed test file as changed_test evidence', () => {
    const gate = testGate(root, db, ['uploads/retry.test.ts']);
    expect(gate.data.tests).toContain('uploads/retry.test.ts');
    expect(gate.data.evidence).toContainEqual(expect.objectContaining({ kind: 'changed_test', test: 'uploads/retry.test.ts' }));
  });

  it('maps a changed source file to its tests as test_map evidence', () => {
    const gate = testGate(root, db, ['uploads/retry.ts']);
    expect(gate.data.evidence).toContainEqual(expect.objectContaining({ kind: 'test_map', test: 'uploads/retry.test.ts' }));
  });

  it('adds coverage evidence when coverage/lcov.info exists', () => {
    write(root, 'coverage/lcov.info', 'SF:uploads/retry.ts\nDA:3,1\nDA:6,4\nend_of_record\n');
    const gate = testGate(root, db, ['uploads/retry.ts']);
    expect(gate.data.evidence).toContainEqual(expect.objectContaining({ kind: 'coverage', file: 'uploads/retry.ts' }));
  });

  it('takes the changed files from git when no list is given, and maps them to their tests', () => {
    write(root, 'uploads/retry.ts', `${RETRY_TS}// local edit\n`);
    const gate = testGate(root, db);
    expect(gate.data.changed).toContain('uploads/retry.ts');
    expect(gate.data.tests).toContain('uploads/retry.test.ts');
  });

  it('reads coverage when the report names the file by its absolute path', () => {
    write(root, 'coverage/lcov.info', `SF:${join(root, 'uploads/retry.ts')}\nDA:3,1\nDA:6,4\nend_of_record\n`);
    const gate = testGate(root, db, ['uploads/retry.ts']);
    expect(gate.data.evidence).toContainEqual(expect.objectContaining({ kind: 'coverage', file: 'uploads/retry.ts' }));
  });

  it('reads coverage when the report names the file with backslashes', () => {
    write(root, 'coverage/lcov.info', 'SF:uploads\\retry.ts\nDA:3,1\nDA:6,4\nend_of_record\n');
    const gate = testGate(root, db, ['uploads/retry.ts']);
    expect(gate.data.evidence).toContainEqual(expect.objectContaining({ kind: 'coverage', file: 'uploads/retry.ts' }));
  });

  it('keeps a deleted test in changed, but not in tests or evidence', () => {
    const gate = testGate(root, db, ['uploads/deleted.test.ts']);
    expect(gate.data.changed).toContain('uploads/deleted.test.ts');
    expect(gate.data.tests).not.toContain('uploads/deleted.test.ts');
    expect(gate.data.evidence).not.toContainEqual(expect.objectContaining({ kind: 'changed_test', test: 'uploads/deleted.test.ts' }));
  });

  it('reports changed files relative to a repository folder that is the index root', async () => {
    write(root, 'uploads/retry.ts', `${RETRY_TS}// local edit\n`);
    const sub = join(root, 'uploads');
    await refreshCodeIndex(sub);
    const subDb = openCodeIndex(sub);
    try {
      expect(testGate(sub, subDb).data.changed).toContain('retry.ts');
    } finally {
      subDb.close();
    }
  });
});

describe('semantic mode', () => {
  const semanticHit = { path: 'uploads/retry.ts', startLine: 3, endLine: 9, score: 0.8, snippet: 'retry' };
  const lowHit = { path: 'uploads/client.ts', startLine: 1, endLine: 3, score: 0.3, snippet: 'put' };

  it('finds the symbol that a semantic hit covers, and drops hits under 0.4', async () => {
    const searchSemantic = async () => ({ state: 'ok' as const, hits: [semanticHit, lowHit] });
    const result = await searchCode(root, db, { query: 'user login', mode: 'semantic', limit: 10 }, { searchSemantic });
    expect(result.data.map((item) => item.name)).toContain('retryUpload');
    expect(result.data.map((item) => item.path)).not.toContain('uploads/client.ts');
    expect(result.data.find((item) => item.name === 'retryUpload')?.sources).toContain('semantic');
  });

  it('lexical mode does not find the same symbol for words it does not share', async () => {
    const result = await searchCode(root, db, { query: 'user login', mode: 'lexical', limit: 10 });
    expect(result.data).toEqual([]);
  });

  it('semantic mode fails with the switch name when the index is off', async () => {
    const searchSemantic = async () => ({ state: 'disabled' as const });
    await expect(searchCode(root, db, { query: 'user login', mode: 'semantic', limit: 10 }, { searchSemantic })).rejects.toThrow(
      'OMC_SEMANTIC_INDEX',
    );
  });

  it('hybrid mode keeps the lexical results and says the index is off', async () => {
    const searchSemantic = async () => ({ state: 'disabled' as const });
    const result = await searchCode(root, db, { query: 'retry upload', mode: 'hybrid', limit: 10 }, { searchSemantic });
    expect(result.data[0].name).toBe('retryUpload');
    expect(result.notice).toContain('OMC_SEMANTIC_INDEX');
  });
});

describe('prompt pointers', () => {
  it('takes the request out of task wrappers and cuts it to 2000 characters', () => {
    expect(promptQuery('<task>Fix the retry upload backoff in the uploader</task>')).toBe('Fix the retry upload backoff in the uploader');
    expect(promptQuery('x'.repeat(5000)).length).toBeLessThanOrEqual(2000);
  });

  it('drops sentences that describe how to work and redacts keys', () => {
    expect(promptQuery('Always answer in English. Fix the retry upload.')).toBe('Fix the retry upload.');
    const query = promptQuery('Use key xai-abcdefghijklmnopqrst to call the API. Fix the retry upload.');
    expect(query).toContain('[redacted]');
    expect(query).not.toContain('xai-');
  });

  it('gives the enclosing definition as a pointer line', async () => {
    const block = await pointerBlock(root, 'Fix the retry upload backoff in the uploader');
    expect(block.startsWith(POINTER_HEADER)).toBe(true);
    expect(block).toContain('- uploads/retry.ts:3-12 retryUpload');
  });

  it('gives no block for a message that is not a task', async () => {
    expect(await pointerBlock(root, 'thanks')).toBe('');
  });

  it('gives no block when the repository lists more files than the pointer limit, and a block below it', async () => {
    const prompt = 'Fix the retry upload backoff in the uploader';
    expect(await pointerBlockWithin(root, prompt, POINTER_DEADLINE_MS)).toContain(POINTER_HEADER);
    expect(await pointerBlockWithin(root, prompt, POINTER_DEADLINE_MS, 1)).toBe('');
  });

  it('reads the switches from the environment', () => {
    expect(codePointersEnabled({})).toBe(false);
    expect(codePointersEnabled({ OMC_CODE_POINTERS: '1' })).toBe(true);
    expect(codePointersAgentsEnabled({ OMC_CODE_POINTERS: '1' })).toBe(false);
    expect(codePointersAgentsEnabled({ OMC_CODE_POINTERS_AGENTS: '1' })).toBe(true);
  });
});

describe('parse batch', () => {
  it('returns text windows and a sha256 key for a file without symbol rules', async () => {
    const [parsed] = await parseFileBatch(root, ['notes/backoff.txt']);
    expect(parsed.windows[0]).toMatchObject({ startLine: 1, endLine: 1 });
    expect(parsed.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('keeps the other files of a batch when one of them cannot be read', async () => {
    const parsed = await parseFileBatch(root, ['uploads/missing.ts', 'uploads/client.ts']);
    expect(parsed.map((file) => file.path)).toEqual(['uploads/client.ts']);
  });
});

// A parse child that the native parser of a file can stop. It kills itself on a file whose text holds BOOM, as a runtime
// abort would; when it runs alone on a file whose text holds EDIT, it rewrites that file first, as an edit during a refresh
// would; on a file whose text holds SLOW it replies after 1.5 s; on FLAKY it dies, and on SLEEPONCE it replies after 3 s, the
// first time only; on REPLYERR it replies with an error, the first time only. Every other file gets a valid parse result, so the test checks the isolation, not the parser. With
// OMC_TEST_CHILD_LOG set, the child appends the paths it was started for (or the probe extension), one line per child.
const CRASHING_CHILD = `
const { createHash } = require('crypto');
const { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } = require('fs');
const { join } = require('path');
let text = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (text += chunk));
process.stdin.on('end', () => {
  const { payload } = JSON.parse(text);
  const base = process.env.OMC_TEST_CHILD_LOG;
  if (base) appendFileSync(base, JSON.stringify(payload.probe !== undefined ? ['probe ' + payload.probe] : payload.paths) + '\\n');
  // A token in a file's text makes the child misbehave on its first run only: a marker file next to the log says it did.
  const once = (token) => {
    if (!base || existsSync(base + '.' + token)) return false;
    writeFileSync(base + '.' + token, '');
    return true;
  };
  const contents = payload.paths.map((path) => readFileSync(join(payload.root, path), 'utf8'));
  const flaky = contents.some((content) => content.includes('FLAKY')) && once('FLAKY');
  const sleepy = contents.some((content) => content.includes('SLEEPONCE')) && once('SLEEPONCE');
  if (payload.paths.length === 1) payload.paths.forEach((path, index) => {
    if (contents[index].includes('EDIT')) writeFileSync(join(payload.root, path), 'export const fixed = 1;\\n');
  });
  if (contents.some((content) => content.includes('REPLYERR')) && once('REPLYERR')) {
    process.stdout.write(JSON.stringify({ ok: false, error: 'bundle broken' }));
    return;
  }
  if (flaky || contents.some((content) => content.includes('BOOM'))) process.kill(process.pid, 'SIGKILL');
  const reply = () => {
    const value = payload.paths.map((path) => {
      const bytes = readFileSync(join(payload.root, path));
      const stats = statSync(join(payload.root, path));
      return { path, sha256: createHash('sha256').update(bytes).digest('hex'), mtimeMs: stats.mtimeMs, size: stats.size, binary: false, defs: [], refs: [], docRefs: [], windows: [] };
    });
    process.stdout.write(JSON.stringify({ ok: true, value }));
  };
  if (sleepy) setTimeout(reply, 3000);
  else if (contents.some((content) => content.includes('SLOW'))) setTimeout(reply, 1500);
  else reply();
});
`;

// A parse child that answers an empty request and dies on every other one, the probe included: a runtime that cannot parse.
const PARSE_ONLY_CHILD = `
let text = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (text += chunk));
process.stdin.on('end', () => {
  const { payload } = JSON.parse(text);
  if (payload.probe !== undefined || payload.paths.length > 0) process.kill(process.pid, 'SIGKILL');
  process.stdout.write(JSON.stringify({ ok: true, value: [] }));
});
`;

// A parse child that dies on every request. The probe request appends the root it was given to the log first.
const PROBE_ROOT_CHILD = `
const { appendFileSync } = require('fs');
let text = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (text += chunk));
process.stdin.on('end', () => {
  const { payload } = JSON.parse(text);
  if (payload.probe !== undefined) appendFileSync(process.env.OMC_TEST_CHILD_LOG, payload.root + '\\n');
  process.kill(process.pid, 'SIGKILL');
});
`;

// A parse child that replies with an error, as the worker does when the task cannot run.
const ERROR_CHILD = `
process.stdin.resume();
process.stdin.on('end', () => process.stdout.write(JSON.stringify({ ok: false, error: 'bundle broken' })));
`;

describe('a parse child that dies on one file', () => {
  it('skips the file that kills its child, names it in the result, and indexes the other files', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'omc-code-index-crash-'));
    roots.push(repo);
    const childDir = mkdtempSync(join(tmpdir(), 'omc-code-index-child-'));
    roots.push(childDir);
    const child = join(childDir, 'crashing-child.cjs');
    writeFileSync(child, CRASHING_CHILD);
    git(repo, ['init', '-q', '-b', 'main']);
    for (let i = 0; i < 120; i += 1) {
      write(repo, i === 37 ? 'CRASH-b.ts' : `file-${i}.ts`, i === 37 ? `export const v${i} = ${i}; // BOOM\n` : `export const v${i} = ${i};\n`);
    }
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'many files']);

    vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', child);
    let result;
    try {
      result = await refreshCodeIndex(repo);
    } finally {
      vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', worker!.script);
    }

    expect(result.skipped).toEqual(['CRASH-b.ts']);
    expect(result.parsed).toBe(119);
    const stored = openCodeIndex(repo);
    try {
      const states = fileStates(stored);
      expect(states.size).toBe(119);
      expect(states.has('CRASH-b.ts')).toBe(false);
      expect(skippedFileStates(stored).has('CRASH-b.ts')).toBe(true);
    } finally {
      stored.close();
    }
  }, 60_000);

  it('starts no child for the skipped file until its content changes, and then parses it', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'omc-code-index-skip-'));
    roots.push(repo);
    const childDir = mkdtempSync(join(tmpdir(), 'omc-code-index-child-'));
    roots.push(childDir);
    const child = join(childDir, 'crashing-child.cjs');
    const log = join(childDir, 'children.log');
    writeFileSync(child, CRASHING_CHILD);
    git(repo, ['init', '-q', '-b', 'main']);
    write(repo, 'CRASH-b.ts', 'export const boom = 1; // BOOM\n');
    write(repo, 'ok-a.ts', 'export const a = 1;\n');
    write(repo, 'ok-b.ts', 'export const b = 1;\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'files']);
    // The paths each child was started for, from the log of the children.
    const started = (): string[] =>
      existsSync(log)
        ? readFileSync(log, 'utf8').trim().split('\n').filter((line) => line !== '').flatMap((line) => JSON.parse(line) as string[])
        : [];

    vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', child);
    vi.stubEnv('OMC_TEST_CHILD_LOG', log);
    try {
      const first = await refreshCodeIndex(repo);
      expect(first).toMatchObject({ parsed: 2, skipped: ['CRASH-b.ts'] });
      expect(started()).toContain('CRASH-b.ts');

      rmSync(log, { force: true });
      const again = await refreshCodeIndex(repo);
      expect(again).toMatchObject({ parsed: 0, skipped: ['CRASH-b.ts'] });
      expect(started()).toEqual([]);

      // A new mtime with the same content is not a change of content: the file stays skipped and no child starts.
      const later = new Date(Date.now() + 60_000);
      utimesSync(join(repo, 'CRASH-b.ts'), later, later);
      const touched = await refreshCodeIndex(repo);
      expect(touched).toMatchObject({ parsed: 0, skipped: ['CRASH-b.ts'] });
      expect(started()).toEqual([]);

      write(repo, 'CRASH-b.ts', 'export const boom = 2;\n');
      const fixed = await refreshCodeIndex(repo);
      expect(fixed).toMatchObject({ parsed: 1, skipped: [] });
      expect(started()).toContain('CRASH-b.ts');
      const stored = openCodeIndex(repo);
      try {
        expect(fileStates(stored).has('CRASH-b.ts')).toBe(true);
        expect(skippedFileStates(stored).size).toBe(0);
      } finally {
        stored.close();
      }
    } finally {
      vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', worker!.script);
      vi.stubEnv('OMC_TEST_CHILD_LOG', '');
    }
  }, 60_000);

  it('empties an index of another version, so a skipped file is parsed again', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'omc-code-index-version-'));
    roots.push(repo);
    const childDir = mkdtempSync(join(tmpdir(), 'omc-code-index-child-'));
    roots.push(childDir);
    const child = join(childDir, 'crashing-child.cjs');
    writeFileSync(child, CRASHING_CHILD);
    git(repo, ['init', '-q', '-b', 'main']);
    write(repo, 'CRASH-b.ts', 'export const boom = 1; // BOOM\n');
    write(repo, 'ok-a.ts', 'export const a = 1;\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'files']);

    vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', child);
    try {
      expect(await refreshCodeIndex(repo)).toMatchObject({ skipped: ['CRASH-b.ts'] });
    } finally {
      vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', worker!.script);
    }
    const stored = openCodeIndex(repo);
    try {
      stored.pragma('user_version = 0');
    } finally {
      stored.close();
    }

    expect(await refreshCodeIndex(repo)).toMatchObject({ parsed: 2, skipped: [] });
    expect(storedStates(repo).files.has('CRASH-b.ts')).toBe(true);
    expect(await refreshCodeIndex(repo)).toMatchObject({ parsed: 0, skipped: [] });
  }, 60_000);

  it('parses again an index that an earlier parser stored, so a wrong definition name is corrected', async () => {
    const repo = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-code-index-parser-')));
    roots.push(repo);
    git(repo, ['init', '-q', '-b', 'main']);
    write(repo, 'hooks.ts', 'export const { useUser } = api;\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'file']);
    expect(await refreshCodeIndex(repo)).toMatchObject({ parsed: 1, skipped: [] });

    // An index written before the parser version was stored: the same rows under a wrong name, with the schema version alone.
    const { Database: OldDatabase, reason } = loadSqliteEngine();
    if (!OldDatabase) throw new Error(reason ?? 'no SQLite engine is available');
    const old = new OldDatabase(codeIndexDbPath(repo));
    try {
      old.exec("UPDATE chunks SET name = '{ useUser }' WHERE name = 'useUser'; PRAGMA user_version = 1;");
    } finally {
      old.close();
    }

    expect(await refreshCodeIndex(repo)).toMatchObject({ parsed: 1, skipped: [] });
    const stored = openCodeIndex(repo);
    try {
      expect(defsNamed(stored, 'useUser')).toHaveLength(1);
      expect(defsNamed(stored, '{ useUser }')).toHaveLength(0);
    } finally {
      stored.close();
    }
  }, 60_000);

  it('forgets a skipped file that is deleted from the repository', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'omc-code-index-gone-'));
    roots.push(repo);
    const childDir = mkdtempSync(join(tmpdir(), 'omc-code-index-child-'));
    roots.push(childDir);
    const child = join(childDir, 'crashing-child.cjs');
    writeFileSync(child, CRASHING_CHILD);
    git(repo, ['init', '-q', '-b', 'main']);
    write(repo, 'CRASH-b.ts', 'export const boom = 1; // BOOM\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'file']);

    vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', child);
    try {
      expect(await refreshCodeIndex(repo)).toMatchObject({ skipped: ['CRASH-b.ts'] });
      rmSync(join(repo, 'CRASH-b.ts'));
      expect(await refreshCodeIndex(repo)).toMatchObject({ parsed: 0, removed: 1, skipped: [] });
      const stored = openCodeIndex(repo);
      try {
        expect(skippedFileStates(stored).size).toBe(0);
      } finally {
        stored.close();
      }
    } finally {
      vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', worker!.script);
    }
  }, 60_000);
});

function childFile(script: string): string {
  const dirOfChild = mkdtempSync(join(tmpdir(), 'omc-code-index-child-'));
  roots.push(dirOfChild);
  const file = join(dirOfChild, 'child.cjs');
  writeFileSync(file, script);
  return file;
}

function storedStates(repo: string): { files: Map<string, unknown>; skipped: Map<string, unknown> } {
  const stored = openCodeIndex(repo);
  try {
    return { files: fileStates(stored), skipped: skippedFileStates(stored) };
  } finally {
    stored.close();
  }
}

describe('a parse child that cannot answer', () => {
  it('ends the refresh, and records nothing, when the child cannot parse the probe fragment', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'omc-code-index-dead-'));
    roots.push(repo);
    git(repo, ['init', '-q', '-b', 'main']);
    write(repo, 'CRASH-b.ts', 'export const boom = 1; // BOOM\n');
    write(repo, 'ok.ts', 'export const ok = 1;\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'files']);

    vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', childFile(PARSE_ONLY_CHILD));
    try {
      await expect(refreshCodeIndex(repo)).rejects.toThrow('so no file is skipped');
      expect(storedStates(repo).files.size).toBe(0);
      expect(storedStates(repo).skipped.size).toBe(0);
    } finally {
      vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', worker!.script);
    }
  }, 60_000);

  it('removes the probe directory, even when the child dies on the probe', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'omc-code-index-probe-dir-'));
    roots.push(repo);
    const childDir = mkdtempSync(join(tmpdir(), 'omc-code-index-child-'));
    roots.push(childDir);
    const log = join(childDir, 'children.log');
    git(repo, ['init', '-q', '-b', 'main']);
    write(repo, 'CRASH-b.ts', 'export const boom = 1; // BOOM\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'file']);

    vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', childFile(PROBE_ROOT_CHILD));
    vi.stubEnv('OMC_TEST_CHILD_LOG', log);
    try {
      await expect(refreshCodeIndex(repo)).rejects.toThrow('so no file is skipped');
      const [probeRoot] = readFileSync(log, 'utf8').trim().split('\n');
      expect(probeRoot).not.toBe(repo);
      expect(existsSync(probeRoot)).toBe(false);
      expect(storedStates(repo).skipped.size).toBe(0);
    } finally {
      vi.stubEnv('OMC_TEST_CHILD_LOG', '');
      vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', worker!.script);
    }
  }, 60_000);

  it('ends the refresh with the error of a child that replies with an error, and records nothing', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'omc-code-index-error-'));
    roots.push(repo);
    git(repo, ['init', '-q', '-b', 'main']);
    write(repo, 'CRASH-b.ts', 'export const boom = 1; // BOOM\n');
    write(repo, 'ok.ts', 'export const ok = 1;\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'files']);

    vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', childFile(ERROR_CHILD));
    try {
      await expect(refreshCodeIndex(repo)).rejects.toThrow('bundle broken');
      expect(storedStates(repo).files.size).toBe(0);
      expect(storedStates(repo).skipped.size).toBe(0);
    } finally {
      vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', worker!.script);
    }
  }, 60_000);

  it('ends the refresh with the spawn error when the node binary cannot start, and records nothing', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'omc-code-index-spawn-'));
    roots.push(repo);
    git(repo, ['init', '-q', '-b', 'main']);
    write(repo, 'CRASH-b.ts', 'export const boom = 1; // BOOM\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'file']);

    const execPath = Object.getOwnPropertyDescriptor(process, 'execPath')!;
    vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', childFile(CRASHING_CHILD));
    Object.defineProperty(process, 'execPath', { ...execPath, value: join(tmpdir(), 'omc-no-such-node') });
    try {
      await expect(refreshCodeIndex(repo)).rejects.toThrow('ENOENT');
      expect(storedStates(repo).skipped.size).toBe(0);
    } finally {
      Object.defineProperty(process, 'execPath', execPath);
      vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', worker!.script);
    }
  }, 60_000);

  it('does not skip a file that changes while its child runs, and parses it at the next refresh', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'omc-code-index-edit-'));
    roots.push(repo);
    const childDir = mkdtempSync(join(tmpdir(), 'omc-code-index-child-'));
    roots.push(childDir);
    git(repo, ['init', '-q', '-b', 'main']);
    write(repo, 'EDIT-c.ts', 'export const e = 1; // BOOM EDIT\n');
    write(repo, 'ok.ts', 'export const ok = 1;\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'files']);

    vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', childFile(CRASHING_CHILD));
    try {
      expect(await refreshCodeIndex(repo)).toMatchObject({ parsed: 1, skipped: [] });
      expect(storedStates(repo).skipped.size).toBe(0);
      expect(await refreshCodeIndex(repo)).toMatchObject({ parsed: 1, skipped: [] });
      expect(storedStates(repo).files.has('EDIT-c.ts')).toBe(true);
    } finally {
      vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', worker!.script);
    }
  }, 60_000);

  it('keeps the parts stored before an abort, and parses the rest at the next refresh', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'omc-code-index-abort-'));
    roots.push(repo);
    const childDir = mkdtempSync(join(tmpdir(), 'omc-code-index-child-'));
    roots.push(childDir);
    const log = join(childDir, 'children.log');
    git(repo, ['init', '-q', '-b', 'main']);
    write(repo, 'a-BOOM.ts', 'export const a = 1; // BOOM\n');
    write(repo, 'b.ts', 'export const b = 1;\n');
    write(repo, 'c-SLOW.ts', 'export const c = 1; // SLOW\n');
    write(repo, 'd.ts', 'export const d = 1;\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'files']);

    vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', childFile(CRASHING_CHILD));
    vi.stubEnv('OMC_TEST_CHILD_LOG', log);
    // The abort comes while the child of the second half runs: by then the first half is stored and a-BOOM.ts is skipped.
    // A child's line of the log starts with its first path; the batch that holds c-SLOW.ts first is the second half.
    const controller = new AbortController();
    const poll = setInterval(() => {
      if (!existsSync(log)) return;
      const started = readFileSync(log, 'utf8').split('\n').filter((line) => line.startsWith('["c-SLOW.ts"'));
      if (started.length > 0) controller.abort();
    }, 20);
    try {
      await expect(refreshCodeIndex(repo, undefined, controller.signal)).rejects.toThrow('aborted');
      const before = storedStates(repo);
      expect(before.files.has('b.ts')).toBe(true);
      expect(before.files.has('c-SLOW.ts')).toBe(false);
      expect(before.skipped.has('a-BOOM.ts')).toBe(true);

      expect(await refreshCodeIndex(repo)).toMatchObject({ parsed: 2, skipped: ['a-BOOM.ts'] });
    } finally {
      clearInterval(poll);
      vi.stubEnv('OMC_TEST_CHILD_LOG', '');
      vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', worker!.script);
    }
  }, 60_000);

  it('runs two refreshes of one repository one after another: the second parses nothing the first stored', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'omc-code-index-serial-'));
    roots.push(repo);
    const childDir = mkdtempSync(join(tmpdir(), 'omc-code-index-child-'));
    roots.push(childDir);
    const log = join(childDir, 'children.log');
    git(repo, ['init', '-q', '-b', 'main']);
    for (let i = 0; i < 3; i += 1) write(repo, `file-${i}.ts`, `export const v${i} = ${i};\n`);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'files']);

    vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', childFile(CRASHING_CHILD));
    vi.stubEnv('OMC_TEST_CHILD_LOG', log);
    try {
      rmSync(dirname(codeIndexDbPath(repo)), { recursive: true, force: true });
      const [first, second] = await Promise.all([refreshCodeIndex(repo), refreshCodeIndex(repo)]);
      expect(first).toMatchObject({ parsed: 3, skipped: [] });
      expect(second).toMatchObject({ parsed: 0, skipped: [] });
      expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(1);
    } finally {
      vi.stubEnv('OMC_TEST_CHILD_LOG', '');
      vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', worker!.script);
    }
  }, 60_000);

  it('a call that aborts while it waits ends at once, and the refresh before it runs on', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'omc-code-index-queued-abort-'));
    roots.push(repo);
    git(repo, ['init', '-q', '-b', 'main']);
    write(repo, 'slow.ts', 'export const slow = 1; // SLOW\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'file']);

    vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', childFile(CRASHING_CHILD));
    try {
      const first = refreshCodeIndex(repo);
      const controller = new AbortController();
      const queued = refreshCodeIndex(repo, undefined, controller.signal);
      setTimeout(() => controller.abort(), 300);
      const started = Date.now();
      await expect(queued).rejects.toThrow('aborted');
      expect(Date.now() - started).toBeLessThan(1000);
      expect(await first).toMatchObject({ parsed: 1, skipped: [] });
      expect(storedStates(repo).files.has('slow.ts')).toBe(true);
    } finally {
      vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', worker!.script);
    }
  }, 60_000);

  it('the next refresh lists the files again, so a file changed during an earlier refresh is parsed', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'omc-code-index-relist-'));
    roots.push(repo);
    git(repo, ['init', '-q', '-b', 'main']);
    write(repo, 'slow.ts', 'export const slow = 1; // SLOW\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'file']);

    vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', childFile(CRASHING_CHILD));
    try {
      const first = refreshCodeIndex(repo);
      // The first refresh lists its files at its start; the file written now is not in that list.
      await new Promise((resolve) => setTimeout(resolve, 300));
      write(repo, 'changed.ts', 'export const changed = 1;\n');
      const second = refreshCodeIndex(repo);
      expect(await first).toMatchObject({ parsed: 1, skipped: [] });
      expect(await second).toMatchObject({ parsed: 1, skipped: [] });
      expect(storedStates(repo).files.has('changed.ts')).toBe(true);
    } finally {
      vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', worker!.script);
    }
  }, 60_000);

  it('an error of an earlier refresh does not stop the next one', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'omc-code-index-after-error-'));
    roots.push(repo);
    const childDir = mkdtempSync(join(tmpdir(), 'omc-code-index-child-'));
    roots.push(childDir);
    git(repo, ['init', '-q', '-b', 'main']);
    write(repo, 'err.ts', 'export const e = 1; // REPLYERR\n');
    write(repo, 'ok.ts', 'export const ok = 1;\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'files']);

    vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', childFile(CRASHING_CHILD));
    vi.stubEnv('OMC_TEST_CHILD_LOG', join(childDir, 'children.log'));
    try {
      const first = refreshCodeIndex(repo);
      const second = refreshCodeIndex(repo);
      await expect(first).rejects.toThrow('bundle broken');
      expect(await second).toMatchObject({ parsed: 2, skipped: [] });
    } finally {
      vi.stubEnv('OMC_TEST_CHILD_LOG', '');
      vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', worker!.script);
    }
  }, 60_000);

  it('a file that stops its child once is parsed at the second attempt and is not skipped', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'omc-code-index-flaky-'));
    roots.push(repo);
    const childDir = mkdtempSync(join(tmpdir(), 'omc-code-index-child-'));
    roots.push(childDir);
    const log = join(childDir, 'children.log');
    git(repo, ['init', '-q', '-b', 'main']);
    write(repo, 'flaky.ts', 'export const f = 1; // FLAKY\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'file']);

    vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', childFile(CRASHING_CHILD));
    vi.stubEnv('OMC_TEST_CHILD_LOG', log);
    try {
      expect(await refreshCodeIndex(repo)).toMatchObject({ parsed: 1, skipped: [] });
      expect(storedStates(repo).files.has('flaky.ts')).toBe(true);
      expect(readFileSync(log, 'utf8').split('\n').filter((line) => line === '["flaky.ts"]')).toHaveLength(2);
    } finally {
      vi.stubEnv('OMC_TEST_CHILD_LOG', '');
      vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', worker!.script);
    }
  }, 60_000);

  it('a file that runs past a shortened time limit once is parsed at the second attempt', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'omc-code-index-timeout-'));
    roots.push(repo);
    const childDir = mkdtempSync(join(tmpdir(), 'omc-code-index-child-'));
    roots.push(childDir);
    const log = join(childDir, 'children.log');
    git(repo, ['init', '-q', '-b', 'main']);
    write(repo, 'sleepy.ts', 'export const s = 1; // SLEEPONCE\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'file']);

    vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', childFile(CRASHING_CHILD));
    vi.stubEnv('OMC_TEST_CHILD_LOG', log);
    try {
      expect(await refreshCodeIndex(repo, undefined, undefined, { parseTimeoutMs: 1500 })).toMatchObject({
        parsed: 1,
        skipped: [],
      });
      expect(readFileSync(log, 'utf8').split('\n').filter((line) => line === '["sleepy.ts"]')).toHaveLength(2);
    } finally {
      vi.stubEnv('OMC_TEST_CHILD_LOG', '');
      vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', worker!.script);
    }
  }, 60_000);

  it('runs the probe of an extension once, before the first file of that extension is skipped', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'omc-code-index-probe-'));
    roots.push(repo);
    const childDir = mkdtempSync(join(tmpdir(), 'omc-code-index-child-'));
    roots.push(childDir);
    const log = join(childDir, 'children.log');
    git(repo, ['init', '-q', '-b', 'main']);
    write(repo, 'CRASH-a.ts', 'export const a = 1; // BOOM\n');
    write(repo, 'CRASH-b.ts', 'export const b = 1; // BOOM\n');
    write(repo, 'ok.ts', 'export const ok = 1;\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'files']);

    vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', childFile(CRASHING_CHILD));
    vi.stubEnv('OMC_TEST_CHILD_LOG', log);
    try {
      expect(await refreshCodeIndex(repo)).toMatchObject({ parsed: 1, skipped: ['CRASH-a.ts', 'CRASH-b.ts'] });
      expect(readFileSync(log, 'utf8').split('\n').filter((line) => line === '["probe .ts"]')).toHaveLength(1);
    } finally {
      vi.stubEnv('OMC_TEST_CHILD_LOG', '');
      vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', worker!.script);
    }
  }, 60_000);
});
