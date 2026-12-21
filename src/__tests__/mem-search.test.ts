/**
 * The three-layer memory index (src/features/mem-search): transcripts are indexed incrementally into the `mem` FTS
 * store, searched by a short row id, walked in time order and read in full. Secrets are masked before they are stored.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeStore, upsert } from '../../scripts/lib/fts-store.mjs';
import {
  getMem,
  indexMemSources,
  openMemStore,
  searchMem,
  timelineMem,
} from '../features/mem-search/index.js';
import { encodeProjectPath } from '../utils/encode-project-path.js';

const TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';

let tempRoot: string;
let savedClaudeConfigDir: string | undefined;
let savedStateDir: string | undefined;
let projectRoot: string;
let transcriptDir: string;

function line(sessionId: string, timestamp: string, role: 'user' | 'assistant', text: string): string {
  return JSON.stringify({ type: role, sessionId, timestamp, message: { role, content: text } });
}

function writeTranscripts(): void {
  writeFileSync(join(transcriptDir, 'a-session.jsonl'), [
    line('sess-a', '2026-12-01T10:00:00.000Z', 'user', 'start the local dev server'),
    line('sess-a', '2026-12-01T10:00:01.000Z', 'assistant',
      'The server failed: ECONNREFUSED 5432 while opening the pool. Check that postgres runs and retry with a longer timeout.'),
    line('sess-a', '2026-12-01T10:00:02.000Z', 'user', 'ok, what next'),
  ].join('\n') + '\n');
  writeFileSync(join(transcriptDir, 'b-session.jsonl'), [
    line('sess-b', '2026-12-02T09:00:00.000Z', 'user', 'unrelated work on the parser'),
    line('sess-b', '2026-12-02T09:00:01.000Z', 'assistant', 'parser tests are green'),
  ].join('\n') + '\n');
  writeFileSync(join(transcriptDir, 'c-session.jsonl'), [
    line('sess-c', '2026-12-03T08:00:00.000Z', 'user', 'deploy finished'),
    line('sess-c', '2026-12-03T08:00:01.000Z', 'user', `I pasted the token ${TOKEN} by mistake`),
  ].join('\n') + '\n');
}

function storedFileBytes(): Buffer {
  const parts: Buffer[] = [];
  const walk = (dirPath: string): void => {
    for (const name of readdirSync(dirPath)) {
      const path = join(dirPath, name);
      if (statSync(path).isDirectory()) walk(path);
      else parts.push(readFileSync(path));
    }
  };
  walk(process.env.OMC_STATE_DIR!);
  return Buffer.concat(parts);
}

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'omc-mem-search-'));
  savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  savedStateDir = process.env.OMC_STATE_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(tempRoot, 'claude');
  process.env.OMC_STATE_DIR = join(tempRoot, 'omc-state');
  projectRoot = join(tempRoot, 'project');
  mkdirSync(projectRoot, { recursive: true });
  transcriptDir = join(process.env.CLAUDE_CONFIG_DIR, 'projects', encodeProjectPath(projectRoot));
  mkdirSync(transcriptDir, { recursive: true });
  writeTranscripts();
});

afterEach(() => {
  if (savedClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir;
  if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = savedStateDir;
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('mem-search: indexing and the three layers', () => {
  it('finds the one transcript line with ECONNREFUSED and returns its whole message by id', () => {
    const store = openMemStore(projectRoot)!;
    indexMemSources(store, projectRoot);
    const hits = searchMem(store, { query: 'ECONNREFUSED' });
    expect(hits).toHaveLength(1);
    expect(hits[0].id).toMatch(/^[0-9a-f]{10}$/);
    expect(hits[0].kind).toBe('transcript');
    expect(hits[0].title.startsWith('The server failed')).toBe(true);
    expect(hits[0].title.length).toBeLessThanOrEqual(80);

    const entry = getMem(store, hits[0].id);
    expect(entry?.text).toBe(
      'The server failed: ECONNREFUSED 5432 while opening the pool. Check that postgres runs and retry with a longer timeout.',
    );
    closeStore(store);
  });

  it('walks the entries around an id in time order', () => {
    const store = openMemStore(projectRoot)!;
    indexMemSources(store, projectRoot);
    const [hit] = searchMem(store, { query: 'ECONNREFUSED' });
    const walk = timelineMem(store, hit.id, { before: 1, after: 1 });
    expect(walk?.map((entry) => entry.text.slice(0, 12))).toEqual(['start the lo', 'The server f', 'ok, what nex']);
    expect(walk!.map((entry) => entry.created)).toEqual([...walk!.map((entry) => entry.created)].sort((a, b) => a - b));
    expect(timelineMem(store, 'ffffffffff', { before: 1, after: 1 })).toBeNull();
    closeStore(store);
  });

  it('returns rows of the default kind only when the kind is named', () => {
    const store = openMemStore(projectRoot)!;
    indexMemSources(store, projectRoot);
    upsert(store, 'observation', 'obs-ref', [
      { key: 'obsrow0001', pos: 1, text: 'ECONNREFUSED was observed twice', created: Date.now() },
    ]);
    expect(searchMem(store, { query: 'ECONNREFUSED' }).map((hit) => hit.kind)).toEqual(['transcript']);
    expect(searchMem(store, { query: 'ECONNREFUSED', kind: 'observation' }).map((hit) => hit.id)).toEqual(['obsrow0001']);
    closeStore(store);
  });

  it('filters by time with since', () => {
    const store = openMemStore(projectRoot)!;
    indexMemSources(store, projectRoot);
    expect(searchMem(store, { query: 'ECONNREFUSED', since: Date.parse('2030-01-01T00:00:00Z') })).toEqual([]);
    expect(searchMem(store, { query: 'ECONNREFUSED', since: Date.parse('2026-01-01T00:00:00Z') })).toHaveLength(1);
    closeStore(store);
  });

  it('keeps the token out of the index files', () => {
    const store = openMemStore(projectRoot)!;
    indexMemSources(store, projectRoot);
    expect(searchMem(store, { query: 'deploy' })).toHaveLength(1);
    closeStore(store);
    expect(storedFileBytes().includes(Buffer.from(TOKEN))).toBe(false);
  });

  it('indexes incrementally: a second pass over unchanged files adds nothing, an appended line adds one row', () => {
    const store = openMemStore(projectRoot)!;
    expect(indexMemSources(store, projectRoot)).toBe(7);
    expect(indexMemSources(store, projectRoot)).toBe(0);
    appendFileSync(join(transcriptDir, 'b-session.jsonl'), line('sess-b', '2026-12-02T09:00:02.000Z', 'user', 'one more note') + '\n');
    expect(indexMemSources(store, projectRoot)).toBe(1);
    expect(searchMem(store, { query: 'more note' })).toHaveLength(1);
    closeStore(store);
  });
});
