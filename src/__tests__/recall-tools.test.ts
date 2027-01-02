/**
 * recall_search: one query over the context stores (notepad, project memory, wiki, shared memory, outputs and session
 * history). Covers the registration behind OMC_RECALL_SEARCH=1 and OMC_DISABLE_TOOLS=recall, the labelled hits of each scope,
 * the relevance threshold, the de-duplication by normalized text, the precedence of project scopes over session history,
 * the partial result when a scope fails or runs past 3 s, the 3 000-byte bound of a reply, the memory index switch, and under
 * OMC_MEMORY=1 the memory groups: their order and labels, as_of, refine, about, consented projects and the schema, and the other
 * phrasings fused by reciprocal rank fusion with the type and tag filter.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createServer, type Server } from 'node:http';
import { basename, delimiter, dirname, join, parse } from 'node:path';

import { addWorkingMemoryEntry } from '../hooks/notepad/index.js';
import { saveProjectMemory } from '../hooks/project-memory/storage.js';
import { loadApprovedCandidates } from '../hooks/memory-recall/candidates.js';
import type { CustomNote, UserDirective } from '../hooks/project-memory/types.js';
import { add, closeStore, openStore } from '../../scripts/lib/fts-store.mjs';
import { setOffRecord } from '../../scripts/lib/off-record-gate.mjs';
import { closeEvents, insertSummary, openEvents, upsertExtract } from '../../scripts/lib/observation-store.mjs';
import { nativeMemoryDir } from '../../scripts/lib/native-memory-dir.mjs';
import { OUTPUT_INDEX_NAME } from '../../scripts/lib/tool-output-compress.mjs';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';
import { memoryOmcRoot } from '../../scripts/lib/memory-root.mjs';
import { writeEntry } from '../lib/shared-memory.js';
import { indexMemSources, openMemStore, searchMem } from '../features/mem-search/index.js';
import { AUTO_EXTRACT_LABEL, encodeProjectPath, searchSessionHistory } from '../features/session-history-search/index.js';
import { archiveTranscripts, listTranscripts } from '../features/session-archive/store.js';
import { sha256Hex } from '../hooks/wiki/history.js';
import { getWikiDir, readPageFile, serializePage } from '../hooks/wiki/storage.js';
import type { WikiLifecycle } from '../hooks/wiki/types.js';
import { globalIndexPath, memoryIndexPath, refreshIndex } from '../hooks/wiki/memory-index.js';
import { buildAllTools, getEnabledTools } from '../mcp/tool-registry.js';
import { clearWorktreeCache, getOmcRoot } from '../lib/worktree-paths.js';
import { NO_PROJECT_REASON } from '../lib/memory-location.js';
import { wikiAddTool } from '../tools/wiki-tools.js';
import { approveEntry, approveGlobalEntries } from '../features/memory/approvals.js';
import { approvableOf } from '../features/memory/approvable.js';
import { createEntry, readEntry, replaceEntry } from '../features/memory/entries.js';
import { readTeamEntries, shareEntry } from '../features/memory/team.js';
import { globalWikiOf } from '../features/memory/global.js';
import { linkPage } from '../hooks/wiki/relations.js';
import { grantProjectConsent, setNotesConsent } from '../features/memory/projects.js';
import { parseEntryRef } from '../features/memory/entry-ref.js';
import { searchConsentedProjects } from '../features/memory/project-search.js';
import { mirrorPresence, mirrorSource } from '../features/memory/source-presence.js';
import type { RecallArgs, RecallHit, RecallOptions } from '../tools/recall-tools.js';

// The consented projects are searched for real; a test may replace one answer, to name a checkout whose memory location is refused.
vi.mock('../features/memory/project-search.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../features/memory/project-search.js')>();
  return { ...actual, searchConsentedProjects: vi.fn(actual.searchConsentedProjects) };
});

// The mirrored files are checked for real; a test counts the checks of a mirror to see how often a call reads it.
vi.mock('../features/memory/source-presence.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../features/memory/source-presence.js')>();
  return { ...actual, mirrorPresence: vi.fn(actual.mirrorPresence) };
});

const REPLY_MAX_BYTES = 3000;
const SWITCHES = ['OMC_RECALL_SEARCH', 'OMC_DISABLE_TOOLS', 'OMC_MEMORY', 'OMC_MEMORY_INDEX', 'OMC_TEST_SQLITE_NO_FTS5', 'OMC_OFF_RECORD', 'OMC_JEV_LOG_DIR', 'OMC_AUTO_MEMORY', 'OMC_STATE_DIR', 'CLAUDE_CONFIG_DIR'] as const;
const FAKE_TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
const ON = { OMC_RECALL_SEARCH: '1' };
const QUERY = 'blue green deploy';

type Reply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const replyText = (reply: Reply) => reply.content.map((part) => part.text).join('\n');
const recall = () => import('../tools/recall-tools.js');
const uniqueSorted = (values: string[]): string[] => [...new Set(values)].sort();

let tempRoot = '';
let root = '';
let claudeDir = '';
let originalCwd = '';
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(SWITCHES.map((name) => [name, process.env[name]]));
  for (const name of SWITCHES) delete process.env[name];
  tempRoot = mkdtempSync(join(homedir(), '.recall-search-'));
  claudeDir = join(tempRoot, 'claude');
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  root = realpathSync(mkdtempSync(join(tempRoot, 'repo-')));
  execFileSync('git', ['init', '-q'], { cwd: root });
  originalCwd = process.cwd();
  process.chdir(root);
  clearWorktreeCache();
});

afterEach(() => {
  process.chdir(originalCwd);
  clearWorktreeCache();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function recallHandler(env: Record<string, string> = ON) {
  const tool = buildAllTools(env).find((t) => t.name === 'recall_search');
  if (!tool) throw new Error(`recall_search is not registered with ${JSON.stringify(env)}`);
  return tool.handler;
}

function writeTranscript(filePath: string, entries: unknown[]): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf-8');
}

function writeSessionLine(text: string): void {
  writeTranscript(join(claudeDir, 'projects', encodeProjectPath(root), 'session-a.jsonl'), [{
    sessionId: 'session-a',
    cwd: root,
    type: 'assistant',
    timestamp: '2026-12-10T10:00:00.000Z',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  }]);
}

describe('recall_search: registration', () => {
  it('is not registered without OMC_RECALL_SEARCH=1, or for any other value', () => {
    for (const env of [{}, { OMC_RECALL_SEARCH: 'true' }, { OMC_RECALL_SEARCH: '0' }]) {
      expect(buildAllTools(env).map((tool) => tool.name), JSON.stringify(env)).not.toContain('recall_search');
    }
  });

  it('is registered with OMC_RECALL_SEARCH=1 in the recall category, and only OMC_DISABLE_TOOLS=recall hides it', () => {
    const tools = buildAllTools(ON);
    expect(tools.find((tool) => tool.name === 'recall_search')?.category).toBe('recall');
    expect(getEnabledTools('recall', tools).map((tool) => tool.name)).not.toContain('recall_search');
    expect(getEnabledTools('output', tools).map((tool) => tool.name)).toContain('recall_search');
  });

  it('reaches the in-process server and the public aggregate only with the switch', async () => {
    const { vi } = await import('vitest');
    vi.resetModules();
    process.env.OMC_RECALL_SEARCH = '1';
    try {
      const server = await import('../mcp/omc-tools-server.js');
      expect(server.omcToolNames).toContain('mcp__t__recall_search');
      expect(server.getOmcToolNames({ includeRecall: false })).not.toContain('mcp__t__recall_search');
      expect(server.getOmcToolNames()).toContain('mcp__t__recall_search');
      const aggregate = await import('../tools/index.js');
      expect(aggregate.allCustomTools.map((tool) => tool.name)).toContain('recall_search');
    } finally {
      delete process.env.OMC_RECALL_SEARCH;
      vi.resetModules();
    }
    const offServer = await import('../mcp/omc-tools-server.js');
    expect(offServer.omcToolNames).not.toContain('mcp__t__recall_search');
  }, 60_000);
});

describe('recall_search: scopes over the real stores', () => {
  it('answers one query from the notepad, the wiki and the session history, each hit labelled with its scope', async () => {
    addWorkingMemoryEntry(root, 'deploy uses blue/green');
    await wikiAddTool.handler({ title: 'deploy', content: 'Deploy with blue green rollout.', workingDirectory: root });
    writeSessionLine('We picked the blue green deploy for the API.');

    const reply = await (await recallHandler())({ query: QUERY, workingDirectory: root }) as Reply;
    const text = replyText(reply);

    expect(reply.isError).toBeUndefined();
    for (const scope of ['notepad', 'wiki', 'sessions']) expect(text, scope).toContain(`scope=${scope} `);
    expect(text).not.toContain('scope_errors');
    expect(bytes(text)).toBeLessThanOrEqual(REPLY_MAX_BYTES);
  });

  it('keeps only the scopes named in scopes', async () => {
    addWorkingMemoryEntry(root, 'deploy uses blue/green');
    await wikiAddTool.handler({ title: 'deploy', content: 'Deploy with blue green rollout.', workingDirectory: root });

    const { recallSearch } = await recall();
    const result = await recallSearch({ query: QUERY, scopes: ['wiki'], workingDirectory: root });

    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.every((hit) => hit.scope === 'wiki')).toBe(true);
    expect(result.scopeErrors).toEqual([]);
  });

  it('answers through the memory index with OMC_MEMORY_INDEX=1 and keeps the wiki label', async () => {
    process.env.OMC_MEMORY_INDEX = '1';
    await wikiAddTool.handler({ title: 'deploy', content: 'Deploy with blue green rollout.', workingDirectory: root });

    const reply = await (await recallHandler())({ query: QUERY, scopes: ['wiki'], workingDirectory: root }) as Reply;

    expect(reply.isError).toBeUndefined();
    expect(replyText(reply)).toContain('scope=wiki ');
    // The index file exists only when the memory index was opened for this answer.
    expect(existsSync(memoryIndexPath(root))).toBe(true);
  });

  it('does not open the memory index while OMC_MEMORY_INDEX is off', async () => {
    await wikiAddTool.handler({ title: 'deploy', content: 'Deploy with blue green rollout.', workingDirectory: root });

    const reply = await (await recallHandler())({ query: QUERY, scopes: ['wiki'], workingDirectory: root }) as Reply;

    expect(replyText(reply)).toContain('scope=wiki ');
    expect(existsSync(memoryIndexPath(root))).toBe(false);
  });
});

describe('recall_search: the query vector notice', () => {
  const NOTICE = 'vector search: query not embedded';
  let server: Server;
  let failing = false;
  let savedOmcHome: string | undefined;

  beforeEach(async () => {
    failing = false;
    savedOmcHome = process.env.OMC_HOME;
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        if (failing) {
          res.writeHead(500, { 'content-type': 'text/plain' });
          res.end('overloaded');
          return;
        }
        const { input } = JSON.parse(body) as { input: string[] };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0, 0] })) }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    process.env.OMC_MEMORY_INDEX = '1';
    process.env.OMC_EMBED_URL = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    process.env.OMC_EMBED_MODEL = 'model-one';
  });

  afterEach(async () => {
    delete process.env.OMC_EMBED_URL;
    delete process.env.OMC_EMBED_MODEL;
    if (savedOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedOmcHome;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function noticeLines(scopes?: string[]): Promise<number> {
    await wikiAddTool.handler({ title: 'deploy', content: 'Deploy with blue green rollout.', workingDirectory: root });
    const reply = await (await recallHandler())({ query: QUERY, scopes, workingDirectory: root }) as Reply;
    return replyText(reply).split('\n').filter((line) => line === NOTICE).length;
  }

  it('adds the notice once, across all readers, when the endpoint fails on the query vector under OMC_MEMORY=1', async () => {
    process.env.OMC_MEMORY = '1';
    process.env.OMC_HOME = join(tempRoot, 'omc-home');
    failing = true;
    expect(await noticeLines()).toBe(1);
  });

  it('adds no notice without OMC_MEMORY=1, though the endpoint fails on the query vector', async () => {
    failing = true;
    expect(await noticeLines()).toBe(0);
  });

  it('adds no notice when the endpoint answers the query vector', async () => {
    expect(await noticeLines(['wiki'])).toBe(0);
  });

  it('adds no notice when no vector endpoint is configured', async () => {
    delete process.env.OMC_EMBED_URL;
    expect(await noticeLines()).toBe(0);
  });
});

describe('recall_search: session history', () => {
  function writeSession(sessionId: string, text: string): void {
    writeTranscript(join(claudeDir, 'projects', encodeProjectPath(root), `${sessionId}.jsonl`), [{
      sessionId,
      cwd: root,
      type: 'assistant',
      timestamp: '2026-12-10T10:00:00.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    }]);
  }

  it('leaves out a session that was switched off-record', async () => {
    const jevDir = join(tempRoot, 'jev');
    process.env.OMC_OFF_RECORD = '1';
    process.env.OMC_JEV_LOG_DIR = jevDir;
    writeSession('session-open', 'We picked the blue green deploy for the API.');
    writeSession('session-off', 'Off-record: the blue green deploy budget is secret.');
    expect(setOffRecord({ sessionId: 'session-off', offRecord: true }, { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: jevDir })).toBe(true);

    const { recallSearch } = await recall();
    const result = await recallSearch({ query: QUERY, scopes: ['sessions'], workingDirectory: root });
    const texts = result.hits.map((hit) => hit.text).join('\n');

    expect(texts).toContain('blue green deploy for the API');
    expect(texts).not.toContain('budget is secret');
  });

  it('masks a credential in a session before it reaches the reply', async () => {
    writeSession('session-token', `The blue green deploy uses the token ${FAKE_TOKEN} for the API.`);

    const reply = await (await recallHandler())({ query: QUERY, scopes: ['sessions'], workingDirectory: root }) as Reply;
    const text = replyText(reply);

    expect(text).toContain('scope=sessions ');
    expect(text).not.toContain(FAKE_TOKEN);
  });
});

describe('recall_search: summaries and archived sessions under OMC_MEMORY=1', () => {
  const DAY_MS = 86_400_000;
  let savedOmcHome: string | undefined;

  beforeEach(() => {
    savedOmcHome = process.env.OMC_HOME;
    process.env.OMC_HOME = join(tempRoot, 'omc-home');
  });

  afterEach(() => {
    if (savedOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedOmcHome;
  });

  /** Writes a transcript of the project and returns its file. */
  function writeSessionFile(sessionId: string, text: string): string {
    const file = join(claudeDir, 'projects', encodeProjectPath(root), `${sessionId}.jsonl`);
    writeTranscript(file, [{
      sessionId,
      cwd: root,
      type: 'assistant',
      timestamp: '2026-12-10T10:00:00.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    }]);
    return file;
  }

  /** Stores the observer summary of a session in the events database of the project, as the observer does. */
  function saveSummary(sessionId: string, notes: string, checkout: string = root): void {
    const db = openEvents(getOmcRoot(root), { create: true });
    try {
      insertSummary(db!, sessionId, Date.parse('2026-12-10T11:00:00.000Z'), { investigated: '', learned: '', completed: '', notes }, checkout);
    } finally {
      closeEvents(db);
    }
  }

  /** Stores the extract of a session in the events database of the project, as the autonomous memory does. */
  function saveExtract(sessionId: string, text: string): void {
    const db = openEvents(getOmcRoot(root), { create: true });
    try {
      upsertExtract(db!, sessionId, Date.parse('2026-12-10T11:00:00.000Z'), root, text);
    } finally {
      closeEvents(db);
    }
  }

  /**
   * The sessions of one query through the three entries: recall_search, session_search (searchSessionHistory) and mem_search (searchMem),
   * run from `directory`. Each list is sorted and holds every session once.
   */
  async function sessionsOfEntries(query: string = QUERY, directory: string = root): Promise<{ recall: string[]; history: string[]; mem: string[] }> {
    const { recallSearch } = await recall();
    const recalled = await recallSearch({ query, scopes: ['sessions'], workingDirectory: directory });
    const history = await searchSessionHistory({ query, workingDirectory: directory, skipOffRecord: true });
    const store = openMemStore(directory);
    if (!store) throw new Error('the mem index is unavailable');
    try {
      indexMemSources(store, directory);
      const mem = searchMem(store, directory, { query, limit: 20 });
      return {
        recall: uniqueSorted(recalled.hits.map((hit) => hit.ref.replace(/^session:/, ''))),
        history: uniqueSorted(history.results.map((hit) => hit.sessionId)),
        mem: uniqueSorted(mem.flatMap((hit) => (hit.session === null ? [] : [hit.session]))),
      };
    } finally {
      closeStore(store);
    }
  }

  /**
   * The sessions of one query: an archived transcript, a transcript that is still on disk, a summary whose transcript is gone, and a
   * summary of a session that was written in another folder.
   */
  function writeFixtureSessions(): void {
    const archived = writeSessionFile('session-arch', 'The blue green deploy went out on Monday.');
    const old = new Date(Date.now() - 25 * DAY_MS);
    utimesSync(archived, old, old);
    archiveTranscripts(listTranscripts(), { move: true });
    writeSessionFile('session-live', 'We picked the blue green deploy for the API.');
    const gone = writeSessionFile('session-gone', 'Unrelated talk about lunch.');
    saveSummary('session-gone', 'We picked the blue green deploy for the API too.');
    rmSync(gone);
    saveSummary('session-elsewhere', 'The blue green deploy ran in another folder.', join(tempRoot, 'elsewhere'));
  }

  it('reads the summary of a session, and the session history with it, only under OMC_MEMORY=1', async () => {
    writeSessionFile('session-sum', 'Unrelated talk about lunch.');
    saveSummary('session-sum', 'We picked the blue green deploy for the API.');
    const { recallSearch } = await recall();

    expect((await recallSearch({ query: QUERY, scopes: ['sessions'], workingDirectory: root })).hits).toEqual([]);

    process.env.OMC_MEMORY = '1';
    const result = await recallSearch({ query: QUERY, scopes: ['sessions'], workingDirectory: root });
    expect(result.hits.map((hit) => hit.ref)).toEqual(['session:session-sum']);
    expect(result.hits[0].text).toContain('blue green deploy for the API');

    const history = await searchSessionHistory({ query: QUERY, workingDirectory: root, skipOffRecord: true });
    expect(history.results.map((hit) => hit.sessionId)).toEqual(['session-sum']);
  });

  it('leaves out a summary and a transcript once their session is switched off-record', async () => {
    const jevDir = join(tempRoot, 'jev');
    process.env.OMC_MEMORY = '1';
    process.env.OMC_OFF_RECORD = '1';
    process.env.OMC_JEV_LOG_DIR = jevDir;
    writeSessionFile('session-off', 'The blue green deploy budget is secret.');
    saveSummary('session-off', 'The blue green deploy budget is secret too.');
    const { recallSearch } = await recall();
    expect((await recallSearch({ query: QUERY, scopes: ['sessions'], workingDirectory: root })).hits.length).toBeGreaterThan(0);

    expect(setOffRecord({ sessionId: 'session-off', offRecord: true }, { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: jevDir })).toBe(true);
    expect((await recallSearch({ query: QUERY, scopes: ['sessions'], workingDirectory: root })).hits).toEqual([]);
    expect((await searchSessionHistory({ query: QUERY, workingDirectory: root, skipOffRecord: true })).totalMatches).toBe(0);
  });

  it('does not show an extract of the autonomous memory without OMC_AUTO_MEMORY=1', async () => {
    writeSessionFile('session-ext', 'Unrelated talk about lunch.');
    const db = openEvents(getOmcRoot(root), { create: true });
    try {
      upsertExtract(db!, 'session-ext', Date.parse('2026-12-10T11:00:00.000Z'), root, 'We picked the blue green deploy for the API.');
    } finally {
      closeEvents(db);
    }
    process.env.OMC_MEMORY = '1';
    const { recallSearch } = await recall();

    expect((await recallSearch({ query: QUERY, scopes: ['sessions'], workingDirectory: root })).hits).toEqual([]);
    expect((await searchSessionHistory({ query: QUERY, workingDirectory: root, skipOffRecord: true })).totalMatches).toBe(0);
  });

  it('reads an archived transcript only under OMC_MEMORY=1, as session_search does with includeArchived', async () => {
    const file = writeSessionFile('session-arch', 'We picked the blue green deploy for the API.');
    const old = new Date(Date.now() - 25 * DAY_MS);
    utimesSync(file, old, old);
    archiveTranscripts(listTranscripts(), { move: true });
    expect(existsSync(file)).toBe(false);
    const { recallSearch } = await recall();

    expect((await recallSearch({ query: QUERY, scopes: ['sessions'], workingDirectory: root })).hits).toEqual([]);

    process.env.OMC_MEMORY = '1';
    const result = await recallSearch({ query: QUERY, scopes: ['sessions'], workingDirectory: root });
    expect(result.hits.map((hit) => hit.ref)).toEqual(['session:session-arch']);
    const history = await searchSessionHistory({ query: QUERY, workingDirectory: root, skipOffRecord: true, includeArchived: true });
    expect(history.results.map((hit) => hit.sessionId)).toEqual(['session-arch']);
  });

  it('finds the same sessions through recall_search, session_search and mem_search under OMC_MEMORY=1', async () => {
    writeFixtureSessions();
    process.env.OMC_MEMORY = '1';

    const found = await sessionsOfEntries();
    expect(found.recall).toEqual(['session-arch', 'session-gone', 'session-live']);
    expect(found.history).toEqual(found.recall);
    expect(found.mem).toEqual(found.recall);
  });

  it('finds only the transcript still on disk without OMC_MEMORY=1, in every entry', async () => {
    writeFixtureSessions();

    const found = await sessionsOfEntries();
    expect(found.recall).toEqual(['session-live']);
    expect(found.history).toEqual(['session-live']);
    expect(found.mem).toEqual(['session-live']);
  });

  it('drops a summary and a transcript from every entry once their session is switched off-record', async () => {
    writeFixtureSessions();
    const jevDir = join(tempRoot, 'jev');
    process.env.OMC_MEMORY = '1';
    process.env.OMC_OFF_RECORD = '1';
    process.env.OMC_JEV_LOG_DIR = jevDir;
    expect((await sessionsOfEntries()).recall).toEqual(['session-arch', 'session-gone', 'session-live']);

    for (const sessionId of ['session-gone', 'session-live']) {
      expect(setOffRecord({ sessionId, offRecord: true }, { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: jevDir })).toBe(true);
    }
    const found = await sessionsOfEntries();
    expect(found.recall).toEqual(['session-arch']);
    expect(found.history).toEqual(['session-arch']);
    expect(found.mem).toEqual(['session-arch']);
  });

  it('finds the same sessions in the three entries for three queries under OMC_MEMORY=1, and a later off-record switch drops them from all three', async () => {
    writeFixtureSessions();
    const jevDir = join(tempRoot, 'jev');
    process.env.OMC_MEMORY = '1';
    process.env.OMC_OFF_RECORD = '1';
    process.env.OMC_JEV_LOG_DIR = jevDir;
    const queries: Array<[query: string, sessions: string[]]> = [
      [QUERY, ['session-arch', 'session-gone', 'session-live']],
      ['Monday', ['session-arch']],
      ['API', ['session-gone', 'session-live']],
    ];
    for (const [query, sessions] of queries) {
      expect(await sessionsOfEntries(query), query).toEqual({ recall: sessions, history: sessions, mem: sessions });
    }

    expect(setOffRecord({ sessionId: 'session-live', offRecord: true }, { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: jevDir })).toBe(true);
    for (const [query, sessions] of queries) {
      const kept = sessions.filter((sessionId) => sessionId !== 'session-live');
      expect(await sessionsOfEntries(query), query).toEqual({ recall: kept, history: kept, mem: kept });
    }
  });

  it('finds an archived session of the main checkout from a linked worktree in the three entries under OMC_MEMORY=1', async () => {
    const identity = { GIT_AUTHOR_NAME: 'omc', GIT_AUTHOR_EMAIL: 'omc@example.invalid', GIT_COMMITTER_NAME: 'omc', GIT_COMMITTER_EMAIL: 'omc@example.invalid' };
    execFileSync('git', ['-C', root, 'commit', '--allow-empty', '-q', '-m', 'init'], { env: { ...process.env, ...identity } });
    const linked = join(tempRoot, 'linked');
    execFileSync('git', ['-C', root, 'worktree', 'add', '-q', linked, '-b', 'linked-archive'], { env: { ...process.env, ...identity } });
    const worktree = realpathSync.native(linked);
    const file = writeSessionFile('session-main', 'The blue green deploy went out on Monday.');
    const old = new Date(Date.now() - 25 * DAY_MS);
    utimesSync(file, old, old);
    archiveTranscripts(listTranscripts(), { move: true });
    expect(existsSync(file)).toBe(false);
    process.env.OMC_MEMORY = '1';

    expect(await sessionsOfEntries(QUERY, worktree)).toEqual({ recall: ['session-main'], history: ['session-main'], mem: ['session-main'] });
  });

  it('keeps the summary of an off-record session in a read that does not skip off-record sessions, as it keeps the transcript', async () => {
    const jevDir = join(tempRoot, 'jev');
    process.env.OMC_MEMORY = '1';
    process.env.OMC_OFF_RECORD = '1';
    process.env.OMC_JEV_LOG_DIR = jevDir;
    writeSessionFile('session-off', 'The blue green deploy budget is secret.');
    saveSummary('session-off', 'The blue green deploy budget is secret too.');
    expect(setOffRecord({ sessionId: 'session-off', offRecord: true }, { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: jevDir })).toBe(true);

    const kept = await searchSessionHistory({ query: QUERY, workingDirectory: root });
    expect(kept.totalMatches).toBe(2);
    expect(kept.results.map((hit) => hit.sourceType).sort()).toEqual(['omc-session-summary', 'project-transcript']);
    expect((await searchSessionHistory({ query: QUERY, workingDirectory: root, skipOffRecord: true })).totalMatches).toBe(0);
  });

  it('finds an extract in every entry only while the autonomous memory is on, labelled as generated automatically', async () => {
    writeSessionFile('session-ext', 'Unrelated talk about lunch.');
    saveExtract('session-ext', 'We picked the blue green deploy for the API.');
    process.env.OMC_MEMORY = '1';
    process.env.OMC_AUTO_MEMORY = '0';
    const { recallSearch } = await recall();
    expect((await recallSearch({ query: QUERY, scopes: ['sessions'], workingDirectory: root })).hits).toEqual([]);
    expect((await sessionsOfEntries()).history).toEqual([]);

    process.env.OMC_AUTO_MEMORY = '1';
    const result = await recallSearch({ query: QUERY, scopes: ['sessions'], workingDirectory: root });
    expect(result.hits.map((hit) => hit.ref)).toEqual(['session:session-ext']);
    expect(result.hits[0].text).toContain(`${AUTO_EXTRACT_LABEL} `);
    expect(result.hits[0].text).toContain('blue green deploy for the API');
    expect(await sessionsOfEntries()).toEqual({ recall: ['session-ext'], history: ['session-ext'], mem: ['session-ext'] });
  });

  it('shows a summary with no checkout when the events database is the project\'s own', async () => {
    writeSessionFile('session-own', 'Unrelated talk about lunch.');
    saveSummary('session-own', 'We picked the blue green deploy for the API.', '');
    process.env.OMC_MEMORY = '1';

    expect(await sessionsOfEntries()).toEqual({ recall: ['session-own'], history: ['session-own'], mem: ['session-own'] });
  });

  it('reads a summary from a linked worktree from the memory location of its repository, where the observer writes it', async () => {
    execFileSync('git', ['-C', root, 'commit', '--allow-empty', '-q', '-m', 'init'], {
      env: { ...process.env, GIT_AUTHOR_NAME: 'omc', GIT_AUTHOR_EMAIL: 'omc@example.invalid', GIT_COMMITTER_NAME: 'omc', GIT_COMMITTER_EMAIL: 'omc@example.invalid' },
    });
    const worktree = join(tempRoot, 'linked');
    execFileSync('git', ['-C', root, 'worktree', 'add', '-q', worktree, '-b', 'linked-summary'], {
      env: { ...process.env, GIT_AUTHOR_NAME: 'omc', GIT_AUTHOR_EMAIL: 'omc@example.invalid', GIT_COMMITTER_NAME: 'omc', GIT_COMMITTER_EMAIL: 'omc@example.invalid' },
    });
    process.env.OMC_MEMORY = '1';
    const memoryRoot = await memoryOmcRoot(root);
    if (!memoryRoot) throw new Error('the memory location of the repository is refused');
    const db = openEvents(memoryRoot, { create: true });
    try {
      insertSummary(db!, 'session-linked', Date.parse('2026-12-10T11:00:00.000Z'), {
        investigated: '',
        learned: '',
        completed: '',
        notes: 'We picked the blue green deploy for the API.',
      }, realpathSync.native(worktree));
    } finally {
      closeEvents(db);
    }

    const history = await searchSessionHistory({ query: QUERY, workingDirectory: worktree, skipOffRecord: true });
    expect(history.results.map((hit) => hit.sessionId)).toEqual(['session-linked']);
  });

  it('reads no summary of a directory whose memory location is refused', async () => {
    const home = realpathSync.native(mkdtempSync(join(tempRoot, 'home-')));
    const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.OMC_MEMORY = '1';
    // The trusted root of a call is the working directory of the process, so the call names a directory inside it.
    process.chdir(home);
    clearWorktreeCache();
    try {
      // The summary sits in the state root that the directory had before OMC_MEMORY=1; a refused memory location reads no events.
      const db = openEvents(getOmcRoot(home), { create: true });
      try {
        insertSummary(db!, 'session-home', Date.parse('2026-12-10T11:00:00.000Z'), {
          investigated: '',
          learned: '',
          completed: '',
          notes: 'We picked the blue green deploy for the API.',
        }, home);
      } finally {
        closeEvents(db);
      }
      expect(await memoryOmcRoot(home)).toBeNull();

      const history = await searchSessionHistory({ query: QUERY, workingDirectory: home, skipOffRecord: true });
      expect(history.results).toEqual([]);
    } finally {
      process.chdir(root);
      clearWorktreeCache();
      for (const [name, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe('recall_search: the words of each store', () => {
  it('finds the words in project memory, in a multi-line shared value and in the output index', async () => {
    await saveProjectMemory(root, {
      version: '1.0.0',
      projectRoot: root,
      lastScanned: '2026-12-10T10:00:00.000Z',
      notes: 'deploy uses blue green rollout',
    } as unknown as Parameters<typeof saveProjectMemory>[1]);
    writeEntry('release', 'steps', 'Steps:\ndeploy blue\ngreen', undefined, root);
    const store = openStore(OUTPUT_INDEX_NAME, { stateRoot: getOmcRoot(root), retentionDays: 7 });
    if (!store) throw new Error('output index unavailable');
    try {
      add(store, { sourceKey: 'recall-words', kind: 'tool:Bash', tool: 'Bash', text: 'blue green deploy finished with 0 errors' });
    } finally {
      closeStore(store);
    }

    const reply = await (await recallHandler())({ query: QUERY, workingDirectory: root }) as Reply;
    const text = replyText(reply);

    for (const scope of ['project-memory', 'shared-memory', 'outputs']) expect(text, scope).toContain(`scope=${scope} `);
  });

  it('counts the words of a long wiki page through the memory index with OMC_MEMORY_INDEX=1', async () => {
    process.env.OMC_MEMORY_INDEX = '1';
    const filler = 'lorem ipsum dolor sit amet '.repeat(30);
    await wikiAddTool.handler({
      title: 'Release process',
      content: `The database is PostgreSQL 15. ${filler}To undo a schema migration, ${filler}run the rollback script.`,
      workingDirectory: root,
    });

    const reply = await (await recallHandler())({ query: 'database migration rollback', scopes: ['wiki'], workingDirectory: root }) as Reply;

    expect(replyText(reply)).toContain('scope=wiki ');
  });

  it('counts the words of a long wiki page, not only of the snippet around the first one', async () => {
    const filler = 'lorem ipsum dolor sit amet '.repeat(30);
    await wikiAddTool.handler({
      title: 'Release process',
      content: `The database is PostgreSQL 15. ${filler}To undo a schema migration, ${filler}run the rollback script.`,
      workingDirectory: root,
    });

    const reply = await (await recallHandler())({ query: 'database migration rollback', scopes: ['wiki'], workingDirectory: root }) as Reply;

    expect(replyText(reply)).toContain('scope=wiki ');
  });

  it('keeps an output hit that the index matched by a stem, though its words are not in the text', async () => {
    const store = openStore(OUTPUT_INDEX_NAME, { stateRoot: getOmcRoot(root), retentionDays: 7 });
    if (!store) throw new Error('output index unavailable');
    try {
      add(store, { sourceKey: 'recall-stems', kind: 'tool:Bash', tool: 'Bash', text: 'test failed in the nightly run' });
    } finally {
      closeStore(store);
    }

    const { recallSearch } = await recall();
    const result = await recallSearch({ query: 'failing tests', scopes: ['outputs'], workingDirectory: root });

    expect(result.hits.map((hit) => hit.scope)).toEqual(['outputs']);
  });

  it('finds a query word that is a field name of a shared-memory object', async () => {
    writeEntry('release', 'undo', { rollback_command: 'scripts/undo.sh' }, undefined, root);

    const { recallSearch } = await recall();
    const result = await recallSearch({ query: 'rollback command', scopes: ['shared-memory'], workingDirectory: root });

    expect(result.hits.map((hit) => hit.scope)).toEqual(['shared-memory']);
  });

  it('reads the output index of a linked worktree that workingDirectory names', async () => {
    execFileSync('git', ['-c', 'user.name=omc', '-c', 'user.email=omc@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: root });
    const linked = join(realpathSync(tempRoot), 'linked');
    execFileSync('git', ['worktree', 'add', '-q', linked], { cwd: root });
    clearWorktreeCache();
    const store = openStore(OUTPUT_INDEX_NAME, { stateRoot: await resolveOmcStateRoot(linked), retentionDays: 7 });
    if (!store) throw new Error('output index unavailable');
    let sha = '';
    try {
      sha = add(store, { sourceKey: 'recall-linked', kind: 'tool:Grep', tool: 'Grep', text: 'worktree-marker-4417 in src/a.ts' })?.sha ?? '';
    } finally {
      closeStore(store);
    }

    const { recallSearch } = await recall();
    const result = await recallSearch({ query: 'worktree-marker-4417', scopes: ['outputs'], workingDirectory: linked });

    expect(result.hits.map((hit) => hit.ref)).toEqual([`output:${sha}`]);
  });

  it('does not answer with the recall_search call that the session history holds', async () => {
    writeTranscript(join(claudeDir, 'projects', encodeProjectPath(root), 'session-b.jsonl'), [{
      sessionId: 'session-b',
      cwd: root,
      type: 'assistant',
      timestamp: '2026-12-10T10:00:00.000Z',
      message: { role: 'assistant', content: [{ type: 'tool_use', name: 'mcp__t__recall_search', input: { query: QUERY } }] },
    }]);

    const reply = await (await recallHandler())({ query: QUERY, scopes: ['sessions'], workingDirectory: root }) as Reply;

    expect(replyText(reply)).toContain('no hit');
  });

  it('does not answer with the recall_search reply that the session history holds', async () => {
    writeTranscript(join(claudeDir, 'projects', encodeProjectPath(root), 'session-c.jsonl'), [{
      sessionId: 'session-c',
      cwd: root,
      type: 'assistant',
      timestamp: '2026-12-10T10:00:00.000Z',
      message: { role: 'assistant', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: `recall_search: 1 hit(s) for "${QUERY}"\n[1] scope=wiki ref=wiki:deploy score=1.00\nDeploy with blue green rollout.` }] },
    }]);

    const reply = await (await recallHandler())({ query: QUERY, scopes: ['sessions'], workingDirectory: root }) as Reply;

    expect(replyText(reply)).toContain('no hit');
  });

  it('does not answer with a recall_search reply that holds the query word in its middle', async () => {
    writeTranscript(join(claudeDir, 'projects', encodeProjectPath(root), 'session-d.jsonl'), [{
      sessionId: 'session-d',
      cwd: root,
      type: 'assistant',
      timestamp: '2026-12-10T10:00:00.000Z',
      message: { role: 'assistant', content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: `recall_search: 1 hit(s) for "blue green"\n[1] scope=wiki ref=wiki:deploy score=1.00\n${'filler '.repeat(60)}rollbackword step` }] },
    }]);

    const reply = await (await recallHandler())({ query: 'rollbackword', scopes: ['sessions'], workingDirectory: root }) as Reply;

    expect(replyText(reply)).toContain('no hit');
  });
});

describe('recall_search: word filter', () => {
  it('asks each store for more hits than it keeps, so partial matches cannot push out a full one', async () => {
    const { recallSearch } = await recall();
    const pool = [
      ...Array.from({ length: 6 }, (_, i) => ({ scope: 'wiki' as const, ref: `wiki:partial-${i}`, text: `deploy note ${i}` })),
      { scope: 'wiki' as const, ref: 'wiki:full', text: 'blue green deploy runbook' },
    ];
    const result = await recallSearch({ query: QUERY, scopes: ['wiki'], limit: 2, workingDirectory: root }, {
      readers: { wiki: async (ctx) => pool.slice(0, ctx.limit) },
    });

    expect(result.hits.map((hit) => hit.ref)).toEqual(['wiki:full']);
  });

  it('does not count a short query word that is only a part of a longer word of the text', async () => {
    const { recallSearch } = await recall();
    const result = await recallSearch({ query: 'how to fix a bug', scopes: ['notepad'], workingDirectory: root }, {
      readers: { notepad: async () => [{ scope: 'notepad', ref: 'notepad:line 1', text: 'show store data' }] },
    });

    expect(result.hits).toEqual([]);
  });
});

describe('recall_search: foreign repository workingDirectory', () => {
  let foreign = '';

  beforeEach(async () => {
    foreign = realpathSync(mkdtempSync(join(tempRoot, 'foreign-')));
    execFileSync('git', ['init', '-q'], { cwd: foreign });
    addWorkingMemoryEntry(foreign, 'deploy uses blue green in the other project');
    await saveProjectMemory(foreign, {
      version: '1.0.0',
      projectRoot: foreign,
      lastScanned: '2026-12-10T10:00:00.000Z',
      notes: 'deploy uses blue green in the other project',
    } as unknown as Parameters<typeof saveProjectMemory>[1]);
    mkdirSync(join(foreign, '.omc', 'wiki'), { recursive: true });
    writeFileSync(
      join(foreign, '.omc', 'wiki', 'deploy.md'),
      '---\ntitle: deploy\ncategory: reference\nconfidence: high\ntags: [deploy]\nupdated: 2026-12-10\n---\n\nDeploy with blue green rollout in the other project.\n',
      'utf-8',
    );
  });

  it('refuses the notepad, project memory and wiki of the foreign repository under OMC_MEMORY=1, with the reason and no index', async () => {
    process.env.OMC_MEMORY = '1';
    process.env.OMC_MEMORY_INDEX = '1';
    const { recallSearch } = await recall();
    const scopes = ['notepad', 'project-memory', 'wiki'] as const;

    const result = await recallSearch({ query: QUERY, scopes: [...scopes], workingDirectory: foreign });

    expect(result.hits).toEqual([]);
    expect(result.scopeErrors).toEqual(scopes);
    for (const scope of scopes) expect(result.refusals[scope], scope).toContain('belongs to a different repository');
    expect(existsSync(memoryIndexPath(foreign))).toBe(false);
  });

  it('replies with the refusals and no text of the foreign repository under OMC_MEMORY=1', async () => {
    process.env.OMC_MEMORY = '1';
    process.env.OMC_MEMORY_INDEX = '1';

    const reply = await (await recallHandler())({ query: QUERY, scopes: ['notepad', 'project-memory', 'wiki'], workingDirectory: foreign }) as Reply;
    const text = replyText(reply);

    expect(reply.isError).toBeUndefined();
    expect(text).toContain('Memory location refused for notepad:');
    expect(text).toContain('Memory location refused for project-memory:');
    expect(text).toContain('Memory location refused for wiki:');
    expect(text).not.toContain('other project');
    expect(text).not.toContain('scope=');
    expect(existsSync(memoryIndexPath(foreign))).toBe(false);
  });

  it('reads none of the foreign notepad, project memory or wiki without OMC_MEMORY=1', async () => {
    const { recallSearch } = await recall();
    const result = await recallSearch({ query: QUERY, scopes: ['notepad', 'project-memory', 'wiki'], workingDirectory: foreign });

    expect(result.hits).toEqual([]);
    expect(result.refusals).toEqual({});
    expect(existsSync(memoryIndexPath(foreign))).toBe(false);
  });

  it('still answers the notepad of the session repository under OMC_MEMORY=1', async () => {
    process.env.OMC_MEMORY = '1';
    addWorkingMemoryEntry(root, 'deploy uses blue green here');
    const { recallSearch } = await recall();

    const result = await recallSearch({ query: QUERY, scopes: ['notepad'], workingDirectory: root });

    expect(result.hits.map((hit) => hit.scope)).toEqual(['notepad']);
    expect(result.refusals).toEqual({});
  });
});

describe('recall_search: partial results', () => {
  it('returns the other scopes and names the failed one when a reader throws', async () => {
    const { recallSearch } = await recall();
    const result = await recallSearch({ query: QUERY, workingDirectory: root }, {
      readers: {
        wiki: async () => { throw new Error('wiki index is damaged'); },
        notepad: async () => [{ scope: 'notepad', ref: 'notepad', text: 'deploy uses blue green' }],
      },
    });

    expect(result.scopeErrors).toEqual(['wiki']);
    expect(result.hits.map((hit) => hit.scope)).toEqual(['notepad']);
  });

  it('gives the scope that runs past 3 s up as a scope error, and returns after about 3 s', async () => {
    const { recallSearch } = await recall();
    const started = Date.now();
    const result = await recallSearch({ query: QUERY, workingDirectory: root }, {
      readers: {
        sessions: () => new Promise((resolve) => setTimeout(() => resolve([]), 5000)),
        notepad: async () => [{ scope: 'notepad', ref: 'notepad', text: 'deploy uses blue green' }],
      },
    });
    const elapsed = Date.now() - started;

    expect(result.scopeErrors).toEqual(['sessions']);
    expect(result.hits.map((hit) => hit.scope)).toEqual(['notepad']);
    expect(elapsed).toBeGreaterThanOrEqual(2900);
    expect(elapsed).toBeLessThan(4500);
  }, 15_000);

  it('reports the failed scope in the reply as scope_errors', async () => {
    const { recallSearchReply } = await recall();
    const reply = await recallSearchReply({ query: QUERY, workingDirectory: root }, {
      readers: { wiki: async () => { throw new Error('boom'); } },
    });
    expect(replyText(reply)).toContain('scope_errors:["wiki"]');
  });
});

describe('recall_search: ranking, threshold and de-duplication', () => {
  it('keeps a hit only when it has at least half of the query words', async () => {
    const { recallSearch } = await recall();
    const result = await recallSearch({ query: QUERY, workingDirectory: root }, {
      readers: {
        notepad: async () => [
          { scope: 'notepad', ref: 'notepad', text: 'deploy only here' },
          { scope: 'notepad', ref: 'notepad', text: 'blue green rollout' },
        ],
      },
    });
    expect(result.hits.map((hit) => hit.text)).toEqual(['blue green rollout']);
  });

  it('keeps one hit for the same text found in two scopes, the one from the project scope', async () => {
    const { recallSearch } = await recall();
    const result = await recallSearch({ query: QUERY, workingDirectory: root }, {
      readers: {
        notepad: async () => [{ scope: 'notepad', ref: 'notepad', text: 'Deploy uses blue/green.' }],
        sessions: async () => [{ scope: 'sessions', ref: 'session:a', text: 'deploy   uses BLUE/green.' }],
      },
    });
    expect(result.hits.map((hit) => hit.scope)).toEqual(['notepad']);
  });

  it('lists output hits below half of the query words after session history, and keeps them', async () => {
    const { recallSearch } = await recall();
    const readers = {
      outputs: async () => [{ scope: 'outputs' as const, ref: 'output:a', text: 'the deploy log', storeScore: 0.33 }],
      sessions: async () => [{ scope: 'sessions' as const, ref: 'session:a', text: 'blue green deploy', storeScore: 1 }],
    };

    const one = await recallSearch({ query: QUERY, limit: 1, workingDirectory: root }, { readers });
    const two = await recallSearch({ query: QUERY, limit: 2, workingDirectory: root }, { readers });

    expect(one.hits.map((hit) => hit.scope)).toEqual(['sessions']);
    expect(two.hits.map((hit) => hit.scope)).toEqual(['sessions', 'outputs']);
  });

  it('lists project scopes before session history, whatever the score', async () => {
    const { recallSearch } = await recall();
    const result = await recallSearch({ query: QUERY, workingDirectory: root }, {
      readers: {
        sessions: async () => [{ scope: 'sessions', ref: 'session:a', text: 'blue green deploy blue green deploy' }],
        wiki: async () => [{ scope: 'wiki', ref: 'wiki:deploy', text: 'blue green' }],
      },
    });
    expect(result.hits.map((hit) => hit.scope)).toEqual(['wiki', 'sessions']);
  });
});

describe('recall_search: typos, empty answers and Claude Code notes', () => {
  const NOTE_TEXT = 'Deploy the API with blue green swaps.';
  const CHANGED_TEXT = 'Deploy the API with blue green swaps. Claude changed this line.';
  const DECISION_TEXT = 'Deploy the API with blue green swaps, with no canary.';
  const NOTE_DAY = new Date('2026-12-01T12:00:00Z');
  const OWN_KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME'] as const;
  const own: Record<string, string | undefined> = {};

  const noteFile = (body: string) => `---\nname: "Deploy rule"\n---\n\n${body}\n`;

  beforeEach(() => {
    for (const key of OWN_KEYS) own[key] = process.env[key];
    const home = join(tempRoot, 'home');
    mkdirSync(home, { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.OMC_HOME = join(tempRoot, 'omc-home');
  });

  afterEach(() => {
    for (const key of OWN_KEYS) {
      if (own[key] === undefined) delete process.env[key];
      else process.env[key] = own[key];
    }
  });

  // A Claude Code note in the memory folder of the project, dated in the past so that it is in force on every run.
  function writeNote(text: string): void {
    const dir = nativeMemoryDir(root) as string;
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'deploy-rule.md');
    writeFileSync(file, noteFile(text));
    utimesSync(file, NOTE_DAY, NOTE_DAY);
  }

  // The texts of the hits for a query, with the switches of `env` set on top of the cleared ones.
  async function hitTexts(env: Record<string, string>, query: string): Promise<string> {
    for (const [name, value] of Object.entries(env)) process.env[name] = value;
    const { recallSearch } = await recall();
    return (await recallSearch({ query, workingDirectory: root })).hits.map((hit) => hit.text).join('\n');
  }

  it('answers a query with a typo from the memory index, with the page that has the right word', async () => {
    process.env.OMC_MEMORY_INDEX = '1';
    await wikiAddTool.handler({ title: 'Deploy', content: 'Deploy with blue green rollout.', workingDirectory: root });

    const handler = await recallHandler();
    const reply = await handler({ query: 'deplyo', scopes: ['wiki'], workingDirectory: root }) as Reply;

    expect(reply.isError).not.toBe(true);
    expect(replyText(reply)).toContain('scope=wiki');
    expect(replyText(reply)).toContain('Deploy with blue green rollout.');
  });

  it('answers with no hit, and no page, for a query no store shares a word or a fragment with', async () => {
    process.env.OMC_MEMORY = '1';
    process.env.OMC_MEMORY_INDEX = '1';
    await wikiAddTool.handler({ title: 'Deploy', content: 'Deploy with blue green rollout.', workingDirectory: root });
    writeNote(NOTE_TEXT);

    const handler = await recallHandler();
    const reply = await handler({ query: 'zzqxw', workingDirectory: root }) as Reply;

    expect(reply.isError).not.toBe(true);
    expect(replyText(reply)).toContain('no hit for "zzqxw"');
    expect(replyText(reply)).not.toContain('scope=');
  });

  it.each([
    ['through the memory index', { OMC_MEMORY: '1', OMC_MEMORY_INDEX: '1' }],
    ['through keyword search, with no SQLite', { OMC_MEMORY: '1', OMC_MEMORY_INDEX: '1', OMC_TEST_SQLITE_NO_FTS5: '1' }],
    ['through keyword search, with the index switched off', { OMC_MEMORY: '1', OMC_MEMORY_INDEX: '0' }],
  ])('finds a Claude Code note under OMC_MEMORY=1, %s', async (_label, env) => {
    writeNote(NOTE_TEXT);

    expect(await hitTexts(env, 'blue green swaps')).toContain(NOTE_TEXT);
  });

  it.each([
    ['with the memory index', { OMC_MEMORY_INDEX: '1' }],
    ['with no switch set', {}],
  ])('does not find a Claude Code note without OMC_MEMORY=1, %s', async (_label, env) => {
    writeNote(NOTE_TEXT);

    expect(await hitTexts(env, 'blue green swaps')).not.toContain(NOTE_TEXT);
  });

  it('hides a Claude Code note that a saved decision replaced, until the note text changes', async () => {
    process.env.OMC_MEMORY = '1';
    writeNote(NOTE_TEXT);
    expect(await hitTexts({}, 'blue green swaps')).toContain(NOTE_TEXT);

    const { findSimilar } = await import('../features/memory/similar.js');
    const { memorySaveTool } = await import('../tools/memory-save.js');
    const replaced = findSimilar(root, { title: 'Deploy rule', content: NOTE_TEXT }).find((entry) => entry.source === 'native');
    expect(replaced).toBeDefined();
    // Replacing a Claude Code note checks the hash of its body, so the save carries it.
    const expectedSha256 = sha256Hex(NOTE_TEXT);
    expect(replaced?.sha256).toBe(expectedSha256);

    const saved = await memorySaveTool.handler({
      title: 'Deploy rule', content: DECISION_TEXT, decided_at: '2026-12-31', replaces: replaced?.id,
      expected_sha256: expectedSha256, workingDirectory: root,
    });

    expect(replyText(saved)).toContain('"status": "saved"');
    expect(await hitTexts({}, 'blue green swaps')).toContain(DECISION_TEXT);
    expect(await hitTexts({}, 'blue green swaps')).not.toContain(NOTE_TEXT);

    writeNote(CHANGED_TEXT);
    expect(await hitTexts({}, 'blue green swaps')).toContain(CHANGED_TEXT);
  });
});

describe('recall_search: other phrasings and the type and tag filter under OMC_MEMORY=1', () => {
  let savedOmcHome: string | undefined;

  beforeEach(() => {
    savedOmcHome = process.env.OMC_HOME;
    process.env.OMC_HOME = join(tempRoot, 'omc-home');
    process.env.OMC_MEMORY = '1';
  });

  afterEach(() => {
    if (savedOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedOmcHome;
  });

  /** A notepad line with its ref, and the tags it carries. */
  const line = (number: number, text: string, tags?: string[]): RecallHit => ({ scope: 'notepad', ref: `notepad:line ${number}`, text, tags });

  /** A notepad reader that answers each query with the hits given for that exact query, and with none for any other query. */
  function answeredBy(answers: Record<string, RecallHit[]>): RecallOptions {
    return { readers: { notepad: async (ctx) => answers[ctx.query] ?? [] } };
  }

  async function search(args: RecallArgs, options?: RecallOptions) {
    const { recallSearch } = await recall();
    return recallSearch({ workingDirectory: root, scopes: ['notepad'], ...args }, options);
  }

  it('finds an entry by a phrasing in another language, and lists the entries of both', async () => {
    const result = await search(
      { query: 'wdrożenie niebiesko-zielone', phrasings: ['blue green deploy'] },
      answeredBy({
        'wdrożenie niebiesko-zielone': [line(1, 'Wdrożenie niebiesko-zielone wybrane w marcu.')],
        'blue green deploy': [line(2, 'Deploy with blue green rollout.')],
      }),
    );
    expect(result.hits.map((hit) => hit.text)).toEqual([
      'Wdrożenie niebiesko-zielone wybrane w marcu.',
      'Deploy with blue green rollout.',
    ]);
  });

  it('finds an entry by a Chinese phrasing', async () => {
    const result = await search(
      { query: 'blue green deploy', phrasings: ['蓝绿部署'] },
      answeredBy({ '蓝绿部署': [line(3, '蓝绿部署 rollout on the API.')] }),
    );
    expect(result.hits.map((hit) => hit.text)).toEqual(['蓝绿部署 rollout on the API.']);
  });

  it('finds an entry by a Cyrillic phrasing next to a Latin query', async () => {
    const result = await search(
      { query: 'blue green deploy', phrasings: ['сине-зелёный деплой'] },
      answeredBy({
        'blue green deploy': [line(1, 'Deploy with blue green rollout.')],
        'сине-зелёный деплой': [line(4, 'Деплой сине-зелёный в марте.')],
      }),
    );
    expect(result.hits.map((hit) => hit.text)).toEqual(['Deploy with blue green rollout.', 'Деплой сине-зелёный в марте.']);
  });

  it('lists an entry once when several phrasings find it', async () => {
    const same = line(1, 'Deploy with blue green rollout.');
    const result = await search(
      { query: 'blue green deploy', phrasings: ['deploy blue green', 'blue-green deploy', 'blue green deploy'] },
      answeredBy({ 'blue green deploy': [same], 'deploy blue green': [same], 'blue-green deploy': [same] }),
    );
    expect(result.hits.map((hit) => hit.ref)).toEqual(['notepad:line 1']);
  });

  it('replies that there is no hit when no phrasing finds an entry', async () => {
    const { recallSearchReply } = await recall();
    const reply = await recallSearchReply(
      { query: 'blue green deploy', phrasings: ['zielone wdrożenie'], workingDirectory: root, scopes: ['notepad'] },
      answeredBy({}),
    );
    expect(replyText(reply)).toContain('no hit for "blue green deploy"');
  });

  it('keeps at most the limit after fusing, and interleaves the two lists by rank', async () => {
    const primary = Array.from({ length: 10 }, (_, i) => line(i + 1, `blue green deploy step ${i + 1}`));
    const other = Array.from({ length: 10 }, (_, i) => line(i + 11, `deploy blue green step ${i + 11}`));
    const result = await search(
      { query: 'blue green deploy', phrasings: ['deploy blue green'], limit: 8 },
      answeredBy({ 'blue green deploy': primary, 'deploy blue green': other }),
    );
    expect(result.hits.map((hit) => hit.ref)).toEqual([1, 11, 2, 12, 3, 13, 4, 14].map((n) => `notepad:line ${n}`));
  });

  it('keeps each fragment of one session, and a session with several fragments does not outrank a decision', async () => {
    const decision = line(1, 'Blue green deploy decided for the API.');
    const fragment = (text: string, identity: string): RecallHit => ({ scope: 'sessions', ref: 'session:s1', text, storeScore: 1, fragment: identity });
    const result = await search(
      { query: 'blue green deploy', phrasings: ['deploy blue green'], scopes: ['notepad', 'sessions'] },
      {
        readers: {
          notepad: async (ctx) => (ctx.query === 'blue green deploy' ? [decision] : []),
          sessions: async (ctx) => (ctx.query === 'blue green deploy'
            ? [
              fragment('Blue green deploy came up first.', 'line 2'),
              fragment('Blue green deploy was tested twice.', 'line 7'),
              fragment('Blue green deploy rollout was agreed.', 'line 9'),
            ]
            : []),
        },
      },
    );
    expect(result.hits.map((hit) => hit.text)).toEqual([
      'Blue green deploy decided for the API.',
      'Blue green deploy came up first.',
      'Blue green deploy was tested twice.',
      'Blue green deploy rollout was agreed.',
    ]);
  });

  /** Writes one session transcript whose entries are the given texts, one entry per text, each a minute after the one before. */
  function writeSessionMessages(sessionId: string, texts: string[]): void {
    writeTranscript(join(claudeDir, 'projects', encodeProjectPath(root), `${sessionId}.jsonl`), texts.map((text, index) => ({
      sessionId,
      cwd: root,
      type: 'assistant',
      timestamp: `2026-12-10T10:${String(index).padStart(2, '0')}:00.000Z`,
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    })));
  }

  it('lists one long session message once when two phrasings with different first words find it', async () => {
    writeSessionMessages('session-long', [
      `${'Notes from the review. '.repeat(12)}Blue green deploy was agreed for the API. ${'More context follows here. '.repeat(12)}Later the team said deploy blue green again.`,
    ]);
    const result = await search({ query: 'blue green deploy', phrasings: ['deploy blue green'], scopes: ['sessions'] });
    expect(result.hits.map((hit) => hit.ref)).toEqual(['session:session-long']);
  });

  it('keeps two long messages of one session apart when two phrasings find both', async () => {
    writeSessionMessages('session-two', [
      `${'Notes from the review. '.repeat(12)}Blue green deploy was agreed for the API. ${'More context follows here. '.repeat(12)}`,
      `${'Follow-up notes. '.repeat(12)}The team again said deploy blue green for the API. ${'Closing remarks here. '.repeat(12)}`,
    ]);
    const result = await search({ query: 'blue green deploy', phrasings: ['deploy blue green'], scopes: ['sessions'] });
    expect(result.hits.map((hit) => hit.ref)).toEqual(['session:session-two', 'session:session-two']);
    expect(result.hits.filter((hit) => hit.text.includes('agreed for the API'))).toHaveLength(1);
  });

  it('does not show the fragment identity of a session hit in the reply', async () => {
    const { recallSearchReply } = await recall();
    writeSessionMessages('session-long', [
      `${'Notes from the review. '.repeat(12)}Blue green deploy was agreed for the API. ${'More context follows here. '.repeat(12)}Later the team said deploy blue green again.`,
    ]);
    const reply = await recallSearchReply(
      { query: 'blue green deploy', phrasings: ['deploy blue green'], scopes: ['sessions'], workingDirectory: root },
    );
    const text = replyText(reply);
    expect(text.match(/^\[\d+\] scope=/gm)?.length).toBe(1);
    expect(text).toContain('ref=session:session-long');
    expect(text).not.toContain('.jsonl');
    expect(text).not.toContain('fragment');
  });

  it('keeps at most two hits of other projects after fusing the phrasings', async () => {
    for (const [name, number] of [['alpha', 5555], ['beta', 5556], ['gamma', 5557]] as const) {
      const foreign = realpathSync.native(mkdtempSync(join(tempRoot, `${name}-`)));
      execFileSync('git', ['init', '-q'], { cwd: foreign });
      createEntry(foreign, { title: `${name} port`, body: `Reservations of ${name} use port ${number}.`, decidedOn: '2026-12-01' });
      await refreshIndex(foreign);
      grantProjectConsent(foreign);
    }

    const result = await search({ query: 'reservations port', phrasings: ['gamma'], scopes: ['wiki'] });

    expect(result.hits.filter((hit) => hit.label?.startsWith('project:'))).toHaveLength(2);
  });

  it('keeps the order of the query alone when a phrasing finds nothing', async () => {
    const hits = [line(1, 'blue green deploy step 1'), line(2, 'blue green deploy step 2'), line(3, 'blue green deploy step 3')];
    const alone = await search({ query: 'blue green deploy' }, answeredBy({ 'blue green deploy': hits }));
    const withPhrasing = await search(
      { query: 'blue green deploy', phrasings: ['zielone wdrożenie'] },
      answeredBy({ 'blue green deploy': hits }),
    );
    expect(alone.hits.map((hit) => hit.ref)).toEqual(['notepad:line 1', 'notepad:line 2', 'notepad:line 3']);
    expect(withPhrasing.hits.map((hit) => hit.ref)).toEqual(alone.hits.map((hit) => hit.ref));
  });

  it('refuses a fifth phrasing with a clear error, and accepts four', async () => {
    const handler = await recallHandler();
    const phrasings = ['zielone', 'vert', 'verde', 'зелёный'];
    const accepted = await handler({ query: 'blue green deploy', phrasings, scopes: ['notepad'], workingDirectory: root }) as Reply;
    expect(accepted.isError).toBeUndefined();
    const refused = await handler({ query: 'blue green deploy', phrasings: [...phrasings, 'verde 2'], scopes: ['notepad'], workingDirectory: root }) as Reply;
    expect(refused.isError).toBe(true);
    expect(replyText(refused)).toContain('phrasings: at most 4 other phrasings: a fifth one is refused');
  });

  it('keeps only the entries of the type asked for, in the query and in every phrasing', async () => {
    const result = await search(
      { query: 'blue green deploy', phrasings: ['deploy blue green'], type: 'user' },
      answeredBy({
        'blue green deploy': [
          line(1, 'Deploy with blue green rollout.', ['type:user']),
          line(2, 'Blue green deploy for the API.', ['type:feedback']),
          line(3, 'Blue green deploy notes.'),
        ],
        'deploy blue green': [
          line(2, 'Blue green deploy for the API.', ['type:feedback']),
          line(4, 'Deploy blue green by the owner.', ['type:user']),
        ],
      }),
    );
    expect(result.hits.map((hit) => hit.text)).toEqual(['Deploy with blue green rollout.', 'Deploy blue green by the owner.']);
  });

  it('keeps the entries that carry one of the tags asked for, and an empty tag list names none', async () => {
    const answers = {
      'blue green deploy': [
        line(1, 'Deploy with blue green rollout.', ['deploy', 'infra']),
        line(2, 'Blue green deploy for the API.', ['ops']),
        line(3, 'Blue green deploy notes.'),
      ],
    };
    const some = await search({ query: 'blue green deploy', tags: ['Rollback', 'INFRA'] }, answeredBy(answers));
    const none = await search({ query: 'blue green deploy', tags: [] }, answeredBy(answers));
    expect(some.hits.map((hit) => hit.ref)).toEqual(['notepad:line 1']);
    expect(none.hits.map((hit) => hit.ref)).toEqual(['notepad:line 1', 'notepad:line 2', 'notepad:line 3']);
  });

  it('replies that there is no hit when the filter matches no entry', async () => {
    const { recallSearchReply } = await recall();
    const reply = await recallSearchReply(
      { query: 'blue green deploy', type: 'reference', workingDirectory: root, scopes: ['notepad'] },
      answeredBy({ 'blue green deploy': [line(1, 'Deploy with blue green rollout.', ['type:user'])] }),
    );
    expect(replyText(reply)).toContain('no hit for "blue green deploy"');
  });

  it('ignores the phrasings and the filters without OMC_MEMORY=1', async () => {
    delete process.env.OMC_MEMORY;
    const result = await search(
      { query: 'blue green deploy', phrasings: ['deploy blue green'], type: 'reference', tags: ['ops'] },
      answeredBy({
        'blue green deploy': [line(1, 'Deploy with blue green rollout.')],
        'deploy blue green': [line(2, 'Deploy blue green by the owner.', ['type:user'])],
      }),
    );
    expect(result.hits.map((hit) => hit.text)).toEqual(['Deploy with blue green rollout.']);
  });
});

describe('recall_search: the reply', () => {
  it('returns the default five hits and at most limit hits, within 3 000 bytes', async () => {
    const { recallSearchReply } = await recall();
    const many = Array.from({ length: 10 }, (_, i) => ({
      scope: 'notepad' as const,
      ref: `notepad:${i}`,
      text: `deploy blue green line ${i} ${'x'.repeat(1400)}`,
    }));
    const readers = { notepad: async () => many };

    const defaults = replyText(await recallSearchReply({ query: QUERY, workingDirectory: root }, { readers }));
    expect(defaults.match(/^\[\d+\] scope=/gm)?.length).toBe(5);
    expect(bytes(defaults)).toBeLessThanOrEqual(REPLY_MAX_BYTES);

    const ten = replyText(await recallSearchReply({ query: QUERY, limit: 10, workingDirectory: root }, { readers }));
    expect(ten.match(/^\[\d+\] scope=/gm)?.length).toBe(10);
    expect(bytes(ten)).toBeLessThanOrEqual(REPLY_MAX_BYTES);
  });

  it('refuses a query with no words in it', async () => {
    const handler = await recallHandler();
    const reply = await handler({ query: '!!!', workingDirectory: root }) as Reply;
    expect(reply.isError).toBe(true);
  });

  it('refuses a limit above 10', async () => {
    const handler = await recallHandler();
    const reply = await handler({ query: QUERY, limit: 11, workingDirectory: root }) as Reply;
    expect(reply.isError).toBe(true);
  });
});

describe('recall_search: team copies of a superseded decision', () => {
  it('does not show the team copy of a decision that a newer one replaced, and keeps that copy active', async () => {
    process.env.OMC_MEMORY = '1';
    const ref = createEntry(root, { title: 'Port rule', body: 'Reservations keep port 8080.', decidedOn: '2026-11-10' });
    const shared = shareEntry(root, ref.id);
    const before = readEntry(root, ref.id);
    if (before === null) throw new Error('the decision was not written');
    replaceEntry(
      root,
      ref.id,
      { title: 'Port rule two', body: 'Reservations keep port 9090.', decidedOn: '2026-11-15' },
      { expectedRevision: before.revision, expectedSha256: before.sha256, requestId: 'replace-port-rule' },
    );
    expect(readEntry(root, ref.id)?.lifecycle).toBe('superseded');
    expect(readTeamEntries(root)).toMatchObject([{ id: shared.id, lifecycle: 'active' }]);

    const reply = await (await recallHandler())({ query: 'reservations port', scopes: ['wiki'], workingDirectory: root }) as Reply;
    const text = replyText(reply);

    expect(reply.isError).toBeUndefined();
    expect(text).toContain('port 9090');
    expect(text).not.toContain('port 8080');
    expect(text).not.toContain('label=team');
  });

  // A fixed, public example key id; it matches the secret mask, so the title is masked when it is shared.
  const KEY_IN_TITLE = 'AKIAIOSFODNN7EXAMPLE';

  it('does not show the team copy of a decision whose title holds a secret, once a newer one replaces it under another title', async () => {
    process.env.OMC_MEMORY = '1';
    const ref = createEntry(root, { title: `Port rule ${KEY_IN_TITLE}`, body: 'Reservations keep port 8080.', decidedOn: '2026-11-10' });
    shareEntry(root, ref.id);
    const before = readEntry(root, ref.id);
    if (before === null) throw new Error('the decision was not written');
    replaceEntry(
      root,
      ref.id,
      { title: 'Port rule two', body: 'Reservations keep port 9090.', decidedOn: '2026-11-15' },
      { expectedRevision: before.revision, expectedSha256: before.sha256, requestId: 'replace-port-rule' },
    );

    const reply = await (await recallHandler())({ query: 'reservations port', scopes: ['wiki'], workingDirectory: root }) as Reply;
    const text = replyText(reply);

    expect(reply.isError).toBeUndefined();
    expect(text).toContain('port 9090');
    expect(text).not.toContain('port 8080');
    expect(text).not.toContain('label=team');
  });

  it('shows an active decision whose title holds a secret once, from its page, not again from its team copy', async () => {
    process.env.OMC_MEMORY = '1';
    const ref = createEntry(root, { title: `Port rule ${KEY_IN_TITLE}`, body: 'Reservations keep port 8080.', decidedOn: '2026-11-10' });
    shareEntry(root, ref.id);

    const reply = await (await recallHandler())({ query: 'reservations port', scopes: ['wiki'], workingDirectory: root }) as Reply;
    const text = replyText(reply);

    expect(reply.isError).toBeUndefined();
    expect(text.split('port 8080')).toHaveLength(2);
    expect(text).not.toContain('label=team');
  });
});

describe('recall_search: memory groups under OMC_MEMORY=1', () => {
  const QUERY_PORT = 'reservations port';
  type MemoryArgs = { about?: string; asOf?: string; refine?: string[]; projects?: boolean };
  let savedOmcHome: string | undefined;

  beforeEach(() => {
    savedOmcHome = process.env.OMC_HOME;
    process.env.OMC_HOME = join(tempRoot, 'omc-home');
    process.env.OMC_MEMORY = '1';
  });

  afterEach(() => {
    if (savedOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedOmcHome;
  });

  // One decision of this project, one team copy (its project copy removed), and one library entry, all about the same port.
  function seedGroups(): void {
    createEntry(root, { title: 'Own port', body: 'Reservations keep port 8080.', decidedOn: '2026-11-10' });
    const team = createEntry(root, { title: 'Team port', body: 'Team reservations use port 6060.', decidedOn: '2026-11-10' });
    shareEntry(root, team.id);
    rmSync(team.path);
    createEntry(globalWikiOf(root), { title: 'Library port', body: 'Reservations use port 7070 everywhere.', decidedOn: '2026-11-10' });
  }

  /**
   * Puts a copy that another person made into this project's shared folder, as a pull brings it. The entry is made and shared in a
   * repository of its own, so the copy holds that person's key. `untagged` drops the team tag, as a file written by hand has none, and
   * `lifecycle` sets the state the copy was shared in. Returns the file name of the copy.
   */
  function takeColleagueCopy(title: string, body: string, change: { lifecycle?: WikiLifecycle; untagged?: boolean } = {}): string {
    const colleague = realpathSync.native(mkdtempSync(join(tempRoot, 'colleague-')));
    execFileSync('git', ['init', '-q'], { cwd: colleague });
    const ref = createEntry(colleague, { title, body, decidedOn: '2026-11-10' });
    const copy = shareEntry(colleague, ref.id);
    const page = readPageFile(copy.path, copy.id);
    if (page === null) throw new Error('the colleague copy does not parse');
    const frontmatter = {
      ...page.frontmatter,
      ...(change.lifecycle === undefined ? {} : { lifecycle: change.lifecycle }),
      ...(change.untagged ? { extra: [] } : {}),
    };
    mkdirSync(join(root, '.omc', 'wiki-shared'), { recursive: true });
    writeFileSync(join(root, '.omc', 'wiki-shared', copy.id), serializePage({ ...page, frontmatter }));
    return copy.id;
  }

  /** Runs fn with the environment variables set as given (undefined unsets one), then puts back the values they had. */
  async function withEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
    const saved = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    try {
      return await fn();
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }

  async function search(query: string, extra: MemoryArgs = {}) {
    const { recallSearch } = await recall();
    return recallSearch({ query, workingDirectory: root, ...extra });
  }

  /**
   * A directory whose git refuses `--path-format=absolute` on the call that asks for the git directory, as git before 2.31 does for
   * that call, and runs the real git for every other call. The real git is the first one on PATH now, before the shim is put in front.
   */
  function gitRefusingPathFormatForGitDir(): string {
    const realGit = (process.env.PATH ?? '').split(delimiter).map((entry) => join(entry, 'git')).find((candidate) => existsSync(candidate));
    if (realGit === undefined) throw new Error('git is not on PATH');
    const bin = join(tempRoot, 'old-git-bin');
    mkdirSync(bin, { recursive: true });
    const shim = join(bin, 'git');
    writeFileSync(shim, [
      '#!/bin/sh',
      'for arg in "$@"; do',
      '  case "$arg" in',
      '    --git-dir) git_dir=1 ;;',
      '    --path-format=absolute) path_format=1 ;;',
      '  esac',
      'done',
      'if [ -n "$git_dir" ] && [ -n "$path_format" ]; then',
      '  echo "error: unknown option: --path-format=absolute" >&2',
      '  exit 129',
      'fi',
      `exec '${realGit.replace(/'/g, "'\\''")}' "$@"`,
      '',
    ].join('\n'));
    chmodSync(shim, 0o755);
    return bin;
  }

  it('orders this project first, then the team and the library, and labels each hit', async () => {
    seedGroups();

    const result = await search(QUERY_PORT);

    expect(result.hits.map((hit) => hit.label)).toEqual(['project', 'team', 'global']);
    expect(result.hits.map((hit) => hit.text).join('\n')).toContain('port 7070');
  });

  it('gives each own and library hit its day, and labels it not-approved until the owner approves its text', async () => {
    seedGroups();

    const result = await search(QUERY_PORT);
    const { formatRecall } = await recall();

    for (const hit of result.hits) {
      if (hit.label === 'team') {
        expect(hit.approval).toBeUndefined();
        continue;
      }
      expect(hit.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(hit.approval).toBe('not-approved');
    }
    expect(formatRecall(QUERY_PORT, result)).toMatch(/label=project not-approved date=\d{4}-\d{2}-\d{2} score=/);

    const ref = createEntry(root, { title: 'Approved port', body: 'Reservations keep port 9090.', decidedOn: '2026-11-10' });
    const saved = readEntry(root, ref.id);
    if (saved === null) throw new Error('the entry was not saved');
    approveEntry(root, ref.id, saved.sha256);

    const approved = await search('approved port');
    const approvedHit = approved.hits.find((hit) => hit.ref === `project:${ref.id.replace(/\.md$/, '')}`);
    expect(approvedHit).toBeDefined();
    expect(approvedHit?.approval).toBeUndefined();
  });

  it('finds the same three groups without SQLite, from the files', async () => {
    seedGroups();
    process.env.OMC_TEST_SQLITE_NO_FTS5 = '1';

    const result = await search(QUERY_PORT);

    expect(result.hits.map((hit) => hit.label)).toEqual(['project', 'team', 'global']);
  });

  it('answers as_of with the decision in force on that day, and the replacement from its own day', async () => {
    const ref = createEntry(root, { title: 'Port rule', body: 'Reservations keep port 8080.', decidedOn: '2026-11-10' });
    const before = readEntry(root, ref.id);
    if (before === null) throw new Error('the decision was not written');
    replaceEntry(
      root,
      ref.id,
      { title: 'Port rule two', body: 'Reservations keep port 9090.', decidedOn: '2026-11-15' },
      { expectedRevision: before.revision, expectedSha256: before.sha256, requestId: 'replace-port-rule' },
    );
    const textOf = async (extra: MemoryArgs) => (await search(QUERY_PORT, extra)).hits.map((hit) => hit.text).join('\n');

    expect(await textOf({ asOf: '2026-11-14' })).toContain('port 8080');
    expect(await textOf({ asOf: '2026-11-14' })).not.toContain('port 9090');
    expect(await textOf({ asOf: '2026-11-15' })).toContain('port 9090');
    expect(await textOf({ asOf: '2026-11-15' })).not.toContain('port 8080');
    expect(await textOf({})).toContain('port 9090');
    expect(await textOf({})).not.toContain('port 8080');
  });

  it('does not bring back a team copy of a decision that a newer one replaced, on the day of the change', async () => {
    const ref = createEntry(root, { title: 'Port rule', body: 'Reservations keep port 8080.', decidedOn: '2026-11-10' });
    shareEntry(root, ref.id);
    const before = readEntry(root, ref.id);
    if (before === null) throw new Error('the decision was not written');
    replaceEntry(
      root,
      ref.id,
      { title: 'Port rule two', body: 'Reservations keep port 9090.', decidedOn: '2026-11-15' },
      { expectedRevision: before.revision, expectedSha256: before.sha256, requestId: 'replace-shared-port-rule' },
    );

    const result = await search(QUERY_PORT, { asOf: '2026-11-15' });
    const text = result.hits.map((hit) => hit.text).join('\n');

    expect(text).toContain('port 9090');
    expect(text).not.toContain('port 8080');
    expect(result.hits.map((hit) => hit.label)).not.toContain('team');
  });

  it('leaves out the team copies of own pages, including two made at the same time and one replaced since', async () => {
    let first = '';
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-11-10T09:00:00Z'));
      first = createEntry(root, { title: 'Port rule', body: 'Reservations keep port 8080.', decidedOn: '2026-11-10' }).id;
      const second = createEntry(root, { title: 'Port gate', body: 'Reservations keep port 6060 at the gate.', decidedOn: '2026-11-10' });
      shareEntry(root, first);
      shareEntry(root, second.id);
    } finally {
      vi.useRealTimers();
    }
    const before = readEntry(root, first);
    if (before === null) throw new Error('the decision was not written');
    replaceEntry(
      root,
      first,
      { title: 'Port rule two', body: 'Reservations keep port 9090.', decidedOn: '2026-11-15' },
      { expectedRevision: before.revision, expectedSha256: before.sha256, requestId: 'replace-port-rule-same-time' },
    );

    const result = await search(QUERY_PORT);
    const texts = result.hits.map((hit) => hit.text).join('\n');

    expect(texts).toContain('port 9090');
    expect(texts).toContain('port 6060');
    expect(texts).not.toContain('port 8080');
    expect(result.hits.map((hit) => hit.label)).not.toContain('team');
  });

  it('shows a copy of another person under the file name of a superseded page of this project', async () => {
    const ref = createEntry(root, { title: 'Port rule', body: 'Reservations keep port 8080.', decidedOn: '2026-11-10' });
    const before = readEntry(root, ref.id);
    if (before === null) throw new Error('the decision was not written');
    replaceEntry(
      root,
      ref.id,
      { title: 'Port rule two', body: 'Reservations keep port 9090.', decidedOn: '2026-11-15' },
      { expectedRevision: before.revision, expectedSha256: before.sha256, requestId: 'replace-port-rule-same-name' },
    );
    const copyName = takeColleagueCopy('Port rule', 'Reservations keep port 7000 at the colleague.', { untagged: true });
    renameSync(join(root, '.omc', 'wiki-shared', copyName), join(root, '.omc', 'wiki-shared', ref.id));

    const result = await search(QUERY_PORT);
    const team = result.hits.filter((hit) => hit.label === 'team').map((hit) => hit.text).join('\n');

    expect(team).toContain('port 7000');
    expect(result.hits.map((hit) => hit.text).join('\n')).not.toContain('port 8080');
  });

  it('keeps an active copy of another person and an active page of this project with the same title and creation time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-11-10T09:00:00Z'));
      createEntry(root, { title: 'Port rule', body: 'Reservations keep port 8080.', decidedOn: '2026-11-10' });
      takeColleagueCopy('Port rule', 'Reservations keep port 7000 at the colleague.');
    } finally {
      vi.useRealTimers();
    }

    const result = await search(QUERY_PORT);
    const texts = result.hits.map((hit) => hit.text).join('\n');

    expect(result.hits.map((hit) => hit.label)).toEqual(['project', 'team']);
    expect(texts).toContain('port 8080');
    expect(texts).toContain('port 7000');
  });

  it('leaves out the team copy of a page replaced under its own title, until it is shared again', async () => {
    const ref = createEntry(root, { title: 'Port rule', body: 'Reservations keep port 8080.', decidedOn: '2026-11-10' });
    shareEntry(root, ref.id);
    const before = readEntry(root, ref.id);
    if (before === null) throw new Error('the decision was not written');
    replaceEntry(
      root,
      ref.id,
      { title: 'Port rule', body: 'Reservations use port 9090.', decidedOn: '2026-11-15' },
      { expectedRevision: before.revision, expectedSha256: before.sha256, requestId: 'replace-port-rule-in-place' },
    );

    // `keep` is a word of the old text only: the team copy of the old text would answer it, the page does not.
    const result = await search('keep');

    expect(result.hits.map((hit) => hit.label)).not.toContain('team');
    expect(result.hits.map((hit) => hit.text).join('\n')).not.toContain('port 8080');
  });

  it('leaves out the team copy of a page that a merge archived, through the merged_from of the survivor', async () => {
    const old = createEntry(root, { title: 'Old port', body: 'Reservations keep port 8080.', decidedOn: '2026-11-10' });
    const survivor = createEntry(root, { title: 'New port', body: 'Reservations keep port 9090.', decidedOn: '2026-11-10' });
    shareEntry(root, old.id);
    const page = readPageFile(survivor.path, survivor.id);
    if (page === null) throw new Error('the survivor does not parse');
    writeFileSync(survivor.path, serializePage({ ...page, frontmatter: { ...page.frontmatter, merged_from: [old.id] } }));
    mkdirSync(join(getWikiDir(root), 'archive'), { recursive: true });
    renameSync(old.path, join(getWikiDir(root), 'archive', old.id));

    const result = await search(QUERY_PORT);
    const texts = result.hits.map((hit) => hit.text).join('\n');

    expect(result.hits.map((hit) => hit.label)).toEqual(['project']);
    expect(texts).toContain('port 9090');
    expect(texts).not.toContain('port 8080');
  });

  it('answers as_of with a colleague copy in force on that day, and without the team copy of an own page', async () => {
    const own = createEntry(root, { title: 'Port rule', body: 'Reservations keep port 8080.', decidedOn: '2026-11-10' });
    shareEntry(root, own.id);
    takeColleagueCopy('Port gate', 'Reservations keep port 6060 at the colleague.');

    const result = await search(QUERY_PORT, { asOf: '2026-11-12' });

    expect(result.hits.map((hit) => hit.label)).toEqual(['project', 'team']);
    expect(result.hits.filter((hit) => hit.label === 'team').map((hit) => hit.text).join('\n')).toContain('port 6060');
  });

  it('does not show a colleague copy that its owner superseded, and keeps the active copy beside it', async () => {
    takeColleagueCopy('Port rule', 'Reservations keep port 7000 at the colleague.', { lifecycle: 'superseded' });
    takeColleagueCopy('Port gate', 'Reservations keep port 6060 at the colleague.');

    const result = await search(QUERY_PORT);
    const texts = result.hits.map((hit) => hit.text).join('\n');

    expect(result.hits.map((hit) => hit.label)).toEqual(['team']);
    expect(texts).toContain('port 6060');
    expect(texts).not.toContain('port 7000');
  });

  it('does not show a page of this project whose lifecycle this version does not know, for a question it matches or not', async () => {
    const ref = createEntry(root, { title: 'Port rule', body: 'Reservations keep port 8080.', decidedOn: '2026-11-10' });
    writeFileSync(ref.path, readFileSync(ref.path, 'utf-8').replace('schemaVersion: 1\n', 'schemaVersion: 1\nlifecycle: parked\n'));

    const unrelated = await search('deploy rollout');
    const related = await search(QUERY_PORT);

    expect(unrelated.hits.map((hit) => hit.text).join('\n')).not.toContain('port 8080');
    expect(related.hits.map((hit) => hit.text).join('\n')).not.toContain('port 8080');
  });

  it('does not show a page of this project whose lifecycle this version does not know, on a day it held', async () => {
    const ref = createEntry(root, { title: 'Port rule', body: 'Reservations keep port 8080.', decidedOn: '2026-11-10' });
    const textOf = async () => (await search(QUERY_PORT, { asOf: '2026-11-12' })).hits.map((hit) => hit.text).join('\n');
    expect(await textOf()).toContain('port 8080');

    writeFileSync(ref.path, readFileSync(ref.path, 'utf-8').replace('schemaVersion: 1\n', 'schemaVersion: 1\nlifecycle: parked\n'));

    expect(await textOf()).not.toContain('port 8080');
  });

  it('does not show a page of the branch wiki whose lifecycle this version does not know, for a question it matches or not', async () => {
    const identity = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'init'], { cwd: root, env: { ...process.env, ...identity }, stdio: 'ignore', windowsHide: true });
    const linked = join(realpathSync.native(tempRoot), 'unknown-lifecycle-worktree');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'feature', linked], { cwd: root, env: { ...process.env, ...identity }, stdio: 'ignore', windowsHide: true });
    const linkedRoot = realpathSync.native(linked);
    const home = realpathSync.native(mkdtempSync(join(tempRoot, 'home-')));

    await withEnv({ HOME: home, USERPROFILE: home }, async () => {
      const written = await withEnv({ OMC_MEMORY: undefined }, () => wikiAddTool.handler({
        title: 'Branch port',
        content: 'Reservations keep port 7171 on this branch.',
        workingDirectory: linkedRoot,
      }));
      expect(written).not.toMatchObject({ isError: true });
      const wikiDir = join(getOmcRoot(linkedRoot), 'wiki');
      const file = join(wikiDir, readdirSync(wikiDir).find((name) => name.includes('branch')) ?? '');
      writeFileSync(file, readFileSync(file, 'utf-8').replace('schemaVersion: 1\n', 'schemaVersion: 1\nlifecycle: parked\n'));

      const { recallSearch } = await recall();
      const unrelated = await recallSearch({ query: 'deploy rollout', scopes: ['wiki'], workingDirectory: linkedRoot });
      const related = await recallSearch({ query: QUERY_PORT, scopes: ['wiki'], workingDirectory: linkedRoot });

      expect(unrelated.hits.map((hit) => hit.text).join('\n')).not.toContain('port 7171');
      expect(related.hits.map((hit) => hit.text).join('\n')).not.toContain('port 7171');
      expect(related.hits.map((hit) => hit.label)).not.toContain('branch:feature');
    });
  });

  it('names the team folder as not searched when its keys cannot be read, and still answers the other stores', async () => {
    createEntry(root, { title: 'Own port', body: 'Reservations keep port 8080.', decidedOn: '2026-11-10' });
    createEntry(globalWikiOf(root), { title: 'Library port', body: 'Reservations use port 7070 everywhere.', decidedOn: '2026-11-10' });
    takeColleagueCopy('Team port', 'Team reservations use port 6060.');
    writeFileSync(join(getWikiDir(root), '.team-keys.json'), '{ not json');

    const result = await search(QUERY_PORT);

    expect(result.hits.map((hit) => hit.label)).toEqual(['project', 'global']);
    expect(result.notices).toContainEqual(expect.stringMatching(/^team copies not searched: team keys cannot be read: /));
  });

  it('reads the wiki of a linked worktree from that worktree, labelled with its branch', async () => {
    const identity = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'init'], { cwd: root, env: { ...process.env, ...identity }, stdio: 'ignore', windowsHide: true });
    const linked = join(realpathSync.native(tempRoot), 'linked-worktree');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'feature', linked], { cwd: root, env: { ...process.env, ...identity }, stdio: 'ignore', windowsHide: true });
    const linkedRoot = realpathSync.native(linked);
    const home = realpathSync.native(mkdtempSync(join(tempRoot, 'home-')));

    await withEnv({ HOME: home, USERPROFILE: home }, async () => {
      createEntry(root, { title: 'Own port', body: 'Reservations keep port 8080.', decidedOn: '2026-11-10' });
      // The worktree's own page is written with the memory switch off: with it on, the write goes to the main checkout's wiki.
      const written = await withEnv({ OMC_MEMORY: undefined }, () => wikiAddTool.handler({
        title: 'Branch port',
        content: 'Reservations keep port 7171 on this branch.',
        workingDirectory: linkedRoot,
      }));
      expect(written).not.toMatchObject({ isError: true });

      const { recallSearch } = await recall();
      const result = await recallSearch({ query: QUERY_PORT, scopes: ['wiki'], workingDirectory: linkedRoot });
      const text = result.hits.map((hit) => hit.text).join('\n');

      expect(result.scopeErrors).toEqual([]);
      // Both pages sit in one window, and the day of a branch page is the day of the run: the labels are compared sorted.
      expect(result.hits.map((hit) => hit.label).sort()).toEqual(['branch:feature', 'project']);
      expect(text).toContain('port 7171');
      expect(text).toContain('port 8080');
    });
  });

  it('reads the wiki of a folder inside a home directory that is a repository, with no scope error', async () => {
    const home = realpathSync.native(mkdtempSync(join(tempRoot, 'home-')));
    execFileSync('git', ['init', '-q', home], { stdio: 'ignore', windowsHide: true });
    const folder = join(home, 'folder');
    mkdirSync(folder);
    const { recallSearch } = await recall();

    const result = await withEnv({ HOME: home, USERPROFILE: home }, async () => {
      process.chdir(folder);
      try {
        createEntry(folder, { title: 'Own port', body: 'Reservations keep port 8080.', decidedOn: '2026-11-10' });
        return await recallSearch({ query: QUERY_PORT, scopes: ['wiki'], workingDirectory: folder });
      } finally {
        process.chdir(root);
      }
    });

    expect(result.scopeErrors).toEqual([]);
    expect(result.hits.map((hit) => hit.text).join('\n')).toContain('port 8080');
  });

  it.skipIf(process.platform === 'win32')('reads a linked worktree as one when git refuses the path-format flag on the git directory call, and a plain repository as none', async () => {
    const identity = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'init'], { cwd: root, env: { ...process.env, ...identity }, stdio: 'ignore', windowsHide: true });
    const linked = join(realpathSync.native(tempRoot), 'linked-worktree');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'feature', linked], { cwd: root, env: { ...process.env, ...identity }, stdio: 'ignore', windowsHide: true });
    const linkedRoot = realpathSync.native(linked);
    const home = realpathSync.native(mkdtempSync(join(tempRoot, 'home-')));

    await withEnv({ HOME: home, USERPROFILE: home }, async () => {
      createEntry(root, { title: 'Own port', body: 'Reservations keep port 8080.', decidedOn: '2026-11-10' });
      await withEnv({ OMC_MEMORY: undefined }, () => wikiAddTool.handler({
        title: 'Branch port',
        content: 'Reservations keep port 7171 on this branch.',
        workingDirectory: linkedRoot,
      }));

      const { recallSearch } = await recall();
      const bin = gitRefusingPathFormatForGitDir();
      const shimmed = { PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` };
      const linkedResult = await withEnv(shimmed, () => recallSearch({ query: QUERY_PORT, scopes: ['wiki'], workingDirectory: linkedRoot }));
      const plainResult = await withEnv(shimmed, () => recallSearch({ query: QUERY_PORT, scopes: ['wiki'], workingDirectory: root }));

      expect(linkedResult.scopeErrors).toEqual([]);
      // Both pages sit in one window, and the day of a branch page is the day of the run: the labels are compared sorted.
      expect(linkedResult.hits.map((hit) => hit.label).sort()).toEqual(['branch:feature', 'project']);
      expect(linkedResult.hits.map((hit) => hit.text).join('\n')).toContain('port 7171');
      expect(plainResult.hits.map((hit) => hit.label)).toEqual(['project']);
    });
  });

  it('does not read a folder in a home directory that is a repository as a linked worktree', async () => {
    const home = realpathSync.native(mkdtempSync(join(tempRoot, 'home-')));
    execFileSync('git', ['init', '-q', home], { stdio: 'ignore', windowsHide: true });
    const folder = join(home, 'folder');
    mkdirSync(folder);
    const { recallSearch } = await recall();

    const result = await withEnv({ HOME: home, USERPROFILE: home }, async () => {
      process.chdir(folder);
      try {
        createEntry(folder, { title: 'Folder port', body: 'Reservations keep port 8080.', decidedOn: '2026-11-10' });
        createEntry(globalWikiOf(folder), { title: 'Library port', body: 'Reservations use port 7070 everywhere.', decidedOn: '2026-12-01' });
        return await recallSearch({ query: QUERY_PORT, scopes: ['wiki'], workingDirectory: folder });
      } finally {
        process.chdir(root);
      }
    });

    expect(result.scopeErrors).toEqual([]);
    // The folder's own page is labelled as the project, never as a branch: the folder is not a linked worktree.
    expect(result.hits.map((hit) => hit.label).sort()).toEqual(['global', 'project']);
  });

  it('says that no decision was recorded before the first one', async () => {
    createEntry(root, { title: 'Port rule', body: 'Reservations keep port 8080.', decidedOn: '2026-11-10' });

    const result = await search(QUERY_PORT, { asOf: '2026-11-09' });

    expect(result.hits).toEqual([]);
    expect(result.notices).toEqual(['as_of: no decision was recorded on or before 2026-11-09']);
  });

  it('says that the history of a day is no longer kept when the day comes before the versions kept', async () => {
    const ref = createEntry(root, { title: 'Port rule', body: 'Reservations keep port 8080.', decidedOn: '2025-12-01' });
    for (let step = 0; step < 60; step++) {
      const before = readEntry(root, ref.id);
      if (before === null) throw new Error('the decision was not written');
      const decidedOn = new Date(Date.UTC(2026, 0, 2 + step)).toISOString().slice(0, 10);
      replaceEntry(
        root,
        ref.id,
        { title: 'Port rule', body: `Reservations keep port ${8100 + step}.`, decidedOn },
        { expectedRevision: before.revision, expectedSha256: before.sha256, requestId: `replace-fold-${step}` },
      );
    }

    const result = await search(QUERY_PORT, { asOf: '2025-12-15' });

    expect(result.hits).toEqual([]);
    expect(result.notices).toEqual(['as_of: the history of 2025-12-15 is no longer kept for 1 page(s)']);
  });

  it('with refine leaves out the refs already shown and keeps only hits with every query word', async () => {
    createEntry(root, { title: 'Reservations port', body: 'Reservations keep port 8080.', decidedOn: '2026-12-01' });
    createEntry(root, { title: 'Deploy rule', body: 'Deploy keeps the reservations port 443.', decidedOn: '2026-12-01' });
    createEntry(root, { title: 'Reservations', body: 'Reservations open daily.', decidedOn: '2026-12-01' });

    const first = await search(QUERY_PORT);
    expect(first.hits.length).toBeGreaterThanOrEqual(2);
    const shown = first.hits[0].ref;
    const refined = await search(QUERY_PORT, { refine: [shown] });

    expect(refined.hits.map((hit) => hit.ref)).not.toContain(shown);
    expect(refined.hits.length).toBeGreaterThan(0);
    for (const hit of refined.hits) {
      expect(hit.text.toLowerCase()).toContain('reservations');
      expect(hit.text.toLowerCase()).toContain('port');
    }
  });

  it('with about answers only the wiki pages about that file', async () => {
    createEntry(root, { title: 'Invoice terms', body: 'Invoices are due in 14 days.', about: ['billing.ts'], decidedOn: '2026-12-01' });
    createEntry(root, { title: 'Invoice shipping', body: 'Invoices ship every month.', about: ['shipping.ts'], decidedOn: '2026-12-01' });

    const result = await search('invoices', { about: 'billing.ts' });
    const texts = result.hits.map((hit) => hit.text).join('\n');

    expect(texts).toContain('due in 14 days');
    expect(texts).not.toContain('ship every month');
    expect(result.hits.every((hit) => hit.scope === 'wiki')).toBe(true);
  });

  it('leaves another project out until it is consented, then labels its hit with the project', async () => {
    createEntry(root, { title: 'Own port', body: 'Reservations keep port 8080.', decidedOn: '2026-12-01' });
    const foreign = realpathSync.native(mkdtempSync(join(tempRoot, 'foreign-')));
    execFileSync('git', ['init', '-q'], { cwd: foreign });
    createEntry(foreign, { title: 'Foreign port', body: 'Reservations of a foreign client use port 5555.', decidedOn: '2026-12-01' });
    await refreshIndex(foreign);

    const refused = await search(QUERY_PORT);
    expect(refused.hits.map((hit) => hit.text).join('\n')).not.toContain('5555');
    expect(refused.notices).toEqual(['other projects: not searched']);

    grantProjectConsent(foreign);
    const consented = await search(QUERY_PORT);
    const labelled = consented.hits.find((hit) => hit.label?.startsWith('project:'));

    expect(labelled?.text).toContain('5555');
    expect(consented.notices).toEqual([]);
  });

  it('names a consented project whose memory location is refused, also when another project was searched', async () => {
    vi.mocked(searchConsentedProjects).mockResolvedValueOnce({
      group: { scope: 'other-project', entries: [] },
      library: { scope: 'global', entries: [] },
      otherProjectsSearched: true,
      hits: new Map(),
      skipped: [{ name: 'alpha', reason: 'refused by the test' }],
    });

    const result = await search(QUERY_PORT);

    expect(result.notices).toContain('other projects: alpha skipped, memory location refused: refused by the test');
    expect(result.notices).not.toContain('other projects: not searched');
  });

  it('applies the type and tag filter to a result of another consented project', async () => {
    const foreign = realpathSync.native(mkdtempSync(join(tempRoot, 'foreign-')));
    execFileSync('git', ['init', '-q'], { cwd: foreign });
    createEntry(foreign, { title: 'Foreign port', body: 'Reservations of a foreign client use port 5555.', decidedOn: '2026-12-01', tags: ['type:user', 'infra'] });
    await refreshIndex(foreign);
    grantProjectConsent(foreign);
    const { recallSearch } = await recall();
    const texts = (result: { hits: Array<{ text: string }> }) => result.hits.map((hit) => hit.text).join('\n');

    const typed = await recallSearch({ query: QUERY_PORT, workingDirectory: root, type: 'user' });
    expect(texts(typed)).toContain('5555');

    const otherType = await recallSearch({ query: QUERY_PORT, workingDirectory: root, type: 'reference' });
    expect(texts(otherType)).not.toContain('5555');

    const tagged = await recallSearch({ query: QUERY_PORT, workingDirectory: root, tags: ['INFRA'] });
    expect(texts(tagged)).toContain('5555');
  });

  it('names the pages linked to a hit on their own lines, and a neighbour takes no place of a hit', async () => {
    const a = createEntry(root, { title: 'Reservations port', body: 'Reservations keep port 8080.', decidedOn: '2026-12-01' });
    const b = createEntry(root, { title: 'Deploy rule', body: 'Deploy waits for the port freeze.', decidedOn: '2026-12-01' });
    linkPage(root, { page: a.id, rel: 'depends_on', to: b.id, evidence: 'Reservations keep port 8080.' });

    const result = await search(QUERY_PORT);

    expect(result.hits.map((hit) => hit.ref)).toContain(`project:${a.id.replace(/\.md$/, '')}`);
    expect(result.neighbors.some((line) => line.includes(a.id) && line.includes(b.id))).toBe(true);
    const { formatRecall } = await recall();
    expect(formatRecall(QUERY_PORT, result)).toContain('neighbor: ');
  });

  it('adds the memory arguments to the schema only under OMC_MEMORY=1', () => {
    delete process.env.OMC_MEMORY;
    const off = buildAllTools(ON).find((tool) => tool.name === 'recall_search');
    expect(Object.keys(off?.schema ?? {})).not.toContain('as_of');

    process.env.OMC_MEMORY = '1';
    const on = buildAllTools(ON).find((tool) => tool.name === 'recall_search');
    expect(Object.keys(on?.schema ?? {})).toEqual(expect.arrayContaining(['about', 'as_of', 'refine', 'projects']));
  });

  /**
   * Runs fn with a loopback vector endpoint that counts the requests it answers and gives every text the same vector. The index is on, so
   * the query and the indexed texts go to it. Returns what fn returns; the endpoint is closed after it.
   */
  async function withVectorEndpoint<T>(fn: (requests: () => number) => Promise<T>): Promise<T> {
    let requests = 0;
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        requests += 1;
        const { input } = JSON.parse(body) as { input: string[] };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0, 0] })) }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      return await withEnv({ OMC_MEMORY_INDEX: '1', OMC_EMBED_URL: `http://127.0.0.1:${port}`, OMC_EMBED_MODEL: 'model-one' }, () => fn(() => requests));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it('asks the vector service once for the wiki groups of one search', async () => {
    createEntry(root, { title: 'Own port', body: 'Reservations keep port 8080.', decidedOn: '2026-12-01' });
    createEntry(globalWikiOf(root), { title: 'Library port', body: 'Reservations use port 7070 everywhere.', decidedOn: '2026-12-01' });
    const { recallSearch } = await recall();

    await withVectorEndpoint(async (requests) => {
      // The first search builds the indexes and fills their vectors; the second one is the search that is counted.
      await recallSearch({ query: QUERY_PORT, scopes: ['wiki'], workingDirectory: root });
      const before = requests();

      const result = await recallSearch({ query: QUERY_PORT, scopes: ['wiki'], workingDirectory: root });

      expect(result.hits.map((hit) => hit.label)).toEqual(expect.arrayContaining(['project', 'global']));
      expect(requests() - before).toBe(1);
    });
  });

  it('asks the vector service once for a search over all scopes, the notepad and the project memory included', async () => {
    addWorkingMemoryEntry(root, 'Reservations keep port 8080.');
    createEntry(root, { title: 'Own port', body: 'Reservations keep port 8080.', decidedOn: '2026-12-01' });
    createEntry(globalWikiOf(root), { title: 'Library port', body: 'Reservations use port 7070 everywhere.', decidedOn: '2026-12-01' });
    const { recallSearch } = await recall();

    await withVectorEndpoint(async (requests) => {
      // The first search builds the indexes and fills their vectors; the second one is the search that is counted.
      await recallSearch({ query: QUERY_PORT, workingDirectory: root });
      const before = requests();

      await recallSearch({ query: QUERY_PORT, workingDirectory: root });

      expect(requests() - before).toBe(1);
    });
  });

  it('puts a better library hit before a weaker hit of this project', async () => {
    createEntry(root, { title: 'Port note', body: 'Reservations wait at night.', decidedOn: '2026-12-20' });
    createEntry(globalWikiOf(root), { title: 'Reservations port', body: 'Reservations keep port 7070 everywhere.', decidedOn: '2026-12-01' });

    const result = await search(QUERY_PORT);
    const labels = result.hits.map((hit) => hit.label);

    expect(labels).toContain('global');
    expect(labels).toContain('project');
    expect(labels.indexOf('global')).toBeLessThan(labels.indexOf('project'));
  });

  it('keeps the library hits when the combined index search cannot answer', async () => {
    createEntry(globalWikiOf(root), { title: 'Library port', body: 'Reservations use port 7070 everywhere.', decidedOn: '2026-12-01' });
    process.env.OMC_MEMORY_INDEX = '1';
    process.env.OMC_TEST_SQLITE_NO_FTS5 = '1';

    const result = await search(QUERY_PORT);

    expect(result.hits.map((hit) => hit.label)).toContain('global');
  });

  it('reads the library from its files when only the library index cannot answer', async () => {
    createEntry(root, { title: 'Own port', body: 'Reservations keep port 8080.', decidedOn: '2026-12-01' });
    createEntry(globalWikiOf(root), { title: 'Library port', body: 'Reservations use port 7070 everywhere.', decidedOn: '2026-12-01' });
    // A directory where the library's index file belongs: the library index cannot be opened, while the project index still answers.
    mkdirSync(globalIndexPath(), { recursive: true });

    const result = await search(QUERY_PORT);

    expect(result.hits.map((hit) => hit.label)).toEqual(expect.arrayContaining(['project', 'global']));
  });

  it('labels a project note with its day, not-approved until approved, and a learned note automatic', async () => {
    const manual: CustomNote = { timestamp: Date.parse('2026-12-03T10:00:00Z'), source: 'manual', category: 'ops', content: 'Ports are reserved for the billing service.' };
    const learned: CustomNote = { timestamp: Date.parse('2026-12-04T10:00:00Z'), source: 'learned', category: 'env', content: 'Node 22 serves the billing service ports.' };
    await saveProjectMemory(root, {
      version: '1.0.0',
      projectRoot: root,
      lastScanned: '2026-12-10T10:00:00.000Z',
      customNotes: [manual, learned],
      userDirectives: [],
    } as unknown as Parameters<typeof saveProjectMemory>[1]);
    const { recallSearch } = await recall();
    const manualId = approvableOf({ kind: 'note', note: manual });
    const query = 'billing service ports';

    const before = await recallSearch({ query, scopes: ['wiki'], workingDirectory: root });
    const manualHit = before.hits.find((hit) => hit.text.startsWith('ops. Ports'));
    const learnedHit = before.hits.find((hit) => hit.text.startsWith('env. Node'));
    expect(manualHit).toMatchObject({ ref: `note:${manualId.entryId}`, date: '2026-12-03', approval: 'not-approved' });
    expect(learnedHit).toMatchObject({ date: '2026-12-04', approval: 'automatic' });

    approveEntry(root, manualId.entryId, manualId.sha256);
    const after = await recallSearch({ query, scopes: ['wiki'], workingDirectory: root });
    const afterHit = after.hits.find((hit) => hit.text.startsWith('ops. Ports'));
    expect(afterHit).toBeDefined();
    expect(afterHit?.approval).toBeUndefined();
  });

  /** The memory file fields that parse as a memory file, with the notes and directives given. */
  function memoryFile(entries: { customNotes?: CustomNote[]; userDirectives?: UserDirective[] }): Parameters<typeof saveProjectMemory>[1] {
    return {
      version: '1.0.0',
      projectRoot: root,
      lastScanned: '2026-12-10T10:00:00.000Z',
      customNotes: entries.customNotes ?? [],
      userDirectives: entries.userDirectives ?? [],
    } as unknown as Parameters<typeof saveProjectMemory>[1];
  }

  it('answers the notes from project memory when the wiki scope is not asked for, and shows each note once', async () => {
    const manual: CustomNote = { timestamp: Date.parse('2026-12-03T10:00:00Z'), source: 'manual', category: 'ops', content: 'Ports are reserved for the billing service.' };
    await saveProjectMemory(root, memoryFile({ customNotes: [manual] }));
    const { recallSearch } = await recall();
    const query = 'billing service ports';

    const alone = await recallSearch({ query, scopes: ['project-memory'], workingDirectory: root });
    expect(alone.hits.find((hit) => hit.text.startsWith('ops. Ports'))).toMatchObject({ scope: 'project-memory', approval: 'not-approved' });

    const both = await recallSearch({ query, scopes: ['project-memory', 'wiki'], workingDirectory: root });
    expect(both.hits.filter((hit) => hit.text.startsWith('ops. Ports'))).toHaveLength(1);
  });

  it('asks no approval for a learned note outside the learner categories', async () => {
    const learned: CustomNote = { timestamp: Date.parse('2026-12-05T10:00:00Z'), source: 'learned', category: 'deploy', content: 'Deploy the billing service through the ports.' };
    await saveProjectMemory(root, memoryFile({ customNotes: [learned] }));
    const { recallSearch } = await recall();

    const result = await recallSearch({ query: 'billing service ports', scopes: ['wiki'], workingDirectory: root });

    expect(result.hits.find((hit) => hit.text.startsWith('deploy. Deploy'))?.approval).toBe('not-approved');
  });

  it('shows a directive by its text alone, so the context the owner did not approve is not shown', async () => {
    const directive: UserDirective = { timestamp: Date.parse('2026-12-03T10:00:00Z'), source: 'explicit', priority: 'normal', directive: 'Reservations keep port 8080.', context: 'Ports were moved by the billing team.' };
    await saveProjectMemory(root, memoryFile({ userDirectives: [directive] }));
    const { recallSearch } = await recall();

    const result = await recallSearch({ query: QUERY_PORT, scopes: ['wiki'], workingDirectory: root });

    expect(result.hits.find((hit) => hit.text.startsWith('Reservations keep port 8080'))?.text).toBe('Reservations keep port 8080.');
  });

  it('keeps a notepad hit ahead of a hit of another consented project when the limit is reached', async () => {
    const foreign = realpathSync.native(mkdtempSync(join(tempRoot, 'foreign-')));
    execFileSync('git', ['init', '-q'], { cwd: foreign });
    createEntry(foreign, { title: 'Foreign port', body: 'Reservations of a foreign client use port 5555.', decidedOn: '2026-12-01' });
    await refreshIndex(foreign);
    grantProjectConsent(foreign);
    const { recallSearch } = await recall();

    const result = await recallSearch({ query: QUERY_PORT, scopes: ['notepad', 'wiki'], limit: 1, workingDirectory: root }, {
      readers: { notepad: async () => [{ scope: 'notepad', ref: 'notepad:line 1', text: 'Reservations keep port 8080.' }] },
    });

    expect(result.hits.map((hit) => hit.scope)).toEqual(['notepad']);

    // With room for more hits the other project's hit is there, labelled with its project: the limit alone kept it out above.
    const wider = await recallSearch({ query: QUERY_PORT, scopes: ['notepad', 'wiki'], limit: 5, workingDirectory: root }, {
      readers: { notepad: async () => [{ scope: 'notepad', ref: 'notepad:line 1', text: 'Reservations keep port 8080.' }] },
    });

    expect(wider.hits.find((hit) => hit.label?.startsWith('project:'))?.text).toContain('5555');
  });

  it('does not fail the wiki scope on a note whose timestamp no date can show', async () => {
    const huge: CustomNote = { timestamp: 1e20, source: 'manual', category: 'ops', content: 'Reservations keep port 8080.' };
    await saveProjectMemory(root, memoryFile({ customNotes: [huge] }));
    const { recallSearch } = await recall();

    const result = await recallSearch({ query: QUERY_PORT, scopes: ['wiki'], workingDirectory: root });

    expect(result.scopeErrors).toEqual([]);
  });

  it('finds a note whose timestamp is not a number in the wiki scope, and keeps it in the reply', async () => {
    // A hand-written memory file may hold a timestamp that is not a number: the index keys such a note by the file's modification time.
    const note = { timestamp: '2026-12-03T10:00:00Z', source: 'manual', category: 'ops', content: 'Reservations keep port 8080.' } as unknown as CustomNote;
    await saveProjectMemory(root, memoryFile({ customNotes: [note] }));
    const { recallSearch } = await recall();

    const result = await recallSearch({ query: QUERY_PORT, scopes: ['wiki'], workingDirectory: root });

    expect(result.hits.map((hit) => hit.text)).toContain('ops. Reservations keep port 8080.');
  });

  it('leaves out a directive that ended before the day asked about, also when only the project memory is asked for', async () => {
    const ended: UserDirective = { timestamp: Date.parse('2026-12-03T10:00:00Z'), expiresAt: Date.parse('2026-12-10T10:00:00Z'), source: 'explicit', priority: 'normal', directive: 'Reservations keep port 8080.', context: 'Ports were moved.' };
    const held: UserDirective = { timestamp: Date.parse('2026-12-03T10:00:00Z'), source: 'explicit', priority: 'normal', directive: 'Reservations keep port 7070.', context: 'Ports were moved.' };
    await saveProjectMemory(root, memoryFile({ userDirectives: [ended, held] }));
    const { recallSearch } = await recall();

    const result = await recallSearch({ query: QUERY_PORT, scopes: ['project-memory'], asOf: '2026-12-20', workingDirectory: root });
    const texts = result.hits.map((hit) => hit.text);

    expect(texts).toContain('Reservations keep port 7070.');
    expect(texts).not.toContain('Reservations keep port 8080.');
  });
});

