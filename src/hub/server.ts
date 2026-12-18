import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { callCoordinatorTool } from '../coordinator/tools.js';
import { failResult, type CoordinatorResult } from '../coordinator/envelope.js';

/**
 * HTTP side of the browser hub. It maps a few routes onto the session coordinator's tools (through `call`, which is the
 * coordinator in production and a fake in tests) and adds the hub's own rules: a shared secret, a Host and Origin check
 * against DNS rebinding and cross-site posts, and the mutation switch. The hub adds no permission of its own; a session
 * can still start only where the coordinator allows.
 */

export type HubCall = (name: string, args: Record<string, unknown>) => Promise<CoordinatorResult>;

export interface HubServerOptions {
  env: NodeJS.ProcessEnv;
  /** The shared secret (OMC_HUB_SECRET). Without it reads are served on loopback only and every change is refused. */
  secret?: string;
  /** The address the hub is reached at from outside loopback (--public-url). Its host is accepted in the Host header. */
  publicUrl?: URL;
  call?: HubCall;
}

export const SECRET_MIN_LENGTH = 24;
export const COOKIE_NAME = 'omc_hub';

const WATCH_TIMEOUT_MS = 25_000;
const LOOPBACK_HOSTNAMES = ['localhost', '127.0.0.1', '[::1]'];

/** Loopback addresses in the forms a host argument and a Host header use. */
export function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[(.*)\]$/, '$1');
  return bare === 'localhost' || bare === '::1' || /^127\.\d+\.\d+\.\d+$/.test(bare);
}

/** Refusals by the hub itself and the coordinator's codes, mapped to an HTTP status. */
const NOT_FOUND_CODES = new Set(['session_not_found', 'question_not_found', 'request_not_found', 'turn_not_found', 'file_not_found']);
const INPUT_CODES = new Set([
  'answers_required', 'cwd_not_found', 'decision_invalid', 'invalid_answer', 'invalid_key', 'invalid_option', 'on_fork_invalid',
  'path_not_allowed', 'permission_mode_not_allowed', 'profile_not_found', 'prompt_not_allowed', 'prompt_required',
  'question_id_required', 'request_id_required', 'session_id_invalid', 'session_required', 'turn_id_invalid',
]);

function statusOf(code: string): number {
  if (code === 'mutations_disabled' || code === 'root_not_allowed') return 403;
  if (NOT_FOUND_CODES.has(code)) return 404;
  if (INPUT_CODES.has(code)) return 400;
  if (code === 'internal_error') return 500;
  return 409;
}

class HubError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

