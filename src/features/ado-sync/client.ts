/**
 * The Azure DevOps REST client (api-version 7.1, the version the beads client uses: beads/internal/ado/types.go). It sends the token as
 * the basic credential of the request, and names only the method and the path of a failed request, so no error text carries the token.
 *
 * Retries follow beads/docs/integrations/azure-devops.md:355-361: at most three retries, and only for requests that read (GET and the
 * WIQL query), on network errors, 429 and 5xx. The backoff starts at one second with jitter; a numeric Retry-After replaces it. A write
 * is sent once, so a create is never doubled by a retry. A Retry-After above 60 s is not waited for: the request fails with the value named.
 */
import type { AdoConnection } from './config.js';

export const API_VERSION = '7.1';
const TIMEOUT_MS = 30_000;
const MAX_RETRIES = 3;
const BACKOFF_MS = 1000;
const MAX_RETRY_AFTER_MS = 60_000;
const JSON_PATCH = 'application/json-patch+json';
const CONTINUATION_HEADER = 'x-ms-continuationtoken';

/** The parsed body of a 2xx response and its headers. */
interface Exchange {
  body: unknown;
  headers: Headers;
}

export class AdoError extends Error {
  /** The HTTP status, or null when no response arrived. */
  readonly status: number | null;
  /** The delay the service asked for with Retry-After, in milliseconds. */
  readonly retryAfterMs: number | null;

  constructor(message: string, status: number | null, retryAfterMs: number | null = null) {
    super(message);
    this.name = 'AdoError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface AdoRequest {
  method: 'GET' | 'POST' | 'PATCH';
  /** The path under the base URL, starting with a slash. */
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  /** The Content-Type of a body; application/json when omitted. */
  contentType?: string;
}

export interface WorkItemRef {
  id: number;
  rev: number;
}

/** A work item as the pull reads it: the revision, the title, the description, the state and the time of the last change. */
export interface WorkItemData extends WorkItemRef {
  title: string;
  description: string;
  state: string;
  changed: string;
}

/** The most ids one batch read asks for (beads/docs/integrations/azure-devops.md: 200 work items per GET). */
export const BATCH_MAX = 200;
const READ_FIELDS = 'System.Title,System.Description,System.State,System.ChangedDate';
/** The most characters a System.Title keeps; a longer text is cut to it, and its whole text goes to System.Description. */
const TITLE_MAX = 255;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Only reads are retried: a GET, and the WIQL query, which is a POST that changes nothing. */
const readsOnly = (request: AdoRequest): boolean => request.method === 'GET' || request.path.endsWith('/wit/wiql');

/** A failure worth another attempt: no response at all, 429, or a 5xx. */
const transient = (error: AdoError): boolean => error.status === null || error.status === 429 || error.status >= 500;

function backoffMs(error: AdoError, attempt: number): number {
  if (error.retryAfterMs !== null) return error.retryAfterMs;
  const base = BACKOFF_MS * 2 ** attempt;
  return base + Math.floor(Math.random() * (base / 2));
}

/** The Retry-After header in milliseconds when it is a number of seconds; null otherwise. */
function retryAfterOf(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value.trim())) return null;
  return Number(value.trim()) * 1000;
}

/** The title of a new Task: the text cut to TITLE_MAX UTF-16 units, never between the two halves of a surrogate pair. */
export function titleOf(text: string): string {
  if (text.length <= TITLE_MAX) return text;
  const last = text.charCodeAt(TITLE_MAX - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? TITLE_MAX - 1 : TITLE_MAX;
  return text.slice(0, end);
}

/** The whole text as System.Description, which the service reads as HTML: markup characters are escaped and line breaks kept. */
const descriptionOf = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r?\n/g, '<br>');

const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['nbsp', ' '],
]);

