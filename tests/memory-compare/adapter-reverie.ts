/**
 * Runs reverie, or a wrapper that serves the same MCP tools, over stdio on a temporary database.
 *
 * Every dataset gets its own database and its own server. Entries are written with memory_write, their created_at is set
 * in the database afterwards (memory_write takes no date), and each search runs memory_recall. The configuration file
 * is a temporary file passed in REVERIE_CONFIG; the database path is passed in REVERIE_DB_PATH and in the config.
 * reverie answers memory_recall with structured candidates; the overlay answers with text lines, and both are read here.
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import Database from 'better-sqlite3';
import { TOP_K } from './metrics.js';
import type { SearchProgram } from './load.js';
import type { CompareDataset, Search, SearchHit } from './run.js';

export type Availability = { ok: true } | { ok: false; reason: string };

/** `default` changes only the embedding and storage settings. `no-forget` also turns off decay, forgetting and supersession. */
export type ReverieVariant = 'default' | 'no-forget';

/** The command that serves the MCP tools over stdio, with the arguments and whether it runs through a shell. */
export interface ServerCommand {
  command: string;
  args: string[];
  shell: boolean;
}

/** Run without a shell, so that stopping the server stops reverie itself. */
export const REVERIE_SERVER: ServerCommand = {
  command: 'reverie',
  args: ['serve'],
  shell: false,
};

/**
 * The memory subtype every entry is written with. reverie looks for conflicts only inside one subtype, so entries
 * written with different subtypes would never replace each other.
 */
const REVERIE_SUBTYPE = 'project';
/** The query of the unscored search run before the scored ones: it loads the model, and matches no fixture entry. */
const WARM_UP_QUERY = 'qzvx wlkrj';
/** A stopped server gets this long to exit after its input closes; only then it is killed. */
const CLOSE_GRACE_MS = 5_000;
const REMOVE_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 200 } as const;
const INTERRUPT_SIGNALS = ['SIGINT', 'SIGTERM'] as const;
/** The start of an overlay line: `- `, an optional date, and then the text. */
const OVERLAY_LINE = /^- (?:\d{4}-\d{2}-\d{2} )?(.*)$/;
const OVERLAY_PREFIX = /^- (?:\d{4}-\d{2}-\d{2} )?/;

const OLLAMA_TAGS_URL = 'http://127.0.0.1:11434/api/tags';
const EMBED_BASE_URL = 'http://127.0.0.1:11434/v1';
const EMBED_MODEL = 'bge-m3';
const EMBED_DIMENSIONS = 1024;
const CALL_TIMEOUT_MS = 120_000;
const STORAGE_QUERY = '?_pragma=busy_timeout(5000)&_pragma=foreign_keys(1)';

const NO_FORGET_SECTIONS = [
  '[memory]',
  'retention_threshold = -1.0',
  'conflict_threshold = 2.0',
  'graph_min_retention_for_expansion = 0.0',
  '',
  '[decay]',
  'temperature = 1000000000.0',
  '',
].join('\n');

/** The configuration file of one variant. Only the listed sections are set; every other setting keeps its default. */
export function configText(variant: ReverieVariant, dbFile: string): string {
  return [
    variant === 'no-forget' ? NO_FORGET_SECTIONS : '',
    '[embedding]',
    'provider = "openai_compat"',
    `base_url = "${EMBED_BASE_URL}"`,
    `model = "${EMBED_MODEL}"`,
    `dimensions = ${EMBED_DIMENSIONS}`,
    '',
    '[storage]',
    `db_path = ${JSON.stringify(`${dbFile}${STORAGE_QUERY}`)}`,
    '',
  ].join('\n');
}

function commandWorks(command: string, args: string[]): Promise<boolean> {
  return new Promise(resolve => {
    execFile(command, args, { timeout: 20_000 }, error => resolve(error === null));
  });
}

/** Whether the local Ollama answers on its address and has the bge-m3 model, with the reason when not. */
export async function ollamaHasModel(): Promise<Availability> {
  const missing = { ok: false as const, reason: 'Ollama does not answer with bge-m3 on the local address' };
  try {
    const response = await fetch(OLLAMA_TAGS_URL, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) return missing;
    const body = (await response.json()) as { models?: Array<{ name?: string }> };
    const found = (body.models ?? []).some(model => (model.name ?? '').startsWith(EMBED_MODEL));
    return found ? { ok: true } : { ok: false, reason: `Ollama has no ${EMBED_MODEL} model` };
  } catch {
    return missing;
  }
}

/** reverie on PATH and Ollama with bge-m3. */
export async function reverieAvailable(): Promise<Availability> {
  if (!(await commandWorks(REVERIE_SERVER.command, ['help']))) {
    return { ok: false, reason: 'reverie is not on PATH' };
  }
  return ollamaHasModel();
}