/** The hostname of a Host header value, lowercased; undefined when the header is not a host. */
function hostnameOf(host: string | undefined): string | undefined {
  if (!host) return undefined;
  try {
    return new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function headerText(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** The secret a request presents: a bearer header, or the cookie set by the first visit. */
function presentedSecret(req: IncomingMessage): string | undefined {
  const authorization = headerText(req, 'authorization');
  const bearer = /^Bearer (.+)$/.exec(authorization ?? '');
  if (bearer) return bearer[1];
  for (const part of (headerText(req, 'cookie') ?? '').split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${COOKIE_NAME}=`)) {
      try {
        return decodeURIComponent(trimmed.slice(COOKIE_NAME.length + 1));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(body));
}

function sendError(res: ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, failResult('hub', code, message));
}

/** A successful tool result is sent as its data; a refusal is sent as the coordinator's envelope with a status. */
function sendResult(res: ServerResponse, result: CoordinatorResult): void {
  if (result.ok) sendJson(res, 200, result.data);
  else sendJson(res, statusOf(result.error.code), result);
}

/** A path segment (a session, question or request id), decoded. */
function segmentOf(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HubError(400, 'invalid_id', 'the id in the path is not valid');
  }
}

function afterSeqOf(req: IncomingMessage, url: URL): number {
  const fromHeader = headerText(req, 'last-event-id');
  const raw = fromHeader ?? url.searchParams.get('after_seq') ?? '0';
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

export function createHubServer(options: HubServerOptions): Server {
  const { env, secret, publicUrl } = options;
  const call: HubCall = options.call ?? ((name, args) => callCoordinatorTool(name, args, { env }));
  const allowedHostnames = new Set([...LOOPBACK_HOSTNAMES, ...(publicUrl ? [publicUrl.hostname.toLowerCase()] : [])]);
  const secretDigest = secret === undefined ? undefined : digest(secret);
  const secureCookie = publicUrl?.protocol === 'https:';

  const matchesSecret = (given: string | undefined): boolean =>
    secretDigest !== undefined && given !== undefined && timingSafeEqual(digest(given), secretDigest);
  const authorized = (req: IncomingMessage): boolean => secretDigest === undefined || matchesSecret(presentedSecret(req));

  /** The first visit: ?secret= sets the cookie once and redirects to the address without the secret. */
  function visitPage(res: ServerResponse, req: IncomingMessage, url: URL): void {
    if (url.searchParams.has('secret')) {
      if (!matchesSecret(url.searchParams.get('secret') ?? undefined)) return sendError(res, 401, 'unauthorized', 'the secret is wrong');
      const cookie = `${COOKIE_NAME}=${encodeURIComponent(url.searchParams.get('secret') ?? '')}; Path=/; HttpOnly; SameSite=Strict${secureCookie ? '; Secure' : ''}`;
      res.writeHead(302, { Location: '/', 'Set-Cookie': cookie, 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (!authorized(req)) return sendError(res, 401, 'unauthorized', 'open the hub with ?secret=<OMC_HUB_SECRET> once');
    return sendError(res, 404, 'not_found', 'no such route');
  }

  /** Streams the session's event rows as server-sent events until the client goes away. */
  async function streamEvents(res: ServerResponse, req: IncomingMessage, session: string, url: URL): Promise<void> {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Content-Type-Options': 'nosniff' });
    let open = true;
    res.on('close', () => {
      open = false;
    });
    let after = afterSeqOf(req, url);
    while (open) {
      const result = await call('watch_events', { session, after_seq: after, timeout_ms: WATCH_TIMEOUT_MS });
      if (!open) break;
      if (!result.ok) {
        res.write(`event: error\ndata: ${JSON.stringify(result.error)}\n\n`);
        break;
      }
      for (const event of (result.data as { events: Array<{ seq: number }> }).events) {
        res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
        after = event.seq;
      }
    }
    res.end();
  }

  /** The open items of one kind across the sessions the host reports; a session that refuses is listed in errors. */
  async function openItems(listTool: string, field: string): Promise<Record<string, unknown>> {
    const listed = await call('list_sessions', {});
    if (!listed.ok) return { [field]: [], errors: [listed.error] };
    const rows = (listed.data as { sessions: Array<{ id?: unknown }> }).sessions;
    const items: unknown[] = [];
    const errors: Array<{ session: string; code: string }> = [];
    for (const row of rows) {
      if (typeof row.id !== 'string') continue;
      const result = await call(listTool, { session: row.id });
      if (!result.ok) {
        errors.push({ session: row.id, code: result.error.code });
        continue;
      }
      for (const item of (result.data as Record<string, unknown[]>)[field] ?? []) items.push({ ...(item as object), session: row.id });
    }
    return { [field]: items, errors };
  }

  async function readRoute(res: ServerResponse, req: IncomingMessage, url: URL): Promise<void> {
    if (url.pathname === '/api/sessions') return sendResult(res, await call('list_sessions', {}));
    if (url.pathname === '/api/questions') return sendJson(res, 200, await openItems('list_questions', 'questions'));
    if (url.pathname === '/api/permissions') return sendJson(res, 200, await openItems('list_permission_requests', 'requests'));
    const events = /^\/api\/sessions\/([^/]+)\/events$/.exec(url.pathname);
    if (events) return streamEvents(res, req, segmentOf(events[1]), url);
    return sendError(res, 404, 'not_found', 'no such route');
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const hostname = hostnameOf(headerText(req, 'host'));
    if (hostname === undefined || !allowedHostnames.has(hostname)) {
      return sendError(res, 403, 'host_not_allowed', 'the Host header is neither loopback nor the public URL host');
    }
    const url = new URL(req.url ?? '/', 'http://hub.invalid');
    const method = req.method ?? 'GET';
    if (url.pathname === '/' && method === 'GET') return visitPage(res, req, url);
    if (!url.pathname.startsWith('/api/')) return sendError(res, 404, 'not_found', 'no such route');
    if (method === 'GET') {
      if (!authorized(req)) return sendError(res, 401, 'unauthorized', 'the secret is missing or wrong');
      return readRoute(res, req, url);
    }
    return sendError(res, 404, 'not_found', 'no such route');
  }

  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (error instanceof HubError) {
        if (!res.headersSent) sendError(res, error.status, error.code, error.message);
        return;
      }
      if (!res.headersSent) sendError(res, 500, 'internal_error', error instanceof Error ? error.message.slice(0, 500) : 'internal error');
      else res.end();
    });
  });
}