/** A System.Description read back to its text: line breaks as \n, markup removed, each entity decoded once. */
function textOfDescription(description: string): string {
  return description
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity: string, body: string) => {
      if (body.startsWith('#')) {
        const code = body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
        return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
      }
      return NAMED_ENTITIES.get(body.toLowerCase()) ?? entity;
    })
    .replace(/\r\n/g, '\n');
}

/** Whether a work item's System.Description is the description of this text: both sides are read back to text and compared. */
export const sameDescription = (description: string, text: string): boolean =>
  textOfDescription(description) === textOfDescription(descriptionOf(text));

function itemRef(body: unknown, where: string): WorkItemRef {
  const id = (body as { id?: unknown } | null)?.id;
  const rev = (body as { rev?: unknown } | null)?.rev;
  if (typeof id !== 'number' || typeof rev !== 'number') throw new AdoError(`unreadable work item for ${where}`, 200);
  return { id, rev };
}

/** A work item of a batch read, with the fields the pull uses; a field the service left out is empty. */
function workItemOf(raw: unknown): WorkItemData {
  const item = raw as { id?: unknown; rev?: unknown; fields?: Record<string, unknown> } | null;
  if (typeof item?.id !== 'number' || typeof item.rev !== 'number') throw new AdoError('unreadable work item', 200);
  const field = (name: string): string => {
    const value = item.fields?.[name];
    return typeof value === 'string' ? value : '';
  };
  return {
    id: item.id,
    rev: item.rev,
    title: field('System.Title'),
    description: field('System.Description'),
    state: field('System.State'),
    changed: field('System.ChangedDate'),
  };
}

export class AdoClient {
  private readonly connection: AdoConnection;

  constructor(connection: AdoConnection) {
    this.connection = connection;
  }

  /** A request, with the retries of its kind. The body of a 2xx response is parsed as JSON. */
  async send(request: AdoRequest): Promise<unknown> {
    return (await this.exchange(request)).body;
  }