/**
 * The text reply of the overlay: `no entries` when nothing matches, otherwise the memories, newest first, each as
 * `- YYYY-MM-DD text` (the date is optional). A memory may run over several lines: a line starts a new memory only when it
 * is `- `, an optional date and then the title of an entry of the dataset. The lines carry no score, so their order is the rank.
 */
export function overlayHits(text: string, titles: ReadonlySet<string>): SearchHit[] {
  const reply = text.trim();
  if (reply === 'no entries') return [];
  const memories: string[] = [];
  for (const line of reply.split(/\r?\n/)) {
    const title = OVERLAY_LINE.exec(line)?.[1]?.trim();
    if (title !== undefined && titles.has(title)) {
      memories.push(line);
    } else if (memories.length === 0) {
      throw new Error('memory_recall replied with an unknown shape');
    } else {
      memories[memories.length - 1] += `\n${line}`;
    }
  }
  return memories.slice(0, TOP_K).map(memory => ({ text: memory.replace(OVERLAY_PREFIX, '').trim() }));
}

/**
 * The structured reply of reverie: its candidates, best composite score first, at most TOP_K. A candidate's gate_b_pass is
 * kept as gateBPass of its hit; a candidate without the field gives a hit without gateBPass, so the reply's lack of it shows.
 */
export function structuredHits(out: Record<string, unknown>): SearchHit[] {
  if (!Array.isArray(out.candidates)) throw new Error('memory_recall returned no candidates');
  const candidates = out.candidates as Array<{ content: string; composite_score?: number; gate_b_pass?: boolean }>;
  if (!candidates.every(candidate => typeof candidate.content === 'string')) {
    throw new Error('memory_recall returned a candidate without content');
  }
  const gateFlagOk = (candidate: { gate_b_pass?: boolean }): boolean =>
    candidate.gate_b_pass === undefined || typeof candidate.gate_b_pass === 'boolean';
  if (!candidates.every(gateFlagOk)) {
    throw new Error('memory_recall returned a candidate whose gate_b_pass is not a boolean');
  }
  return [...candidates]
    .sort((a, b) => (b.composite_score ?? 0) - (a.composite_score ?? 0))
    .slice(0, TOP_K)
    .map(candidate =>
      candidate.gate_b_pass === undefined
        ? { text: candidate.content }
        : { text: candidate.content, gateBPass: candidate.gate_b_pass },
    );
}

/** Hits in a reverie reply: its candidates, read from the JSON text the reply carries. Throws when the text is not JSON. */
export function structuredReplyHits(reply: string): number {
  return structuredHits(JSON.parse(reply) as Record<string, unknown>).length;
}

/** Hits in an overlay reply: its memories, split at the titles of the dataset. */
export function overlayReplyHits(dataset: CompareDataset): (reply: string) => number {
  const titles = titlesOf(dataset);
  return reply => overlayHits(reply, titles).length;
}

/** A stdio MCP client over newline-delimited JSON-RPC. */
class McpStdio {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readonly child: ChildProcessWithoutNullStreams;

  private constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    createInterface({ input: child.stdout }).on('line', line => this.onLine(line));
    child.on('error', () => this.failAll('memory server failed to start'));
    child.stdin.on('error', () => this.failAll('memory server stopped reading its input'));
    child.on('exit', () => this.failAll('memory server exited'));
  }

  static async start(server: ServerCommand, env: NodeJS.ProcessEnv): Promise<McpStdio> {
    const child = spawn(server.command, server.args, { env, shell: server.shell, stdio: ['pipe', 'pipe', 'ignore'] });
    const client = new McpStdio(child);
    try {
      await client.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'omc-memory-compare', version: '1' },
      });
    } catch (error) {
      await client.close();
      throw error;
    }
    client.notify('notifications/initialized', {});
    return client;
  }

  private failAll(message: string): void {
    for (const waiter of this.pending.values()) waiter.reject(new Error(message));
    this.pending.clear();
  }

  private onLine(line: string): void {
    if (line.trim() === '') return;
    let message: { id?: unknown; result?: unknown; error?: unknown };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      return;
    }
    if (typeof message.id !== 'number') return;
    const waiter = this.pending.get(message.id);
    if (waiter === undefined) return;
    this.pending.delete(message.id);
    // The server's own error text is not passed on: it may repeat the text of an entry.
    if (message.error !== undefined) waiter.reject(new Error('MCP request failed'));
    else waiter.resolve(message.result);
  }

  private request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, CALL_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: value => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: error => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  /** A tool call: the structured result when the server sends one, and the text of its first text part. */
  async invoke(name: string, args: Record<string, unknown>): Promise<{ structured: Record<string, unknown> | undefined; text: string }> {
    const result = (await this.request('tools/call', { name, arguments: args })) as {
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: Record<string, unknown>;
    };
    if (result.isError === true) throw new Error(`${name} failed`);
    const text = result.content?.find(part => part.type === 'text')?.text ?? '';
    return { structured: result.structuredContent, text };
  }

  /** A tool call whose reply is an object: the structured result, or the JSON text of the first text part. */
  async call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { structured, text } = await this.invoke(name, args);
    if (structured !== undefined) return structured;
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new Error(`${name} returned no JSON object`);
    }
  }

  /** Closes the input and waits for the server to exit; it is killed only when it has not exited after the grace time. */
  close(): Promise<void> {
    return new Promise(resolve => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) {
        resolve();
        return;
      }
      const killTimer = setTimeout(() => this.child.kill(), CLOSE_GRACE_MS);
      this.child.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
      this.child.stdin.end();
    });
  }
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

