import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { redactTokens } from '../notifications/redact.js';
import { discoverTeamMissionBoardState, listMissionBoardSessionIds, mergeMissionBoardStates, readMissionBoardView, } from './mission-board.js';
/** Config of the snapshot that `omc mission-board` prints and the live board serves. */
export const MISSION_BOARD_SNAPSHOT_CONFIG = {
    enabled: true,
    maxMissions: 5,
    maxAgentsPerMission: 8,
    maxTimelineEvents: 8,
    persistCompletedForMinutes: 20,
};
const MAX_SNAPSHOT_SESSIONS = 5;
const EVENT_BUFFER_SIZE = 200;
const DEFAULT_POLL_INTERVAL_MS = 1000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const PAGE_CSP = "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'";
const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
/** Newest sessions whose persisted mission state feeds a snapshot. */
export function listSnapshotSessionIds(directory) {
    return listMissionBoardSessionIds(directory).slice(0, MAX_SNAPSHOT_SESSIONS);
}
/**
 * Snapshot of the given sessions, each read with the team missions and merged. With no session ids, the team missions
 * alone. Nothing is written. Every string of the snapshot passes through redactTokens, so the snapshot that
 * `omc mission-board` prints and the one the live board serves carry no tokens.
 */
export function collectMissionBoardSnapshot(directory, sessionIds) {
    const state = sessionIds.length === 0
        ? discoverTeamMissionBoardState(directory, MISSION_BOARD_SNAPSHOT_CONFIG)
        : mergeMissionBoardStates(sessionIds.map((sessionId) => readMissionBoardView(directory, MISSION_BOARD_SNAPSHOT_CONFIG, sessionId)), MISSION_BOARD_SNAPSHOT_CONFIG);
    return redactStrings(state);
}
/**
 * A copy of `value` with every string redacted. Keys, numbers, booleans and nulls are kept. The Bearer and Bot values are
 * masked only in token shape: the text is mission text, where those words also come up in prose ("Slack bot handler"
 * prints as it is, and "Bearer <jwt>" is masked). Token-shaped values (Slack, GitHub, AWS, Anthropic keys, and the Telegram bot
 * tokens) are masked too.
 */
function redactStrings(value) {
    if (typeof value === 'string')
        return redactTokens(value, { tokenShapedAuthorization: true });
    if (Array.isArray(value))
        return value.map((item) => redactStrings(item));
    if (value !== null && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactStrings(item)]));
    }
    return value;
}
/**
 * Read-only HTTP view of the mission board: `/` (HTML), `/snapshot` (JSON) and `/events` (SSE).
 * One poller reads the workspace; it bumps the event id and pushes a `change` event when the
 * hash of any mission changes. The poller only reads; every served string passes through redactTokens.
 */
