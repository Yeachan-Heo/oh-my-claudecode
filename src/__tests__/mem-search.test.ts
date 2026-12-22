/**
 * The three-layer memory index (src/features/mem-search): the transcripts of a project are indexed incrementally into the
 * `mem` FTS store, searched by a short row id, walked in time order and read in full. Only rows whose cwd lies inside the
 * project are indexed. Secrets are masked before they are stored.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeStore, setMeta, upsert } from '../../scripts/lib/fts-store.mjs';
import {
  getMem,
  indexMemSources,
  openMemStore,
  searchMem,
  timelineMem,
} from '../features/mem-search/index.js';
import { createMemTools } from '../tools/mem-tools.js';
import { resolveToWorktreeRoot } from '../lib/worktree-paths.js';
import { encodeProjectPath } from '../utils/encode-project-path.js';

const TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';

let tempRoot: string;
let savedClaudeConfigDir: string | undefined;
let savedStateDir: string | undefined;
let projectRoot: string;
let transcriptDir: string;

function line(sessionId: string, timestamp: string, role: 'user' | 'assistant', text: string): string {
  return JSON.stringify({ type: role, sessionId, timestamp, cwd: projectRoot, message: { role, content: text } });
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

  it('searches transcript rows only', () => {
    const store = openMemStore(projectRoot)!;
    indexMemSources(store, projectRoot);
    upsert(store, 'observation', 'obs-ref', [
      { key: 'obsrow0001', pos: 1, text: 'ECONNREFUSED was observed twice', created: Date.now() },
    ]);
    expect(searchMem(store, { query: 'ECONNREFUSED' }).map((hit) => hit.kind)).toEqual(['transcript']);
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

  it('indexes only rows whose cwd lies in the project, in the project folder and in the legacy transcripts folder', () => {
    const foreign = join(tempRoot, 'other-project');
    writeFileSync(join(transcriptDir, 'd-session.jsonl'), JSON.stringify({
      type: 'user', sessionId: 'sess-d', timestamp: '2026-12-04T08:00:00.000Z', cwd: foreign,
      message: { role: 'user', content: 'FOREIGNWORD in the project folder' },
    }) + '\n');
    const legacyDir = join(process.env.CLAUDE_CONFIG_DIR!, 'transcripts');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, 'legacy.jsonl'), [
      JSON.stringify({
        type: 'user', sessionId: 'sess-e', timestamp: '2026-12-04T09:00:00.000Z', cwd: foreign,
        message: { role: 'user', content: 'FOREIGNWORD in the legacy folder' },
      }),
      JSON.stringify({
        type: 'user', sessionId: 'sess-f', timestamp: '2026-12-04T09:00:01.000Z', cwd: projectRoot,
        message: { role: 'user', content: 'OWNWORD in the legacy folder' },
      }),
    ].join('\n') + '\n');
    const store = openMemStore(projectRoot)!;
    expect(indexMemSources(store, projectRoot)).toBe(8);
    expect(searchMem(store, { query: 'FOREIGNWORD' })).toEqual([]);
    expect(searchMem(store, { query: 'OWNWORD' })).toHaveLength(1);
    closeStore(store);
  });

  it('rebuilds a transcript whose rows an earlier version kept although they lie outside the project', () => {
    const legacyDir = join(process.env.CLAUDE_CONFIG_DIR!, 'transcripts');
    mkdirSync(legacyDir, { recursive: true });
    const legacy = join(legacyDir, 'old.jsonl');
    writeFileSync(legacy, JSON.stringify({
      type: 'user', sessionId: 'sess-g', timestamp: '2026-12-05T08:00:00.000Z', cwd: join(tempRoot, 'other-project'),
      message: { role: 'user', content: 'STALEWORD from another project' },
    }) + '\n');
    const { mtimeMs, size } = statSync(legacy);
    const store = openMemStore(projectRoot)!;
    upsert(store, 'transcript', legacy, [
      { key: 'staleold01', pos: 1, text: 'STALEWORD from another project', created: Date.parse('2026-12-05T08:00:00.000Z'), session: 'sess-g' },
    ]);
    // The state key of the earlier version, with the file's current size and time: that version would skip the file.
    setMeta(store, `source:transcript:${legacy}`, JSON.stringify({ mtimeMs, size }));
    indexMemSources(store, projectRoot);
    expect(searchMem(store, { query: 'STALEWORD' })).toEqual([]);
    closeStore(store);
  });
});

describe('mem tools', () => {
  it('takes no project or kind argument: the index is the project of the session', () => {
    const search = createMemTools().find((tool) => tool.name === 'mem_search')!;
    expect(Object.keys(search.schema)).not.toContain('project');
    expect(Object.keys(search.schema)).not.toContain('kind');
  });

  it('reads the transcripts of the session directory when bound to it, not those of the host', async () => {
    const sessionDir = mkdtempSync(join(homedir(), 'omc-mem-session-'));
    try {
      execFileSync('git', ['init', '-q', sessionDir]);
      const root = resolveToWorktreeRoot(sessionDir);
      const dir = join(process.env.CLAUDE_CONFIG_DIR!, 'projects', encodeProjectPath(root));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'session.jsonl'), JSON.stringify({
        type: 'user', sessionId: 'sess-s', timestamp: '2026-12-06T08:00:00.000Z', cwd: root,
        message: { role: 'user', content: 'SESSIONWORD from the bound session' },
      }) + '\n');
      const search = createMemTools(sessionDir).find((tool) => tool.name === 'mem_search')!;
      const result = await search.handler({ query: 'SESSIONWORD' } as never);
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('SESSIONWORD from the bound session');
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });
});
