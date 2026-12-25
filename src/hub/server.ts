import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { callCoordinatorTool } from '../coordinator/tools.js';
import { failResult, type CoordinatorResult } from '../coordinator/envelope.js';
import { hubPage } from './page.js';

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

const BODY_LIMIT_BYTES = 64 * 1024;
const WATCH_TIMEOUT_MS = 25_000;
/** How many coordinator calls one open-items read runs at the same time. */
const SESSION_CALLS_AT_ONCE = 4;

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

/** The host (with port) of an Origin header value, lowercased; undefined when it is not an origin. */
function originHostOf(origin: string): string | undefined {
  try {
    return new URL(origin).host.toLowerCase();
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

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!(headerText(req, 'content-type') ?? '').toLowerCase().startsWith('application/json')) {
    throw new HubError(415, 'content_type_required', 'send the body as application/json');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const piece = chunk as Buffer;
    size += piece.length;
    if (size > BODY_LIMIT_BYTES) throw new HubError(413, 'body_too_large', 'the body is larger than 64 KiB');
    chunks.push(piece);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HubError(400, 'invalid_json', 'the body is not JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HubError(400, 'body_required', 'the body is a JSON object');
  return parsed as Record<string, unknown>;
}

/** The fields of `source` named in `keys` that are set; nothing else is forwarded. */
function pick(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) if (source[key] !== undefined) out[key] = source[key];
  return out;
}

const START_FIELDS = ['cwd', 'prompt', 'name', 'model', 'profile', 'permission_mode', 'deny_instead_of_prompting', 'idempotency_key', 'worktree'];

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

/** The prompts a host reads as its own commands are refused before they reach the coordinator, in a message or a new session. */
function refuseCommandPrompt(prompt: unknown): void {
  const text = typeof prompt === 'string' ? prompt.trimStart() : '';
  if (/^[/!]/.test(text)) {
    throw new HubError(400, 'prompt_not_allowed', 'a prompt that starts with / or ! is a command of the host, not a message: it is not sent');
  }
}

/** The environment the coordinator's processes get. The hub secret stays out: an agent that can run commands could read it and approve its own requests. */
export function coordinatorEnvOf(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  delete out.OMC_HUB_SECRET;
  return out;
}

export function createHubServer(options: HubServerOptions): Server {
  const { env, secret, publicUrl } = options;
  const coordinatorEnv = coordinatorEnvOf(env);
  const call: HubCall = options.call ?? ((name, args) => callCoordinatorTool(name, args, { env: coordinatorEnv }));
  // A Host header is accepted when isLoopbackHost, the same predicate the CLI uses for --host, or when it is the public URL host.
  const publicHostname = publicUrl?.hostname.toLowerCase();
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
      res.end();
      return;
    }
    if (!authorized(req)) return sendError(res, 401, 'unauthorized', 'open the hub with ?secret=<OMC_HUB_SECRET> once');
    const nonce = randomBytes(16).toString('base64');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    });
    res.end(hubPage(nonce));
  }

  /** Streams the session's event rows as server-sent events until the client goes away. */
  async function streamEvents(res: ServerResponse, req: IncomingMessage, session: string, url: URL): Promise<void> {
    let after = afterSeqOf(req, url);
    // The first check does not wait, so a refusal (an unknown session) is answered with its status before any stream starts.
    let result = await call('watch_events', { session, after_seq: after, timeout_ms: 0 });
    if (!result.ok) return sendResult(res, result);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Content-Type-Options': 'nosniff' });
    res.flushHeaders();
    res.write(': ok\n\n');
    let open = true;
    res.on('close', () => {
      open = false;
    });
    while (open) {
      if (!result.ok) {
        res.write(`event: error\ndata: ${JSON.stringify(result.error)}\n\n`);
        break;
      }
      const { events } = result.data as { events: Array<{ seq: number }> };
      for (const event of events) {
        res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
        after = event.seq;
      }
      // A quiet wait sends a comment, so the connection is not idle for a proxy and the browser sees the stream alive.
      if (events.length === 0) res.write(': keep-alive\n\n');
      result = await call('watch_events', { session, after_seq: after, timeout_ms: WATCH_TIMEOUT_MS });
      if (!open) break;
    }
    res.end();
  }

  /** The open items of one kind across the registered sessions the host reports; a session that refuses is listed in errors. */
  async function openItems(listTool: string, field: string): Promise<Record<string, unknown>> {
    const listed = await call('list_sessions', {});
    if (!listed.ok) return { [field]: [], errors: [listed.error] };
    const rows = (listed.data as { sessions: Array<{ id?: unknown; registered?: unknown }> }).sessions;
    const ids = rows.filter((row) => row.registered === true && typeof row.id === 'string').map((row) => row.id as string);
    const items: unknown[] = [];
    const errors: Array<{ session: string; code: string }> = [];
    for (let start = 0; start < ids.length; start += SESSION_CALLS_AT_ONCE) {
      const batch = ids.slice(start, start + SESSION_CALLS_AT_ONCE);
      const answers = await Promise.all(batch.map(async (id) => ({ id, result: await call(listTool, { session: id }) })));
      for (const { id, result } of answers) {
        if (!result.ok) {
          errors.push({ session: id, code: result.error.code });
          continue;
        }
        for (const item of (result.data as Record<string, unknown[]>)[field] ?? []) items.push({ ...(item as object), session: id });
      }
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

  /** The checks every change passes before its body is read. */
  function changeRefusal(req: IncomingMessage): { status: number; code: string; message: string } | undefined {
    if (secretDigest === undefined) return { status: 403, code: 'secret_required', message: 'changes need OMC_HUB_SECRET, also on loopback' };
    if (!authorized(req)) return { status: 401, code: 'unauthorized', message: 'the secret is missing or wrong' };
    if (env.OMC_COORDINATOR_MCP_MUTATIONS !== '1') {
      return { status: 403, code: 'mutations_disabled', message: 'this change needs OMC_COORDINATOR_MCP_MUTATIONS=1' };
    }
    const origin = headerText(req, 'origin');
    if (origin !== undefined && originHostOf(origin) !== (headerText(req, 'host') ?? '').toLowerCase()) {
      return { status: 403, code: 'origin_mismatch', message: 'the Origin does not match the Host' };
    }
    return undefined;
  }

  async function changeRoute(res: ServerResponse, req: IncomingMessage, url: URL): Promise<void> {
    if (url.pathname === '/api/sessions') {
      const body = await readJsonBody(req);
      refuseCommandPrompt(body.prompt);
      return sendResult(res, await call('start_session', pick(body, START_FIELDS)));
    }
    const prompt = /^\/api\/sessions\/([^/]+)\/prompt$/.exec(url.pathname);
    if (prompt) {
      const body = await readJsonBody(req);
      refuseCommandPrompt(body.prompt);
      return sendResult(res, await call('send_prompt', { session: segmentOf(prompt[1]), ...pick(body, ['prompt', 'on_fork']) }));
    }
    const stop = /^\/api\/sessions\/([^/]+)\/stop$/.exec(url.pathname);
    if (stop) return sendResult(res, await call('stop_session', { session: segmentOf(stop[1]) }));
    const answer = /^\/api\/questions\/([^/]+)\/answer$/.exec(url.pathname);
    if (answer) {
      const body = await readJsonBody(req);
      return sendResult(res, await call('submit_answer', { question_id: segmentOf(answer[1]), ...pick(body, ['answers']) }));
    }
    const decision = /^\/api\/permissions\/([^/]+)\/decision$/.exec(url.pathname);
    if (decision) {
      const body = await readJsonBody(req);
      return sendResult(res, await call('decide_permission', { request_id: segmentOf(decision[1]), ...pick(body, ['decision', 'message']) }));
    }
    return sendError(res, 404, 'not_found', 'no such route');
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const hostname = hostnameOf(headerText(req, 'host'));
    if (hostname === undefined || !(isLoopbackHost(hostname) || hostname === publicHostname)) {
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
    if (method === 'POST') {
      const refusal = changeRefusal(req);
      if (refusal) return sendError(res, refusal.status, refusal.code, refusal.message);
      return changeRoute(res, req, url);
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
