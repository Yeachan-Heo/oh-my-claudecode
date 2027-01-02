/**
 * Load measurements for the shared memory library: how long the prompt hook, a session start and a subagent start take with many approved entries, how long a
 * search takes (and, with vectors, how long the index build, an index refresh without vectors and a whole search after a
 * change take), how long a save takes while several processes write to the same library, and how large the standalone
 * server's tools/list answer is.
 * Every run uses its own temporary HOME and OMC_HOME, and inherited OMC_* and CLAUDE_* settings are removed, so no memory
 * of the user is read or written and no setting of the user changes the numbers.
 *
 * The full measurement is started by hand: node --import tsx tests/memory-compare/load.ts
 * The report also gives the rows of the measurement plan's thresholds that a run decides from its own numbers (thresholdChecksOf).
 * The small run in load.test.ts checks that each saved entry is stored and approved exactly once, and that the search finds
 * the seeded entries without a failed scope. It asserts no timing.
 */

import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { approveGlobalEntry, isGlobalApproved } from '../../src/features/memory/approvals.js';
import { listEntries, readEntry } from '../../src/features/memory/entries.js';
import { globalWikiOf } from '../../src/features/memory/global.js';
import { memoryEgress } from '../../src/lib/external-policy.js';
import { subagentRulesText, taskDecisionsText } from '../../src/hooks/memory-context/index.js';
import { recallDeterministic, sessionStartMemory } from '../../src/hooks/memory-recall/bridge.js';
import { searchGlobalLibrary } from '../../src/hooks/wiki/memory-index.js';
import { type GlobalWiki, updateIndexUnsafe, withWikiLock, writePageUnsafe } from '../../src/hooks/wiki/storage.js';
import { WIKI_SCHEMA_VERSION, type WikiPage } from '../../src/hooks/wiki/types.js';
import { memorySaveTool } from '../../src/tools/memory-save.js';
import { recallSearchReply } from '../../src/tools/recall-tools.js';
import { clearWorktreeCache } from '../../src/lib/worktree-paths.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC = join(REPO_ROOT, 'src');
// The tsx loader is named by its absolute URL, so a child process can run from the folder of its project.
const TSX_LOADER = pathToFileURL(createRequire(join(REPO_ROOT, 'package.json')).resolve('tsx/esm')).href;
// Every word but the topic is a stop word, so the hook sees a full share of the words of the seed entries.
const HOOK_PROMPT = 'Which deploy checklist do we use?';
const RECALL_QUERY = 'deploy checklist';
const CREATED = '2027-01-01T00:00:00.000Z';
const SERVER_TIMEOUT_MS = 120_000;
const WRITER_TIMEOUT_MS = 1_800_000;
/** Inherited settings with these prefixes are removed for a run, so only the run's own settings apply. */
const INHERITED_SETTING = /^(OMC|CLAUDE)_/;
/** Model name sent to the stand-in embedding endpoint, which answers any model name. */
const STANDIN_MODEL = 'load-stand-in';
/** Length of the vectors of the stand-in embedding endpoint. */
const STANDIN_DIMENSIONS = 16;
/** Hits per search: the default of recall_search. */
const RECALL_LIMIT = 5;
/** Removal of a run folder; Windows can hold a file of a child process for a moment, so removal is retried. */
const REMOVE_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 200 } as const;
/** Library size from which no search may name a failed scope: a threshold row of the measurement plan. */
const SCOPE_ERROR_LIBRARY_SIZE = 5000;

export interface LoadOptions {
  /** Approved entries in the library before the writes; one library per size and vector setting. */
  sizes: number[];
  /** Vector settings, one run per value: false is keyword search only, true adds vectors from a local stand-in endpoint. */
  vectors: boolean[];
  /** Processes that save to the library at the same time; one run per count. */
  writers: number[];
  /** Saves made by each process. */
  writesPerWriter: number;
  /** Calls timed per size for each moment: the prompt hook, the session start and the subagent start. */
  hookSamples: number;
  /** recall_search calls timed per size and program. */
  searchSamples: number;
  /** Measures the tools/list answer of the standalone server, in two tool sets. */
  toolsList: boolean;
}

/** A memory program as the load run measures it: one search from a project, answered with the text of its reply. */
export interface SearchProgram {
  name: string;
  /** Resolves with the reply text. Rejects when the program fails the search, so a failure never counts as a result. */
  search: (project: string, query: string) => Promise<string>;
  /** Hits in one reply of this program, counted from the reply format of the participant. */
  countHits: (reply: string) => number;
}

