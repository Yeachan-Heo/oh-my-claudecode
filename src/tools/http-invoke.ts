/**
 * HTTP tool invoke endpoint. invokeTool decides whether a registry tool may run for a request and runs it; the local
 * server (startToolsHttpServer) and `omc tools call` both go through it, so they answer alike.
 *
 * Policy: a tool runs when it is read-only (annotations.readOnlyHint, outside the opt-in and desktop groups), when it is named in
 * the fixed read-only list, or when OMC_TOOLS_HTTP_ALLOW names it. The external memory read tools need the allow entry.
 * python_repl, external_memory_forget and the secrets group never run here, and tools that send data out or write memory do not run in an off-record session.
 * A tool whose group is off in OMC_DISABLE_TOOLS answers 404, the same as a tool that is not registered.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import { TOOL_CATEGORIES } from '../constants/index.js';
import { DEFAULT_ON_GROUPS, OPT_IN_GROUPS } from '../../scripts/lib/tool-groups.mjs';
import { getEnabledTools, type ToolDef } from '../mcp/tool-registry.js';
import { isOffRecordEgress } from '../../scripts/lib/off-record-gate.mjs';
import { memorySwitch } from '../../scripts/lib/memory-switch.cjs';

/** Read-only tools reachable by default; their handlers set no readOnlyHint. */
export const READ_ONLY_TOOL_NAMES: readonly string[] = ['notepad_read'];

/** Never reachable over HTTP, even when named in OMC_TOOLS_HTTP_ALLOW. */
// external_memory_forget deletes at a remote service only after the host asked the user; this endpoint cannot ask.
const HARD_DENY_TOOL_NAMES: ReadonlySet<string> = new Set(['python_repl', 'external_memory_forget']);
/** External memory tools are opt-in by configuration and read a remote service: each needs an explicit allow entry. */
const ALLOW_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set(['external_memory_search', 'external_memory_get']);
const HARD_DENY_CATEGORIES: ReadonlySet<string> = new Set(['secrets']);
/**
 * Refused in an off-record session whatever the allow list says: the PreToolUse hook refuses the same calls in that session
 * (OFF_RECORD_EGRESS_TOOLS in scripts/pre-tool-enforcer.mjs, and every hindsight_ tool).
 */
const OFF_RECORD_REFUSED_TOOL_NAMES: ReadonlySet<string> = new Set([
  'telegram_send_file', 'message_channel', 'room_send', 'artifact_publish', 'semantic_search',
  'external_memory_search', 'external_memory_get', 'external_memory_forget', 'acp_run', 'effect_commit', 'ha_call_service',
  'generate_image', 'x_read', 'video_generate', 'music_generate', 'generate_music', 'remote_task', 'github_publish', 'gitlab_write', 'voice_call', 'tts', 'a2a_send', 'a2a_status', 'a2a_cancel',
]);
/**
 * Memory write tools, refused in an off-record session while OMC_MEMORY=1. The list mirrors MEMORY_WRITE_TOOLS in
 * scripts/pre-tool-enforcer.mjs, and the actions below mirror MEMORY_READ_ACTIONS there.
 */
const MEMORY_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'memory_feedback', 'project_memory_write', 'project_memory_add_directive', 'project_memory_remove_directive',
  'notepad_write_priority', 'notepad_write_working', 'notepad_write_manual', 'notepad_prune',
  'wiki_ingest', 'wiki_add', 'wiki_delete', 'wiki_lifecycle',
  'shared_memory_write', 'shared_memory_delete', 'shared_memory_cleanup',
]);
// The tools that also read: a call reads only when its action is one of the listed ones, so a missing or unknown action writes.
const MEMORY_READ_ACTIONS: ReadonlyMap<string, readonly unknown[]> = new Map<string, readonly unknown[]>([
  ['memory_entry', ['show', 'list', 'history', 'neighbors']],
  ['memory_conflicts', ['list']],
  ['memory_blacklist', ['list']],
  ['wiki_claim', ['get']],
]);
/**
 * Opt-in groups and the desktop group need an explicit OMC_TOOLS_HTTP_ALLOW entry, even for read-only tools. The desktop tools read
 * other applications' windows, and their own switch (OMC_DESKTOP) is set for the session, not for HTTP clients.
 */
const OPT_IN_CATEGORIES: ReadonlySet<string> = new Set([...OPT_IN_GROUPS, ...DEFAULT_ON_GROUPS, TOOL_CATEGORIES.DESKTOP]);

