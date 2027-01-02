/**
 * The memory index (src/features/mem-search): the transcripts of a project are indexed incrementally into the `mem-v2` FTS
 * store, searched by a short row id, walked in time order and read in full. Only rows whose cwd lies inside the project are
 * indexed, and a project never reads the rows of another one. Under OMC_MEMORY=1 a deleted transcript drops out of the reads, and a
 * transcript moved to the archive is found once. Secrets are masked before they are stored. The tool tests call
 * the mem handlers of an in-process server bound to a directory, the way a session gets them.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeStore, openStore, search, upsert } from '../../scripts/lib/fts-store.mjs';
import { setOffRecord } from '../../scripts/lib/off-record-gate.mjs';
import { memoryOmcRoot } from '../../scripts/lib/memory-root.mjs';
import { closeEvents, eventsDbPath, insertObservation, insertSummary, memRowId, openEvents, upsertExtract } from '../../scripts/lib/observation-store.mjs';
import {
  getMem,
  indexMemSources,
  openMemStore,
  searchMem,
  timelineMem,
} from '../features/mem-search/index.js';
import { archiveTranscripts, listTranscripts } from '../features/session-archive/store.js';
import { AUTO_EXTRACT_LABEL, eventsDbShared, eventsOmcRootOf } from '../features/session-history-search/index.js';
import { createMemTools } from '../tools/mem-tools.js';
import { resolveMemoryLocation } from '../lib/memory-location.js';
import { getOmcRoot, resolveToWorktreeRoot } from '../lib/worktree-paths.js';
import { encodeProjectPath } from '../utils/encode-project-path.js';

const TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
type ToolHandler = (args: unknown, extra: unknown) => Promise<ToolResult>;

let createServer: typeof import('../mcp/omc-tools-server.js').createOmcToolsServer;

let tempRoot: string;
let savedClaudeConfigDir: string | undefined;
let savedStateDir: string | undefined;
let projectRoot: string;
let transcriptDir: string;
const createdDirs: string[] = [];

beforeAll(async () => {
  // The mem tools register when the module loads, so the group is named before the import.
  vi.stubEnv('OMC_ENABLE_TOOLS', 'mem');
  vi.resetModules();
  ({ createOmcToolsServer: createServer } = await import('../mcp/omc-tools-server.js'));
}, 60_000);

afterAll(() => {
  vi.unstubAllEnvs();
});

function line(sessionId: string, timestamp: string, role: 'user' | 'assistant', text: string): string {
  return JSON.stringify({ type: role, sessionId, timestamp, cwd: projectRoot, message: { role, content: text } });
}

/** One user row whose working directory is `cwd`. */
function rowIn(cwd: string, text: string, timestamp = '2026-12-07T08:00:00.000Z'): string {
  return JSON.stringify({ type: 'user', sessionId: 'sess-x', timestamp, cwd, message: { role: 'user', content: text } });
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

/** Writes the transcript file of a project into the Claude config directory of the test. */
function writeProjectTranscript(root: string, file: string, rows: string[]): void {
  const dir = join(process.env.CLAUDE_CONFIG_DIR!, 'projects', encodeProjectPath(root));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), rows.join('\n') + '\n');
}

function tempDirUnderHome(prefix: string): string {
  const dir = mkdtempSync(join(homedir(), prefix));
  createdDirs.push(dir);
  return dir;
}

/**
 * Runs `fn` with HOME and USERPROFILE at `home` and OMC_STATE_DIR unset, so the default ~/.omc lies inside `home`.
 * The three variables are restored afterwards.
 */