/** The full measurement, run by hand. */
export const FULL_LOAD: LoadOptions = {
  sizes: [100, 1000, 5000],
  vectors: [false, true],
  writers: [6, 20],
  writesPerWriter: 10,
  hookSamples: 20,
  searchSamples: 20,
  toolsList: true,
};

/** Milliseconds; nearest rank, with one decimal. All are null when nothing was measured. */
export interface Timing {
  median: number | null;
  p90: number | null;
  p95: number | null;
  max: number | null;
}

/** Texts sent to a model by fetch in this process: the requests made and the items of their bodies. */
export interface ModelTraffic {
  requests: number;
  texts: number;
}

export interface WriteRun {
  writers: number;
  writesPerWriter: number;
  attempted: number;
  /** Saves that returned and were approved. */
  saved: number;
  /** Saves that failed. Their messages are not kept: they may carry entry text. */
  errors: number;
  /** Time of the whole save: memory_save, the read back and the approval. */
  callMs: Timing;
  entriesBefore: number;
  entriesAfter: number;
  /** Saved entries that are not in the library exactly once. */
  missing: number;
  /** Titles that the library holds more than once. */
  duplicates: number;
  /** Saved entries that the library does not approve with their current text. */
  unapproved: number;
}

/** Search times of one program over the library of a size, with the counts of its replies. */
export interface SearchReport {
  program: string;
  samples: number;
  ms: Timing;
  /** The fewest hits of one reply: a sample that finds nothing shows here. */
  hits: number;
  /** Whether a reply names a failed scope (scope_errors). */
  scopeErrors: boolean;
  modelTraffic: ModelTraffic;
}

/** Vector index work of the library: time and texts sent to the endpoint. Each count includes the query text of its search. */
export interface EmbedReport {
  buildMs: number;
  buildTexts: number;
  /** Search without vectors after one page changed: it sends no request to the endpoint. It checks the state of every page, reads and parses every page, rewrites the whole library index in one transaction, and ranks the query by words. The page write is not included. */
  updateTransactionMs: number;
  /** Whole search after one more page changed: the index refresh of that page, its vector, the query vector and the ranking. */
  updateMs: number;
  updateTexts: number;
}

/** Calls of one hook moment over the library of a size: the time of each call and the calls that injected text. */
export interface HookReport {
  samples: number;
  injected: number;
  ms: Timing;
  modelTraffic: ModelTraffic;
}

export interface SizeReport {
  size: number;
  /** Whether the library had vectors from the stand-in endpoint. */
  vectors: boolean;
  /** Approvals made for the seeded entries, which equal the consents of the library before the writes. */
  consents: number;
  seedMs: number;
  embed: EmbedReport | null;
  hook: HookReport;
  /** The session start: the memory blocks a start shows, timed as the start runs them. */
  start: HookReport;
  /** The subagent start: its rules, then the decisions of the hook prompt, timed as a subagent start runs them. */
  subagent: HookReport;
  search: SearchReport;
  writeRuns: WriteRun[];
}

export interface ToolsListReport {
  variant: string;
  tools: number;
  /** Bytes of the JSON-RPC answer to tools/list, as the server sends it. */
  bytes: number;
}

export interface LoadReport {
  node: string;
  platform: string;
  arch: string;
  /** The options of the run, as given. */
  settings: LoadOptions;
  sizes: SizeReport[];
  toolsList: ToolsListReport[];
  /** The rows of the thresholds that this run decides; see thresholdChecksOf. */
  thresholds: ThresholdCheck[];
}

/** One row of the thresholds that a run decides from its own numbers, and whether the run meets it. */
export interface ThresholdCheck {
  rule: 'writes-stored-once' | 'no-scope-errors';
  size: number;
  vectors: boolean;
  /** Writers of a write run; null for a search row. */
  writers: number | null;
  passed: boolean;
}

interface WriterReport {
  writer: string;
  saved: string[];
  callMs: number[];
  errors: string[];
}

