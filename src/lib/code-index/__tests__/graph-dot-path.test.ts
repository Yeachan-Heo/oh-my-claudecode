import { execFileSync } from 'child_process';
import { join } from 'path';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Database } from 'better-sqlite3';
import { openCodeIndex, refreshCodeIndex } from '../refresh.js';
import { relativePath, searchCode } from '../graph.js';
import { pathPrefix, type SemanticSearchResult } from '../../../features/semantic-index/search.js';
import { buildToolWorker } from '../../../__tests__/helpers/tool-worker.js';

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
};

const RETRY_TS = `export async function retryUpload(key: string): Promise<void> {\n  void key;\n}\n`;

let worker: ReturnType<typeof buildToolWorker> | undefined;
let root = '';
let db: Database;

// The parse task runs in the tool worker, built here from the current sources.
beforeAll(async () => {
  worker = buildToolWorker();
  vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', worker.script);
  root = mkdtempSync(join(tmpdir(), 'omc-graph-dot-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  mkdirSync(join(root, 'uploads'), { recursive: true });
  writeFileSync(join(root, 'uploads/retry.ts'), RETRY_TS);
  execFileSync('git', ['add', '-A'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: root, env: { ...process.env, ...GIT_ENV }, stdio: 'ignore' });
  await refreshCodeIndex(root);
  db = openCodeIndex(root);
}, 60_000);

afterAll(() => {
  db?.close();
  vi.unstubAllEnvs();
  worker?.remove();
  if (root !== '') rmSync(root, { recursive: true, force: true });
});

describe('the path "." selects the whole repository', () => {
  it('reads "." and "./" as the root, the empty prefix, and keeps other paths', () => {
    expect(relativePath('.')).toBe('');
    expect(relativePath('./')).toBe('');
    expect(relativePath('./uploads')).toBe('uploads');
  });

  it('lexical search with path "." finds what the search without a path finds', async () => {
    const all = await searchCode(root, db, { query: 'retry upload', mode: 'lexical', limit: 10 });
    const dot = await searchCode(root, db, { query: 'retry upload', mode: 'lexical', limit: 10, path: '.' });
    expect(all.data.map((item) => item.path)).toContain('uploads/retry.ts');
    expect(dot.data).toEqual(all.data);
  });

  it('hybrid search with path "." gives the semantic search no prefix, and keeps the lexical hits', async () => {
    const seen: Array<string | undefined> = [];
    const fake = async (_query: string, options: { root: string; limit?: number; path?: string }): Promise<SemanticSearchResult> => {
      seen.push(options.path);
      return { state: 'ok', hits: [{ path: 'uploads/retry.ts', startLine: 1, endLine: 3, score: 0.9 }] } as SemanticSearchResult;
    };
    const answer = await searchCode(root, db, { query: 'retry upload', mode: 'hybrid', limit: 10, path: '.' }, { searchSemantic: fake });
    expect(seen.map((path) => pathPrefix(path, root))).toEqual([undefined]);
    expect(answer.data.map((item) => item.path)).toContain('uploads/retry.ts');
  });

  it('hybrid search with path "." keeps the lexical hits when the semantic index finds nothing', async () => {
    const fake = async (): Promise<SemanticSearchResult> => ({ state: 'ok', hits: [] }) as SemanticSearchResult;
    const answer = await searchCode(root, db, { query: 'retry upload', mode: 'hybrid', limit: 10, path: '.' }, { searchSemantic: fake });
    expect(answer.data.map((item) => item.path)).toContain('uploads/retry.ts');
  });
});
