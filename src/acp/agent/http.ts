/**
 * `omc serve`: the agent engine behind a local HTTP API. It listens on 127.0.0.1 only, and every
 * /v1 route needs OMC_SERVE_TOKEN as a bearer token. A run keeps its events in memory, so an SSE
 * client that connects late still receives all of them, for the retention time after the run ends.
 */
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AcpError } from '../jsonrpc.js';
import { assertAcpAgentEnabled, serveToken } from './config.js';
import { type AgentEvent, AgentSession, type PermissionRequest, type StopReason } from './engine.js';

export interface ServeOptions {
  port: number;
  env?: NodeJS.ProcessEnv;
  /** Working directory of the sessions. Default: the process working directory. */
  cwd?: string;
  /** How long a finished run stays readable and an idle named session stays open. Default: 10 minutes. */
  retentionMs?: number;
}

export interface ServeHandle {
  host: string;
  port: number;
  close(): Promise<void>;
}

type Json = Record<string, unknown>;

/** Largest request body accepted, in bytes. */
const MAX_BODY_BYTES = 1024 * 1024;

/** How long a finished run stays readable, and how long a named session stays open without a run. */
const DEFAULT_RETENTION_MS = 10 * 60 * 1000;

type RunState = 'running' | 'completed' | 'failed' | 'cancelled';

interface Run {
  id: string;
  state: RunState;
  /** Every SSE frame sent so far, replayed to late subscribers. */
  frames: string[];
  listeners: Set<() => void>;
  approvals: Map<string, (allowed: boolean) => void>;
  session: AgentSession;
  /** A session the run created for itself is closed when the run ends. */
  ownsSession: boolean;
}

/** A named session, and the timer that closes it after the retention time without a run. */
interface NamedSession {
  session: AgentSession;
  idle?: NodeJS.Timeout;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

/** Starts the server. Throws AcpError when the switch is off or OMC_SERVE_TOKEN is not set. */
export async function startServe(options: ServeOptions): Promise<ServeHandle> {
  const env = options.env ?? process.env;
  assertAcpAgentEnabled(env);
  const token = serveToken(env);
  if (!token) throw new AcpError('ACP_SERVE_TOKEN_MISSING', 'OMC_SERVE_TOKEN must be set: omc serve only runs with a bearer token');

  const app = new ServeApp(token, options.cwd ?? process.cwd(), options.retentionMs ?? DEFAULT_RETENTION_MS);
  const server = createServer((req, res) => void app.handle(req, res));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '127.0.0.1', () => resolve());
  });
  const { address: host, port } = server.address() as AddressInfo;
  return { host, port, close: () => app.close(server) };
}

class ServeApp {
  private readonly runs = new Map<string, Run>();
  private readonly named = new Map<string, NamedSession>();
  /** Set by close(): a session that finishes starting after this is closed at once, and no run starts on it. */
  private closed = false;