/** Child process that saves its entries to the library named by PROJECT_DIR and reports each outcome as one JSON line. */
const WRITER_CHILD = `
const { memorySaveTool } = await import(process.env.SAVE_URL);
const { readEntry } = await import(process.env.ENTRIES_URL);
const { globalWikiOf } = await import(process.env.GLOBAL_URL);
const { approveGlobalEntry } = await import(process.env.APPROVALS_URL);
const wiki = globalWikiOf(process.env.PROJECT_DIR);
const writer = process.env.WRITER;
const report = { writer, saved: [], callMs: [], errors: [] };
for (let index = 0; index < Number(process.env.WRITES); index += 1) {
  const title = 'load ' + writer + ' ' + index;
  const started = performance.now();
  try {
    const reply = await memorySaveTool.handler({
      title,
      content: 'Load entry ' + title + '. Written by a concurrent writer.',
      keep_both: true,
      scope: 'global',
      workingDirectory: process.env.PROJECT_DIR,
    });
    const text = reply.content.map((part) => part.text ?? '').join('');
    if (reply.isError === true) throw new Error(text);
    const saved = JSON.parse(text);
    if (saved.status !== 'saved' || typeof saved.id !== 'string') throw new Error('memory_save did not save ' + title + ': ' + text);
    const entry = readEntry(wiki, saved.id);
    if (entry === null) throw new Error('entry ' + saved.id + ' does not read back');
    approveGlobalEntry(saved.id, entry.sha256);
    report.saved.push(title);
    report.callMs.push(performance.now() - started);
  } catch (error) {
    report.errors.push(error instanceof Error ? error.message : String(error));
  }
}
process.stdout.write(JSON.stringify(report) + '\\n');
`;

/** Nearest-rank percentile of a sorted list, in milliseconds with one decimal; null for an empty list. */
function nearestRank(sorted: number[], fraction: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(fraction * sorted.length)));
  return Math.round((sorted[rank - 1] as number) * 10) / 10;
}

/** Median, 90th and 95th percentile, and maximum of measured times. */
export function timingOf(values: number[]): Timing {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    median: nearestRank(sorted, 0.5),
    p90: nearestRank(sorted, 0.9),
    p95: nearestRank(sorted, 0.95),
    max: nearestRank(sorted, 1),
  };
}

/**
 * The rows of the thresholds that a run decides from its own numbers: every save of every write run is stored and approved once, with no
 * error, and no search of a library of SCOPE_ERROR_LIBRARY_SIZE entries or more names a failed scope. The search time against the other
 * system is not decided here, and the start and the subagent have no row.
 */
export function thresholdChecksOf(sizes: SizeReport[]): ThresholdCheck[] {
  const checks: ThresholdCheck[] = [];
  for (const size of sizes) {
    for (const run of size.writeRuns) {
      checks.push({
        rule: 'writes-stored-once',
        size: size.size,
        vectors: size.vectors,
        writers: run.writers,
        passed:
          run.errors === 0 &&
          run.saved === run.attempted &&
          run.entriesAfter - run.entriesBefore === run.saved &&
          run.missing === 0 &&
          run.duplicates === 0 &&
          run.unapproved === 0,
      });
    }
    if (size.size >= SCOPE_ERROR_LIBRARY_SIZE) {
      checks.push({ rule: 'no-scope-errors', size: size.size, vectors: size.vectors, writers: null, passed: !size.search.scopeErrors });
    }
  }
  return checks;
}

/** Texts in a JSON request body: the items of its `input`, `texts` or `messages` array, or 1 for a string `input`. */
export function textsIn(body: unknown): number {
  if (typeof body !== 'string') return 0;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return 0;
  }
  if (typeof parsed !== 'object' || parsed === null) return 0;
  for (const key of ['input', 'texts', 'messages']) {
    const value = (parsed as Record<string, unknown>)[key];
    if (Array.isArray(value)) return value.length;
    if (typeof value === 'string') return 1;
  }
  return 0;
}

/** Runs work and counts the requests it sends through fetch, and the texts in their bodies. */
async function countModelTraffic<T>(work: () => Promise<T>): Promise<{ value: T; traffic: ModelTraffic }> {
  const traffic: ModelTraffic = { requests: 0, texts: 0 };
  const original = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    traffic.requests += 1;
    traffic.texts += textsIn(init?.body);
    return original(input, init);
  };
  try {
    return { value: await work(), traffic };
  } finally {
    globalThis.fetch = original;
  }
}