export type ToolResult = Awaited<ReturnType<ToolDef['handler']>>;

export interface InvokeRequest {
  tool: string;
  args: Record<string, unknown>;
  idempotencyKey?: string;
}

export interface InvokePolicy {
  /** The registry the endpoint serves, built with the same environment as the server. */
  tools: readonly ToolDef[];
  /** OMC_DISABLE_TOOLS value: disabled groups answer 404. */
  disableEnv?: string;
  /** Names from OMC_TOOLS_HTTP_ALLOW. */
  allow: ReadonlySet<string>;
  /** Stored results for repeated idempotency keys; without it a key does not replay. */
  replays?: ReplayCache;
}

export type InvokeOutcome =
  | { status: 200; body: { ok: true; result: ToolResult } }
  | { status: 400 | 403 | 404 | 500; body: { ok: false; error: string } };

/** The token in OMC_TOOLS_HTTP_TOKEN must be at least this long, or the server does not start. */
export const TOOLS_HTTP_MIN_TOKEN_LENGTH = 24;
/** Larger request bodies answer 413. */
export const TOOLS_HTTP_MAX_BODY_BYTES = 1024 * 1024;
const INVOKE_PATH = '/tools/invoke';
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);
/** Failed token attempts allowed in a sliding minute; while the limit is reached every request answers 429. */
const AUTH_FAILURE_LIMIT = 10;
const AUTH_FAILURE_WINDOW_MS = 60_000;
/** A stored result replays for an idempotent tool for this long. */
export const IDEMPOTENCY_TTL_MS = 5 * 60_000;
/** Stored results kept at most; the oldest is dropped first. */
const REPLAY_CACHE_MAX_ENTRIES = 256;

export interface ReplayCache {
  get(key: string): ToolResult | undefined;
  set(key: string, result: ToolResult): void;
}

/**
 * Results by key, kept for IDEMPOTENCY_TTL_MS and at most REPLAY_CACHE_MAX_ENTRIES. Expired entries are dropped when a new one is
 * stored, and the oldest go first when the cache is full.
 */
export function createReplayCache(now: () => number = Date.now): ReplayCache {
  const entries = new Map<string, { at: number; result: ToolResult }>();
  return {
    get(key) {
      const entry = entries.get(key);
      if (entry === undefined) return undefined;
      if (now() - entry.at >= IDEMPOTENCY_TTL_MS) {
        entries.delete(key);
        return undefined;
      }
      return entry.result;
    },
    set(key, result) {
      const at = now();
      for (const [oldKey, old] of entries) {
        if (at - old.at < IDEMPOTENCY_TTL_MS) break;
        entries.delete(oldKey);
      }
      entries.delete(key);
      while (entries.size >= REPLAY_CACHE_MAX_ENTRIES) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      entries.set(key, { at, result });
    },
  };
}

/** Counts failed token attempts in a sliding minute. */
function createFailureLimiter(): { retryAfterSeconds(now: number): number; recordFailure(now: number): void } {
  const failures: number[] = [];
  const prune = (now: number): void => {
    while (failures.length > 0 && now - failures[0] >= AUTH_FAILURE_WINDOW_MS) failures.shift();
  };
  return {
    retryAfterSeconds(now) {
      prune(now);
      if (failures.length < AUTH_FAILURE_LIMIT) return 0;
      return Math.ceil((failures[0] + AUTH_FAILURE_WINDOW_MS - now) / 1000);
    },
    recordFailure(now) {
      prune(now);
      failures.push(now);
    },
  };
}

/** The names listed in OMC_TOOLS_HTTP_ALLOW, trimmed; empty entries are ignored. */
export function parseAllowList(value: string | undefined): Set<string> {
  return new Set((value ?? '').split(',').map((name) => name.trim()).filter((name) => name !== ''));
}

export function policyFromEnv(env: NodeJS.ProcessEnv, tools: readonly ToolDef[]): InvokePolicy {
  return { tools, disableEnv: env.OMC_DISABLE_TOOLS, allow: parseAllowList(env.OMC_TOOLS_HTTP_ALLOW) };
}

/** The bearer token the server accepts: OMC_TOOLS_HTTP_TOKEN. */
export function tokenFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  return env.OMC_TOOLS_HTTP_TOKEN;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