describe('recall_search: a page whose mirrored file is missing under OMC_MEMORY=1', () => {
  const QUERY_REFUND = 'refunds card';
  // Removing read access is not possible as root, and Windows has no read bit to remove.
  const canLoseReadAccess = process.platform !== 'win32' && process.getuid?.() !== 0;
  let savedOmcHome: string | undefined;

  beforeEach(() => {
    savedOmcHome = process.env.OMC_HOME;
    process.env.OMC_HOME = join(tempRoot, 'omc-home');
    process.env.OMC_MEMORY = '1';
    vi.mocked(mirrorPresence).mockClear();
  });

  afterEach(() => {
    if (savedOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedOmcHome;
  });

  /** Writes the file an entry mirrors, then makes the entry with that mirror, as memory_save does. Returns the file and the entry's page. */
  function mirroredEntry(name: string): { file: string; page: string } {
    const file = join(root, 'docs', `${name}.md`);
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(file, 'Refunds go to the card.');
    const entry = createEntry(root, {
      title: `Refund ${name}`, body: 'Refunds go to the card.', decidedOn: '2026-11-10', sources: [mirrorSource(file, root)],
    });
    return { file, page: entry.path };
  }

  async function search(query: string = QUERY_REFUND, extra: Partial<RecallArgs> = {}) {
    const { recallSearch } = await recall();
    return recallSearch({ query, workingDirectory: root, ...extra });
  }

  it('leaves an entry out when its mirrored file is missing, counts it, and names how to open it', async () => {
    const { file } = mirroredEntry('rule');
    createEntry(root, { title: 'Refund policy', body: 'Refunds go to the card within 30 days.', decidedOn: '2026-11-10' });
    rmSync(file);

    const result = await search();
    expect(result.hits.map((hit) => hit.text).join('\n')).not.toContain('Refund rule');
    expect(result.hits.map((hit) => hit.text).join('\n')).toContain('Refund policy');
    expect(result.notices.join('\n')).toContain('1 entry left out');
    const { recallSearchReply } = await recall();
    const reply = replyText(await recallSearchReply({ query: QUERY_REFUND, workingDirectory: root }));
    expect(reply).toContain('1 entry left out');
    expect(reply).toContain('memory_entry show id=');
  });

  it('shows the entry again when its file comes back, and writes nothing to the entry or the file', async () => {
    const { file, page } = mirroredEntry('rule');
    const pageBefore = readFileSync(page, 'utf-8');
    rmSync(file);
    expect((await search()).hits.map((hit) => hit.text).join('\n')).not.toContain('Refund rule');

    writeFileSync(file, 'Refunds go to the card.');
    const back = await search();
    expect(back.hits.map((hit) => hit.text).join('\n')).toContain('Refund rule');
    expect(back.notices.join('\n')).not.toContain('left out');
    expect(readFileSync(page, 'utf-8')).toBe(pageBefore);
    expect(readFileSync(file, 'utf-8')).toBe('Refunds go to the card.');
  });

  it.skipIf(!canLoseReadAccess)('keeps an entry whose mirrored file cannot be read', async () => {
    const { file } = mirroredEntry('rule');
    chmodSync(file, 0o000);
    try {
      const result = await search();
      expect(result.hits.map((hit) => hit.text).join('\n')).toContain('Refund rule');
      expect(result.notices.join('\n')).not.toContain('left out');
    } finally {
      chmodSync(file, 0o644);
    }
  });

  it('keeps an entry whose mirror lies outside the project: it is refused, not taken for a missing file', async () => {
    createEntry(root, {
      title: 'Refund rule', body: 'Refunds go to the card.', decidedOn: '2026-11-10', sources: [`mirror:${join(tempRoot, 'outside-rule.md')}`],
    });

    const result = await search();
    expect(result.hits.map((hit) => hit.text).join('\n')).toContain('Refund rule');
    expect(result.notices.join('\n')).not.toContain('left out');
  });

  it('checks the mirrored file of an entry once per call, however many phrasings the call has', async () => {
    const { file } = mirroredEntry('rule');
    rmSync(file);
    vi.mocked(mirrorPresence).mockClear();

    const result = await search(QUERY_REFUND, { phrasings: ['card refunds', 'refunds to the card'] });
    expect(vi.mocked(mirrorPresence)).toHaveBeenCalledTimes(1);
    expect(result.notices.join('\n')).toContain('1 entry left out');
  });

  it('reads no mirrored file for an entry that mirrors none', async () => {
    createEntry(root, { title: 'Refund policy', body: 'Refunds go to the card within 30 days.', decidedOn: '2026-11-10' });

    const result = await search();
    expect(result.hits.map((hit) => hit.text).join('\n')).toContain('Refund policy');
    expect(vi.mocked(mirrorPresence)).not.toHaveBeenCalled();
  });
});

describe('recall_search: notes of allowed Claude Code folders under OMC_MEMORY=1', () => {
  const QUERY_PORT = 'reservations port';
  let savedOmcHome: string | undefined;
  let savedHome: Record<'HOME' | 'USERPROFILE', string | undefined>;

  beforeEach(() => {
    savedOmcHome = process.env.OMC_HOME;
    savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.OMC_HOME = join(tempRoot, 'omc-home');
    process.env.OMC_MEMORY = '1';
    // The home directory is a folder of the test, so the notes folder it names is the test's and not the machine's.
    process.env.HOME = join(tempRoot, 'home');
    process.env.USERPROFILE = join(tempRoot, 'home');
    mkdirSync(join(tempRoot, 'home'), { recursive: true });
  });

  afterEach(() => {
    if (savedOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedOmcHome;
    for (const key of ['HOME', 'USERPROFILE'] as const) {
      if (savedHome[key] === undefined) delete process.env[key];
      else process.env[key] = savedHome[key];
    }
  });

  async function search(query: string) {
    const { recallSearch } = await recall();
    return recallSearch({ query, workingDirectory: root });
  }

  // A notes folder of the test's Claude Code config directory with one note. Returns its memory folder.
  function notesFolder(name: string, file: string, body: string): string {
    const dir = join(claudeDir, 'projects', name, 'memory');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, file), `---\nname: Port note\n---\n\n${body}\n`);
    return dir;
  }

  it('answers with a note of an allowed folder, labelled with the folder, and a ref that names the folder and the note', async () => {
    notesFolder('alpha-notes', 'port.md', 'Reservations keep port 5555.');
    setNotesConsent('alpha-notes', true);

    const result = await search(QUERY_PORT);
    const hit = result.hits.find((candidate) => candidate.label === 'project:alpha-notes');

    expect(hit?.text).toContain('5555');
    expect(parseEntryRef(hit?.ref ?? '')).toEqual({ kind: 'notes', folder: 'alpha-notes', id: 'port.md' });
  });

  it('names no note of a folder that is not allowed', async () => {
    notesFolder('alpha-notes', 'port.md', 'Reservations keep port 5555.');

    const result = await search(QUERY_PORT);

    expect(result.hits.map((hit) => hit.text).join('\n')).not.toContain('5555');
    expect(result.notices.join('\n')).not.toContain('alpha-notes');
  });

  it('stops showing a note at the next search once its allowance is withdrawn', async () => {
    notesFolder('alpha-notes', 'port.md', 'Reservations keep port 5555.');
    setNotesConsent('alpha-notes', true);
    expect((await search(QUERY_PORT)).hits.map((hit) => hit.text).join('\n')).toContain('5555');

    setNotesConsent('alpha-notes', false);

    expect((await search(QUERY_PORT)).hits.map((hit) => hit.text).join('\n')).not.toContain('5555');
  });

  it('places the notes of the home directory folder with the library, labelled global', async () => {
    const homeDir = nativeMemoryDir(join(tempRoot, 'home'), process.env) as string;
    const homeFolder = basename(dirname(homeDir));
    mkdirSync(homeDir, { recursive: true });
    writeFileSync(join(homeDir, 'home.md'), '---\nname: Home port\n---\n\nReservations keep port 4444.\n');
    setNotesConsent(homeFolder, true);

    const result = await search(QUERY_PORT);
    const hit = result.hits.find((candidate) => candidate.text.includes('4444'));

    expect(hit?.label).toBe('global');
    expect(parseEntryRef(hit?.ref ?? '')).toEqual({ kind: 'notes', folder: homeFolder, id: 'home.md' });
  });

  it('keeps the other projects to two hits together, the notes included', async () => {
    for (const name of ['alpha', 'beta']) {
      const foreign = realpathSync.native(mkdtempSync(join(tempRoot, `${name}-`)));
      execFileSync('git', ['init', '-q'], { cwd: foreign });
      createEntry(foreign, { title: `${name} port`, body: `Reservations of ${name} use port 5555.`, decidedOn: '2026-12-01' });
      await refreshIndex(foreign);
      grantProjectConsent(foreign);
    }
    notesFolder('gamma-notes', 'port.md', 'Reservations keep port 6666.');
    setNotesConsent('gamma-notes', true);

    const result = await search(QUERY_PORT);

    expect(result.hits.filter((hit) => hit.label?.startsWith('project:'))).toHaveLength(2);
  });
});