/** Makes process.env the environment of a run: inherited OMC_* and CLAUDE_* settings are removed and the given ones set. */
function enterEnv(values: Record<string, string>): () => void {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (INHERITED_SETTING.test(key)) delete process.env[key];
  }
  Object.assign(process.env, values);
  return () => {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, saved);
  };
}

/** The settings of a run in dir: a home and an OMC_HOME of its own, the memory switch and the recall switch on. With embedUrl, vectors come from that endpoint. */
function runEnv(dir: string, embedUrl: string | null): Record<string, string> {
  const home = join(dir, 'home');
  return {
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    OMC_HOME: join(dir, 'omc'),
    OMC_MEMORY: '1',
    OMC_MEMORY_RECALL: 'on',
    ...(embedUrl === null ? {} : { OMC_EMBED_URL: embedUrl, OMC_EMBED_MODEL: STANDIN_MODEL }),
  };
}

function moduleUrl(file: string): string {
  return pathToFileURL(join(SRC, file)).href;
}

function seedFilename(index: number): string {
  return `seed-${String(index).padStart(6, '0')}.md`;
}

function seedText(index: number): string {
  return `Seed entry ${index}: the deploy checklist, step ${index}.`;
}

/** The text of a seed page after a change. */
function revisedText(index: number): string {
  return `Seed entry ${index}: the deploy checklist, revised.`;
}

/**
 * One query per search sample, each naming a different seed entry of a library of `size` entries, so that every search
 * finds a seed and no two searches repeat each other.
 */
export function seedQueries(size: number, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `deploy checklist step ${Math.floor((index * size) / count)}`);
}

/** A page of the seed set, with the given text. */
function seedPage(index: number, content: string): WikiPage {
  return {
    filename: seedFilename(index),
    content,
    frontmatter: {
      title: `Seed ${index}`,
      tags: ['seed'],
      created: CREATED,
      updated: CREATED,
      sources: [],
      links: [],
      category: 'decision',
      confidence: 'high',
      schemaVersion: WIKI_SCHEMA_VERSION,
    },
  };
}

/** Approves the seed page of index with its current text. */
function approveSeed(wiki: GlobalWiki, index: number): void {
  const id = seedFilename(index);
  const entry = readEntry(wiki, id);
  if (entry === null) throw new Error(`seed entry ${id} does not read back`);
  approveGlobalEntry(id, entry.sha256);
}

/** Writes `count` entries under one lock and one index update, then approves each. Returns the number of approvals. */
function seedLibrary(wiki: GlobalWiki, count: number): number {
  withWikiLock(wiki, () => {
    for (let index = 0; index < count; index += 1) {
      writePageUnsafe(wiki, seedPage(index, seedText(index)), { op: 'create' });
    }
    updateIndexUnsafe(wiki);
  });
  for (let index = 0; index < count; index += 1) approveSeed(wiki, index);
  return count;
}

/** One process that saves `writes` entries to the library of project, and reports each outcome. */
function runWriter(project: string, writer: string, writes: number): Promise<WriterReport> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ['--import', TSX_LOADER, '--input-type=module', '-e', WRITER_CHILD], {
      cwd: project,
      env: {
        ...process.env,
        SAVE_URL: moduleUrl('tools/memory-save.ts'),
        ENTRIES_URL: moduleUrl('features/memory/entries.ts'),
        GLOBAL_URL: moduleUrl('features/memory/global.ts'),
        APPROVALS_URL: moduleUrl('features/memory/approvals.ts'),
        PROJECT_DIR: project,
        WRITER: writer,
        WRITES: String(writes),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill(), WRITER_TIMEOUT_MS);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`writer ${writer} exited with ${code}: ${stderr}`));
        return;
      }
      try {
        resolvePromise(JSON.parse(stdout.trim()) as WriterReport);
      } catch (error) {
        reject(error);
      }
    });
  });
}

