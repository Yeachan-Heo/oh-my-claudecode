/**
 * Runs OMC memory on a temporary home: entries are saved with memory_save, consent is granted or left out as each entry
 * says, and every search runs the recall_search reply with the default scopes.
 *
 * Each dataset gets a fresh home and one git checkout per project, and one more for the entries of a project without
 * consent. The library entries go to the global library through
 * scope global. With `embed` the vectors come from the local Ollama with bge-m3; without it the search is keyword only.
 * Before the scored searches every checkout is searched without scoring, until every scope answers; that builds its index
 * and fills its vectors. With `embed` every indexed entry must then have a vector, and a scored search that leaves a scope
 * unanswered is a failure.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { readEntry } from '../../src/features/memory/entries.js';
import { approveEntry, approveGlobalEntry } from '../../src/features/memory/approvals.js';
import { globalWikiOf } from '../../src/features/memory/global.js';
import { grantProjectConsent } from '../../src/features/memory/projects.js';
import { globalIndexPath, memoryIndexPath } from '../../src/hooks/wiki/memory-index.js';
import { memorySaveTool } from '../../src/tools/memory-save.js';
import { recallSearchReply } from '../../src/tools/recall-tools.js';
import { clearWorktreeCache } from '../../src/lib/worktree-paths.js';
import { cleanupOnInterrupt } from './adapter-reverie.js';
import { TOP_K } from './metrics.js';
import { recallRowHits, type SearchProgram } from './load.js';
import type { CompareDataset, CompareEntry, Search, SearchHit } from './run.js';

/** The reply shape the tool functions return: text parts and an error flag. */
interface Reply {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
}

/** The entry the library takes when no project is named: a checkout that holds no entries. */
const LIBRARY_ANCHOR = 'library-anchor';

/** The query of the unscored searches. It matches no fixture entry. */
const WARM_UP_QUERY = 'qzvx wlkrj';
/** How long the warm-up may run before it gives up: filling the vectors of a large library takes minutes. */
const WARM_UP_LIMIT_MS = 5 * 60_000;
/** The pause between two warm-up rounds, so that a round which finds nothing to do does not spin. */
const WARM_UP_PAUSE_MS = 1_000;
/** A line of a reply that names the scopes which did not answer. */
const SCOPE_ERRORS_LINE = /^scope_errors:/m;
/** The notice that a reply carries when the query vector could not be computed, so its hits are keyword hits only. */
const QUERY_NOT_EMBEDDED_LINE = /^vector search: query not embedded$/m;
const REMOVE_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 200 } as const;

/**
 * Set by an error or by a reply with scope_errors. A scope that ran past its time limit keeps reading in the background, so
 * HOME, USERPROFILE and OMC_HOME then stay on the temporary home until the process ends.
 */
let keepTemporaryHome = false;

const EMBED_BASE_URL = 'http://127.0.0.1:11434/v1';
const EMBED_MODEL = 'bge-m3';

/** Every variable the measurement reads or sets. They are cleared, then set, and restored afterwards. */
const OMC_ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'OMC_HOME',
  'OMC_STATE_DIR',
  'OMC_MEMORY',
  'OMC_MEMORY_INDEX',
  'OMC_MEMORY_PROJECT',
  'OMC_MEMORY_SCOPE',
  'OMC_ONLY_TOOLS',
  'OMC_DISABLE_TOOLS',
  'OMC_OFF_RECORD',
  'OMC_MEMORY_PUBLISH',
  'OMC_EMBED_URL',
  'OMC_EMBED_MODEL',
  'OMC_EMBED_KEY_ENV',
] as const;

function createCheckout(name: string): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), `memory-compare-${name.replace(/[^A-Za-z0-9]+/g, '-')}-`)));
  execFileSync('git', ['init', '-q'], { cwd: root });
  return root;
}

function checkoutOf(roots: ReadonlyMap<string, string>, name: string): string {
  const root = roots.get(name);
  if (root === undefined) throw new Error(`no checkout for project ${name}`);
  return root;
}

/** The checkout the last call ran from; a call from the same checkout keeps the working directory and the worktree cache. */
let calledFrom: string | undefined;

/**
 * Runs a tool call from the checkout. The tools refuse a directory of another repository, and the worktree cache keeps the
 * repository of an earlier call. A call from the checkout of the previous one needs neither, so it skips both.
 */
async function inCheckout<T>(root: string, call: () => Promise<T>): Promise<T> {
  if (calledFrom !== root) {
    process.chdir(root);
    clearWorktreeCache();
    calledFrom = root;
  }
  return call();
}

/**
 * The repository an entry is saved in. The library has one. A project has one for its entries and those with consent;
 * its entries without consent get a repository of their own, because consent is granted per repository.
 */
export function repositoryOf(entry: CompareEntry): string {
  if (entry.place === 'library') return LIBRARY_ANCHOR;
  const project = projectOf(entry);
  return entry.place === 'other-no-consent' ? `${project} without consent` : project;
}

