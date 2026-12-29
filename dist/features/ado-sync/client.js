export const API_VERSION = '7.1';
const TIMEOUT_MS = 30_000;
const MAX_RETRIES = 3;
const BACKOFF_MS = 1000;
const MAX_RETRY_AFTER_MS = 60_000;
const JSON_PATCH = 'application/json-patch+json';
const CONTINUATION_HEADER = 'x-ms-continuationtoken';
export class AdoError extends Error {
    /** The HTTP status, or null when no response arrived. */
    status;
    /** The delay the service asked for with Retry-After, in milliseconds. */
    retryAfterMs;
    constructor(message, status, retryAfterMs = null) {
        super(message);
        this.name = 'AdoError';
        this.status = status;
        this.retryAfterMs = retryAfterMs;
    }
}
/** The most ids one batch read asks for (beads/docs/integrations/azure-devops.md: 200 work items per GET). */
export const BATCH_MAX = 200;
const READ_FIELDS = 'System.Title,System.State,System.ChangedDate';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Only reads are retried: a GET, and the WIQL query, which is a POST that changes nothing. */
const readsOnly = (request) => request.method === 'GET' || request.path.endsWith('/wit/wiql');
/** A failure worth another attempt: no response at all, 429, or a 5xx. */
const transient = (error) => error.status === null || error.status === 429 || error.status >= 500;
function backoffMs(error, attempt) {
    if (error.retryAfterMs !== null)
        return error.retryAfterMs;
    const base = BACKOFF_MS * 2 ** attempt;
    return base + Math.floor(Math.random() * (base / 2));
}
/** The Retry-After header in milliseconds when it is a number of seconds; null otherwise. */
function retryAfterOf(value) {
    if (value === null || !/^\d+$/.test(value.trim()))
        return null;
    return Number(value.trim()) * 1000;
}
function itemRef(body, where) {
    const id = body?.id;
    const rev = body?.rev;
    if (typeof id !== 'number' || typeof rev !== 'number')
        throw new AdoError(`unreadable work item for ${where}`, 200);
    return { id, rev };
}
/** A work item of a batch read, with the fields the pull uses; a field the service left out is empty. */
function workItemOf(raw) {
    const item = raw;
    if (typeof item?.id !== 'number' || typeof item.rev !== 'number')
        throw new AdoError('unreadable work item', 200);
    const field = (name) => {
        const value = item.fields?.[name];
        return typeof value === 'string' ? value : '';
    };
    return { id: item.id, rev: item.rev, title: field('System.Title'), state: field('System.State'), changed: field('System.ChangedDate') };
}
export class AdoClient {
    connection;
    constructor(connection) {
        this.connection = connection;
    }
    /** A request, with the retries of its kind. The body of a 2xx response is parsed as JSON. */
    async send(request) {
        return (await this.exchange(request)).body;
    }
    /** The body and the headers of a 2xx response, with the retries of the request's kind. */
    async exchange(request) {
        const attempts = readsOnly(request) ? MAX_RETRIES + 1 : 1;
        for (let attempt = 0;; attempt += 1) {
            try {
                return await this.once(request);
            }
            catch (error) {
                if (!(error instanceof AdoError) || attempt + 1 >= attempts || !transient(error))
                    throw error;
                if (error.retryAfterMs !== null && error.retryAfterMs > MAX_RETRY_AFTER_MS)
                    throw error;
                await sleep(backoffMs(error, attempt));
            }
        }
    }
    async once(request) {
        const query = new URLSearchParams({ 'api-version': API_VERSION, ...(request.query ?? {}) });
        const url = `${this.connection.baseUrl}${request.path}?${query.toString()}`;
        const headers = {
            authorization: `Basic ${Buffer.from(`:${this.connection.pat}`).toString('base64')}`,
            accept: 'application/json',
        };
        if (request.body !== undefined)
            headers['content-type'] = request.contentType ?? 'application/json';
        const where = `${request.method} ${request.path}`;
        let response;
        let text;
        try {
            response = await fetch(url, {
                method: request.method,
                headers,
                body: request.body === undefined ? undefined : JSON.stringify(request.body),
                signal: AbortSignal.timeout(TIMEOUT_MS),
            });
            text = await response.text();
        }
        catch (error) {
            throw new AdoError(`request failed: ${where}: ${error instanceof Error ? error.message : String(error)}`, null);
        }
        if (!response.ok) {
            const retryAfter = retryAfterOf(response.headers.get('retry-after'));
            const hint = retryAfter === null ? '' : `, Retry-After ${retryAfter / 1000} s`;
            throw new AdoError(`ADO ${response.status} for ${where}${hint}`, response.status, retryAfter);
        }
        try {
            return { body: JSON.parse(text), headers: response.headers };
        }
        catch {
            throw new AdoError(`unreadable response for ${where}`, response.status);
        }
    }
    /** The team projects of the organization (or of the server), every page: the service names the next page in the continuation header. */
    async projects() {
        const names = [];
        let token = null;
        for (;;) {
            const { body, headers } = await this.exchange({
                method: 'GET',
                path: '/_apis/projects',
                ...(token === null ? {} : { query: { continuationToken: token } }),
            });
            const value = body?.value;
            if (!Array.isArray(value))
                throw new AdoError('unreadable project list', 200);
            for (const project of value) {
                const name = project?.name;
                if (typeof name !== 'string')
                    throw new AdoError('unreadable project list', 200);
                names.push(name);
            }
            const next = headers.get(CONTINUATION_HEADER);
            if (next === null || next === '')
                return names;
            if (next === token)
                throw new AdoError('unreadable project list: the continuation token repeats', 200);
            token = next;
        }
    }
    /** A new Task with this title, in the initial state of the process template. */
    async createTask(project, title) {
        const where = `POST /${project}/_apis/wit/workitems/$Task`;
        const body = await this.send({
            method: 'POST',
            path: `/${encodeURIComponent(project)}/_apis/wit/workitems/$Task`,
            body: [{ op: 'add', path: '/fields/System.Title', value: title }],
            contentType: JSON_PATCH,
        });
        return itemRef(body, where);
    }
    /** The ids of the work items a WIQL query selects. */
    async wiql(project, query) {
        const body = await this.send({
            method: 'POST',
            path: `/${encodeURIComponent(project)}/_apis/wit/wiql`,
            body: { query },
        });
        const workItems = body?.workItems;
        if (!Array.isArray(workItems))
            throw new AdoError('unreadable WIQL result', 200);
        return workItems.map((ref) => {
            const id = ref?.id;
            if (typeof id !== 'number')
                throw new AdoError('unreadable WIQL result', 200);
            return id;
        });
    }
    /** The work items with these ids, read in batches of BATCH_MAX. Ids the service does not return are left out. */
    async workItems(project, ids) {
        const found = [];
        for (let start = 0; start < ids.length; start += BATCH_MAX) {
            const batch = ids.slice(start, start + BATCH_MAX);
            const body = await this.send({
                method: 'GET',
                path: `/${encodeURIComponent(project)}/_apis/wit/workitems`,
                query: { ids: batch.join(','), fields: READ_FIELDS },
            });
            const value = body?.value;
            if (!Array.isArray(value))
                throw new AdoError('unreadable work item batch', 200);
            for (const raw of value)
                found.push(workItemOf(raw));
        }
        return found;
    }
    /** One work item. A deleted one is a 404, one the token cannot read a 403. */
    async workItem(project, id) {
        const body = await this.send({
            method: 'GET',
            path: `/${encodeURIComponent(project)}/_apis/wit/workitems/${id}`,
            query: { fields: READ_FIELDS },
        });
        return workItemOf(body);
    }
    /** Sets the state of a work item. */
    async setState(project, id, state) {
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