  /** The body and the headers of a 2xx response, with the retries of the request's kind. */
  private async exchange(request: AdoRequest): Promise<Exchange> {
    const attempts = readsOnly(request) ? MAX_RETRIES + 1 : 1;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.once(request);
      } catch (error) {
        if (!(error instanceof AdoError) || attempt + 1 >= attempts || !transient(error)) throw error;
        if (error.retryAfterMs !== null && error.retryAfterMs > MAX_RETRY_AFTER_MS) throw error;
        await sleep(backoffMs(error, attempt));
      }
    }
  }

  private async once(request: AdoRequest): Promise<Exchange> {
    const query = new URLSearchParams({ 'api-version': API_VERSION, ...(request.query ?? {}) });
    const url = `${this.connection.baseUrl}${request.path}?${query.toString()}`;
    const headers: Record<string, string> = {
      authorization: `Basic ${Buffer.from(`:${this.connection.pat}`).toString('base64')}`,
      accept: 'application/json',
    };
    if (request.body !== undefined) headers['content-type'] = request.contentType ?? 'application/json';
    const where = `${request.method} ${request.path}`;

    let response: Response;
    let text: string;
    try {
      response = await fetch(url, {
        method: request.method,
        headers,
        body: request.body === undefined ? undefined : JSON.stringify(request.body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      text = await response.text();
    } catch (error) {
      throw new AdoError(`request failed: ${where}: ${error instanceof Error ? error.message : String(error)}`, null);
    }
    if (!response.ok) {
      const retryAfter = retryAfterOf(response.headers.get('retry-after'));
      const hint = retryAfter === null ? '' : `, Retry-After ${retryAfter / 1000} s`;
      throw new AdoError(`ADO ${response.status} for ${where}${hint}`, response.status, retryAfter);
    }
    try {
      return { body: JSON.parse(text) as unknown, headers: response.headers };
    } catch {
      throw new AdoError(`unreadable response for ${where}`, response.status);
    }
  }

  /** The team projects of the organization (or of the server), every page: the service names the next page in the continuation header. */
  async projects(): Promise<string[]> {
    const names: string[] = [];
    let token: string | null = null;
    for (;;) {
      const { body, headers }: Exchange = await this.exchange({
        method: 'GET',
        path: '/_apis/projects',
        ...(token === null ? {} : { query: { continuationToken: token } }),
      });
      const value = (body as { value?: unknown } | null)?.value;
      if (!Array.isArray(value)) throw new AdoError('unreadable project list', 200);
      for (const project of value) {
        const name = (project as { name?: unknown } | null)?.name;
        if (typeof name !== 'string') throw new AdoError('unreadable project list', 200);
        names.push(name);
      }
      const next = headers.get(CONTINUATION_HEADER);
      if (next === null || next === '') return names;
      if (next === token) throw new AdoError('unreadable project list: the continuation token repeats', 200);
      token = next;
    }
  }

  /**
   * A new Task with this text, in the initial state of the process template. The title holds the start of the text; a text longer than
   * the title keeps its whole text in the description.
   */
  async createTask(project: string, text: string): Promise<WorkItemRef> {
    const where = `POST /${project}/_apis/wit/workitems/$Task`;
    const fields: Array<{ op: 'add'; path: string; value: string }> = [{ op: 'add', path: '/fields/System.Title', value: titleOf(text) }];
    if (text.length > TITLE_MAX) fields.push({ op: 'add', path: '/fields/System.Description', value: descriptionOf(text) });
    const body = await this.send({
      method: 'POST',
      path: `/${encodeURIComponent(project)}/_apis/wit/workitems/$Task`,
      body: fields,
      contentType: JSON_PATCH,
    });
    return itemRef(body, where);
  }

  /** The ids of the work items a WIQL query selects. */
  async wiql(project: string, query: string): Promise<number[]> {
    const body = await this.send({
      method: 'POST',
      path: `/${encodeURIComponent(project)}/_apis/wit/wiql`,
      body: { query },
    });
    const workItems = (body as { workItems?: unknown } | null)?.workItems;
    if (!Array.isArray(workItems)) throw new AdoError('unreadable WIQL result', 200);
    return workItems.map((ref) => {
      const id = (ref as { id?: unknown } | null)?.id;
      if (typeof id !== 'number') throw new AdoError('unreadable WIQL result', 200);
      return id;
    });
  }

  /** The work items with these ids, read in batches of BATCH_MAX. Ids the service does not return are left out. */
  async workItems(project: string, ids: number[]): Promise<WorkItemData[]> {
    const found: WorkItemData[] = [];
    for (let start = 0; start < ids.length; start += BATCH_MAX) {
      const batch = ids.slice(start, start + BATCH_MAX);
      const body = await this.send({
        method: 'GET',
        path: `/${encodeURIComponent(project)}/_apis/wit/workitems`,
        query: { ids: batch.join(','), fields: READ_FIELDS },
      });
      const value = (body as { value?: unknown } | null)?.value;
      if (!Array.isArray(value)) throw new AdoError('unreadable work item batch', 200);
      for (const raw of value) found.push(workItemOf(raw));
    }
    return found;
  }

  /** One work item. A deleted one is a 404, one the token cannot read a 403. */
  async workItem(project: string, id: number): Promise<WorkItemData> {
    const body = await this.send({
      method: 'GET',
      path: `/${encodeURIComponent(project)}/_apis/wit/workitems/${id}`,
      query: { fields: READ_FIELDS },
    });
    return workItemOf(body);
  }

  /** Sets the state of a work item. */
  async setState(project: string, id: number, state: string): Promise<WorkItemRef> {
    const where = `PATCH /${project}/_apis/wit/workitems/${id}`;
    const body = await this.send({
      method: 'PATCH',
      path: `/${encodeURIComponent(project)}/_apis/wit/workitems/${id}`,
      body: [{ op: 'add', path: '/fields/System.State', value: state }],
      contentType: JSON_PATCH,
    });
    return itemRef(body, where);
  }
}
