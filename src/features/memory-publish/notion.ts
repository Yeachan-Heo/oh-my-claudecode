/**
 * The Notion sink of the publish queue. Each queued page becomes one row of a database the integration can reach, keyed by an
 * `Export Key` text property (`<source>:<key>`): a row that is already there is left alone, so a replay never writes a second copy.
 * The API calls, property names and limits follow claude-mem's Notion exporter (src/services/integrations/NotionExporter.ts,
 * Apache-2.0): 2022-06-28 API version, 100 children per request, at least 334 ms between requests, 200,000 characters per property,
 * and a 500 KB request cap that shortens the longest text and never the key.
 */
import type { PublishResult, PublishSink } from './drain.js';
import { projectSegment, type PublishEntry } from './queue.js';

export const NOTION_API_BASE = 'https://api.notion.com/v1';
export const NOTION_API_VERSION = '2022-06-28';
/** About three requests per second, Notion's documented limit. */
export const NOTION_MIN_INTERVAL_MS = 334;
export const NOTION_REQUEST_TIMEOUT_MS = 15_000;
/** Notion takes at most 100 children per request. */
export const NOTION_BLOCK_BATCH = 100;
/** Notion takes at most 200,000 characters in one property. A longer value is cut here, with a logged warning. */
export const NOTION_MAX_PROPERTY_CHARS = 200_000;
/** Notion takes at most 2,000 characters in one text object; longer text is split into several. */
const RICH_TEXT_CHARS = 2_000;
/** A request payload is at most 500 KB. */
export const NOTION_MAX_REQUEST_BYTES = 500_000;
const NOTION_MAX_RETRY_AFTER_MS = 5 * 60_000;
/** Attempts after the first for one block batch, before the page is archived and the entry retried. */
const NOTION_BLOCK_RETRIES = 3;

const EXPORT_KEY = 'Export Key';
const PROPERTIES = {
  exportKey: { name: EXPORT_KEY, type: 'rich_text' },
  type: { name: 'Type', type: 'select' },
  project: { name: 'Project', type: 'select' },
  concepts: { name: 'Concepts', type: 'multi_select' },
  sources: { name: 'Sources', type: 'rich_text' },
  created: { name: 'Created', type: 'date' },
} as const;

export interface NotionSinkOptions {
  token: string;
  databaseId: string;
  sourceId: string;
  autoCreateProperties: boolean;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  minIntervalMs?: number;
}

/** A non-2xx answer from Notion. Only the status, the error code and Retry-After are kept; the body can echo the page text. */
export class NotionHttpError extends Error {
  constructor(readonly status: number, readonly code: string | undefined, readonly retryAfterMs?: number) {
    super(`Notion answered ${status}${code ? ` (${code})` : ''}`);
    this.name = 'NotionHttpError';
  }
}

type Json = Record<string, unknown>;

function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.min(seconds * 1000, NOTION_MAX_RETRY_AFTER_MS);
}

/** Splits text into rich-text objects of at most 2,000 characters each. */
function richText(text: string): Array<{ type: 'text'; text: { content: string } }> {
  const parts: Array<{ type: 'text'; text: { content: string } }> = [];
  for (let start = 0; start < text.length; start += RICH_TEXT_CHARS) {
    parts.push({ type: 'text', text: { content: text.slice(start, start + RICH_TEXT_CHARS) } });
  }
  return parts;
}

/** A select or multi-select name: Notion refuses commas in it, and it is kept short. */
function optionName(value: string): string {
  return value.replace(/,/g, ' ').trim().slice(0, 100) || 'none';
}