  constructor(
    private readonly token: string,
    private readonly cwd: string,
    private readonly retentionMs: number,
  ) {}

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!this.authorized(req)) {
        send(res, 401, { error: { code: 'unauthorized', message: 'a valid bearer token is required' } });
        return;
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const method = req.method ?? 'GET';
      const parts = url.pathname.split('/').filter((part) => part !== '');
      if (method === 'GET' && url.pathname === '/v1/capabilities') return send(res, 200, capabilities());
      if (method === 'POST' && url.pathname === '/v1/runs') return await this.createRun(req, res);
      if (method === 'POST' && url.pathname === '/v1/chat/completions') return await this.chatCompletion(req, res);
      if (parts.length === 4 && parts[0] === 'v1' && parts[1] === 'runs') {
        const run = this.runs.get(parts[2]);
        if (run) {
          if (method === 'GET' && parts[3] === 'events') return this.events(run, req, res);
          if (method === 'POST' && parts[3] === 'approval') return await this.approval(run, req, res);
          if (method === 'POST' && parts[3] === 'steer') return await this.steer(run, req, res);
          if (method === 'POST' && parts[3] === 'stop') return await this.stop(run, res);
        }
      }
      send(res, 404, { error: { code: 'not_found', message: `no route for ${method} ${url.pathname}` } });
    } catch (error) {
      if (error instanceof HttpError) {
        if (!res.headersSent) send(res, error.status, { error: { code: error.code, message: error.message } });
        else res.end();
        return;
      }
      if (!res.headersSent) send(res, 500, { error: { code: 'internal', message: errorMessage(error) } });
      else res.end();
    }
  }

  /** Ends the sessions and the listening socket, and drops the open connections. */
  async close(server: Server): Promise<void> {
    this.closed = true;
    // A running turn is interrupted first, so the SDK does not keep working after the server is gone.
    for (const run of this.runs.values()) if (run.state === 'running') void run.session.cancel().catch(() => undefined);
    for (const entry of this.named.values()) {
      clearTimeout(entry.idle);
      entry.session.close();
    }
    for (const run of this.runs.values()) if (run.ownsSession) run.session.close();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  private authorized(req: IncomingMessage): boolean {
    const provided = Buffer.from(req.headers.authorization ?? '');
    const expected = Buffer.from(`Bearer ${this.token}`);
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  }

  private async createRun(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    if (this.closed) throw new HttpError(503, 'server_closing', 'the server is closing');
    const prompt = requireString(body, 'prompt');
    const sessionName = optionalString(body, 'session');
    const { session, created } =
      sessionName === undefined ? { session: await this.startSession(), created: true } : await this.namedSession(sessionName);
    // A client that left while the session started gets no run. A session this request started is closed;
    // a resumed one stays, since someone else may be using it.
    if (res.destroyed) {
      if (created) this.discardSession(session, sessionName);
      return;
    }
    if (session.busy) throw new HttpError(409, 'session_busy', 'the session is running a prompt');
    if (sessionName !== undefined) clearTimeout(this.named.get(sessionName)?.idle);
    const run = this.startRun(session, prompt, sessionName);
    send(res, 202, { run_id: run.id, ...(sessionName !== undefined ? { session: sessionName } : {}) });
  }

  /** Returns the named session and whether this call started it. The idle timer is cleared only once a run is started. */
  private async namedSession(name: string): Promise<{ session: AgentSession; created: boolean }> {
    const existing = this.named.get(name);
    if (existing && !existing.session.finished) return { session: existing.session, created: false };
    const session = await this.startSession();
    // Two requests may start the same name while the session loads: the first one registered wins.
    const raced = this.named.get(name);
    if (raced && !raced.session.finished) {
      session.close();
      return { session: raced.session, created: false };
    }
    this.named.set(name, { session });
    return { session, created: true };
  }

  /** Starts a session for a request. If the server closed while it started, the session is closed and the request fails. */
  private async startSession(): Promise<AgentSession> {
    const session = await AgentSession.start({ cwd: this.cwd });
    if (this.closed) {
      session.close();
      throw new HttpError(503, 'server_closing', 'the server is closing');
    }
    return session;
  }

  /** Closes a session that no run uses, and removes it from the named sessions if it is registered there. */
  private discardSession(session: AgentSession, sessionName: string | undefined): void {
    if (sessionName !== undefined && this.named.get(sessionName)?.session === session) this.named.delete(sessionName);
    session.close();
  }

  private startRun(session: AgentSession, prompt: string, sessionName: string | undefined): Run {
    const run: Run = {
      id: randomUUID(),
      state: 'running',
      frames: [],
      listeners: new Set(),
      approvals: new Map(),
      session,
      ownsSession: sessionName === undefined,
    };
    this.runs.set(run.id, run);
    const settle = (outcome: StopReason | Error): void => {
      finish(run, outcome);
      this.retire(run, sessionName);
    };
    session
      .prompt(prompt, {
        onEvent: (event) => {
          const [name, data] = eventFrame(event);
          emit(run, name, data);
        },
        onPermission: (request) => askApproval(run, request),
      })
      .then(
        (stopReason) => settle(stopReason),
        (error: unknown) => settle(error instanceof Error ? error : new Error(String(error))),
      );
    return run;
  }

  /** Drops a finished run after the retention time; a named session it used closes after the same idle time. */
  private retire(run: Run, sessionName: string | undefined): void {
    const drop = setTimeout(() => this.runs.delete(run.id), this.retentionMs);
    drop.unref();
    if (sessionName === undefined) return;
    const entry = this.named.get(sessionName);
    if (!entry || entry.session !== run.session) return;
    entry.idle = setTimeout(() => {
      if (this.named.get(sessionName) !== entry || entry.session.busy) return;
      this.named.delete(sessionName);
      entry.session.close();
    }, this.retentionMs);
    entry.idle.unref();
  }

  private events(run: Run, req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    let sent = 0;
    const flush = (): void => {
      while (sent < run.frames.length) res.write(run.frames[sent++]);
      if (run.state !== 'running') {
        run.listeners.delete(flush);
        res.end();
      }
    };
    run.listeners.add(flush);
    req.on('close', () => run.listeners.delete(flush));
    flush();
  }

  private async approval(run: Run, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const approvalId = requireString(body, 'approval_id');
    const decision = requireString(body, 'decision');
    if (decision !== 'allow' && decision !== 'deny') throw new HttpError(400, 'invalid_decision', 'decision must be allow or deny');
    const decide = run.approvals.get(approvalId);
    if (!decide) throw new HttpError(404, 'approval_not_found', `no pending approval ${approvalId}`);
    run.approvals.delete(approvalId);
    decide(decision === 'allow');
    send(res, 200, { status: 'recorded' });
  }

  private async steer(run: Run, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const text = requireString(body, 'text');
    if (run.state !== 'running') throw new HttpError(409, 'run_not_accepting_steer', 'the run is not running');
    try {
      run.session.steer(text);
    } catch {
      throw new HttpError(409, 'run_not_accepting_steer', 'the run is not running');
    }
    send(res, 200, { status: 'accepted' });
  }

  private async stop(run: Run, res: ServerResponse): Promise<void> {
    if (run.state !== 'running') throw new HttpError(409, 'run_not_running', 'the run is not running');
    await run.session.cancel();
    send(res, 200, { status: 'cancelling' });
  }

  /** One-shot chat: a fresh session per request. Tools that need approval are denied (no approval channel). */
  private async chatCompletion(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const prompt = chatPrompt(body.messages);
    const model = typeof body.model === 'string' ? body.model : 'omc';
    const id = `chatcmpl-${randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);
    const session = await this.startSession();
    // A client that left while the session started gets no turn: its close event has already passed.
    if (res.destroyed) {
      session.close();
      return;
    }
    // A client that goes away stops its turn: nobody reads the rest of it.
    res.on('close', () => {
      if (!res.writableFinished) void session.cancel().catch(() => undefined);
    });
    try {
      if (body.stream === true) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        try {
          await session.prompt(prompt, {
            onEvent: (event) => {
              if (event.type === 'text') streamFrame(res, JSON.stringify(chunk(id, created, model, { content: event.text }, null)));
            },
            onPermission: () => Promise.resolve(false),
          });
          streamFrame(res, JSON.stringify(chunk(id, created, model, {}, 'stop')));
        } catch (error) {
          // The status line is already sent, so a failed turn ends the stream with an error frame.
          streamFrame(res, JSON.stringify({ error: { message: errorMessage(error), type: 'turn_failed' } }));
        }
        streamFrame(res, '[DONE]');
        res.end();
        return;
      }
      let content = '';
      await session.prompt(prompt, {
        onEvent: (event) => {
          if (event.type === 'text') content += event.text;
        },
        onPermission: () => Promise.resolve(false),
      });
      send(res, 200, {
        id,
        object: 'chat.completion',
        created,
        model,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      });
    } finally {
      session.close();
    }
  }
}

/**
 * The OpenAI-style conversation as one prompt: system text first, then the earlier user and assistant
 * turns, then the last user message. Content is a string or an array of text parts.
 */
function chatPrompt(messages: unknown): string {
  if (!Array.isArray(messages)) throw new HttpError(400, 'invalid_messages', 'messages must be an array');
  const turns = messages.map((message) => {
    if (!isRecord(message) || typeof message.role !== 'string') throw new HttpError(400, 'invalid_messages', 'each message needs a role');
    if (!['system', 'developer', 'user', 'assistant'].includes(message.role)) {
      throw new HttpError(400, 'unsupported_role', `role "${message.role}" is not supported; use system, developer, user or assistant`);
    }
    return { role: message.role, text: contentText(message.content) };
  });
  const last = turns.map((turn) => turn.role).lastIndexOf('user');
  if (last === -1) throw new HttpError(400, 'invalid_messages', 'messages must contain a user message');
  // `developer` is the name newer clients give the instructions that `system` used to carry.
  const parts = turns.filter((turn) => turn.role === 'system' || turn.role === 'developer').map((turn) => turn.text);
  const earlier = turns
    .slice(0, last)
    .filter((turn) => turn.role === 'user' || turn.role === 'assistant')
    .map((turn) => `${turn.role === 'user' ? 'User' : 'Assistant'}: ${turn.text}`);
  if (earlier.length > 0) parts.push(`Earlier conversation:\n${earlier.join('\n')}`);
  parts.push(turns[last].text);
  return parts.join('\n\n');
}

/** Text of one message: a string, or an array whose parts must all be text. */
function contentText(content: unknown): string {
  if (content === undefined || content === null) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) throw new HttpError(400, 'invalid_messages', 'message content must be a string or an array of text parts');
  return content
    .map((part) => {
      if (!isRecord(part) || part.type !== 'text' || typeof part.text !== 'string') {
        throw new HttpError(400, 'unsupported_content', 'only text content parts are supported');
      }
      return part.text;
    })
    .join('\n');
}

/** A run asks the client to decide one tool use; the decision comes back through POST /approval. */
function askApproval(run: Run, request: PermissionRequest): Promise<boolean> {
  const approvalId = randomUUID();
  return new Promise<boolean>((resolve) => {
    run.approvals.set(approvalId, resolve);
    emit(run, 'approval.requested', { approval_id: approvalId, tool: request.toolName, input: request.input });
  });
}

function finish(run: Run, outcome: StopReason | Error): void {
  if (run.state !== 'running') return;
  for (const decide of run.approvals.values()) decide(false);
  run.approvals.clear();
  if (outcome instanceof Error) {
    run.state = 'failed';
    emit(run, 'run.failed', { error: outcome.message });
  } else if (outcome === 'cancelled') {
    run.state = 'cancelled';
    emit(run, 'run.cancelled', { stop_reason: outcome });
  } else {
    run.state = 'completed';
    emit(run, 'run.completed', { stop_reason: outcome });
  }
  if (run.ownsSession) run.session.close();
}

function emit(run: Run, name: string, data: Json): void {
  run.frames.push(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  for (const listener of run.listeners) listener();
}

function eventFrame(event: AgentEvent): [string, Json] {
  switch (event.type) {
    case 'text':
      return ['message.delta', { text: event.text }];
    case 'tool_call':
      return ['tool.start', { id: event.id, name: event.name, input: event.input }];
    case 'tool_call_update':
      return ['tool.end', { id: event.id, status: event.status, ...(event.output !== undefined ? { output: event.output } : {}) }];
    case 'steer_dropped':
      return ['steer.dropped', { text: event.text }];
  }
}

function chunk(id: string, created: number, model: string, delta: Json, finishReason: string | null): Json {
  return { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finishReason }] };
}

function capabilities(): Json {
  return {
    schema_version: '1.0',
    kind: 'serve',
    engine: 'claude-agent-sdk',
    endpoints: [
      'GET /v1/capabilities',
      'POST /v1/runs',
      'GET /v1/runs/:id/events',
      'POST /v1/runs/:id/approval',
      'POST /v1/runs/:id/steer',
      'POST /v1/runs/:id/stop',
      'POST /v1/chat/completions',
    ],
    features: { streaming: true, approvals: true, steer: true, chat_completions: true },
  };
}

/** One SSE data frame of a streamed chat; nothing is written once the client has gone. */
function streamFrame(res: ServerResponse, data: string): void {
  if (!res.destroyed) res.write(`data: ${data}\n\n`);
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Json> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const piece of req) {
    const buffer = piece as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'body_too_large', `the body is over ${MAX_BODY_BYTES} bytes`);
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  let parsed: unknown;
  try {
    parsed = text === '' ? {} : JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid_json', 'the body is not valid JSON');
  }
  if (!isRecord(parsed)) throw new HttpError(400, 'invalid_json', 'the body must be a JSON object');
  return parsed;
}

function requireString(body: Json, key: string): string {
  const value = body[key];
  if (typeof value !== 'string' || value === '') throw new HttpError(400, 'invalid_body', `${key} must be a non-empty string`);
  return value;
}

function optionalString(body: Json, key: string): string | undefined {
  if (body[key] === undefined) return undefined;
  return requireString(body, key);
}

function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
