/**
 * Import of the memories of a hosted provider (Mem0, Supermemory) through its HTTP API. The request shapes, the page sizes and the
 * record fields follow claude-mem's `src/npx-cli/commands/import-memory.ts` (Apache-2.0): Mem0 `POST /v3/memories/` with `page_size`
 * 200, Supermemory `POST /ns/{namespace}/list/{memories|documents}` with `limit` 100. Records are stored as wiki pages through the
 * shared import store. The account and the key are the caller's; nothing here is sent to any other host.
 */
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { getGitTopLevel } from '../../lib/worktree-paths.js';
import { importText, importedVersions, isImported, normalizedDigest, storeImported, type ImportItem } from './imported.js';

export type ImportProvider = 'mem0' | 'supermemory';

const PAGE_SIZE: Record<ImportProvider, number> = { mem0: 200, supermemory: 100 };
const DEFAULT_ORIGIN: Record<ImportProvider, string> = { mem0: 'https://api.mem0.ai', supermemory: 'https://api.supermemory.ai' };
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const NAMESPACE = /^[a-zA-Z0-9_:-]{1,100}$/;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

export interface ProviderImportOptions {
  projectRoot: string;
  provider: ImportProvider;
  /** A label for the account; records with the same ID from two accounts are kept apart. */
  sourceAccount: string;
  /** Mem0: the user id. Supermemory: the namespace. */
  scope: string;
  documents?: boolean;
  apiKey: string;
  maxRecords?: number;
  timeoutMs?: number;
  /** The provider's origin. Tests point it at a local server. */
  baseUrl?: string;
  fetcher?: typeof fetch;
  dryRun?: boolean;
}

export interface ProviderImportReport {
  fetched: number;
  skipped: number;
  written: number;
  unchanged: number;
  wouldWrite: number;
}

/** Checks the options before any request is sent. Throws with the reason. */
export function validateProviderImport(options: Pick<ProviderImportOptions, 'provider' | 'sourceAccount' | 'scope' | 'documents' | 'apiKey' | 'maxRecords' | 'timeoutMs'>): void {
  if (options.sourceAccount.trim() === '') throw new Error('--source-account is required');
  if (options.scope.trim() === '') throw new Error(options.provider === 'mem0' ? '--user is required' : '--namespace is required');
  if (options.provider === 'supermemory' && !NAMESPACE.test(options.scope)) throw new Error('invalid Supermemory namespace');
  if (options.documents === true && options.provider !== 'supermemory') throw new Error('--documents is supported only with Supermemory');
  if (options.apiKey.trim() === '') throw new Error(`missing API key: set ${options.provider === 'mem0' ? 'MEM0_API_KEY' : 'SUPERMEMORY_API_KEY'}`);
  if (options.maxRecords !== undefined && (!Number.isSafeInteger(options.maxRecords) || options.maxRecords < 1)) {
    throw new Error('--max-records must be a whole number of at least 1');
  }
  if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > MAX_TIMER_DELAY_MS)) {
    throw new Error(`--timeout-ms must be between 1 and ${MAX_TIMER_DELAY_MS}`);
  }
}

/** One request to the provider. Errors name the cause without the response body (it can hold source text). */
async function requestJson(url: URL, init: RequestInit, timeoutMs: number, fetcher: typeof fetch): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    const name = (error as { name?: string }).name;
    if (name === 'TimeoutError' || name === 'AbortError') throw new Error(`timeout after ${timeoutMs} ms`);
    throw new Error('request to the source failed; check connectivity and the key');
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`the source answered HTTP ${response.status}`);
  }
  const text = await response.text();
  if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) throw new Error('the source response is too large');
  try {
    const value = JSON.parse(text) as unknown;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
    return value as Record<string, unknown>;
  } catch {
    throw new Error('the source returned an invalid JSON response');
  }
}

type Row = Record<string, unknown>;