/** The 32-character id of a database, from the id itself, dashed or not, or from a database URL. Null when there is none. */
export function normalizeNotionDatabaseId(value: string): string | null {
  // The id ends the last path segment: a title may come before it and a query string after it, so only the end is matched.
  const last = value.trim().split(/[?#]/)[0].replace(/\/+$/, '').split('/').pop() ?? '';
  const match = last.replace(/-/g, '').match(/[0-9a-fA-F]{32}$/);
  return match ? match[0].toLowerCase() : null;
}

/** The token of an internal integration: `ntn_` or `secret_` followed by its characters. */
export function isNotionToken(value: string): boolean {
  return /^(?:ntn_|secret_)[A-Za-z0-9_]+$/.test(value);
}

/** Largest text in a request payload, other than the export key, halved until the payload fits. */
function fitRequest(payload: Json, exportKey: string, log: (line: string) => void): string {
  let text = JSON.stringify(payload);
  while (Buffer.byteLength(text, 'utf8') > NOTION_MAX_REQUEST_BYTES) {
    const longest = findLongestText(payload, exportKey);
    if (!longest || longest.value.length <= 1) break;
    longest.holder.content = longest.value.slice(0, Math.floor(longest.value.length / 2));
    log(`[memory-publish] notion request over 500 KB: shortened a text field of ${longest.value.length} characters`);
    text = JSON.stringify(payload);
  }
  return text;
}

function findLongestText(node: unknown, exportKey: string): { holder: { content: string }; value: string } | null {
  let best: { holder: { content: string }; value: string } | null = null;
  const visit = (value: unknown): void => {
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    const record = value as Record<string, unknown>;
    const text = record.text;
    if (text !== null && typeof text === 'object' && typeof (text as { content?: unknown }).content === 'string') {
      const holder = text as { content: string };
      if (holder.content !== exportKey && (best === null || holder.content.length > best.value.length)) {
        best = { holder, value: holder.content };
      }
    }
    for (const child of Object.values(record)) visit(child);
  };
  visit(node);
  return best;
}

interface Schema {
  titleProperty: string;
  writable: Set<string>;
}

export function createNotionSink(options: NotionSinkOptions): PublishSink {
  const base = options.baseUrl ?? NOTION_API_BASE;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const minIntervalMs = options.minIntervalMs ?? NOTION_MIN_INTERVAL_MS;
  const log = (line: string): void => console.error(line);
  let lastRequestAt = Number.NEGATIVE_INFINITY;
  let schema: Schema | null = null;

  /** One throttled call. `exportKey` is the value a shortened request must keep whole. */
  async function request(method: string, path: string, body?: unknown, exportKey = ''): Promise<unknown> {
    const wait = lastRequestAt + minIntervalMs - now();
    if (wait > 0) await sleep(wait);
    lastRequestAt = now();
    const text = body === undefined ? undefined : fitRequest(body as Json, exportKey, log);
    const response = await fetchImpl(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${options.token}`,
        'notion-version': NOTION_API_VERSION,
        'content-type': 'application/json',
      },
      body: text,
      redirect: 'error',
      signal: AbortSignal.timeout(NOTION_REQUEST_TIMEOUT_MS),
    });
    if (response.ok) return response.json();
    const errorBody = await response.json().catch(() => ({})) as { code?: string };
    throw new NotionHttpError(
      response.status,
      typeof errorBody.code === 'string' ? errorBody.code : undefined,
      response.status === 429 ? parseRetryAfter(response.headers.get('retry-after')) : undefined,
    );
  }

  async function loadSchema(): Promise<Schema> {
    if (schema) return schema;
    const database = await request('GET', `/databases/${options.databaseId}`) as { properties?: Record<string, { type?: string }> };
    const existing = database.properties ?? {};
    const titleProperty = Object.entries(existing).find(([, property]) => property.type === 'title')?.[0] ?? 'Name';
    const writable = new Set<string>();
    const missing: Record<string, Record<string, object>> = {};
    for (const { name, type } of Object.values(PROPERTIES)) {
      const current = existing[name];
      if (!current) missing[name] = { [type]: {} };
      else if (current.type === type) writable.add(name);
      else log(`[memory-publish] notion property ${name} has type ${current.type}, expected ${type}; not written`);
    }
    if (Object.keys(missing).length > 0) {
      if (options.autoCreateProperties) {
        await request('PATCH', `/databases/${options.databaseId}`, { properties: missing });
        for (const name of Object.keys(missing)) writable.add(name);
      } else {
        log(`[memory-publish] notion database lacks ${Object.keys(missing).join(', ')}; not written`);
      }
    }
    schema = { titleProperty, writable };
    return schema;
  }

  function pageProperties(entry: PublishEntry, exportKey: string, current: Schema): Json {
    const properties: Json = { [current.titleProperty]: { title: richText(entry.title.slice(0, RICH_TEXT_CHARS) || entry.key) } };
    if (current.writable.has(PROPERTIES.exportKey.name)) properties[PROPERTIES.exportKey.name] = { rich_text: richText(exportKey) };
    if (current.writable.has(PROPERTIES.type.name)) properties[PROPERTIES.type.name] = { select: { name: entry.kind } };
    const project = entry.project.split(/[\\/]/).filter(Boolean).pop() ?? entry.project;
    if (current.writable.has(PROPERTIES.project.name)) properties[PROPERTIES.project.name] = { select: { name: optionName(project) } };
    if (current.writable.has(PROPERTIES.concepts.name)) {
      properties[PROPERTIES.concepts.name] = { multi_select: entry.tags.slice(0, 100).map(tag => ({ name: optionName(tag) })) };
    }
    if (current.writable.has(PROPERTIES.sources.name)) {
      let sources = entry.sources.join('\n');
      if (sources.length > NOTION_MAX_PROPERTY_CHARS) {
        log(`[memory-publish] notion property Sources of ${entry.key} is cut to ${NOTION_MAX_PROPERTY_CHARS} characters`);
        sources = sources.slice(0, NOTION_MAX_PROPERTY_CHARS);
      }
      properties[PROPERTIES.sources.name] = { rich_text: richText(sources) };
    }
    if (current.writable.has(PROPERTIES.created.name) && !Number.isNaN(Date.parse(entry.created))) {
      properties[PROPERTIES.created.name] = { date: { start: entry.created } };
    }
    return properties;
  }

  /** One paragraph per non-empty line of the body. */
  function blocksOf(body: string): Json[] {
    return body.split('\n').filter(line => line.trim() !== '').map(line => ({
      object: 'block',
      type: 'paragraph',
      paragraph: { rich_text: richText(line.slice(0, NOTION_MAX_PROPERTY_CHARS)) },
    }));
  }

  /** The id of the page that holds the export key, or null. */
  async function findPage(exportKey: string): Promise<string | null> {
    const result = await request('POST', `/databases/${options.databaseId}/query`, {
      filter: { property: EXPORT_KEY, rich_text: { equals: exportKey } },
      page_size: 1,
    }) as { results?: Array<{ id?: unknown }> };
    const id = result.results?.[0]?.id;
    return typeof id === 'string' ? id : null;
  }

  /** The blocks of a page, counted through every page of its children. */
  async function countBlocks(pageId: string): Promise<number> {
    let count = 0;
    let cursor: string | undefined;
    do {
      const start = cursor === undefined ? '' : `&start_cursor=${encodeURIComponent(cursor)}`;
      const page = await request('GET', `/blocks/${pageId}/children?page_size=${NOTION_BLOCK_BATCH}${start}`) as {
        results?: unknown[];
        has_more?: boolean;
        next_cursor?: unknown;
      };
      count += page.results?.length ?? 0;
      cursor = page.has_more === true && typeof page.next_cursor === 'string' ? page.next_cursor : undefined;
    } while (cursor !== undefined);
    return count;
  }

  /** One block batch, retried in place on 429 and 5xx with the Retry-After hint or a doubling wait. */
  async function sendBlockBatch(pageId: string, children: Json[]): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await request('PATCH', `/blocks/${pageId}/children`, { children });
        return;
      } catch (error) {
        const transient = error instanceof NotionHttpError && (error.status === 429 || error.status >= 500);
        if (!transient || attempt >= NOTION_BLOCK_RETRIES) throw error;
        const wait = error instanceof NotionHttpError && error.retryAfterMs !== undefined ? error.retryAfterMs : 1_000 * 2 ** attempt;
        await sleep(wait);
      }
    }
  }

  async function createPage(entry: PublishEntry, exportKey: string, current: Schema): Promise<void> {
    const blocks = blocksOf(entry.body);
    const created = await request('POST', '/pages', {
      parent: { database_id: options.databaseId },
      properties: pageProperties(entry, exportKey, current),
      children: blocks.slice(0, NOTION_BLOCK_BATCH),
    }, exportKey) as { id?: string };
    if (!created.id) return;
    for (let sent = NOTION_BLOCK_BATCH; sent < blocks.length; sent += NOTION_BLOCK_BATCH) {
      try {
        await sendBlockBatch(created.id as string, blocks.slice(sent, sent + NOTION_BLOCK_BATCH));
      } catch (error) {
        // The page holds only some of its blocks. Archive it, so the retry creates the page whole: a database query skips archived pages.
        await request('PATCH', `/pages/${created.id}`, { archived: true }).catch(() => undefined);
        log(`[memory-publish] notion page ${exportKey}: a block batch was not written; the page is archived and the entry retried`);
        throw error;
      }
    }
  }

  return {
    name: 'notion',
    async publish(entry: PublishEntry): Promise<PublishResult> {
      const exportKey = `${options.sourceId}:${projectSegment(entry.project)}:${entry.key}`;
      let current: Schema;
      let existing: string | null;
      try {
        current = await loadSchema();
        if (!current.writable.has(EXPORT_KEY)) {
          return { kind: 'stop', reason: 'the Notion database has no writable Export Key property' };
        }
        existing = await findPage(exportKey);
      } catch (error) {
        return notionFailure(error, true);
      }
      try {
        if (existing === null) {
          await createPage(entry, exportKey, current);
          return { kind: 'done' };
        }
        if (await countBlocks(existing) === blocksOf(entry.body).length) return { kind: 'done' };
        // An earlier attempt died between its requests and left a page with only some blocks: archive it, so the retry creates it whole.
        await request('PATCH', `/pages/${existing}`, { archived: true });
        return { kind: 'retry', reason: `Notion page ${exportKey} held only some of its blocks; it is archived for a retry` };
      } catch (error) {
        return notionFailure(error, false);
      }
    },
  };
}

/**
 * The result of a failed Notion call. Refusals of the token or the database stop the sink. A 400 on the schema or the lookup is a
 * configuration fault and stops it too; a 400 on one page skips that entry. Rate limits and server errors retry.
 */
function notionFailure(error: unknown, configuration: boolean): PublishResult {
  if (error instanceof NotionHttpError) {
    if ([401, 403, 404].includes(error.status) || (configuration && error.status === 400)) {
      return { kind: 'stop', reason: `Notion refused the request (${error.status}${error.code ? `, ${error.code}` : ''})` };
    }
    if (error.status === 409 || error.status === 429 || error.status >= 500) {
      return { kind: 'retry', reason: error.message, retryAfterMs: error.retryAfterMs };
    }
    return { kind: 'skip', reason: error.message };
  }
  return { kind: 'retry', reason: error instanceof Error ? error.message : 'network failure' };
}

/** The Notion sink from the environment. `OMC_NOTION_TOKEN`, `OMC_NOTION_DATABASE_ID`, `OMC_NOTION_AUTO_CREATE_PROPERTIES` (default true). */
export function notionSinkFromEnv(env: NodeJS.ProcessEnv, sourceId: string): PublishSink {
  const token = (env.OMC_NOTION_TOKEN ?? '').trim();
  const databaseId = normalizeNotionDatabaseId(env.OMC_NOTION_DATABASE_ID ?? '');
  if (!isNotionToken(token) || databaseId === null) {
    return {
      name: 'notion',
      async publish(): Promise<PublishResult> {
        return { kind: 'stop', reason: 'OMC_NOTION_TOKEN (ntn_ or secret_) or OMC_NOTION_DATABASE_ID is not valid' };
      },
    };
  }
  return createNotionSink({
    token,
    databaseId,
    sourceId,
    autoCreateProperties: (env.OMC_NOTION_AUTO_CREATE_PROPERTIES ?? '').trim().toLowerCase() !== 'false',
  });
}