/** Starts `writers` processes at once, each saving `writesPerWriter` entries, and checks that every saved entry is stored and approved once. */
async function runWriters(project: string, wiki: GlobalWiki, writers: number, writesPerWriter: number): Promise<WriteRun> {
  const entriesBefore = listEntries(wiki).length;
  // Every writer ends before this returns, so no writer process is left in the run folder when it is removed.
  const outcomes = await Promise.allSettled(
    Array.from({ length: writers }, (_, index) => runWriter(project, `${writers}w${index}`, writesPerWriter)),
  );
  const failed = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
  if (failed !== undefined) throw failed.reason;
  const reports = outcomes.flatMap((outcome) => (outcome.status === 'fulfilled' ? [outcome.value] : []));
  const saved = reports.flatMap((report) => report.saved);
  const savedTitles = new Set(saved);
  const entries = listEntries(wiki);
  const counts = new Map<string, number>();
  for (const entry of entries) counts.set(entry.title, (counts.get(entry.title) ?? 0) + 1);
  return {
    writers,
    writesPerWriter,
    attempted: writers * writesPerWriter,
    saved: saved.length,
    errors: reports.reduce((count, report) => count + report.errors.length, 0),
    callMs: timingOf(reports.flatMap((report) => report.callMs)),
    entriesBefore,
    entriesAfter: entries.length,
    missing: saved.filter((title) => counts.get(title) !== 1).length,
    duplicates: [...counts.values()].filter((count) => count > 1).length,
    unapproved: entries.filter((entry) => savedTitles.has(entry.title) && !isGlobalApproved(entry.id, entry.sha256)).length,
  };
}

/** Times `samples` calls of one moment; `call` resolves true when the call injected text. Counts the model traffic of the calls. */
async function timeMoment(samples: number, call: (index: number) => Promise<boolean>): Promise<HookReport> {
  const ms: number[] = [];
  let injected = 0;
  const { traffic } = await countModelTraffic(async () => {
    for (let index = 0; index < samples; index += 1) {
      const started = performance.now();
      const injects = await call(index);
      ms.push(performance.now() - started);
      if (injects) injected += 1;
    }
  });
  return { samples, injected, ms: timingOf(ms), modelTraffic: traffic };
}

/** Times the prompt hook's synchronous part, as the hook runs it on every prompt. */
function timeHook(project: string, samples: number): Promise<HookReport> {
  return timeMoment(samples, async (index) => {
    const context = await recallDeterministic({ cwd: project, sessionId: `load-session-${index}`, prompt: HOOK_PROMPT });
    return context !== null;
  });
}

/** Times the session start as the SessionStart hook gets its memory blocks. Nothing is committed as shown, so every sample composes the whole start. */
function timeStart(project: string, samples: number): Promise<HookReport> {
  return timeMoment(samples, async (index) => {
    const start = await sessionStartMemory({ cwd: project, sessionId: `load-start-${index}`, source: 'startup' });
    return start !== null && start.blocks.length > 0;
  });
}

/** Times the subagent start: its rules, then the decisions that match the hook prompt. */
function timeSubagent(project: string, samples: number): Promise<HookReport> {
  return timeMoment(samples, async () => {
    const rules = await subagentRulesText({ cwd: project });
    const decisions = await taskDecisionsText({ cwd: project, task: HOOK_PROMPT });
    return rules !== null || decisions !== null;
  });
}

/** Hits in a recall_search reply: one row of `[n] scope=` per hit. */
export function recallRowHits(reply: string): number {
  return (reply.match(/^\[\d+\] scope=/gm) ?? []).length;
}

/** The OMC program: the recall_search tool with its default scopes. A failed reply rejects. */
export const OMC_PROGRAM: SearchProgram = {
  name: 'omc',
  search: async (project, query) => {
    const reply = await recallSearchReply({ query, workingDirectory: project });
    const text = reply.content.map((part) => part.text ?? '').join('\n');
    if (reply.isError === true) throw new Error(`recall_search failed: ${text}`);
    return text;
  },
  countHits: recallRowHits,
};

/** Times one search per query of the program from the project, and counts the hits and scope errors of its replies. */
export async function timeSearches(program: SearchProgram, project: string, queries: readonly string[]): Promise<SearchReport> {
  const ms: number[] = [];
  let hits = Number.POSITIVE_INFINITY;
  let scopeErrors = false;
  const { traffic } = await countModelTraffic(async () => {
    for (const query of queries) {
      const started = performance.now();
      const text = await program.search(project, query);
      ms.push(performance.now() - started);
      hits = Math.min(hits, program.countHits(text));
      if (text.includes('scope_errors')) scopeErrors = true;
    }
  });
  return {
    program: program.name,
    samples: queries.length,
    ms: timingOf(ms),
    hits: Number.isFinite(hits) ? hits : 0,
    scopeErrors,
    modelTraffic: traffic,
  };
}