/** The JSON of a value with object keys in sorted order, so equal arguments have equal text whatever their key order. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isPlainObject(value)) {
    const record: Record<string, unknown> = value;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function parseRequest(body: unknown): { request: InvokeRequest } | { error: string } {
  if (!isPlainObject(body)) return { error: 'request body must be a JSON object' };
  const tool = body.tool;
  if (typeof tool !== 'string' || tool === '') return { error: 'tool must be a non-empty string' };
  const args = body.args ?? {};
  if (!isPlainObject(args)) return { error: 'args must be a JSON object' };
  if (body.sessionId !== undefined) return { error: 'sessionId is not taken: the endpoint runs in the session of the server' };
  const { idempotencyKey } = body;
  if (!isOptionalString(idempotencyKey)) return { error: 'idempotencyKey must be a string' };
  return { request: { tool, args, idempotencyKey } };
}

/**
 * Whether a call to a memory tool writes. The arguments decide for the tools that also read, as in scripts/pre-tool-enforcer.mjs:
 * wiki_evidence reads with get and with reconcile unless dryRun is false, so any other action writes.
 */
function isMemoryWriteCall(tool: string, args: Record<string, unknown>): boolean {
  if (MEMORY_WRITE_TOOL_NAMES.has(tool)) return true;
  const reads = MEMORY_READ_ACTIONS.get(tool);
  if (reads !== undefined) return !reads.includes(args.action);
  switch (tool) {
    case 'memory_save':
      return args.preview !== true;
    case 'wiki_evidence':
      return !(args.action === 'get' || (args.action === 'reconcile' && args.dryRun !== false));
    case 'wiki_graph':
      return args.op === 'export';
    case 'wiki_merge':
      return args.op === 'apply';
    case 'wiki_relation_audit':
      return Array.isArray(args.verdicts);
    case 'wiki_lint':
      return args.writeReports === true;
    default:
      return false;
  }
}

function isAllowed(tool: ToolDef, allow: ReadonlySet<string>): boolean {
  if (allow.has(tool.name) || READ_ONLY_TOOL_NAMES.includes(tool.name)) return true;
  const opted = tool.category !== undefined && OPT_IN_CATEGORIES.has(tool.category);
  return tool.annotations?.readOnlyHint === true && !opted && !ALLOW_ONLY_TOOL_NAMES.has(tool.name);
}

/** Runs the tool named in `body` if the policy allows it. `body` is the parsed JSON request, not yet validated. */
export async function invokeTool(body: unknown, policy: InvokePolicy): Promise<InvokeOutcome> {
  const parsed = parseRequest(body);
  if (!('request' in parsed)) return { status: 400, body: { ok: false, error: parsed.error } };
  const { request } = parsed;

  const tool = policy.tools.find((candidate) => candidate.name === request.tool);
  if (!tool) return { status: 404, body: { ok: false, error: `tool not found: ${request.tool}` } };
  if (HARD_DENY_TOOL_NAMES.has(tool.name) || (tool.category !== undefined && HARD_DENY_CATEGORIES.has(tool.category))) {
    return { status: 403, body: { ok: false, error: `tool is not reachable over HTTP: ${tool.name}` } };
  }
  const memoryWrite = memorySwitch('memory', process.env) && isMemoryWriteCall(tool.name, request.args);
  if ((OFF_RECORD_REFUSED_TOOL_NAMES.has(tool.name) || tool.name.startsWith('hindsight_') || memoryWrite) && isOffRecordEgress({ sessionId: process.env.CLAUDE_CODE_SESSION_ID })) {
    return { status: 403, body: { ok: false, error: `tool is refused in an off-record session: ${tool.name}` } };
  }
  const enabled = getEnabledTools(policy.disableEnv, [tool]).length > 0;
  if (!enabled || !isAllowed(tool, policy.allow)) {
    return { status: 404, body: { ok: false, error: `tool not found: ${request.tool}` } };
  }

  // Only an idempotent tool replays. The key is scoped to the tool name and the arguments: a repeated key with other arguments runs
  // the handler again, and two tools never share a stored result.
  const replayKey =
    request.idempotencyKey !== undefined && tool.annotations?.idempotentHint === true
      ? `${tool.name}\u0000${request.idempotencyKey}\u0000${createHash('sha256').update(canonicalJson(request.args)).digest('hex')}`
      : undefined;
  if (replayKey !== undefined && policy.replays !== undefined) {
    const stored = policy.replays.get(replayKey);
    if (stored !== undefined) return { status: 200, body: { ok: true, result: stored } };
  }

  try {
    const result = await tool.handler(request.args);
    if (replayKey !== undefined && policy.replays !== undefined && result.isError !== true) policy.replays.set(replayKey, result);
    return { status: 200, body: { ok: true, result } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: 500, body: { ok: false, error: `tool failed: ${message}` } };
  }
}