describe('recall_search: a directory in no project under OMC_MEMORY=1', () => {
  const QUERY_PORT = 'reservations port';
  let home = '';
  let savedOmcHome: string | undefined;
  let savedHome: Record<'HOME' | 'USERPROFILE', string | undefined>;

  beforeEach(() => {
    savedOmcHome = process.env.OMC_HOME;
    savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    home = realpathSync.native(mkdtempSync(join(tempRoot, 'home-')));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.OMC_HOME = join(tempRoot, 'omc-home');
    process.env.OMC_MEMORY = '1';
    // The trusted root of a call is the working directory of the process, so the calls below name a directory inside it.
    process.chdir(home);
    clearWorktreeCache();
  });

  afterEach(() => {
    for (const [name, value] of Object.entries({ ...savedHome, OMC_HOME: savedOmcHome })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  /** Writes with the memory switch off, as a session without OMC_MEMORY=1 writes the files of a directory in no project. */
  function withoutSwitch(write: () => unknown): void {
    delete process.env.OMC_MEMORY;
    try {
      write();
    } finally {
      process.env.OMC_MEMORY = '1';
    }
  }

  it('searches the library alone from the home directory, names the project memory as not searched, and reads no file of the home directory', async () => {
    withoutSwitch(() => addWorkingMemoryEntry(home, 'Reservations keep port 8080.'));
    createEntry(globalWikiOf(home), { title: 'Library port', body: 'Reservations use port 7070 everywhere.', decidedOn: '2026-12-01' });
    const { recallSearch } = await recall();

    const result = await recallSearch({ query: QUERY_PORT, scopes: ['notepad', 'wiki'], workingDirectory: home });

    expect(result.hits.map((hit) => hit.label)).toEqual(['global']);
    expect(result.hits.map((hit) => hit.text).join('\n')).not.toContain('port 8080');
    expect(result.refusals.notepad).toBe(NO_PROJECT_REASON.home);
    expect(result.notices).toContain(`project memory not searched: ${NO_PROJECT_REASON.home}`);
  });

  it('shows a library page as approved once its owner approved it, from the home directory', async () => {
    const ref = createEntry(globalWikiOf(home), { title: 'Library port', body: 'Reservations use port 7070 everywhere.', decidedOn: '2026-12-01' });
    const { recallSearch } = await recall();
    const before = await recallSearch({ query: QUERY_PORT, scopes: ['wiki'], workingDirectory: home });
    expect(before.hits.map((hit) => hit.approval)).toEqual(['not-approved']);

    approveGlobalEntries([{ entryId: ref.id, sha256: sha256Hex(readFileSync(ref.path)) }]);
    const after = await recallSearch({ query: QUERY_PORT, scopes: ['wiki'], workingDirectory: home });

    expect(after.hits.map((hit) => hit.approval)).toEqual([undefined]);
  });

  it('reads the library from its files when its index cannot answer from the home directory', async () => {
    createEntry(globalWikiOf(home), { title: 'Library port', body: 'Reservations use port 7070 everywhere.', decidedOn: '2026-12-01' });
    process.env.OMC_MEMORY_INDEX = '1';
    // A directory where the library's index file belongs: the library index cannot be opened.
    mkdirSync(globalIndexPath(), { recursive: true });
    const { recallSearch } = await recall();

    const result = await recallSearch({ query: QUERY_PORT, scopes: ['wiki'], workingDirectory: home });

    expect(result.hits.map((hit) => hit.label)).toEqual(['global']);
    expect(result.scopeErrors).toEqual([]);
  });

  it('refuses an explicit project-memory scope from the home directory, with the reason', async () => {
    const { recallSearch, formatRecall } = await recall();

    const result = await recallSearch({ query: QUERY_PORT, scopes: ['project-memory'], workingDirectory: home });

    expect(result.hits).toEqual([]);
    expect(result.refusals['project-memory']).toBe(NO_PROJECT_REASON.home);
    expect(result.scopeErrors).toEqual(['project-memory']);
    expect(formatRecall(QUERY_PORT, result)).toContain(`Memory location refused for project-memory: ${NO_PROJECT_REASON.home}`);
  });

  it('searches the library alone from a filesystem root', async () => {
    createEntry(globalWikiOf(home), { title: 'Library port', body: 'Reservations use port 7070 everywhere.', decidedOn: '2026-12-01' });
    process.chdir(parse(home).root);
    clearWorktreeCache();
    const { recallSearch } = await recall();

    const result = await recallSearch({ query: QUERY_PORT, scopes: ['wiki'], workingDirectory: parse(home).root });

    expect(result.hits.map((hit) => hit.label)).toEqual(['global']);
    expect(result.notices).toContain(`project memory not searched: ${NO_PROJECT_REASON.home}`);
  });

  it('reads a folder outside git as a project, its own wiki with the library, and reads nothing into the folder', async () => {
    createEntry(globalWikiOf(home), { title: 'Library port', body: 'Reservations use port 7070 everywhere.', decidedOn: '2026-12-01' });
    const folder = join(tempRoot, 'plain-folder');
    mkdirSync(folder);
    const real = realpathSync.native(folder);
    process.chdir(real);
    clearWorktreeCache();
    createEntry(real, { title: 'Folder port', body: 'Reservations keep port 8080.', decidedOn: '2026-11-10' });
    const before = readdirSync(real);
    const { recallSearch } = await recall();

    const result = await recallSearch({ query: QUERY_PORT, scopes: ['wiki'], workingDirectory: real });
    const texts = result.hits.map((hit) => hit.text).join('\n');

    expect(result.hits.map((hit) => hit.label).sort()).toEqual(['global', 'project']);
    expect(texts).toContain('port 8080');
    expect(texts).toContain('port 7070');
    expect(result.notices.filter((notice) => notice.startsWith('project memory not searched'))).toEqual([]);
    expect(readdirSync(real)).toEqual(before);
  });
});

describe('recall_search: whole entries and refs under OMC_MEMORY=1', () => {
  const QUERY_PORT = 'reservations port';
  let savedOmcHome: string | undefined;

  beforeEach(() => {
    savedOmcHome = process.env.OMC_HOME;
    process.env.OMC_HOME = join(tempRoot, 'omc-home');
    process.env.OMC_MEMORY = '1';
  });

  afterEach(() => {
    if (savedOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedOmcHome;
  });

  /** A wiki hit of the reply, with the ref the reply shows it by. */
  const hit = (ref: string, text: string) => ({ scope: 'wiki' as const, ref, text, score: 1, label: 'project' });
  const noResults = { scopeErrors: [], refusals: {}, neighbors: [], notices: [] };

  it('keeps the whole text of eight entries of 1000 characters, and each ref is the one the hit carries', async () => {
    const { formatRecall } = await recall();
    const hits = Array.from({ length: 8 }, (_, i) => hit(`project:entry-${i}`, `${i} ${'a'.repeat(998)}`));

    const text = formatRecall(QUERY_PORT, { ...noResults, hits });

    for (const entry of hits) {
      expect(text).toContain(`ref=${entry.ref} label=project score=1.00`);
      expect(text).toContain(entry.text);
    }
    expect(text).not.toContain('truncated');
    expect(bytes(text)).toBeLessThanOrEqual(16000);
  });

  it('cuts a longer entry at a whole character, names how to open it, and keeps a short entry whole', async () => {
    const { formatRecall } = await recall();
    const long = hit('project:long', '😀'.repeat(20_000));
    const short = hit('project:short', 'short text that is kept whole');

    const text = formatRecall(QUERY_PORT, { ...noResults, hits: [long, short] });

    expect(bytes(text)).toBeLessThanOrEqual(16000);
    expect(text).toContain(short.text);
    expect(text).toContain('[truncated; full text: memory_entry show id=project:long]');
    expect(text).not.toMatch(/\p{Surrogate}|\uFFFD/u);
  });

  it('ends a cut shared-memory or notepad hit with [truncated] alone, and a cut wiki page with the way to open it', async () => {
    const { formatRecall } = await recall();
    const shared = { scope: 'shared-memory' as const, ref: 'shared-memory:team/plan', text: `team plan ${'s'.repeat(40_000)}`, score: 1 };
    const notepad = { scope: 'notepad' as const, ref: 'notepad:line 3', text: `notepad line ${'n'.repeat(40_000)}`, score: 1 };

    for (const entry of [shared, notepad]) {
      const text = formatRecall(QUERY_PORT, { ...noResults, hits: [entry] });

      expect(bytes(text)).toBeLessThanOrEqual(16000);
      expect(text).toContain(`ref=${entry.ref} score=1.00`);
      expect(text).toMatch(/\n\[truncated\]$/);
      expect(text).not.toContain('memory_entry');
    }

    const wiki = formatRecall(QUERY_PORT, { ...noResults, hits: [hit('project:long', 'w'.repeat(40_000))] });
    expect(wiki).toContain('[truncated; full text: memory_entry show id=project:long]');
  });

  it('keeps the whole text of a 10 000-byte hit and of a 100-byte hit after it, when the reply has room for both', async () => {
    const { formatRecall } = await recall();
    const long = hit('project:long', 'l'.repeat(10_000));
    const short = hit('project:short', 's'.repeat(100));

    const text = formatRecall(QUERY_PORT, { ...noResults, hits: [long, short] });

    expect(bytes(text)).toBeLessThanOrEqual(16000);
    expect(text).toContain(long.text);
    expect(text).toContain(short.text);
    expect(text).not.toContain('truncated');
  });

  it('leaves a private block out of a notepad hit that the memory index cut, with OMC_PRIVATE_TAGS=1', async () => {
    process.env.OMC_MEMORY_INDEX = '1';
    // The opening tag lies further before the query words than the index window reaches back, so the window holds the secret but not the tag.
    const filler = 'lorem ipsum dolor sit amet '.repeat(25);
    addWorkingMemoryEntry(root, `<private>${filler}vault-token-7 deploy blue green</private>`);
    const handler = await recallHandler();
    const replyOf = async () => replyText(await handler({ query: QUERY, scopes: ['notepad'], workingDirectory: root }) as Reply);

    expect(await replyOf()).toContain('vault-token-7');

    process.env.OMC_PRIVATE_TAGS = '1';
    try {
      expect(await replyOf()).not.toContain('vault-token-7');
    } finally {
      delete process.env.OMC_PRIVATE_TAGS;
    }
  });

  it('leaves the private blocks out of the reply only with OMC_PRIVATE_TAGS=1', async () => {
    const { formatRecall } = await recall();
    const secret = hit('project:vault', 'Use the gate. <private>vault-token</private>');
    expect(formatRecall(QUERY_PORT, { ...noResults, hits: [secret] })).toContain('vault-token');

    process.env.OMC_PRIVATE_TAGS = '1';
    try {
      const text = formatRecall(QUERY_PORT, { ...noResults, hits: [secret] });
      expect(text).not.toContain('vault-token');
      expect(text).toContain('Use the gate.');
    } finally {
      delete process.env.OMC_PRIVATE_TAGS;
    }
  });

  it('keeps the 3 000-byte reply without OMC_MEMORY=1, and names no memory_entry', async () => {
    delete process.env.OMC_MEMORY;
    const { formatRecall } = await recall();

    const text = formatRecall(QUERY_PORT, { ...noResults, hits: [hit('wiki:long', 'x'.repeat(5000))] });

    expect(bytes(text)).toBeLessThanOrEqual(REPLY_MAX_BYTES);
    expect(text).not.toContain('memory_entry');
  });

  it('gives a project page and a library page with the same title different refs', async () => {
    const own = createEntry(root, { title: 'Reservations port', body: 'Reservations keep port 8080.', decidedOn: '2026-11-10' });
    const library = createEntry(globalWikiOf(root), { title: 'Reservations port', body: 'Reservations use port 7070 everywhere.', decidedOn: '2026-11-10' });
    const { recallSearch } = await recall();

    const result = await recallSearch({ query: QUERY_PORT, scopes: ['wiki'], workingDirectory: root });

    expect(result.hits.map((item) => item.ref).sort()).toEqual([
      `library:${library.id.replace(/\.md$/, '')}`,
      `project:${own.id.replace(/\.md$/, '')}`,
    ].sort());
  });
});

describe('recall_search: the library notice without OMC_MEMORY=1', () => {
  const QUERY_PORT = 'reservations port';
  let savedOmcHome: string | undefined;
  let savedScope: string | undefined;

  beforeEach(() => {
    savedOmcHome = process.env.OMC_HOME;
    savedScope = process.env.OMC_MEMORY_SCOPE;
    process.env.OMC_HOME = join(tempRoot, 'omc-home');
    process.env.OMC_MEMORY_INDEX = '1';
    process.env.OMC_MEMORY_SCOPE = 'project-tagged';
  });

  afterEach(() => {
    if (savedOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedOmcHome;
    if (savedScope === undefined) delete process.env.OMC_MEMORY_SCOPE;
    else process.env.OMC_MEMORY_SCOPE = savedScope;
  });

  it('says the library was not searched when its index cannot answer, and keeps the project hit', async () => {
    createEntry(root, { title: 'Own port', body: 'Reservations keep port 8080.', decidedOn: '2026-12-01' });
    // A directory where the library's index file belongs: the library index cannot be opened, while the project index still answers.
    mkdirSync(globalIndexPath(), { recursive: true });
    const { recallSearch } = await recall();

    const result = await recallSearch({ query: QUERY_PORT, scopes: ['wiki'], workingDirectory: root });

    expect(result.hits.map((hit) => hit.text).join('\n')).toContain('Reservations keep port 8080.');
    expect(result.notices).toContain('global library not searched: its index did not answer');
  });

  it('names no library under the default scope, which does not search it', async () => {
    createEntry(root, { title: 'Own port', body: 'Reservations keep port 8080.', decidedOn: '2026-12-01' });
    mkdirSync(globalIndexPath(), { recursive: true });
    process.env.OMC_MEMORY_SCOPE = 'project';
    const { recallSearch } = await recall();

    const result = await recallSearch({ query: QUERY_PORT, scopes: ['wiki'], workingDirectory: root });

    expect(result.hits.map((hit) => hit.text).join('\n')).toContain('Reservations keep port 8080.');
    expect(result.notices).toEqual([]);
  });
});

describe('recall_search and the recall: a note moved to a wiki page under OMC_MEMORY=1', () => {
  const CONTENT = 'Carrier ports are reserved for the billing service.';
  const EDITED = 'Carrier ports are reserved for the billing service, from Monday.';
  const QUERY_MOVED = 'billing service ports';
  let savedOmcHome: string | undefined;

  beforeEach(() => {
    savedOmcHome = process.env.OMC_HOME;
    process.env.OMC_HOME = join(tempRoot, 'omc-home');
    process.env.OMC_MEMORY = '1';
  });

  afterEach(() => {
    if (savedOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedOmcHome;
  });

  /** The memory file with the notes given, and the fields a memory file needs. */
  function memoryFile(customNotes: CustomNote[]): Parameters<typeof saveProjectMemory>[1] {
    return {
      version: '1.0.0',
      projectRoot: root,
      lastScanned: '2026-12-10T10:00:00.000Z',
      customNotes,
      userDirectives: [],
    } as unknown as Parameters<typeof saveProjectMemory>[1];
  }

  /**
   * Moves a note to a wiki page as omc memory consolidate does: the page holds the text, and the note names the page and the sha256 of the
   * text. Returns the note, the page's file name and the page's file.
   */
  async function moveNote(source: CustomNote['source'], category: string): Promise<{ note: CustomNote; page: string; file: string }> {
    const entry = createEntry(root, { title: 'Billing ports', body: CONTENT, decidedOn: '2026-12-03' });
    const note: CustomNote = {
      timestamp: Date.parse('2026-12-03T10:00:00Z'),
      source,
      category,
      content: CONTENT,
      moved: { page: entry.id, sha256: sha256Hex(CONTENT) },
    };
    await saveProjectMemory(root, memoryFile([note]));
    return { note, page: entry.id, file: entry.path };
  }

  /** Withdraws a page as the wiki does: its file is written again with the lifecycle withdrawn. */
  function withdrawPage(file: string, page: string): void {
    const stored = readPageFile(file, page);
    if (stored === null) throw new Error('the page does not parse');
    writeFileSync(file, serializePage({ ...stored, frontmatter: { ...stored.frontmatter, lifecycle: 'withdrawn' } }));
  }

  /** The hits of a search for the query that hold the text, for the scopes given. */
  async function hitsHolding(text: string, scopes: RecallArgs['scopes']): Promise<RecallHit[]> {
    const { recallSearch } = await recall();
    const result = await recallSearch({ query: QUERY_MOVED, scopes, workingDirectory: root });
    return result.hits.filter((hit) => hit.text.includes(text));
  }

  it('shows a moved note once, through its page', async () => {
    await moveNote('manual', 'ops');

    const hits = await hitsHolding(CONTENT, ['project-memory', 'wiki']);

    expect(hits).toHaveLength(1);
    expect(hits[0]?.scope).toBe('wiki');
  });

  it('keeps a moved note out once its page is withdrawn', async () => {
    const { page, file } = await moveNote('manual', 'ops');
    withdrawPage(file, page);

    const hits = await hitsHolding(CONTENT, ['project-memory', 'wiki']);

    expect(hits).toHaveLength(0);
  });

  it('keeps a moved note out once its page is deleted', async () => {
    const { file } = await moveNote('manual', 'ops');
    rmSync(file);

    const hits = await hitsHolding(CONTENT, ['project-memory', 'wiki']);

    expect(hits).toHaveLength(0);
  });

  it('shows a moved note edited after the move with its new text, and its page with the text it was moved with', async () => {
    const { note } = await moveNote('manual', 'ops');
    await saveProjectMemory(root, memoryFile([{ ...note, content: EDITED }]));

    const edited = await hitsHolding(EDITED, ['project-memory', 'wiki']);
    const moved = await hitsHolding(CONTENT, ['project-memory', 'wiki']);

    expect(edited).toHaveLength(1);
    expect(edited[0]?.text).toContain(EDITED);
    expect(moved).toHaveLength(1);
    expect(moved[0]?.scope).toBe('wiki');
  });

  it('reads a moved note from project memory without OMC_MEMORY=1, as before', async () => {
    delete process.env.OMC_MEMORY;
    await moveNote('manual', 'ops');

    const hits = await hitsHolding(CONTENT, ['project-memory']);

    expect(hits).toHaveLength(1);
  });

  it('keeps a moved automatic note out of the recall after its page is withdrawn, and gives it back once its text changes', async () => {
    const { note, page, file } = await moveNote('learned', 'env');
    const shownCount = async (env: NodeJS.ProcessEnv, text: string): Promise<number> =>
      (await loadApprovedCandidates(root, Date.now(), env)).filter((candidate) => candidate.text === text).length;

    expect(await shownCount({}, CONTENT)).toBe(1);
    expect(await shownCount({ OMC_MEMORY: '1' }, CONTENT)).toBe(0);
    withdrawPage(file, page);
    expect(await shownCount({ OMC_MEMORY: '1' }, CONTENT)).toBe(0);
    await saveProjectMemory(root, memoryFile([{ ...note, content: EDITED }]));
    expect(await shownCount({ OMC_MEMORY: '1' }, EDITED)).toBe(1);
  });
});