interface EmbedStandIn {
  url: string;
  traffic: () => ModelTraffic;
  close: () => Promise<void>;
}

/** A vector of STANDIN_DIMENSIONS values from the sha256 of a text: the same text always gets the same vector. */
function standInVector(text: string): number[] {
  const digest = createHash('sha256').update(text).digest();
  return Array.from({ length: STANDIN_DIMENSIONS }, (_, index) => ((digest[index] ?? 0) / 255) * 2 - 1);
}

/**
 * A local stand-in for the embedding endpoint: it answers one vector per input text and counts the requests and texts it
 * receives. The measured numbers are the library's calls to the endpoint; no model runs here.
 */
async function startEmbedStandIn(): Promise<EmbedStandIn> {
  const traffic: ModelTraffic = { requests: 0, texts: 0 };
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      body += chunk;
    });
    request.on('end', () => {
      let inputs: string[];
      try {
        const parsed = JSON.parse(body) as { input?: unknown };
        if (request.method !== 'POST' || request.url !== '/v1/embeddings' || !Array.isArray(parsed.input)) {
          throw new Error('not an embeddings request');
        }
        inputs = parsed.input.map(String);
      } catch {
        response.writeHead(400).end();
        return;
      }
      traffic.requests += 1;
      traffic.texts += inputs.length;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: inputs.map((text, index) => ({ index, embedding: standInVector(text) })) }));
    });
  });
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', () => resolvePromise()));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('stand-in endpoint has no port');
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    traffic: () => ({ ...traffic }),
    close: () =>
      new Promise<void>((resolvePromise) => {
        server.closeAllConnections();
        server.close(() => resolvePromise());
      }),
  };
}

/** Writes the revised text of seed page index under the wiki lock, and approves the page with its new checksum. */
function changeSeedPage(wiki: GlobalWiki, index: number): void {
  withWikiLock(wiki, () => {
    writePageUnsafe(wiki, seedPage(index, revisedText(index)), { op: 'update' });
    updateIndexUnsafe(wiki);
  });
  // The change gives the page a new checksum: it is approved again, so that the hook and the search still see it.
  approveSeed(wiki, index);
}

/**
 * Builds the library's vector index with the stand-in, then changes two seed pages and searches after each change: the time and
 * the texts sent to the endpoint of each step. A search that returns no result, or whose vectors are paused, fails the run.
 * The refresh after the first change is a search without vectors; an untimed search then fills that page's vector, so the timed
 * search after the second change sends the vector of that page and the query only.
 */
async function timeVectorIndex(wiki: GlobalWiki, project: string, standIn: EmbedStandIn): Promise<EmbedReport> {
  const egress = memoryEgress(project, project);
  const search = async (localOnly: boolean): Promise<{ ms: number; texts: number }> => {
    const before = standIn.traffic().texts;
    const started = performance.now();
    const result = await searchGlobalLibrary(RECALL_QUERY, { egress, limit: RECALL_LIMIT, localOnly });
    const ms = performance.now() - started;
    if (result === null) throw new Error('library search returned no result');
    if (result.vectorPaused) throw new Error('library vectors are paused: the stand-in endpoint did not serve the index');
    return { ms: Math.round(ms), texts: standIn.traffic().texts - before };
  };
  const build = await search(false);
  changeSeedPage(wiki, 0);
  const refresh = await search(true);
  await search(false);
  changeSeedPage(wiki, 1);
  const update = await search(false);
  return {
    buildMs: build.ms,
    buildTexts: build.texts,
    updateTransactionMs: refresh.ms,
    updateMs: update.ms,
    updateTexts: update.texts,
  };
}