/** Creates one checkout per repository named by an entry or a search, and the anchor for library entries, into roots. */
function createCheckouts(dataset: CompareDataset, searches: readonly Search[], roots: Map<string, string>): void {
  const names = new Set<string>([LIBRARY_ANCHOR]);
  for (const entry of dataset.entries) names.add(repositoryOf(entry));
  for (const search of searches) names.add(search.project);
  for (const name of names) {
    if (!roots.has(name)) roots.set(name, createCheckout(name));
  }
}

/** Grants consent to each repository that holds an other-consent entry. The repositories without consent get none. */
function grantConsent(dataset: CompareDataset, roots: ReadonlyMap<string, string>): void {
  const granted = new Set<string>();
  for (const entry of dataset.entries) {
    if (entry.place !== 'other-consent') continue;
    const name = repositoryOf(entry);
    if (granted.has(name)) continue;
    granted.add(name);
    grantProjectConsent(checkoutOf(roots, name));
  }
}

function savedId(reply: Reply): string {
  if (reply.isError === true) throw new Error('memory_save refused an entry');
  const text = reply.content.map(part => part.text ?? '').join('');
  const saved = JSON.parse(text) as { status?: string; id?: unknown };
  if (saved.status !== 'saved' || typeof saved.id !== 'string') throw new Error('memory_save did not save an entry');
  return saved.id;
}

function projectOf(entry: CompareEntry): string {
  if (entry.project === null) throw new Error('an entry has no project');
  return entry.project;
}

/**
 * Saves every entry with keep_both, so that similar entries never stop a save, and approves it unless its place is
 * other-no-consent. Library entries go to the global library, the others to their project. The title is saved as the
 * entry's own title, and the body as its content.
 */
async function writeEntries(dataset: CompareDataset, roots: ReadonlyMap<string, string>): Promise<void> {
  const anchor = checkoutOf(roots, LIBRARY_ANCHOR);
  for (const entry of dataset.entries) {
    const library = entry.place === 'library';
    const root = checkoutOf(roots, repositoryOf(entry));
    await inCheckout(root, async () => {
      const reply: Reply = await memorySaveTool.handler({
        title: entry.title,
        content: entry.body,
        decided_at: entry.created,
        keep_both: true,
        scope: library ? 'global' : 'project',
        workingDirectory: root,
      });
      const id = savedId(reply);
      const record = readEntry(library ? globalWikiOf(anchor) : root, id);
      if (record === null) throw new Error('an entry cannot be read back');
      if (entry.place === 'other-no-consent') return;
      if (library) approveGlobalEntry(id, record.sha256);
      else approveEntry(root, id, record.sha256);
    });
  }
}

/** The blocks of a recall_search reply: one hit per `[n] scope=` head, its text up to the next head or neighbor line. */
export function parseRecallBlocks(text: string): SearchHit[] {
  const hits: SearchHit[] = [];
  let lines: string[] | null = null;
  const close = (): void => {
    if (lines !== null) hits.push({ text: lines.join('\n').trimEnd() });
    lines = null;
  };
  for (const line of text.split('\n')) {
    if (/^\[\d+\] scope=/.test(line)) {
      close();
      lines = [];
    } else if (line.startsWith('neighbor: ')) {
      close();
    } else if (lines !== null) {
      lines.push(line);
    }
  }
  close();
  return hits.slice(0, TOP_K);
}

/** The text of one recall_search reply for a query from a checkout. Throws when the reply is an error. */
async function replyTextOf(root: string, query: string): Promise<string> {
  const reply: Reply = await inCheckout(root, () => recallSearchReply({ query, workingDirectory: root, limit: TOP_K }));
  const text = reply.content.map(part => part.text ?? '').join('\n');
  if (SCOPE_ERRORS_LINE.test(text)) keepTemporaryHome = true;
  if (reply.isError === true) throw new Error('recall_search failed');
  // A reply without the query vector ranks by words alone, so it is not the bge-m3 measurement and counts as a failure.
  if (QUERY_NOT_EMBEDDED_LINE.test(text)) throw new Error('the query vector was not computed');
  return text;
}

async function recall(search: Search, roots: ReadonlyMap<string, string>): Promise<SearchHit[]> {
  const text = await replyTextOf(checkoutOf(roots, search.project), search.text);
  if (SCOPE_ERRORS_LINE.test(text)) throw new Error('recall_search did not answer every scope');
  return parseRecallBlocks(text);
}

/**
 * Searches every checkout without scoring until every scope answers and, with vectors, until every indexed entry has its
 * vector. A scope that runs past its time limit is named in scope_errors and keeps reading in the background; the next round finds the model loaded. The
 * searches themselves are awaited. Gives up after WARM_UP_LIMIT_MS.
 */
async function warmUp(roots: ReadonlyMap<string, string>, indexes: readonly string[]): Promise<void> {
  const deadline = Date.now() + WARM_UP_LIMIT_MS;
  for (;;) {
    let answered = true;
    for (const root of roots.values()) {
      if (SCOPE_ERRORS_LINE.test(await replyTextOf(root, WARM_UP_QUERY))) answered = false;
    }
    if (answered && indexes.every(file => missingVectors(file) === 0)) return;
    if (Date.now() >= deadline) throw new Error('warm-up did not finish: a scope or an index is not ready');
    await new Promise<void>(resolve => setTimeout(resolve, WARM_UP_PAUSE_MS));
  }
}