export async function startMissionBoardServer(directory, options = {}) {
    const host = options.host ?? '127.0.0.1';
    const token = options.token;
    if (token === '')
        throw new Error('--token must not be empty');
    if (token === undefined && !LOOPBACK_HOSTS.has(host)) {
        throw new Error(`serving on ${host} needs --token; only loopback hosts run without one`);
    }
    let latest = readView(directory, options.session);
    let hashes = missionHashes(latest.missions);
    let latestId = 0;
    const epoch = randomBytes(8).toString('hex');
    const events = [];
    const clients = new Set();
    const poll = () => {
        const state = readView(directory, options.session);
        const next = missionHashes(state.missions);
        latest = state;
        if (sameHashes(hashes, next))
            return;
        hashes = next;
        latestId += 1;
        const event = { id: latestId, data: JSON.stringify(state) };
        events.push(event);
        if (events.length > EVENT_BUFFER_SIZE)
            events.shift();
        for (const client of clients)
            writeSse(client, formatEventId(epoch, event.id), 'change', event.data);
    };
    let lastFailure;
    const tick = () => {
        try {
            poll();
            lastFailure = undefined;
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (message !== lastFailure) {
                lastFailure = message;
                options.onError?.(error);
            }
        }
    };
    const authorized = (req, url) => {
        if (token === undefined)
            return true;
        const header = req.headers.authorization ?? '';
        const presented = header.startsWith('Bearer ')
            ? header.slice('Bearer '.length)
            : (url.searchParams.get('token') ?? '');
        return sameSecret(presented, token);
    };
    // Ids in [oldest - 1, latestId] can be answered from the buffer; anything else gets a snapshot.
    const canReplay = (lastId) => {
        const first = events[0];
        const oldest = first ? first.id - 1 : latestId;
        return lastId >= oldest && lastId <= latestId;
    };
    const serveEvents = (req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
        res.flushHeaders();
        if (req.method === 'HEAD') {
            res.end();
            return;
        }
        const lastId = parseLastEventId(req.headers['last-event-id'], epoch);
        if (lastId === undefined || !canReplay(lastId)) {
            writeSse(res, formatEventId(epoch, latestId), 'snapshot', JSON.stringify(latest));
        }
        else {
            for (const event of events) {
                if (event.id > lastId)
                    writeSse(res, formatEventId(epoch, event.id), 'change', event.data);
            }
        }
        clients.add(res);
        res.on('close', () => { clients.delete(res); });
    };
    const handleRequest = (req, res) => {
        const method = req.method ?? '';
        if (method !== 'GET' && method !== 'HEAD') {
            send(res, 405, 'text/plain; charset=utf-8', 'method not allowed', { Allow: 'GET, HEAD' });
            return;
        }
        // Without a token, a page on another site can reach a loopback port through DNS rebinding; its Host is not loopback.
        if (token === undefined && !LOOPBACK_HOSTS.has(hostName(req.headers.host))) {
            send(res, 403, 'text/plain; charset=utf-8', 'forbidden host');
            return;
        }
        let url;
        try {
            url = new URL(req.url ?? '/', 'http://localhost');
        }
        catch {
            // A target such as `//` or `//[` parses as an authority with no valid host; it must not reach the process as an exception.
            send(res, 400, 'text/plain; charset=utf-8', 'bad request');
            return;
        }
        if (!authorized(req, url)) {
            send(res, 401, 'text/plain; charset=utf-8', 'unauthorized', { 'WWW-Authenticate': 'Bearer' });
            return;
        }
        switch (url.pathname) {
            case '/':
                send(res, 200, 'text/html; charset=utf-8', renderPage(latest, formatEventId(epoch, latestId)), { 'Content-Security-Policy': PAGE_CSP });
                return;
            case '/snapshot':
                send(res, 200, 'application/json; charset=utf-8', JSON.stringify(latest));
                return;
            case '/events':
                serveEvents(req, res);
                return;
            default:
                send(res, 404, 'text/plain; charset=utf-8', 'not found');
        }
    };
    // A fault while answering one request answers 500; it must not end the process that serves the board.
    const server = createServer((req, res) => {
        try {
            handleRequest(req, res);
        }
        catch {
            if (res.headersSent)
                res.end();
            else
                send(res, 500, 'text/plain; charset=utf-8', 'internal error');
        }
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(options.port ?? 0, host, () => {
            server.off('error', reject);
            resolve();
        });
    });
    const timer = setInterval(tick, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    const address = server.address();
    const shownHost = address.family === 'IPv6' ? `[${address.address}]` : address.address;
    return {
        url: `http://${shownHost}:${address.port}/`,
        close: () => new Promise((resolve, reject) => {
            clearInterval(timer);
            for (const client of clients)
                client.end();
            clients.clear();
            server.close((error) => (error ? reject(error) : resolve()));
            server.closeAllConnections();
        }),
    };
}
function readView(directory, session) {
    return collectMissionBoardSnapshot(directory, session !== undefined ? [session] : listSnapshotSessionIds(directory));
}
function missionHashes(missions) {
    return new Map(missions.map((mission) => [
        mission.id,
        createHash('sha256').update(JSON.stringify(mission)).digest('hex'),
    ]));
}
function sameHashes(previous, next) {
    if (previous.size !== next.size)
        return false;
    for (const [id, hash] of next) {
        if (previous.get(id) !== hash)
            return false;
    }
    return true;
}
/** The host name of a Host header without its port: `127.0.0.1:8080` gives `127.0.0.1`, `[::1]:8080` gives `::1`. */
function hostName(header) {
    const match = /^\[([^\]]*)\](?::\d+)?$/.exec(header ?? '') ?? /^([^:]*)(?::\d+)?$/.exec(header ?? '');
    return match?.[1] ?? '';
}
function formatEventId(epoch, id) {
    return `${epoch}:${id}`;
}
function parseLastEventId(value, epoch) {
    if (typeof value !== 'string')
        return undefined;
    const prefix = `${epoch}:`;
    if (!value.startsWith(prefix))
        return undefined;
    const counter = value.slice(prefix.length);
    return /^\d+$/.test(counter) ? Number(counter) : undefined;
}
function sameSecret(candidate, expected) {
    const given = Buffer.from(candidate);
    const wanted = Buffer.from(expected);
    return given.length === wanted.length && timingSafeEqual(given, wanted);
}
function send(res, status, contentType, body, extraHeaders = {}) {
    res.writeHead(status, {
        'Content-Type': contentType,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...extraHeaders,
    });
    res.end(body);
}
function writeSse(res, id, event, data) {
    // JSON.stringify output has no raw line breaks, so one data line carries the whole payload.
    res.write(`id: ${id}\nevent: ${event}\ndata: ${data}\n\n`);
}
function escapeHtml(value) {
    return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}
function renderMission(mission) {
    const agents = mission.agents.map((agent) => {
        const update = agent.latestUpdate ? ` - ${escapeHtml(agent.latestUpdate)}` : '';
        return `<li>${escapeHtml(agent.name)}: ${escapeHtml(agent.status)}${update}</li>`;
    });
    const timeline = mission.timeline.map((entry) => (`<li>${escapeHtml(entry.at)} ${escapeHtml(entry.agent)} (${escapeHtml(entry.kind)}): ${escapeHtml(entry.detail)}</li>`));
    return [
        '<section>',
        `<h2>${escapeHtml(mission.name)}</h2>`,
        `<p>${escapeHtml(mission.status)} | ${escapeHtml(mission.source)} | ${escapeHtml(mission.objective)}</p>`,
        `<ul>${agents.join('')}</ul>`,
        `<ol>${timeline.join('')}</ol>`,
        '</section>',
    ].join('\n');
}
// The page reloads when the stream reports a change, and when a snapshot carries another id than the page was rendered with:
// a change between the page and the connect is then shown, not missed.
function renderPage(state, pageId) {
    const missions = state.missions.length > 0
        ? state.missions.map(renderMission).join('\n')
        : '<p>(no active missions)</p>';
    return [
        '<!doctype html>',
        '<html lang="en">',
        '<head>',
        '<meta charset="utf-8">',
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
        '<title>Mission board</title>',
        '</head>',
        '<body>',
        '<h1>Mission board</h1>',
        `<p>Updated ${escapeHtml(state.updatedAt)}</p>`,
        missions,
        '<script>',
        '(function () {',
        `  var pageId = ${JSON.stringify(pageId)};`,
        "  var source = new EventSource('events' + location.search);",
        "  source.addEventListener('snapshot', function (event) { if (event.lastEventId !== pageId) location.reload(); });",
        "  source.addEventListener('change', function () { location.reload(); });",
        '})();',
        '</script>',
        '</body>',
        '</html>',
        '',
    ].join('\n');
}