function withHome(home: string, fn: () => void): void {
  const saved: Record<string, string | undefined> = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    OMC_STATE_DIR: process.env.OMC_STATE_DIR,
  };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.OMC_STATE_DIR;
  try {
    fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** The mem tools of an in-process server bound to a directory, as a session receives them. */
function memTools(workingDirectory: string): Record<string, { handler: ToolHandler }> {
  const server = createServer({ workingDirectory });
  return (server.instance as unknown as { _registeredTools: Record<string, { handler: ToolHandler }> })._registeredTools;
}

/** The row ids at the start of the lines of a mem_search or mem_timeline answer. */
function idsOf(text: string): string[] {
  return text.split('\n').filter((row) => /^[0-9a-f]{10} /.test(row)).map((row) => row.slice(0, 10));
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
  for (const dir of createdDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('mem-search: indexing and the three layers', () => {
  it('finds the one transcript line with ECONNREFUSED and returns its whole message by id', () => {
    const store = openMemStore(projectRoot)!;
    indexMemSources(store, projectRoot);
    const hits = searchMem(store, projectRoot, { query: 'ECONNREFUSED' });
    expect(hits).toHaveLength(1);
    expect(hits[0].id).toMatch(/^[0-9a-f]{10}$/);
    expect(hits[0].kind).toMatch(/^transcript-[0-9a-f]{12}$/);
    expect(hits[0].title.startsWith('The server failed')).toBe(true);
    expect(hits[0].title.length).toBeLessThanOrEqual(80);

    const entry = getMem(store, projectRoot, hits[0].id);
    expect(entry?.text).toBe(
      'The server failed: ECONNREFUSED 5432 while opening the pool. Check that postgres runs and retry with a longer timeout.',
    );
    closeStore(store);
  });

  it('walks the entries around an id in time order', () => {
    const store = openMemStore(projectRoot)!;
    indexMemSources(store, projectRoot);
    const [hit] = searchMem(store, projectRoot, { query: 'ECONNREFUSED' });
    const walk = timelineMem(store, projectRoot, hit.id, { before: 1, after: 1 });
    expect(walk?.map((entry) => entry.text.slice(0, 12))).toEqual(['start the lo', 'The server f', 'ok, what nex']);
    expect(walk!.map((entry) => entry.created)).toEqual([...walk!.map((entry) => entry.created)].sort((a, b) => a - b));
    expect(timelineMem(store, projectRoot, 'ffffffffff', { before: 1, after: 1 })).toBeNull();
    closeStore(store);
  });

  it('searches transcript rows only', () => {
    const store = openMemStore(projectRoot)!;
    indexMemSources(store, projectRoot);
    upsert(store, 'observation', eventsRefOf(projectRoot), [
      { key: 'obsrow0001', pos: 1, text: 'ECONNREFUSED was observed twice', created: Date.now(), session: 'sess-a' },
    ]);
    const hits = searchMem(store, projectRoot, { query: 'ECONNREFUSED' });
    expect(hits).toHaveLength(1);
    expect(hits[0].kind).toMatch(/^transcript-[0-9a-f]{12}$/);
    closeStore(store);
  });

  it('filters by time with since', () => {
    const store = openMemStore(projectRoot)!;
    indexMemSources(store, projectRoot);
    expect(searchMem(store, projectRoot, { query: 'ECONNREFUSED', since: Date.parse('2030-01-01T00:00:00Z') })).toEqual([]);
    expect(searchMem(store, projectRoot, { query: 'ECONNREFUSED', since: Date.parse('2026-01-01T00:00:00Z') })).toHaveLength(1);
    closeStore(store);
  });

  it('keeps the token out of the index files', () => {
    const store = openMemStore(projectRoot)!;
    indexMemSources(store, projectRoot);
    expect(searchMem(store, projectRoot, { query: 'deploy' })).toHaveLength(1);
    closeStore(store);
    expect(storedFileBytes().includes(Buffer.from(TOKEN))).toBe(false);
  });

  it('indexes incrementally: a second pass over unchanged files adds nothing, an appended line adds one row', () => {
    const store = openMemStore(projectRoot)!;
    expect(indexMemSources(store, projectRoot)).toBe(7);
    expect(indexMemSources(store, projectRoot)).toBe(0);
    appendFileSync(join(transcriptDir, 'b-session.jsonl'), line('sess-b', '2026-12-02T09:00:02.000Z', 'user', 'one more note') + '\n');
    expect(indexMemSources(store, projectRoot)).toBe(1);
    expect(searchMem(store, projectRoot, { query: 'more note' })).toHaveLength(1);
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
    expect(searchMem(store, projectRoot, { query: 'FOREIGNWORD' })).toEqual([]);
    expect(searchMem(store, projectRoot, { query: 'OWNWORD' })).toHaveLength(1);
    closeStore(store);
  });

  it('drops the index of an earlier version at the first open', () => {
    const stateRoot = getOmcRoot(projectRoot);
    const earlier = openStore('mem', { stateRoot, retentionDays: null })!;
    upsert(earlier, 'transcript', 'old-ref', [
      { key: 'staleold01', pos: 1, text: 'STALEWORD from an earlier version', created: Date.parse('2026-12-05T08:00:00.000Z') },
    ]);
    closeStore(earlier);
    closeStore(openMemStore(projectRoot)!);
    const reopened = openStore('mem', { stateRoot, retentionDays: null })!;
    expect(search(reopened, 'STALEWORD')).toEqual([]);
    closeStore(reopened);
  });
});

/** Runs `fn` with OMC_PRIVATE_TAGS set to 1, or unset, and restores it afterwards. */
function withPrivateTags(on: boolean, fn: () => void): void {
  const saved = process.env.OMC_PRIVATE_TAGS;
  if (on) process.env.OMC_PRIVATE_TAGS = '1';
  else delete process.env.OMC_PRIVATE_TAGS;
  try {
    fn();
  } finally {
    if (saved === undefined) delete process.env.OMC_PRIVATE_TAGS;
    else process.env.OMC_PRIVATE_TAGS = saved;
  }
}

describe('mem-search: private blocks', () => {
  /** One transcript line that holds a private block; the row's cwd is the project root, which exists only inside a test. */
  const privateRow = (): string => line('sess-p', '2026-12-05T08:00:00.000Z', 'user', 'Plan: <private>PRIVWORD the rollout plan</private> then ship VISIBLEWORD') + '\n';

  it('keeps a private block out of the index and of the row read back, with OMC_PRIVATE_TAGS=1', () => {
    writeFileSync(join(transcriptDir, 'p-session.jsonl'), privateRow());
    const store = openMemStore(projectRoot)!;
    withPrivateTags(true, () => {
      indexMemSources(store, projectRoot);
      expect(searchMem(store, projectRoot, { query: 'PRIVWORD' })).toEqual([]);
      const [hit] = searchMem(store, projectRoot, { query: 'VISIBLEWORD' });
      expect(getMem(store, projectRoot, hit.id)?.text).not.toContain('PRIVWORD');
      expect(getMem(store, projectRoot, hit.id)?.text).toContain('then ship VISIBLEWORD');
    });
    closeStore(store);
    expect(storedFileBytes().includes(Buffer.from('PRIVWORD'))).toBe(false);
  });

  it('removes the private block that an earlier pass indexed once OMC_PRIVATE_TAGS is switched on', () => {
    writeFileSync(join(transcriptDir, 'p-session.jsonl'), privateRow());
    const store = openMemStore(projectRoot)!;
    withPrivateTags(false, () => indexMemSources(store, projectRoot));
    expect(searchMem(store, projectRoot, { query: 'PRIVWORD' })).toHaveLength(1);

    let added = 0;
    withPrivateTags(true, () => {
      added = indexMemSources(store, projectRoot);
    });
    expect(added).toBe(1);
    expect(searchMem(store, projectRoot, { query: 'PRIVWORD' })).toEqual([]);
    expect(searchMem(store, projectRoot, { query: 'VISIBLEWORD' })).toHaveLength(1);
    closeStore(store);
  });

  it('keeps the private block when OMC_PRIVATE_TAGS is not set', () => {
    writeFileSync(join(transcriptDir, 'p-session.jsonl'), privateRow());
    const store = openMemStore(projectRoot)!;
    withPrivateTags(false, () => {
      indexMemSources(store, projectRoot);
      expect(searchMem(store, projectRoot, { query: 'PRIVWORD' })).toHaveLength(1);
    });
    closeStore(store);
  });

  it('stores no privateTags in the state of a reference while OMC_PRIVATE_TAGS is not set', () => {
    writeFileSync(join(transcriptDir, 'p-session.jsonl'), privateRow());
    const store = openMemStore(projectRoot)!;
    withPrivateTags(false, () => indexMemSources(store, projectRoot));
    closeStore(store);
    expect(storedFileBytes().includes(Buffer.from('privateTags'))).toBe(false);
  });

  it('hides the private block of a transcript that is gone once OMC_PRIVATE_TAGS is switched on', () => {
    writeFileSync(join(transcriptDir, 'p-session.jsonl'), privateRow());
    const store = openMemStore(projectRoot)!;
    withPrivateTags(false, () => indexMemSources(store, projectRoot));
    // Without OMC_MEMORY=1 the rows of a deleted transcript stay in the index, so the row is still found, without its private block.
    rmSync(join(transcriptDir, 'p-session.jsonl'));
    withPrivateTags(true, () => {
      indexMemSources(store, projectRoot);
      const [hit] = searchMem(store, projectRoot, { query: 'VISIBLEWORD' });
      expect(hit.session).toBe('sess-p');
      expect(hit.title).not.toContain('PRIVWORD');
      expect(getMem(store, projectRoot, hit.id)?.text).toContain('then ship VISIBLEWORD');
      expect(getMem(store, projectRoot, hit.id)?.text).not.toContain('PRIVWORD');
    });
    closeStore(store);
  });
});

/** Runs `fn` with the off-record switch on and the Jev log directory (where the markers live) at `logDir`, then restores both. */
function withOffRecordSwitch(logDir: string, fn: () => void): void {
  const saved = { OMC_OFF_RECORD: process.env.OMC_OFF_RECORD, OMC_JEV_LOG_DIR: process.env.OMC_JEV_LOG_DIR };
  process.env.OMC_OFF_RECORD = '1';
  process.env.OMC_JEV_LOG_DIR = logDir;
  try {
    fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** The events database of the memory location of `dir`: where the observer writes the events under OMC_MEMORY=1. */
function memoryEventsRootOf(dir: string): string {
  const location = resolveMemoryLocation(dir, process.env);
  if (!location.ok) throw new Error(location.reason);
  return location.omcRoot;
}

/** The events database an observation row of `dir` is indexed under: the reference the index checks a row against. */
function eventsRefOf(dir: string): string {
  const events = eventsOmcRootOf(dir);
  if (events === null) throw new Error('the memory location of the directory is refused');
  return eventsDbPath(events);
}

/** Runs `fn` with OMC_MEMORY set to `value`, or unset when `value` is undefined, then restores it. */
function withMemorySwitch(value: string | undefined, fn: () => void): void {
  const saved = process.env.OMC_MEMORY;
  if (value === undefined) delete process.env.OMC_MEMORY;
  else process.env.OMC_MEMORY = value;
  try {
    fn();
  } finally {
    if (saved === undefined) delete process.env.OMC_MEMORY;
    else process.env.OMC_MEMORY = saved;
  }
}

describe('mem-search: summaries under OMC_MEMORY=1', () => {
  beforeEach(() => {
    const db = openEvents(memoryEventsRootOf(projectRoot), { create: true });
    try {
      insertSummary(db!, 'sess-a', Date.parse('2026-12-04T08:00:00.000Z'), {
        investigated: '',
        learned: '',
        completed: '',
        notes: 'SUMMARYWORD: the pool was resized',
      }, projectRoot);
    } finally {
      closeEvents(db);
    }
  });

  it('indexes the summary of a project session only under OMC_MEMORY=1', () => {
    const store = openMemStore(projectRoot)!;
    withMemorySwitch(undefined, () => indexMemSources(store, projectRoot));
    withMemorySwitch('1', () => {
      expect(searchMem(store, projectRoot, { query: 'SUMMARYWORD', kind: 'summary' })).toEqual([]);
    });

    withMemorySwitch('1', () => {
      indexMemSources(store, projectRoot);
      const [hit] = searchMem(store, projectRoot, { query: 'SUMMARYWORD', kind: 'summary' });
      expect(hit?.kind).toBe('summary');
      expect(getMem(store, projectRoot, hit.id)?.text).toContain('the pool was resized');
    });
    closeStore(store);
  });

  it('drops the summary of a session switched off-record after it was indexed', () => {
    const store = openMemStore(projectRoot)!;
    withMemorySwitch('1', () => {
      indexMemSources(store, projectRoot);
      const [hit] = searchMem(store, projectRoot, { query: 'SUMMARYWORD', kind: 'summary' });
      expect(hit).toBeDefined();

      const jevDir = mkdtempSync(join(realpathSync.native(tmpdir()), 'omc-mem-jev-'));
      createdDirs.push(jevDir);
      withOffRecordSwitch(jevDir, () => {
        expect(setOffRecord({ sessionId: 'sess-a', offRecord: true })).toBe(true);
        expect(getMem(store, projectRoot, hit.id)).toBeNull();
        // The off-record marker is read from the Jev directory of the switch, so the search runs inside it as well.
        expect(searchMem(store, projectRoot, { query: 'SUMMARYWORD', kind: 'summary' })).toEqual([]);
      });
    });
    closeStore(store);
  });

  it('finds the summary of a session whose transcript is gone, by default under OMC_MEMORY=1', () => {
    rmSync(join(transcriptDir, 'a-session.jsonl'));
    const store = openMemStore(projectRoot)!;
    withMemorySwitch('1', () => {
      indexMemSources(store, projectRoot);
      expect(searchMem(store, projectRoot, { query: 'SUMMARYWORD' }).map((hit) => hit.session)).toEqual(['sess-a']);
    });
    closeStore(store);
  });

  it('leaves out the summaries of sessions without a transcript of the project in a shared database', () => {
    // Outside git, without OMC_MEMORY=1, the events database is $OMC_STATE_DIR/non-git, which every folder outside git shares.
    const db = openEvents(getOmcRoot(projectRoot), { create: true });
    try {
      insertSummary(db!, 'sess-a', Date.parse('2026-12-04T08:00:00.000Z'), {
        investigated: '',
        learned: '',
        completed: '',
        notes: 'SUMMARYWORD in the shared database',
      }, projectRoot);
      insertSummary(db!, 'sess-other', Date.parse('2026-12-04T09:00:00.000Z'), {
        investigated: '',
        learned: '',
        completed: '',
        notes: 'SUMMARYWORD in another folder',
      }, join(tempRoot, 'elsewhere'));
      insertSummary(db!, 'sess-nock', Date.parse('2026-12-04T09:30:00.000Z'), {
        investigated: '',
        learned: '',
        completed: '',
        notes: 'SUMMARYWORD without a checkout',
      });
    } finally {
      closeEvents(db);
    }
    expect(eventsDbShared(getOmcRoot(projectRoot))).toBe(true);

    const store = openMemStore(projectRoot)!;
    const savedObservations = process.env.OMC_OBSERVATIONS;
    process.env.OMC_OBSERVATIONS = '1';
    try {
      withMemorySwitch(undefined, () => {
        indexMemSources(store, projectRoot);
        expect(searchMem(store, projectRoot, { query: 'SUMMARYWORD', kind: 'summary', limit: 20 }).map((hit) => hit.session)).toEqual(['sess-a']);
      });
    } finally {
      if (savedObservations === undefined) delete process.env.OMC_OBSERVATIONS;
      else process.env.OMC_OBSERVATIONS = savedObservations;
    }
    closeStore(store);
  });

  it('finds a summary under OMC_MEMORY=1 when more transcript rows than the candidate limit match the query', () => {
    // The transcript rows are short, so each ranks above the long summary: 60 of them exceed the 50 candidates of one search.
    writeFileSync(join(transcriptDir, 'rollout-session.jsonl'), Array.from({ length: 60 }, (_, index) => line(
      'sess-r', new Date(Date.UTC(2026, 11, 10, 8, index)).toISOString(), 'user', `ROLLOUTWORD step ${index}`,
    )).join('\n') + '\n');
    const db = openEvents(memoryEventsRootOf(projectRoot), { create: true });
    try {
      insertSummary(db!, 'sess-roll', Date.parse('2026-12-10T12:00:00.000Z'), {
        investigated: '',
        learned: '',
        completed: '',
        notes: `ROLLOUTWORD ${'the filler of a long summary '.repeat(200)}`,
      }, projectRoot);
    } finally {
      closeEvents(db);
    }
    const store = openMemStore(projectRoot)!;
    withMemorySwitch('1', () => {
      indexMemSources(store, projectRoot);
      expect(searchMem(store, projectRoot, { query: 'ROLLOUTWORD', kind: 'summary' }).map((hit) => hit.session)).toEqual(['sess-roll']);
    });
    closeStore(store);
  });

  it('finds an extract only while the autonomous memory is on, labelled as generated automatically', () => {
    const db = openEvents(memoryEventsRootOf(projectRoot), { create: true });
    try {
      upsertExtract(db!, 'sess-ext', Date.parse('2026-12-04T10:00:00.000Z'), projectRoot, 'SUMMARYWORD extract of the session');
    } finally {
      closeEvents(db);
    }
    const store = openMemStore(projectRoot)!;
    withMemorySwitch('1', () => {
      indexMemSources(store, projectRoot);
      const savedAuto = process.env.OMC_AUTO_MEMORY;
      try {
        process.env.OMC_AUTO_MEMORY = '0';
        expect(searchMem(store, projectRoot, { query: 'SUMMARYWORD', kind: 'summary' }).map((hit) => hit.session)).toEqual(['sess-a']);
        process.env.OMC_AUTO_MEMORY = '1';
        const hits = searchMem(store, projectRoot, { query: 'SUMMARYWORD', kind: 'summary', limit: 20 });
        expect(hits.map((hit) => hit.session).sort()).toEqual(['sess-a', 'sess-ext']);
        expect(hits.find((hit) => hit.session === 'sess-ext')?.title.startsWith(AUTO_EXTRACT_LABEL)).toBe(true);
      } finally {
        if (savedAuto === undefined) delete process.env.OMC_AUTO_MEMORY;
        else process.env.OMC_AUTO_MEMORY = savedAuto;
      }
    });
    closeStore(store);
  });
});

describe('mem-search: transcripts deleted or moved to the archive', () => {
  let savedOmcHome: string | undefined;

  beforeEach(() => {
    savedOmcHome = process.env.OMC_HOME;
    process.env.OMC_HOME = join(tempRoot, 'omc-home');
  });

  afterEach(() => {
    if (savedOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedOmcHome;
  });

  it('drops the rows of a deleted transcript from the results and the reads under OMC_MEMORY=1', () => {
    const store = openMemStore(projectRoot)!;
    withMemorySwitch('1', () => {
      indexMemSources(store, projectRoot);
      const [hit] = searchMem(store, projectRoot, { query: 'ECONNREFUSED' });
      expect(hit.session).toBe('sess-a');
      rmSync(join(transcriptDir, 'a-session.jsonl'));
      indexMemSources(store, projectRoot);
      expect(searchMem(store, projectRoot, { query: 'ECONNREFUSED' })).toEqual([]);
      expect(getMem(store, projectRoot, hit.id)).toBeNull();
      expect(timelineMem(store, projectRoot, hit.id, { before: 1, after: 1 })).toBeNull();
    });
    closeStore(store);
  });

  it('keeps the row of a deleted transcript as before without OMC_MEMORY=1', () => {
    const store = openMemStore(projectRoot)!;
    withMemorySwitch(undefined, () => {
      indexMemSources(store, projectRoot);
      rmSync(join(transcriptDir, 'a-session.jsonl'));
      indexMemSources(store, projectRoot);
      expect(searchMem(store, projectRoot, { query: 'ECONNREFUSED' })).toHaveLength(1);
    });
    closeStore(store);
  });

  it('keeps the row of a transcript whose file fails for another reason than a missing file', () => {
    const store = openMemStore(projectRoot)!;
    withMemorySwitch('1', () => {
      indexMemSources(store, projectRoot);
      // A file where the project folder belongs: the path of each row then fails with ENOTDIR, not ENOENT.
      rmSync(transcriptDir, { recursive: true, force: true });
      writeFileSync(transcriptDir, 'not a folder');
      expect(searchMem(store, projectRoot, { query: 'ECONNREFUSED' })).toHaveLength(1);
    });
    closeStore(store);
  });

  it('skips the rows of a deleted transcript before the result limit is applied', () => {
    // The deleted rows hold the word more often, so they rank first.
    writeFileSync(join(transcriptDir, 'gone-session.jsonl'), [
      line('sess-g', '2026-12-09T08:00:00.000Z', 'user', 'LIMITWORD LIMITWORD LIMITWORD in the deleted transcript'),
      line('sess-g', '2026-12-09T08:00:01.000Z', 'user', 'LIMITWORD LIMITWORD LIMITWORD again in the deleted transcript'),
    ].join('\n') + '\n');
    writeFileSync(join(transcriptDir, 'live-session.jsonl'), line('sess-l', '2026-12-09T09:00:00.000Z', 'user', 'LIMITWORD once in the live transcript') + '\n');
    const store = openMemStore(projectRoot)!;
    withMemorySwitch('1', () => {
      indexMemSources(store, projectRoot);
      rmSync(join(transcriptDir, 'gone-session.jsonl'));
      expect(searchMem(store, projectRoot, { query: 'LIMITWORD', limit: 1 }).map((hit) => hit.session)).toEqual(['sess-l']);
    });
    closeStore(store);
  });

  it('keeps a transcript moved to the archive once, as its archive copy', () => {
    const file = join(transcriptDir, 'a-session.jsonl');
    const original = readFileSync(file);
    const store = openMemStore(projectRoot)!;
    withMemorySwitch('1', () => {
      indexMemSources(store, projectRoot);
      const old = new Date(Date.now() - 24 * 60 * 60_000);
      utimesSync(file, old, old);
      archiveTranscripts(listTranscripts().filter((transcript) => transcript.sessionId === 'a-session'), { move: true });
      expect(existsSync(file)).toBe(false);

      indexMemSources(store, projectRoot);
      const hits = searchMem(store, projectRoot, { query: 'ECONNREFUSED' });
      expect(hits.map((hit) => hit.session)).toEqual(['sess-a']);
      expect(getMem(store, projectRoot, hits[0].id)?.text).toContain('ECONNREFUSED');

      // The live file is back: its archive copy is left out while the live transcript of its session exists.
      writeFileSync(file, original);
      indexMemSources(store, projectRoot);
      expect(searchMem(store, projectRoot, { query: 'ECONNREFUSED' })).toHaveLength(1);
    });
    closeStore(store);
  });

  it('does not list a deleted transcript in mem_search under OMC_MEMORY=1', async () => {
    const tools = memTools(projectRoot);
    const saved = process.env.OMC_MEMORY;
    process.env.OMC_MEMORY = '1';
    try {
      expect((await tools.mem_search.handler({ query: 'ECONNREFUSED' }, {})).content[0].text).toContain('ECONNREFUSED');
      rmSync(join(transcriptDir, 'a-session.jsonl'));
      expect((await tools.mem_search.handler({ query: 'ECONNREFUSED' }, {})).content[0].text).toContain('no rows match');
    } finally {
      if (saved === undefined) delete process.env.OMC_MEMORY;
      else process.env.OMC_MEMORY = saved;
    }
  });
});

describe('mem-search: off-record sessions', () => {
  let jevDir: string;

  beforeEach(() => {
    jevDir = mkdtempSync(join(realpathSync.native(tmpdir()), 'omc-mem-jev-'));
    createdDirs.push(jevDir);
    writeFileSync(join(transcriptDir, 'off-session.jsonl'), line('sess-off', '2026-12-06T08:00:00.000Z', 'user', 'OFFWORD kept before the switch') + '\n');
  });

  it('keeps the rows of a session switched off-record out of the index and of every read', () => {
    const store = openMemStore(projectRoot)!;
    withOffRecordSwitch(jevDir, () => {
      expect(setOffRecord({ sessionId: 'sess-off', offRecord: true })).toBe(true);
      indexMemSources(store, projectRoot);
    });
    expect(searchMem(store, projectRoot, { query: 'OFFWORD' })).toEqual([]);
    expect(search(store, 'OFFWORD')).toEqual([]);
    expect(searchMem(store, projectRoot, { query: 'ECONNREFUSED' })).toHaveLength(1);
    closeStore(store);
  });

  it('removes the rows indexed before the switch, though the transcript did not change', () => {
    const store = openMemStore(projectRoot)!;
    indexMemSources(store, projectRoot);
    const [hit] = searchMem(store, projectRoot, { query: 'OFFWORD' });
    expect(hit).toBeDefined();
    withOffRecordSwitch(jevDir, () => {
      expect(setOffRecord({ sessionId: 'sess-off', offRecord: true })).toBe(true);
      expect(getMem(store, projectRoot, hit.id)).toBeNull();
      expect(timelineMem(store, projectRoot, hit.id, { before: 1, after: 1 })).toBeNull();
      indexMemSources(store, projectRoot);
    });
    expect(search(store, 'OFFWORD')).toEqual([]);
    expect(readFileSync(join(transcriptDir, 'off-session.jsonl'), 'utf-8')).toContain('OFFWORD');
    closeStore(store);
  });

  it('keeps the session out after omc: on-record, as session_search does', () => {
    const store = openMemStore(projectRoot)!;
    withOffRecordSwitch(jevDir, () => {
      expect(setOffRecord({ sessionId: 'sess-off', offRecord: true })).toBe(true);
      indexMemSources(store, projectRoot);
      expect(setOffRecord({ sessionId: 'sess-off', offRecord: false })).toBe(true);
      indexMemSources(store, projectRoot);
    });
    expect(searchMem(store, projectRoot, { query: 'OFFWORD' })).toEqual([]);
    closeStore(store);
  });

  it('hides an observation row of that session from the readers', () => {
    const store = openMemStore(projectRoot)!;
    // The session's transcript is indexed first: an observation of a session without one is hidden anyway, so the test would pass
    // without the off-record filter.
    withOffRecordSwitch(jevDir, () => {
      indexMemSources(store, projectRoot);
      upsert(store, 'observation', eventsRefOf(projectRoot), [
        { key: 'obsoff00001', pos: 1, text: 'OBSOFF observed in the off-record session', created: Date.now(), session: 'sess-off' },
      ]);
      expect(getMem(store, projectRoot, 'obsoff00001')).not.toBeNull();
      expect(searchMem(store, projectRoot, { query: 'OBSOFF', kind: 'observation' })).toHaveLength(1);
      expect(setOffRecord({ sessionId: 'sess-off', offRecord: true })).toBe(true);
      expect(getMem(store, projectRoot, 'obsoff00001')).toBeNull();
      expect(searchMem(store, projectRoot, { query: 'OBSOFF', kind: 'observation' })).toEqual([]);
    });
    closeStore(store);
  });

  it('leaves the rows of the other sessions in place when one is switched off-record', () => {
    const store = openMemStore(projectRoot)!;
    withOffRecordSwitch(jevDir, () => {
      expect(setOffRecord({ sessionId: 'sess-off', offRecord: true })).toBe(true);
      indexMemSources(store, projectRoot);
    });
    expect(searchMem(store, projectRoot, { query: 'ECONNREFUSED' })).toHaveLength(1);
    expect(searchMem(store, projectRoot, { query: 'unrelated' })).toHaveLength(1);
    closeStore(store);
  });

  it('reads the session of a transcript row from session_id or message.sessionId, as session_search does', () => {
    writeFileSync(join(transcriptDir, 'snake-session.jsonl'), [
      JSON.stringify({
        type: 'user', session_id: 'sess-snake', timestamp: '2026-12-06T09:00:00.000Z', cwd: projectRoot,
        message: { role: 'user', content: 'SNAKEWORD under session_id' },
      }),
      JSON.stringify({
        type: 'assistant', timestamp: '2026-12-06T09:00:01.000Z', cwd: projectRoot,
        message: { role: 'assistant', sessionId: 'sess-snake', content: 'SNAKEWORD under message.sessionId' },
      }),
    ].join('\n') + '\n');
    const store = openMemStore(projectRoot)!;
    withOffRecordSwitch(jevDir, () => {
      expect(setOffRecord({ sessionId: 'sess-snake', offRecord: true })).toBe(true);
      indexMemSources(store, projectRoot);
    });
    expect(searchMem(store, projectRoot, { query: 'SNAKEWORD' })).toEqual([]);
    closeStore(store);
  });

  it('brings every row back once an unreadable off-record trace directory reads again, without a change to the transcripts', () => {
    const store = openMemStore(projectRoot)!;
    withOffRecordSwitch(jevDir, () => {
      // A file where the trace directory belongs makes every session's trace unreadable: each session counts as off-record until it is gone.
      writeFileSync(join(jevDir, 'off-record-seen'), '');
      // Nothing is indexed: the transcripts hold four sessions (sess-a 3 rows, sess-b 2, sess-c 2, sess-off 1), all left out.
      expect(indexMemSources(store, projectRoot)).toBe(0);
      expect(searchMem(store, projectRoot, { query: 'OFFWORD' })).toEqual([]);
      expect(searchMem(store, projectRoot, { query: 'ECONNREFUSED' })).toEqual([]);

      rmSync(join(jevDir, 'off-record-seen'));
      // The 8 rows of the four sessions (3 + 2 + 2 + 1) come back in one pass.
      expect(indexMemSources(store, projectRoot)).toBe(8);
      expect(searchMem(store, projectRoot, { query: 'OFFWORD' })).toHaveLength(1);
      expect(searchMem(store, projectRoot, { query: 'ECONNREFUSED' })).toHaveLength(1);
    });
    closeStore(store);
  });

  it('does not index again a session that stays off-record while its transcript is unchanged', () => {
    const store = openMemStore(projectRoot)!;
    withOffRecordSwitch(jevDir, () => {
      expect(setOffRecord({ sessionId: 'sess-off', offRecord: true })).toBe(true);
      indexMemSources(store, projectRoot);
      expect(indexMemSources(store, projectRoot)).toBe(0);
    });
    expect(searchMem(store, projectRoot, { query: 'OFFWORD' })).toEqual([]);
    closeStore(store);
  });
});

describe('mem tools through the server bound to a directory', () => {
  it('takes no project or kind argument: the index is the project of the session', () => {
    const searchTool = createMemTools().find((tool) => tool.name === 'mem_search')!;
    expect(Object.keys(searchTool.schema)).not.toContain('project');
    expect(Object.keys(searchTool.schema)).not.toContain('kind');
  });

  it('reads the transcripts of the session directory when bound to it, not those of the host', async () => {
    const sessionDir = tempDirUnderHome('omc-mem-session-');
    execFileSync('git', ['init', '-q', sessionDir]);
    const root = resolveToWorktreeRoot(sessionDir);
    writeProjectTranscript(root, 'session.jsonl', [rowIn(root, 'SESSIONWORD from the bound session')]);
    const result = await memTools(sessionDir).mem_search.handler({ query: 'SESSIONWORD' }, {});
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('SESSIONWORD from the bound session');
  });

  it('never returns a row of another project from a shared index, by search, timeline or get', async () => {
    const alpha = tempDirUnderHome('omc-mem-alpha-');
    const beta = tempDirUnderHome('omc-mem-beta-');
    writeProjectTranscript(alpha, 'alpha.jsonl', [rowIn(alpha, 'ALPHAWORD in alpha')]);
    writeProjectTranscript(beta, 'beta.jsonl', [rowIn(beta, 'BETAWORD in beta')]);

    const found = await memTools(alpha).mem_search.handler({ query: 'ALPHAWORD' }, {});
    expect(found.content[0].text).toContain('ALPHAWORD in alpha');
    const [id] = idsOf(found.content[0].text);

    const betaTools = memTools(beta);
    expect((await betaTools.mem_search.handler({ query: 'ALPHAWORD' }, {})).content[0].text).toContain('no rows match');
    expect((await betaTools.mem_get.handler({ ids: [id] }, {})).content[0].text).toContain('not found in the current project');
    expect((await betaTools.mem_timeline.handler({ id }, {})).isError).toBe(true);
    expect((await betaTools.mem_search.handler({ query: 'BETAWORD' }, {})).content[0].text).toContain('BETAWORD in beta');
  });

  it('takes a directory outside git as that directory, not as the project of the host', async () => {
    const host = resolveToWorktreeRoot(process.cwd());
    writeProjectTranscript(host, 'host.jsonl', [rowIn(host, 'HOSTWORD in the host project')]);
    const plain = tempDirUnderHome('omc-mem-plain-');
    writeProjectTranscript(plain, 'plain.jsonl', [rowIn(plain, 'PLAINWORD in the plain directory')]);

    const tools = memTools(plain);
    expect((await tools.mem_search.handler({ query: 'HOSTWORD' }, {})).content[0].text).toContain('no rows match');
    expect((await tools.mem_search.handler({ query: 'PLAINWORD' }, {})).content[0].text).toContain('PLAINWORD in the plain directory');
  });

  it('keeps an observation of another session out of the default ~/.omc of a folder outside git', () => {
    const home = mkdtempSync(join(tmpdir(), 'omc-mem-home-'));
    createdDirs.push(home);
    withHome(home, () => {
      const plain = join(home, 'plain');
      mkdirSync(plain);
      writeProjectTranscript(plain, 'plain.jsonl', [JSON.stringify({
        type: 'user', sessionId: 'sess-own', timestamp: '2026-12-07T08:00:00.000Z', cwd: plain,
        message: { role: 'user', content: 'OWNWORD in the plain folder' },
      })]);
      const store = openMemStore(plain)!;
      indexMemSources(store, plain);
      upsert(store, 'observation', eventsRefOf(plain), [
        { key: 'obsown00001', pos: 1, text: 'OBSWORD of the own session', created: Date.now(), session: 'sess-own' },
        { key: 'obsforeign1', pos: 1, text: 'OBSWORD of a foreign session', created: Date.now(), session: 'sess-foreign' },
      ]);
      expect(getMem(store, plain, 'obsown00001')?.text).toBe('OBSWORD of the own session');
      expect(getMem(store, plain, 'obsforeign1')).toBeNull();
      closeStore(store);
    });
  });

  it('finds the default ~/.omc of a home that is a git repository reached through a symlink', () => {
    const parent = mkdtempSync(join(tmpdir(), 'omc-mem-link-'));
    createdDirs.push(parent);
    const real = join(parent, 'real');
    const link = join(parent, 'home');
    mkdirSync(real);
    symlinkSync(real, link);
    execFileSync('git', ['init', '-q', real]);
    withHome(link, () => {
      writeProjectTranscript(real, 'real.jsonl', [JSON.stringify({
        type: 'user', sessionId: 'sess-own', timestamp: '2026-12-07T08:00:00.000Z', cwd: real,
        message: { role: 'user', content: 'OWNWORD in the home repository' },
      })]);
      const store = openMemStore(real)!;
      indexMemSources(store, real);
      upsert(store, 'observation', eventsRefOf(real), [
        { key: 'obsforeign2', pos: 1, text: 'OBSWORD of a foreign session', created: Date.now(), session: 'sess-foreign' },
      ]);
      expect(getMem(store, real, 'obsforeign2')).toBeNull();
      closeStore(store);
    });
  });

  it('lets a linked worktree search the history of its main repository', async () => {
    const main = tempDirUnderHome('omc-mem-main-');
    execFileSync('git', ['init', '-q', main]);
    execFileSync('git', ['-C', main, '-c', 'user.name=omc', '-c', 'user.email=omc@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init']);
    const worktree = tempDirUnderHome('omc-mem-linked-');
    execFileSync('git', ['-C', main, 'worktree', 'add', '-q', worktree, '-b', 'omc-mem-linked']);
    const mainRoot = resolveToWorktreeRoot(main);
    writeProjectTranscript(mainRoot, 'main.jsonl', [rowIn(mainRoot, 'MAINWORD from the main repository')]);

    const found = await memTools(resolveToWorktreeRoot(worktree)).mem_search.handler({ query: 'MAINWORD' }, {});
    expect(found.content[0].text).toContain('MAINWORD from the main repository');
  });

  it('returns distinct rows when one long row holds most of the matching chunks', async () => {
    const long = rowIn(projectRoot, 'needle '.repeat(40_000));
    const shorts = [1, 2, 3, 4].map((i) => rowIn(projectRoot, `needle short ${i}`, `2026-12-08T0${i}:00:00.000Z`));
    writeFileSync(join(transcriptDir, 'long.jsonl'), [long, ...shorts].join('\n') + '\n');
    const found = await memTools(projectRoot).mem_search.handler({ query: 'needle', limit: 3 }, {});
    expect(idsOf(found.content[0].text)).toHaveLength(3);
  });
});

describe('mem-search: the events of the memory location under OMC_MEMORY=1', () => {
  beforeEach(() => {
    // The memory location of a repository is its own .omc, where the observer writes the events: no state directory is set.
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_OBSERVATIONS', '1');
    vi.stubEnv('OMC_STATE_DIR', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** Stores one observation in the events database under `omcRoot`, as the observer does, and returns its row id. */
  function storeObservation(omcRoot: string, title: string): number {
    const db = openEvents(omcRoot, { create: true })!;
    try {
      return insertObservation(db, 'sess-obs', Date.UTC(2026, 11, 21, 9), { type: 'decision', title, narrative: 'n', files: 'src/x.ts', concepts: 'x' });
    } finally {
      closeEvents(db);
    }
  }

  /** A git repository with one linked worktree. */
  function repositoryWithWorktree(): { main: string; worktree: string } {
    const main = tempDirUnderHome('omc-mem-obs-main-');
    execFileSync('git', ['init', '-q', main]);
    execFileSync('git', ['-C', main, '-c', 'user.name=omc', '-c', 'user.email=omc@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init']);
    const worktree = tempDirUnderHome('omc-mem-obs-linked-');
    execFileSync('git', ['-C', main, 'worktree', 'add', '-q', worktree, '-b', 'omc-mem-obs-linked']);
    return { main, worktree };
  }

  it('finds an observation of the repository memory from a linked worktree, under the row id the hooks write', async () => {
    const { main, worktree } = repositoryWithWorktree();
    // The observer writes to the memory location of the main worktree; the hook names each row from that same database path.
    const root = await memoryOmcRoot(main);
    const rowId = storeObservation(root!, 'OBSWORD chosen for the cache');

    expect(await memoryOmcRoot(worktree)).toBe(root);
    const found = await memTools(worktree).mem_search.handler({ query: 'OBSWORD', layer: 'observation' }, {});
    expect(found.isError).toBeFalsy();
    expect(found.content[0].text).toContain('OBSWORD chosen for the cache');
    expect(idsOf(found.content[0].text)).toEqual([memRowId('observation', eventsDbPath(root!), rowId)]);
  });

  it('names the same row id through a symlink to the linked worktree', async () => {
    const { main, worktree } = repositoryWithWorktree();
    const link = join(tempDirUnderHome('omc-mem-obs-link-'), 'worktree');
    symlinkSync(worktree, link);
    const root = await memoryOmcRoot(main);
    const rowId = storeObservation(root!, 'LINKWORD observed through a link');

    expect(await memoryOmcRoot(link)).toBe(root);
    const found = await memTools(link).mem_search.handler({ query: 'LINKWORD', layer: 'observation' }, {});
    expect(idsOf(found.content[0].text)).toEqual([memRowId('observation', eventsDbPath(root!), rowId)]);
  });

  it('finds a summary of the repository memory from a linked worktree, when its checkout is the worktree', async () => {
    const { main, worktree } = repositoryWithWorktree();
    const db = openEvents((await memoryOmcRoot(main))!, { create: true })!;
    try {
      insertSummary(db, 'sess-sum', Date.parse('2026-12-04T08:00:00.000Z'), {
        investigated: '',
        learned: '',
        completed: '',
        notes: 'SUMWORD of the linked worktree',
      }, realpathSync.native(worktree));
    } finally {
      closeEvents(db);
    }

    const found = await memTools(worktree).mem_search.handler({ query: 'SUMWORD', layer: 'summary' }, {});
    expect(found.content[0].text).toContain('SUMWORD of the linked worktree');
  });

  it('leaves out the rows of an events database that is no longer the memory location', async () => {
    const { main, worktree } = repositoryWithWorktree();
    const checkout = realpathSync.native(worktree);
    // Before OMC_MEMORY=1 the worktree kept its events in its own .omc, and the index holds their rows under that database.
    vi.stubEnv('OMC_MEMORY', '0');
    storeObservation(getOmcRoot(worktree), 'STALEWORD observed in the worktree');
    const stale = openEvents(getOmcRoot(worktree), { create: true })!;
    try {
      insertSummary(stale, 'sess-same', Date.parse('2026-12-04T08:00:00.000Z'), { investigated: '', learned: '', completed: '', notes: 'STALESUM of the worktree' }, checkout);
    } finally {
      closeEvents(stale);
    }
    const store = openMemStore(worktree)!;
    try {
      indexMemSources(store, worktree);
      expect(searchMem(store, worktree, { query: 'STALEWORD', kind: 'observation' })).toHaveLength(1);
      expect(searchMem(store, worktree, { query: 'STALESUM', kind: 'summary' })).toHaveLength(1);

      // Under OMC_MEMORY=1 the memory location is the .omc of the main worktree, another database with its own rows.
      vi.stubEnv('OMC_MEMORY', '1');
      const memoryRoot = (await memoryOmcRoot(main))!;
      storeObservation(memoryRoot, 'CURRENTWORD observed in the memory location');
      const current = openEvents(memoryRoot, { create: true })!;
      try {
        insertSummary(current, 'sess-same', Date.parse('2026-12-04T09:00:00.000Z'), { investigated: '', learned: '', completed: '', notes: 'CURRENTSUM of the memory location' }, checkout);
      } finally {
        closeEvents(current);
      }
      indexMemSources(store, worktree);

      expect(searchMem(store, worktree, { query: 'STALEWORD', kind: 'observation' })).toEqual([]);
      expect(searchMem(store, worktree, { query: 'STALESUM', kind: 'summary' })).toEqual([]);
      expect(searchMem(store, worktree, { query: 'CURRENTWORD', kind: 'observation' })).toHaveLength(1);
      expect(searchMem(store, worktree, { query: 'CURRENTSUM', kind: 'summary' })).toHaveLength(1);
    } finally {
      closeStore(store);
    }
  });

  it('reads no events from a directory whose memory location is refused', async () => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-mem-refused-')));
    createdDirs.push(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    // The events of the home directory sit in its default state root, which a refused memory location does not read.
    storeObservation(getOmcRoot(home), 'REFUSEDWORD observed in the home directory');
    expect(await memoryOmcRoot(home)).toBeNull();

    const store = openMemStore(home)!;
    try {
      indexMemSources(store, home);
      expect(searchMem(store, home, { query: 'REFUSEDWORD', kind: 'observation' })).toEqual([]);
    } finally {
      closeStore(store);
    }
    const found = await memTools(home).mem_search.handler({ query: 'REFUSEDWORD', layer: 'observation' }, {});
    expect(found.content[0].text).toContain('no rows match');
  });
});