function missingVectors(file: string): number {
  try {
    const db = new Database(file, { fileMustExist: true, readonly: true });
    try {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS n FROM documents d
           WHERE NOT EXISTS (SELECT 1 FROM vectors v WHERE v.text_sha256 = d.text_sha256 AND v.model = ?)`,
        )
        .get(EMBED_MODEL) as { n: number };
      return row.n;
    } finally {
      db.close();
    }
  } catch {
    throw new Error('memory index cannot be read');
  }
}

/**
 * The index file of each repository that holds entries: the global index for the library, the project's own index for the
 * others. With vectors, the warm-up waits until every one of them has every vector, since otherwise its entries would be
 * ranked by words alone and the run would be measured as bge-m3 while it is not.
 */
function indexFilesOf(dataset: CompareDataset, roots: ReadonlyMap<string, string>): string[] {
  const files = new Set<string>();
  for (const entry of dataset.entries) {
    files.add(entry.place === 'library' ? globalIndexPath() : memoryIndexPath(checkoutOf(roots, repositoryOf(entry))));
  }
  return [...files];
}

/**
 * Runs work with the OMC variables of a fresh home, then restores the previous ones. After an error, or once a scope has
 * not answered, a reader may still run: the variables then stay on the temporary home until the process ends.
 */
async function withOmcEnv<T>(home: string, embed: boolean, run: () => Promise<T>): Promise<T> {
  const saved = new Map(OMC_ENV_KEYS.map(key => [key, process.env[key]] as const));
  for (const key of OMC_ENV_KEYS) delete process.env[key];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_HOME = home;
  process.env.OMC_MEMORY = '1';
  process.env.OMC_MEMORY_INDEX = '1';
  if (embed) {
    process.env.OMC_EMBED_URL = EMBED_BASE_URL;
    process.env.OMC_EMBED_MODEL = EMBED_MODEL;
  }
  let result: T;
  try {
    result = await run();
  } catch (error) {
    keepTemporaryHome = true;
    throw error;
  }
  if (!keepTemporaryHome) {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  return result;
}

/**
 * Writes the dataset into a fresh OMC home, warms up every checkout and, with vectors, checks them; then runs work with
 * the checkouts by project name. The temporary home and checkouts are removed afterwards.
 */
async function prepareOmc<T>(
  dataset: CompareDataset,
  searches: readonly Search[],
  embed: boolean,
  work: (roots: ReadonlyMap<string, string>) => Promise<T>,
): Promise<T> {
  const cwd = process.cwd();
  const roots = new Map<string, string>();
  let home: string | undefined;
  const cleanup = (): void => {
    // Back in the directory the run started in: on Windows a directory that is a working directory cannot be removed.
    process.chdir(cwd);
    clearWorktreeCache();
    calledFrom = undefined;
    for (const root of roots.values()) rmSync(root, REMOVE_OPTIONS);
    roots.clear();
    if (home !== undefined) rmSync(home, REMOVE_OPTIONS);
    home = undefined;
  };
  const stopOnInterrupt = cleanupOnInterrupt(cleanup);
  try {
    const created = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-compare-omc-home-')));
    home = created;
    createCheckouts(dataset, searches, roots);
    return await withOmcEnv(created, embed, async () => {
      grantConsent(dataset, roots);
      await writeEntries(dataset, roots);
      await warmUp(roots, embed ? indexFilesOf(dataset, roots) : []);
      return work(roots);
    });
  } finally {
    stopOnInterrupt();
    cleanup();
  }
}

/** Writes the dataset into a fresh OMC home and runs every search in order. Returns the hits of each search. */
export function runOmc(dataset: CompareDataset, searches: readonly Search[], embed: boolean): Promise<SearchHit[][]> {
  return prepareOmc(dataset, searches, embed, async roots => {
    const hits: SearchHit[][] = [];
    for (const search of searches) hits.push(await recall(search, roots));
    return hits;
  });
}

/**
 * Writes a dataset of one project into a fresh OMC home as runOmc does, and runs work with the program that searches it:
 * the recall_search reply of that project's checkout. The program is named omc-w with vectors and omc-l without them.
 */
export async function withOmcLibrary<T>(
  dataset: CompareDataset,
  embed: boolean,
  work: (program: SearchProgram, project: string) => Promise<T>,
): Promise<T> {
  const projects = [...new Set(dataset.entries.map(entry => projectOf(entry)))];
  const [project] = projects;
  if (projects.length !== 1 || project === undefined) throw new Error('the library must hold entries of one project');
  const program: SearchProgram = { name: embed ? 'omc-w' : 'omc-l', search: replyTextOf, countHits: recallRowHits };
  return prepareOmc(dataset, [], embed, roots => work(program, checkoutOf(roots, project)));
}
