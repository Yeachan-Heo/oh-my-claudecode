/**
 * Loopback HTTP server of the event journal of the task lists (`omc tasks events serve`): the records after a checkpoint as JSON, and the
 * same records pushed as server-sent events. Listens on 127.0.0.1 only. Every refusal is decided before a stream opens, except a prune
 * that removes what an open stream was about to send: that stream gets one `truncated` event and closes.
 */
import { createServer } from 'node:http';
import { journalHead, readJournal } from '../../scripts/lib/jev-task-list.mjs';
const HOST = '127.0.0.1';
const LIMIT_DEFAULT = 1000;
const LIMIT_MAX = 10000;
const STREAMS_MAX = 48;
const POLL_MS = 1000;
// The records a stream reads from the journal per batch: a backlog is read batch by batch, never whole.
const DRAIN_BATCH = 500;
const HEARTBEAT_MS_DEFAULT = 20_000;
const RETRY_MS = 3000;
const NUMBER_TEXT = /^\d{1,15}$/;
function sendJson(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
}
/** A checkpoint or limit read from the query or a header: a number in range, or null. */
function numberIn(text, min, max) {
    if (text === null || !NUMBER_TEXT.test(text))
        return null;
    const n = Number(text);
    return n >= min && n <= max ? n : null;
}
/** The largest delay a timer takes: a longer one fires at once, and then every millisecond. */
const TIMER_MS_MAX = 2_147_483_647;
/** The heartbeat interval: OMC_TASK_EVENTS_HEARTBEAT_MS (the tests shorten it), 20 s by default, capped at the largest timer delay. */
function heartbeatOf(env) {
    const ms = numberIn(env.OMC_TASK_EVENTS_HEARTBEAT_MS ?? null, 1, Number.MAX_SAFE_INTEGER);
    return ms === null ? HEARTBEAT_MS_DEFAULT : Math.min(ms, TIMER_MS_MAX);
}
/**
 * The request must name the server by its loopback address and carry no Origin header: a page in a browser (even one that rebinds its name to
 * 127.0.0.1) sends a Host of its own name or an Origin, so it is refused. A client that is not a browser sends neither.
 */
function localRequest(req, port) {
    if (req.headers.origin !== undefined)
        return false;
    return req.headers.host === `${HOST}:${port}` || req.headers.host === `localhost:${port}`;
}
export async function startTaskEventsServer(options) {
    const { env } = options;
    const heartbeatMs = heartbeatOf(options.env);
    let streams = 0;
    let boundPort = 0;
    const journalOff = (res) => {
        if (env.OMC_TASK_JOURNAL === '1')
            return false;
        sendJson(res, 409, { code: 'events_journal_disabled' });
        return true;
    };
    const readPage = (url, res) => {
        const since = numberIn(url.searchParams.get('since'), 0, Number.MAX_SAFE_INTEGER);
        if (since === null)
            return sendJson(res, 400, { code: 'invalid_since' });
        const limit = url.searchParams.has('limit') ? numberIn(url.searchParams.get('limit'), 1, LIMIT_MAX) : LIMIT_DEFAULT;
        if (limit === null)
            return sendJson(res, 400, { code: 'invalid_limit' });
        if (journalOff(res))
            return;
        const batch = readJournal(since, limit, env);
        if (batch.truncated)
            return sendJson(res, 410, { code: 'events_journal_truncated', since, floor: batch.floor, head: batch.head });
        sendJson(res, 200, { records: batch.records, head: batch.head });
    };
    const watch = (req, url, res) => {
        // Last-Event-ID overrides since: the reconnecting client sends the original URL and the last seq it got
        const leid = req.headers['last-event-id'];
        const header = typeof leid === 'string' && leid !== '' ? leid : null;
        const since = header !== null ? numberIn(header, 0, Number.MAX_SAFE_INTEGER) : numberIn(url.searchParams.get('since'), 0, Number.MAX_SAFE_INTEGER);
        if (since === null)
            return sendJson(res, 400, { code: header !== null ? 'invalid_last_event_id' : 'invalid_since' });
        if (journalOff(res))
            return;
        const probe = readJournal(since, 1, env);
        if (probe.truncated)
            return sendJson(res, 410, { code: 'events_journal_truncated', since, floor: probe.floor, head: probe.head });
        if (streams >= STREAMS_MAX)
            return sendJson(res, 503, { code: 'events_watch_saturated' });
        streams += 1;
        let cursor = since;
        let closed = false;
        // Set while the response is full: nothing is read or written until its drain, so a reader that takes nothing holds no more than one batch.
        let paused = false;
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        res.write(`retry: ${RETRY_MS}\n\n`);
        const finish = () => {
            if (closed)
                return;
            closed = true;
            streams -= 1;
            clearInterval(beat);
            clearInterval(poll);
            res.end();
        };
        const drain = () => {
            if (closed || paused)
                return;
            const batch = readJournal(cursor, DRAIN_BATCH, env);
            if (batch.truncated) {
                res.write(`event: truncated\ndata: ${JSON.stringify({ code: 'events_journal_truncated', since: cursor, floor: batch.floor, head: batch.head })}\n\n`);
                finish();
                return;
            }
            let room = true;
            for (const record of batch.records) {
                room = res.write(`id: ${record.seq}\ndata: ${JSON.stringify(record)}\n\n`);
                cursor = record.seq;
            }
            // The whole batch is written. A response that reports full stops the reads until its drain; a full batch has more behind it: read on the next turn.
            if (!room) {
                paused = true;
                res.once('drain', resume);
                return;
            }
            if (batch.records.length === DRAIN_BATCH)
                setImmediate(drain);
        };
        const resume = () => {
            paused = false;
            drain();
        };
        const beat = setInterval(() => { if (!closed && !paused)
            res.write(': heartbeat\n\n'); }, heartbeatMs);
        // Nothing is listed while the journal has no number above the cursor: the head (journal/seq) is one small read.
        const poll = setInterval(() => { if (journalHead(env) !== cursor)
            drain(); }, POLL_MS);
        res.on('close', finish);
        drain();
    };
    const server = createServer((req, res) => {
        if (!localRequest(req, boundPort))
            return sendJson(res, 403, { code: req.headers.origin !== undefined ? 'forbidden_origin' : 'forbidden_host' });
        let url;
        try {
            url = new URL(req.url ?? '/', `http://${HOST}`);
        }
        catch {
            return sendJson(res, 400, { code: 'invalid_url' });
        }
        if (req.method !== 'GET')
            return sendJson(res, 405, { code: 'method_not_allowed' });
        if (url.pathname === '/v0/tasks/events')
            return readPage(url, res);
        if (url.pathname === '/v0/tasks/events:watch')
            return watch(req, url, res);
        return sendJson(res, 404, { code: 'not_found' });
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(options.port, HOST, () => resolve());
    });
    const { address, port } = server.address();
    boundPort = port;
    return {
        host: address,
        port,
        close: () => new Promise((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
        }),
    };
}