/** The table that holds the memories: the one with id, content and created_at columns. */
function findMemoryTable(db: Database.Database): string {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
  for (const { name } of tables) {
    const columns = (db.prepare(`PRAGMA table_info(${quoteIdentifier(name)})`).all() as Array<{ name: string }>).map(
      column => column.name,
    );
    if (['id', 'content', 'created_at'].every(column => columns.includes(column))) return name;
  }
  throw new Error('the reverie database has no table with id, content and created_at columns');
}

/**
 * The first write must reach the temporary database: a wrapper may keep a database of its own, and then the entries would
 * be written elsewhere. The check runs before the other writes, and names no path.
 */
function assertStored(dbFile: string, id: string): void {
  const message = 'memory_write did not store the entry in the temporary database';
  let found = false;
  try {
    const db = new Database(dbFile, { fileMustExist: true, readonly: true });
    try {
      found = db.prepare(`SELECT 1 FROM ${quoteIdentifier(findMemoryTable(db))} WHERE id = ?`).get(id) !== undefined;
    } finally {
      db.close();
    }
  } catch {
    throw new Error(message);
  }
  if (!found) throw new Error(message);
}

/** The temporary database must exist with its memory table before the first write; otherwise nothing is written. */
function assertDatabaseReady(dbFile: string): void {
  const message = 'the temporary reverie database is missing or has no memory table';
  try {
    const db = new Database(dbFile, { fileMustExist: true, readonly: true });
    try {
      findMemoryTable(db);
    } finally {
      db.close();
    }
  } catch {
    throw new Error(message);
  }
}

/**
 * After the writes every entry must be current: reverie replaces a memory by a later one, and a replaced memory is not
 * searched, so the library would hold fewer entries than the dataset.
 */