export interface ToolsHttpOptions {
  port: number;
  /** OMC_TOOLS_HTTP_TOKEN; the server refuses to start unless it has at least TOOLS_HTTP_MIN_TOKEN_LENGTH characters. */
  token: string | undefined;
  policy: InvokePolicy;
}

/**
 * Starts POST /tools/invoke on 127.0.0.1. Requests with an Origin header, or with a Host header that is not loopback,
 * are refused with 403, so a page open in a browser cannot reach the endpoint.
 */
export async function startToolsHttpServer(options: ToolsHttpOptions): Promise<Server> {
  const token = options.token ?? '';
  if (token.length < TOOLS_HTTP_MIN_TOKEN_LENGTH) {
    throw new Error(`OMC_TOOLS_HTTP_TOKEN must be at least ${TOOLS_HTTP_MIN_TOKEN_LENGTH} characters`);
  }
  const context: ServerContext = {
    tokenDigest: digest(token),
    policy: { replays: createReplayCache(), ...options.policy },
    limiter: createFailureLimiter(),
  };
  const server = createServer((req, res) => {
    handleRequest(req, res, context).catch(() => {
      if (res.headersSent) res.end();
      else respondJson(res, 500, { ok: false, error: 'internal error' });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  return server;
}

interface ServerContext {
  tokenDigest: Buffer;
  policy: InvokePolicy;
  limiter: ReturnType<typeof createFailureLimiter>;
}

async function handleRequest(req: IncomingMessage, res: ServerResponse, context: ServerContext): Promise<void> {
  if (req.headers.origin !== undefined || !isLoopbackHost(req.headers.host)) {
    respondJson(res, 403, { ok: false, error: 'requests from a browser or a non-loopback host are refused' });
    return;
  }
  if (req.url !== INVOKE_PATH) {
    respondJson(res, 404, { ok: false, error: 'not found' });
    return;
  }
  if (req.method !== 'POST') {
    respondJson(res, 405, { ok: false, error: 'method not allowed' }, { allow: 'POST' });
    return;
  }
  const now = Date.now();
  const retryAfter = context.limiter.retryAfterSeconds(now);
  if (retryAfter > 0) {
    respondJson(res, 429, { ok: false, error: 'too many failed token attempts' }, { 'retry-after': String(retryAfter) });
    return;
  }
  if (!authorized(req.headers.authorization, context.tokenDigest)) {
    context.limiter.recordFailure(now);
    respondJson(res, 401, { ok: false, error: 'unauthorized' });
    return;
  }

  const text = await readBody(req);
  if (text === null) {
    respondJson(res, 413, { ok: false, error: 'payload too large' });
    return;
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    respondJson(res, 400, { ok: false, error: 'invalid JSON' });
    return;
  }
  const outcome = await invokeTool(body, context.policy);
  respondJson(res, outcome.status, outcome.body);
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** Compares digests, so the comparison takes the same time whatever the length of the presented token. */
function authorized(header: string | undefined, tokenDigest: Buffer): boolean {
  const prefix = 'Bearer ';
  if (header === undefined || !header.startsWith(prefix)) return false;
  return timingSafeEqual(digest(header.slice(prefix.length)), tokenDigest);
}

function isLoopbackHost(host: string | undefined): boolean {
  if (host === undefined) return false;
  return LOOPBACK_HOSTS.has(host.replace(/:\d+$/, '').toLowerCase());
}

/**
 * The request body as text, or null when it is over TOOLS_HTTP_MAX_BODY_BYTES. Past the limit the rest of the body is
 * read and dropped, so the response reaches the client before the connection closes.
 */
function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let overflow = false;
    req.on('data', (chunk: Buffer) => {
      if (overflow) return;
      total += chunk.length;
      if (total > TOOLS_HTTP_MAX_BODY_BYTES) {
        overflow = true;
        chunks.length = 0;
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(overflow ? null : Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function respondJson(res: ServerResponse, status: number, body: unknown, headers: OutgoingHttpHeaders = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}