async function runSize(size: number, vectors: boolean, options: LoadOptions, dir: string): Promise<SizeReport> {
  const project = join(dir, 'project');
  mkdirSync(project, { recursive: true });
  // A git checkout is a project for memory_save, as in a session of a user.
  execFileSync('git', ['init', '-q'], { cwd: project });
  mkdirSync(join(dir, 'home'), { recursive: true });
  const standIn = vectors ? await startEmbedStandIn() : null;
  const restore = enterEnv(runEnv(dir, standIn?.url ?? null));
  const originalCwd = process.cwd();
  try {
    // The library takes its scopes from the process folder, which must be the project of the run.
    process.chdir(project);
    clearWorktreeCache();
    const wiki = globalWikiOf(project);
    const seedStarted = performance.now();
    const consents = seedLibrary(wiki, size);
    const seedMs = Math.round(performance.now() - seedStarted);
    const embed = standIn === null ? null : await timeVectorIndex(wiki, project, standIn);
    const search = await timeSearches(OMC_PROGRAM, project, seedQueries(size, options.searchSamples));
    const hook = await timeHook(project, options.hookSamples);
    const start = await timeStart(project, options.hookSamples);
    const subagent = await timeSubagent(project, options.hookSamples);
    const writeRuns: WriteRun[] = [];
    for (const writers of options.writers) {
      writeRuns.push(await runWriters(project, wiki, writers, options.writesPerWriter));
    }
    return { size, vectors, consents, seedMs, embed, hook, start, subagent, search, writeRuns };
  } finally {
    process.chdir(originalCwd);
    clearWorktreeCache();
    restore();
    await standIn?.close();
  }
}

/** The tool sets whose tools/list answer is measured: every tool, and the memory group only (OMC_ONLY_TOOLS). */
const TOOLS_VARIANTS: Array<{ variant: string; env: Record<string, string> }> = [
  { variant: 'default', env: {} },
  { variant: 'memory-only', env: { OMC_ONLY_TOOLS: 'memory' } },
];

/** Starts the standalone server, asks it for tools/list over stdio and returns the tool count and the answer's bytes. */
function toolsListOf(env: Record<string, string>, cwd: string): Promise<{ tools: number; bytes: number }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ['--import', TSX_LOADER, join(SRC, 'mcp', 'standalone-server.ts')], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buffer = '';
    let stderr = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      reject(error);
    };
    const done = (result: { tools: number; bytes: number }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      resolvePromise(result);
    };
    timer = setTimeout(() => fail(new Error(`standalone server did not answer tools/list: ${stderr}`)), SERVER_TIMEOUT_MS);
    const send = (message: Record<string, unknown>): void => {
      child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    };
    child.stdin?.on('error', fail);
    child.on('error', fail);
    child.on('exit', (code) => fail(new Error(`standalone server exited with ${code}: ${stderr}`)));
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
        if (line === '') continue;
        let message: { id?: number; result?: { tools?: unknown[] }; error?: unknown };
        try {
          message = JSON.parse(line) as typeof message;
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        if (message.error !== undefined) {
          fail(new Error(`standalone server answered an error: ${JSON.stringify(message.error)}`));
          return;
        }
        if (message.id === 1) {
          send({ method: 'notifications/initialized' });
          send({ id: 2, method: 'tools/list', params: {} });
        } else if (message.id === 2) {
          const tools = message.result?.tools;
          if (!Array.isArray(tools)) {
            fail(new Error('tools/list answer has no tools array'));
            return;
          }
          done({ tools: tools.length, bytes: Buffer.byteLength(line, 'utf8') });
        }
      }
    });
    send({
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'memory-compare', version: '1' } },
    });
  });
}

async function runToolsList(base: string): Promise<ToolsListReport[]> {
  const dir = join(base, 'tools');
  const project = join(dir, 'project');
  mkdirSync(project, { recursive: true });
  mkdirSync(join(dir, 'home'), { recursive: true });
  const restore = enterEnv(runEnv(dir, null));
  try {
    const reports: ToolsListReport[] = [];
    for (const { variant, env } of TOOLS_VARIANTS) {
      reports.push({ variant, ...(await toolsListOf(env, project)) });
    }
    return reports;
  } finally {
    restore();
  }
}

/** Runs the measurement in a temporary directory that is removed afterwards. */
export async function runLoad(options: LoadOptions): Promise<LoadReport> {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-load-')));
  try {
    const sizes: SizeReport[] = [];
    for (const size of options.sizes) {
      for (const vectors of options.vectors) {
        sizes.push(await runSize(size, vectors, options, join(base, `size-${size}-${vectors ? 'vectors' : 'keyword'}`)));
      }
    }
    const toolsList = options.toolsList ? await runToolsList(base) : [];
    return {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      settings: options,
      sizes,
      toolsList,
      thresholds: thresholdChecksOf(sizes),
    };
  } finally {
    rmSync(base, REMOVE_OPTIONS);
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runLoad(FULL_LOAD).then(
    (report) => {
      console.log(JSON.stringify(report, null, 2));
    },
    (error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
}