function assertNoneReplaced(dbFile: string, entries: number): void {
  const db = new Database(dbFile, { fileMustExist: true, readonly: true });
  try {
    const table = quoteIdentifier(findMemoryTable(db));
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE superseded_by IS NULL`).get() as { n: number };
    if (row.n !== entries) throw new Error(`reverie kept ${row.n} of ${entries} written entries`);
  } finally {
    db.close();
  }
}

/** Sets created_at of each written memory to the day of its entry, at UTC midnight. Each update must change one row. */
function setCreatedAt(dbFile: string, written: ReadonlyArray<{ id: string; created: string }>): void {
  const db = new Database(dbFile, { fileMustExist: true });
  try {
    const update = db.prepare(`UPDATE ${quoteIdentifier(findMemoryTable(db))} SET created_at = ? WHERE id = ?`);
    for (const { id, created } of written) {
      if (update.run(`${created}T00:00:00.000Z`, id).changes !== 1) {
        throw new Error('created_at did not change exactly one memory');
      }
    }
  } finally {
    db.close();
  }
}

async function writeEntries(
  dataset: CompareDataset,
  dbFile: string,
  server: ServerCommand,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const written: Array<{ id: string; created: string }> = [];
  // Written by day: reverie replaces a memory by the one written after it, so an older entry must be written first.
  const ordered = [...dataset.entries].sort((a, b) => a.created.localeCompare(b.created));
  const client = await McpStdio.start(server, env);
  try {
    assertDatabaseReady(dbFile);
    for (const entry of ordered) {
      // The title is part of the text, as it is for OMC, which stores it in its own title field.
      const out = await client.call('memory_write', {
        content: `${entry.title}\n${entry.body}`,
        type: REVERIE_SUBTYPE,
        tags: entry.tags,
        source: 'omc-memory-compare',
      });
      if (typeof out.id !== 'string') throw new Error('memory_write returned no id');
      if (written.length === 0) assertStored(dbFile, out.id);
      written.push({ id: out.id, created: entry.created });
    }
  } finally {
    await client.close();
  }
  setCreatedAt(dbFile, written);
}

/** Runs work with a client of the server in the environment, and closes the client afterwards. */
async function withClient<T>(server: ServerCommand, env: NodeJS.ProcessEnv, work: (client: McpStdio) => Promise<T>): Promise<T> {
  const client = await McpStdio.start(server, env);
  try {
    return await work(client);
  } finally {
    await client.close();
  }
}

/** One unscored search: it loads the embedding model, so the first scored search does not wait for it. */
async function warmUp(client: McpStdio): Promise<void> {
  await client.invoke('memory_recall', { query: WARM_UP_QUERY, limit: TOP_K });
}

/** The titles of the dataset: the overlay replies are split only at these. */
function titlesOf(dataset: CompareDataset): Set<string> {
  return new Set(dataset.entries.map(entry => entry.title.trim()));
}

async function recallAll(
  dataset: CompareDataset,
  searches: readonly Search[],
  server: ServerCommand,
  env: NodeJS.ProcessEnv,
): Promise<SearchHit[][]> {
  const titles = titlesOf(dataset);
  return withClient(server, env, async client => {
    await warmUp(client);
    const hits: SearchHit[][] = [];
    for (const search of searches) {
      const { structured, text } = await client.invoke('memory_recall', { query: search.text, limit: TOP_K });
      hits.push(structured === undefined ? overlayHits(text, titles) : structuredHits(structured));
    }
    return hits;
  });
}

/**
 * Runs cleanup when the process is interrupted, then sends the same signal again, now without this listener, so that the
 * process ends as it would without it. Returns the function that removes the listeners once the work is done.
 */
export function cleanupOnInterrupt(cleanup: () => void): () => void {
  const listeners = INTERRUPT_SIGNALS.map(signal => {
    const listener = (): void => {
      stop();
      cleanup();
      process.kill(process.pid, signal);
    };
    process.on(signal, listener);
    return { signal, listener };
  });
  function stop(): void {
    for (const { signal, listener } of listeners) process.removeListener(signal, listener);
  }
  return stop;
}

/**
 * Writes the dataset into a new temporary reverie database, then runs work with the server environment of that database.
 * The temporary directory is removed afterwards.
 */
async function withWrittenDatabase<T>(
  dataset: CompareDataset,
  variant: ReverieVariant,
  server: ServerCommand,
  work: (env: NodeJS.ProcessEnv, dir: string, dbFile: string) => Promise<T>,
): Promise<T> {
  let dir: string | undefined;
  const removeDir = (): void => {
    if (dir !== undefined) rmSync(dir, REMOVE_OPTIONS);
    dir = undefined;
  };
  const stopOnInterrupt = cleanupOnInterrupt(removeDir);
  try {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-compare-reverie-')));
    const dbFile = join(dir, 'reverie.db');
    const configFile = join(dir, 'reverie.toml');
    writeFileSync(configFile, configText(variant, dbFile));
    const env: NodeJS.ProcessEnv = { ...process.env };
    // The user's own REVERIE_* settings (a database path, an embedding endpoint) would override the temporary configuration.
    for (const key of Object.keys(env)) {
      if (key.startsWith('REVERIE_')) delete env[key];
    }
    env.REVERIE_DB_PATH = dbFile;
    env.REVERIE_CONFIG = configFile;
    await writeEntries(dataset, dbFile, server, env);
    return await work(env, dir, dbFile);
  } finally {
    stopOnInterrupt();
    removeDir();
  }
}

/**
 * Writes every entry of the dataset into a new temporary reverie database, then runs every search in order and returns
 * the hits of each search. The temporary directory is removed afterwards.
 */
export function runReverie(
  dataset: CompareDataset,
  searches: readonly Search[],
  variant: ReverieVariant,
  server: ServerCommand,
): Promise<SearchHit[][]> {
  return withWrittenDatabase(dataset, variant, server, env => recallAll(dataset, searches, server, env));
}

/**
 * Writes a dataset into a new temporary reverie database as runReverie does, and runs work with the program that searches
 * it. The program is named after the server command; the project is the temporary directory, which reverie does not use.
 * countHits counts the hits of a reply in the reply format of the server.
 */
export function withReverieLibrary<T>(
  dataset: CompareDataset,
  variant: ReverieVariant,
  server: ServerCommand,
  countHits: (reply: string) => number,
  work: (program: SearchProgram, project: string) => Promise<T>,
): Promise<T> {
  return withWrittenDatabase(dataset, variant, server, (env, dir, dbFile) => {
    assertNoneReplaced(dbFile, dataset.entries.length);
    return withClient(server, env, async client => {
      await warmUp(client);
      const program: SearchProgram = {
        name: server.command,
        search: async (_project, query) => (await client.invoke('memory_recall', { query, limit: TOP_K })).text,
        countHits,
      };
      return work(program, dir);
    });
  });
}