/** Every record of the source, page by page. Stops after `limit` records when a limit is given. */
async function fetchRows(options: ProviderImportOptions, limit: number | undefined): Promise<Row[]> {
  const origin = options.baseUrl ?? DEFAULT_ORIGIN[options.provider];
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetcher = options.fetcher ?? fetch;
  const rows: Row[] = [];
  let page = 1;
  let cursor: string | null = null;
  for (let guard = 0; guard < 100_000; guard++) {
    const url = options.provider === 'mem0'
      ? new URL('/v3/memories/', origin)
      : new URL(`/ns/${encodeURIComponent(options.scope)}/list/${options.documents === true ? 'documents' : 'memories'}`, origin);
    if (options.provider === 'mem0') {
      url.searchParams.set('page_size', String(PAGE_SIZE.mem0));
      url.searchParams.set('page', String(page));
    } else {
      url.searchParams.set('limit', String(PAGE_SIZE.supermemory));
      url.searchParams.set('sort', 'createdAt');
      url.searchParams.set('order', 'asc');
      if (cursor !== null) url.searchParams.set('cursor', cursor);
      else url.searchParams.set('page', String(page));
    }
    const body = options.provider === 'mem0'
      ? { filters: { user_id: options.scope }, show_expired: false }
      : { include: options.documents === true ? { content: true } : { forgotten: false } };
    const authorization = options.provider === 'mem0' ? `Token ${options.apiKey}` : `Bearer ${options.apiKey}`;
    const result = await requestJson(url, {
      method: 'POST',
      headers: { Authorization: authorization, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, timeoutMs, fetcher);

    const entries = options.provider === 'mem0'
      ? result.results
      : (options.documents === true ? result.documents : result.memories);
    if (!Array.isArray(entries)) throw new Error('the source returned an invalid page');
    for (const entry of entries) {
      if (entry !== null && typeof entry === 'object') rows.push(entry as Row);
      if (limit !== undefined && rows.length >= limit) return rows;
    }

    if (options.provider === 'mem0') {
      if (result.next === null || result.next === undefined || entries.length === 0) break;
      page++;
    } else {
      const pagination = (result.pagination ?? {}) as { hasMore?: unknown; nextCursor?: unknown };
      if (pagination.hasMore !== true || entries.length === 0) break;
      if (typeof pagination.nextCursor !== 'string') throw new Error('the source returned an invalid pagination cursor');
      cursor = pagination.nextCursor;
    }
  }
  return rows;
}

/** Whether a Mem0 record is still in force: not replaced, and not past its expiration date. */
function mem0Live(row: Row, now: number): boolean {
  if (row.lifecycle_state === 'merged' || row.lifecycle_state === 'superseded') return false;
  if (row.replaced_by || row.replacement_memory_id) return false;
  if (typeof row.expiration_date === 'string') {
    const expires = Date.parse(row.expiration_date);
    if (Number.isFinite(expires) && now >= expires) return false;
  }
  return true;
}

/** The text of a record, or null when the record is not kept. */
function keptText(provider: ImportProvider, row: Row, documents: boolean, now: number): string | null {
  if (provider === 'mem0') {
    if (!mem0Live(row, now)) return null;
    return typeof row.memory === 'string' ? row.memory : null;
  }
  if (!documents && (row.isForgotten === true || row.isLatest === false)) return null;
  const text = documents ? row.content : row.memory;
  return typeof text === 'string' ? text : null;
}

/**
 * Imports the memories of the account and scope into the project as wiki pages. A record whose ID, account and text were imported
 * before is counted as unchanged. A dry run fetches and reports, and writes nothing. Under security.disableExternalLLM it is refused
 * before any request is sent, dry run included.
 */
export async function importProviderMemories(options: ProviderImportOptions): Promise<ProviderImportReport> {
  // The switch is read from the project file of the git checkout of the process directory, and from the project file of the --project directory.
  if (isExternalLLMDisabled(getGitTopLevel() ?? process.cwd()) || isExternalLLMDisabled(options.projectRoot)) {
    throw new Error(`import from ${options.provider} is refused: security.disableExternalLLM is set, so no request is sent to the ${options.provider} service`);
  }
  validateProviderImport(options);
  const now = Date.now();
  const rows = await fetchRows(options, options.maxRecords);
  const documents = options.documents === true;
  const known = importedVersions(options.projectRoot, options.provider);
  const items: ImportItem[] = [];
  let skipped = 0;
  let wouldWrite = 0;
  for (const row of rows) {
    const id = typeof row.id === 'string' ? row.id : null;
    const kept = keptText(options.provider, row, documents, now);
    const text = kept === null ? null : importText(kept);
    if (id === null || text === null || text.trim() === '') {
      skipped++;
      continue;
    }
    const item: ImportItem = {
      key: normalizedDigest(`${options.provider}\n${options.sourceAccount}\n${documents ? 'document' : 'memory'}\n${id}\n${text}`),
      title: `${options.provider} ${options.sourceAccount} ${id}`,
      tags: ['imported', options.provider],
      content: text,
      source: `import:${options.provider}:${normalizedDigest(`${options.sourceAccount}\n${id}`).slice(0, 12)}`,
    };
    if (isImported(known, item)) continue;
    wouldWrite++;
    items.push(item);
  }
  if (options.dryRun === true) {
    return { fetched: rows.length, skipped, written: 0, unchanged: rows.length - skipped - wouldWrite, wouldWrite };
  }
  const stored = storeImported(options.projectRoot, options.provider, items);
  return { fetched: rows.length, skipped, written: stored.written, unchanged: stored.unchanged + (rows.length - skipped - items.length), wouldWrite: 0 };
}
