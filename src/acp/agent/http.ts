/**
 * `omc serve`: the agent engine behind a local HTTP API. It listens on 127.0.0.1 only, and every route
 * except GET /health needs OMC_SERVE_TOKEN as a bearer token. A run keeps its events in memory, so an SSE
 * client that connects late still receives all of them, for the retention time after the run ends.
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { redactTokens } from '../../notifications/redact.js';
import { AcpError } from '../jsonrpc.js';
import { assertAcpAgentEnabled, serveToken } from './config.js';
import { type AgentEvent, AgentSession, type StopReason } from './engine.js';

export interface ServeOptions {
  port: number;
  env?: NodeJS.ProcessEnv;
  /** Working directory of the sessions. Default: the process working directory. */
  cwd?: string;
  /** Timers for keep-alive comments and jobs. Default: the process timers. */
  scheduler?: Scheduler;
  /** How long a finished run stays readable and an idle named session stays open. Default: 10 minutes. */
  retentionMs?: number;
}

export interface ServeHandle {
  host: string;
  port: number;
  close(): Promise<void>;
}

/** The timers the server uses. Tests replace them with a clock they advance by hand. */
export interface Scheduler {
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

/** Process timers, unref'd: the listening socket keeps the process alive, the timers must not. */
const systemScheduler: Scheduler = {
  setInterval: (callback, ms) => setInterval(callback, ms).unref(),
  clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout),
};

/** A keep-alive comment every 10 seconds keeps an idle chat stream open through proxies. */
const KEEP_ALIVE_MS = 10_000;

type Json = Record<string, unknown>;

/** The one model this server offers. A request's `model` field is echoed back, not looked up. */
const MODEL_ID = 'omc';

/** The only tools a session offers. readOnlyGuard refuses any other use, and any path that leaves the session directory. */
const READ_ONLY_TOOLS: readonly string[] = ['Read', 'Grep', 'Glob'];

/** Largest request body accepted, in bytes. */
const MAX_BODY_BYTES = 1024 * 1024;

/** How long a finished run stays readable, and how long a named session stays open without a run. */
const DEFAULT_RETENTION_MS = 10 * 60 * 1000;

/** Longest delay a Node timer holds. A longer one fires at once, so a longer job interval would spin. */
const MAX_TIMER_MS = 2_147_483_647;

/** Runs a job keeps. Older runs are dropped with their events. */
const JOB_HISTORY = 10;

/** Stored answers kept for Idempotency-Key. The oldest is dropped first. */
const MAX_REPLIES = 1000;

type RunState = 'running' | 'completed' | 'failed' | 'cancelled';

interface Job {
  id: string;
  intervalSeconds: number;
  prompt: string;
  handle: unknown;
  /** Runs this job started, oldest first, at most JOB_HISTORY. */
  runIds: string[];
  /** Set while the session of a tick is still starting. */
  starting: boolean;
  /** Why the last tick could not start its run, or why it was skipped. Undefined while the ticks start. */
  lastError?: string;
}

/** The responses that continue one conversation. Only its latest response can be continued. */
interface Chain {
  /** Claude session to resume. Undefined when the SDK reported none. */
  sessionId: string | undefined;
  /** The named session the conversation runs in, if the request named one. */
  name: string | undefined;
  latest: string;
  /** True while a response that continues this chain is running. */
  busy: boolean;
}

interface Run {
  id: string;
  state: RunState;
  /** Every SSE frame sent so far, replayed to late subscribers. */
  frames: string[];
  listeners: Set<() => void>;
  session: AgentSession;
  /** The named session the run uses. A run without one created its session, which closes when the run ends. */
  sessionName: string | undefined;
  /** Steer texts waiting for the turn in progress to end. Each goes to the session as the next prompt, in arrival order. */
  steerBuffer: string[];
  /** Set when the run is cancelled: from then on it takes no steer. */
  stopping: boolean;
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

  const app = new ServeApp(token, options.cwd ?? process.cwd(), options.scheduler ?? systemScheduler, options.retentionMs ?? DEFAULT_RETENTION_MS);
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
  /** The chain of each named conversation, so its responses share one latest id. */
  private readonly conversations = new Map<string, Chain>();
  /** Answers of requests with an Idempotency-Key, by scope and key, with a hash of the request. */
  private readonly replies = new Map<string, { fingerprint: string; reply: Promise<Json> }>();
  /** The conversation that produced each response, so previous_response_id can continue it. */
  private readonly responses = new Map<string, Chain>();
  private readonly jobs = new Map<string, Job>();
  /** Set by close(): a session that finishes starting after this is closed at once, and no run starts on it. */
  private closed = false;

  constructor(
    private readonly token: string,
    private readonly cwd: string,
    private readonly scheduler: Scheduler,
    private readonly retentionMs: number,
  ) {}

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const method = req.method ?? 'GET';
      if (method === 'GET' && url.pathname === '/health') return send(res, 200, { status: 'ok' });
      if (!this.authorized(req)) {
        send(res, 401, { error: { code: 'unauthorized', message: 'a valid bearer token is required' } });
        return;
      }
      const parts = url.pathname.split('/').filter((part) => part !== '');
      if (method === 'GET' && url.pathname === '/v1/capabilities') return send(res, 200, capabilities());
      if (method === 'GET' && url.pathname === '/v1/models') return send(res, 200, models());
      if (method === 'POST' && url.pathname === '/v1/runs') return await this.createRun(req, res);
      if (method === 'POST' && url.pathname === '/v1/chat/completions') return await this.chatCompletion(req, res);
      if (method === 'POST' && url.pathname === '/v1/responses') return await this.responsesCompletion(req, res);
      if (method === 'POST' && url.pathname === '/api/jobs') return await this.createJob(req, res);
      if (method === 'GET' && url.pathname === '/api/jobs') return send(res, 200, { jobs: [...this.jobs.values()].map(jobView) });
      if (method === 'DELETE' && parts.length === 3 && parts[0] === 'api' && parts[1] === 'jobs') {
        const job = this.jobs.get(parts[2]);
        if (job) return this.deleteJob(job, res);
      }
      if (parts.length === 4 && parts[0] === 'v1' && parts[1] === 'runs') {
        const run = this.runs.get(parts[2]);
        if (run) {
          if (method === 'GET' && parts[3] === 'events') return this.events(run, req, res);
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
    for (const run of this.runs.values()) if (run.state === 'running') void cancelRun(run).catch(() => undefined);
    for (const entry of this.named.values()) {
      clearTimeout(entry.idle);
      entry.session.close();
    }
    for (const job of this.jobs.values()) this.scheduler.clearInterval(job.handle);
    for (const run of this.runs.values()) if (run.sessionName === undefined) run.session.close();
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

  /**
   * Starts a session for a request. It offers only READ_ONLY_TOOLS, with no MCP servers and no pre-approval;
   * readOnlyGuard decides each use. `resume` continues a saved Claude session. If the server closed while the session
   * started, it is closed and the request fails.
   */
  private async startSession(resume?: string): Promise<AgentSession> {
    const session = await AgentSession.start({
      cwd: this.cwd,
      allowedTools: [],
      tools: [...READ_ONLY_TOOLS],
      hooks: { PreToolUse: [{ hooks: [readOnlyGuard(this.cwd)] }] },
      withoutMcpServers: true,
      // Attachments off: no @path in client text and no nested CLAUDE.md is pasted into the session.
      env: { ...process.env, CLAUDE_CODE_DISABLE_ATTACHMENTS: '1' },
      ...(resume !== undefined ? { resume } : {}),
    });
    if (this.closed) {
      session.close();
      throw new HttpError(503, 'server_closing', 'the server is closing');
    }
    return session;
  }

  /**
   * Returns the named session and whether this call started it; a new one resumes `resume`. The idle timer is cleared
   * only once a run is started.
   */
  private async namedSession(name: string, resume?: string): Promise<{ session: AgentSession; created: boolean }> {
    const existing = this.named.get(name);
    if (existing && !existing.session.finished) return { session: existing.session, created: false };
    const session = await this.startSession(resume);
    // Two requests may start the same name while the session loads: the first one registered wins.
    const raced = this.named.get(name);
    if (raced && !raced.session.finished) {
      session.close();
      return { session: raced.session, created: false };
    }
    this.named.set(name, { session });
    return { session, created: true };
  }

  /** Closes a session that no run uses, and removes it from the named sessions if it is registered there. */
  private discardSession(session: AgentSession, sessionName: string | undefined): void {
    if (sessionName !== undefined && this.named.get(sessionName)?.session === session) this.named.delete(sessionName);
    session.close();
  }

  /** Starts a run with its first prompt. A tool that needs a decision is denied at once. */
  private startRun(session: AgentSession, prompt: string, sessionName: string | undefined): Run {
    const run: Run = {
      id: randomUUID(),
      state: 'running',
      frames: [],
      listeners: new Set(),
      session,
      sessionName,
      steerBuffer: [],
      stopping: false,
    };
    this.runs.set(run.id, run);
    this.runTurn(run, prompt);
    return run;
  }

  /**
   * Sends one prompt of the run and waits for its result. The session takes one message per turn, so a steer text waits
   * in the buffer until the turn in progress ends, then goes out as the next prompt. The run ends at the result of the last
   * one. A cancelled turn ends the run at once; cancelRun has already dropped the buffer.
   */
  private runTurn(run: Run, text: string): void {
    run.session
      .prompt(neutralizeClientText(text), {
        onEvent: (event) => {
          const [name, data] = eventFrame(event);
          emit(run, name, data);
        },
        onPermission: () => Promise.resolve(false),
      })
      .then(
        (stopReason) => {
          const next = stopReason === 'cancelled' ? undefined : run.steerBuffer.shift();
          if (next !== undefined) this.runTurn(run, next);
          else this.settle(run, stopReason);
        },
        (error: unknown) => this.settle(run, error instanceof Error ? error : new Error(String(error))),
      );
  }

  /** Ends the run. It is dropped after the retention time; a named session it used closes after the same idle time. */
  private settle(run: Run, outcome: StopReason | Error): void {
    finish(run, outcome);
    const drop = setTimeout(() => this.runs.delete(run.id), this.retentionMs);
    drop.unref();
    if (run.sessionName !== undefined) this.armIdle(run.sessionName, run.session);
  }

  /** Closes a named session after the retention time without a run, unless another prompt starts first. */
  private armIdle(sessionName: string, session: AgentSession): void {
    const entry = this.named.get(sessionName);
    if (!entry || entry.session !== session) return;
    clearTimeout(entry.idle);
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

  private async steer(run: Run, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const text = requireString(body, 'text');
    // 200 means the text is in the buffer of a live run, which sends it after the turn in progress.
    if (run.state !== 'running' || run.stopping) {
      throw new HttpError(409, 'run_not_accepting_steer', 'the run is not running or is being cancelled');
    }
    run.steerBuffer.push(text);
    send(res, 200, { status: 'accepted' });
  }

  private async stop(run: Run, res: ServerResponse): Promise<void> {
    if (run.state !== 'running') throw new HttpError(409, 'run_not_running', 'the run is not running');
    await cancelRun(run);
    send(res, 200, { status: 'cancelling' });
  }

  /**
   * One chat request. X-OMC-Session-Id continues a named session; without it the request gets a fresh one.
   * Idempotency-Key replays the stored answer of a finished request that used the same key.
   */
  private async chatCompletion(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const sessionName = sessionHeader(req);
    chatPrompt(body.messages, false); // validates the messages before any session starts
    const model = typeof body.model === 'string' ? body.model : MODEL_ID;
    const id = `chatcmpl-${randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);
    if (body.stream === true) {
      const progress = body.tool_progress_events !== false;
      return this.withSession(sessionName, res, false, (session, continuing) =>
        this.streamChat(res, session, chatPrompt(body.messages, continuing), { id, created, model, progress }),
      );
    }
    return this.idempotent(req, res, 'chat', body, () =>
      this.withSession(sessionName, res, hasIdempotencyKey(req), async (session, continuing) => {
        let content = '';
        await this.runPrompt(session, chatPrompt(body.messages, continuing), (event) => {
          if (event.type === 'text') content += event.text;
        });
        return { id, object: 'chat.completion', created, model, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] };
      }),
    );
  }

  /** A job starts one run of its prompt every interval. Jobs live only as long as the server. */
  private async createJob(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const interval = body.interval_seconds;
    if (typeof interval !== 'number' || !Number.isInteger(interval) || interval < 1) {
      throw new HttpError(400, 'invalid_body', 'interval_seconds must be a whole number of seconds, at least 1');
    }
    if (interval * 1000 > MAX_TIMER_MS) {
      throw new HttpError(400, 'interval_too_long', `interval_seconds must be at most ${Math.floor(MAX_TIMER_MS / 1000)}`);
    }
    const prompt = requireString(body, 'prompt');
    const job: Job = { id: `job_${randomUUID()}`, intervalSeconds: interval, prompt, handle: undefined, runIds: [], starting: false };
    job.handle = this.scheduler.setInterval(() => this.tickJob(job), interval * 1000);
    this.jobs.set(job.id, job);
    send(res, 201, { job_id: job.id, interval_seconds: interval });
  }

  /**
   * One tick starts one run in a fresh read-only session. A tick is skipped while the job's last run is still
   * running, and a tick that cannot start leaves its reason in last_error. The next tick tries again.
   */
  private tickJob(job: Job): void {
    const last = job.runIds[job.runIds.length - 1];
    if (job.starting || (last !== undefined && this.runs.get(last)?.state === 'running')) {
      job.lastError = 'the previous run is still running; this tick was skipped';
      return;
    }
    job.starting = true;
    void this.startSession().then(
      (session) => {
        job.starting = false;
        // The job may have been deleted while the session started.
        if (!this.jobs.has(job.id)) {
          session.close();
          return;
        }
        job.runIds.push(this.startRun(session, job.prompt, undefined).id);
        while (job.runIds.length > JOB_HISTORY) this.runs.delete(job.runIds.shift() as string);
        job.lastError = undefined;
      },
      (error: unknown) => {
        job.starting = false;
        job.lastError = errorMessage(error);
      },
    );
  }

  /** Removes a job: its timer stops, its running run is cancelled, and its runs are dropped. */
  private deleteJob(job: Job, res: ServerResponse): void {
    this.scheduler.clearInterval(job.handle);
    this.jobs.delete(job.id);
    for (const runId of job.runIds) {
      const run = this.runs.get(runId);
      if (run === undefined) continue;
      if (run.state === 'running') void cancelRun(run).catch(() => undefined);
      this.runs.delete(runId);
    }
    send(res, 200, { status: 'deleted' });
  }

  /**
   * POST /v1/responses. previous_response_id continues the conversation that answered it, and `conversation` names
   * a session as X-OMC-Session-Id does. An unnamed session is closed after its turn and resumed by its Claude session id.
   */
  private async responsesCompletion(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    if (body.stream === true) throw new HttpError(400, 'unsupported_stream', 'stream is not supported on /v1/responses');
    const previous = optionalString(body, 'previous_response_id');
    const conversation = optionalString(body, 'conversation');
    if (previous !== undefined && conversation !== undefined) {
      throw new HttpError(400, 'conflicting_session', 'name either previous_response_id or conversation, not both');
    }
    responsesPrompt(body.input, false); // validates the input before any session starts
    const model = typeof body.model === 'string' ? body.model : MODEL_ID;
    const created = Math.floor(Date.now() / 1000);
    const keyed = hasIdempotencyKey(req);
    return this.idempotent(req, res, 'responses', body, async () => {
      const chain = previous === undefined ? undefined : this.continuable(previous);
      const name = chain !== undefined ? chain.name : conversation;
      const target: Chain = chain ?? (name !== undefined ? this.conversationChain(name) : { sessionId: undefined, name: undefined, latest: '', busy: false });
      // One turn at a time per chain: a second response on the same previous_response_id would fork the conversation.
      // The chain is taken before the session starts, so a request that arrives meanwhile is refused.
      if (target.busy) throw new HttpError(409, 'session_busy', 'the conversation is already running a response');
      target.busy = true;
      let session: AgentSession;
      let stop: StopReason;
      let text = '';
      try {
        // A named session that was closed for being idle is started again from the conversation's Claude session.
        const acquired =
          name !== undefined ? await this.namedSession(name, target.sessionId) : { session: await this.startSession(chain?.sessionId), created: true };
        session = acquired.session;
        // A client that left while the session started gets no turn, unless a retry with its key may read the answer.
        if (res.destroyed && !keyed) {
          if (acquired.created) this.discardSession(session, name);
          return { error: 'client_disconnected' };
        }
        if (session.busy) {
          if (acquired.created) this.discardSession(session, name);
          throw new HttpError(409, 'session_busy', 'the session is running a prompt');
        }
        if (name !== undefined) clearTimeout(this.named.get(name)?.idle);
        // A new named session holds history only when it resumed one.
        const continuing = chain !== undefined || (conversation !== undefined && (!acquired.created || target.sessionId !== undefined));
        const prompt = responsesPrompt(body.input, continuing);
        this.cancelOnDisconnect(res, session, keyed);
        try {
          stop = await this.runPrompt(session, prompt, (event) => {
            if (event.type === 'text') text += event.text;
          });
        } finally {
          // A session named by the request stays open for its conversation; an unnamed one lives for this turn.
          if (name === undefined) session.close();
          else this.armIdle(name, session);
        }
      } finally {
        target.busy = false;
      }
      const id = `resp_${randomUUID()}`;
      // A turn the client cut short is not registered: the client never saw its id, so the chain stays where it was.
      if (stop !== 'cancelled') {
        target.sessionId = session.sessionId ?? target.sessionId;
        target.latest = id;
        if (target.name !== undefined || target.sessionId !== undefined) this.responses.set(id, target);
      }
      return {
        id,
        object: 'response',
        created_at: created,
        status: stop === 'cancelled' ? 'cancelled' : 'completed',
        model,
        output: [
          { id: `msg_${randomUUID()}`, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] },
        ],
        output_text: text,
      };
    });
  }

  /** The chain a previous_response_id continues. Only the latest response of a conversation can be continued. */
  private continuable(responseId: string): Chain {
    const chain = this.responses.get(responseId);
    if (chain === undefined) throw new HttpError(404, 'previous_response_not_found', `no response ${responseId}`);
    if (chain.latest !== responseId) {
      throw new HttpError(409, 'previous_response_superseded', `${responseId} is not the latest response of its conversation`);
    }
    return chain;
  }

  /** The chain of a named conversation, created on its first response. */
  private conversationChain(name: string): Chain {
    let chain = this.conversations.get(name);
    if (chain === undefined) {
      chain = { sessionId: undefined, name, latest: '', busy: false };
      this.conversations.set(name, chain);
    }
    return chain;
  }

  /**
   * Runs `work` in the named session, or in a fresh session that is closed afterwards. `work` learns whether the
   * named session continues an earlier conversation. A client that goes away stops its turn, because nobody reads
   * the rest of it. With `keepOnDisconnect` the turn runs on, so that a retry can read the answer.
   */
  private async withSession<T>(
    sessionName: string | undefined,
    res: ServerResponse,
    keepOnDisconnect: boolean,
    work: (session: AgentSession, continuing: boolean) => Promise<T>,
  ): Promise<T> {
    const { session, created } =
      sessionName === undefined ? { session: await this.startSession(), created: true } : await this.namedSession(sessionName);
    if (res.destroyed && !keepOnDisconnect) {
      if (created) this.discardSession(session, sessionName);
      return undefined as T;
    }
    if (session.busy) {
      if (created) this.discardSession(session, sessionName);
      throw new HttpError(409, 'session_busy', 'the session is running a prompt');
    }
    if (sessionName !== undefined) clearTimeout(this.named.get(sessionName)?.idle);
    this.cancelOnDisconnect(res, session, keepOnDisconnect);
    try {
      return await work(session, sessionName !== undefined && !created);
    } finally {
      if (sessionName === undefined) session.close();
      else this.armIdle(sessionName, session);
    }
  }

  /**
   * Stops the turn when the client goes away. With `keep`, the turn runs on so that a retry with the same
   * Idempotency-Key can read its answer; closing the server stops it either way.
   */
  private cancelOnDisconnect(res: ServerResponse, session: AgentSession, keep: boolean): void {
    res.on('close', () => {
      if (!res.writableFinished && (!keep || this.closed)) void session.cancel().catch(() => undefined);
    });
  }

  /**
   * Sends the answer of `work`. A key seen before gets the same answer again, and `work` does not run twice.
   * The same key on a request with another body or session answers 422.
   */
  private async idempotent(req: IncomingMessage, res: ServerResponse, scope: string, body: Json, work: () => Promise<Json>): Promise<void> {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key === '') {
      send(res, 200, await work());
      return;
    }
    const slot = `${scope}:${key}`;
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([scope, req.headers['x-omc-session-id'] ?? '', body]))
      .digest('hex');
    let stored = this.replies.get(slot);
    if (stored !== undefined && stored.fingerprint !== fingerprint) {
      throw new HttpError(422, 'idempotency_key_reused', 'this Idempotency-Key was used for a different request');
    }
    if (stored === undefined) {
      stored = { fingerprint, reply: work() };
      this.replies.set(slot, stored);
      if (this.replies.size > MAX_REPLIES) this.replies.delete(this.replies.keys().next().value as string);
      void stored.reply.catch(() => {
        this.replies.delete(slot);
      });
    }
    send(res, 200, await stored.reply);
  }

  /**
   * Streams a chat turn as chat.completion.chunk frames. With `progress`, each tool use is also sent as an
   * omc.tool.progress event carrying the tool name, not its input.
   */
  private async streamChat(
    res: ServerResponse,
    session: AgentSession,
    prompt: string,
    out: { id: string; created: number; model: string; progress: boolean },
  ): Promise<void> {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const keepAlive = this.scheduler.setInterval(() => {
      if (!res.destroyed) res.write(': keep-alive\n\n');
    }, KEEP_ALIVE_MS);
    try {
      await this.runPrompt(session, prompt, (event) => {
        if (event.type === 'text') {
          streamFrame(res, JSON.stringify(chunk(out.id, out.created, out.model, { content: event.text }, null)));
        } else if (event.type === 'tool_call' && out.progress && !res.destroyed) {
          res.write(`event: omc.tool.progress\ndata: ${JSON.stringify({ id: event.id, name: event.name })}\n\n`);
        }
      });
      streamFrame(res, JSON.stringify(chunk(out.id, out.created, out.model, {}, 'stop')));
    } catch (error) {
      // The status line is already sent, so a failed turn ends the stream with an error frame.
      streamFrame(res, JSON.stringify({ error: { message: errorMessage(error), type: 'turn_failed' } }));
    } finally {
      this.scheduler.clearInterval(keepAlive);
    }
    streamFrame(res, '[DONE]');
    res.end();
  }

  /** A chat, responses or streamed turn. A tool that needs a decision is denied. Resolves with why the turn stopped. */
  private runPrompt(session: AgentSession, prompt: string, onEvent: (event: AgentEvent) => void): Promise<StopReason> {
    return session.prompt(neutralizeClientText(prompt), {
      onEvent,
      onPermission: () => Promise.resolve(false),
    });
  }
}

/** A value with the tokens of every string redacted. The structure stays, so the client reads the same shape. */
function redactDeep(value: unknown): unknown {
  if (typeof value === 'string') return redactTokens(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactDeep(item)]));
  return value;
}

/** Reports each steer text the run will not send. */
function dropSteers(run: Run): void {
  for (const text of run.steerBuffer.splice(0)) emit(run, 'steer.dropped', { text });
}

/** Cancels the run's turn. The steer texts not yet sent are dropped, and the run takes no more steer. */
function cancelRun(run: Run): Promise<boolean> {
  run.stopping = true;
  dropSteers(run);
  return run.session.cancel();
}

function finish(run: Run, outcome: StopReason | Error): void {
  if (run.state !== 'running') return;
  dropSteers(run);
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
  if (run.sessionName === undefined) run.session.close();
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
      return ['tool.start', { id: event.id, name: event.name, input: redactDeep(event.input) }];
    case 'tool_call_update':
      return ['tool.end', { id: event.id, status: event.status, ...(event.output !== undefined ? { output: event.output } : {}) }];
  }
}

function chunk(id: string, created: number, model: string, delta: Json, finishReason: string | null): Json {
  return { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finishReason }] };
}

/**
 * The prompt for a chat request. A new conversation folds all its messages into one prompt. A continued
 * session already holds its history, so only the last user message is sent.
 */
function chatPrompt(messages: unknown, continuing: boolean): string {
  if (!Array.isArray(messages) || messages.length === 0) throw new HttpError(400, 'invalid_messages', 'messages must be a non-empty array');
  const turns = messages.map((message: unknown) => {
    if (!isRecord(message) || typeof message.role !== 'string') throw new HttpError(400, 'invalid_messages', 'every message needs a role');
    if (!['system', 'developer', 'user', 'assistant'].includes(message.role)) {
      throw new HttpError(400, 'unsupported_role', `role "${message.role}" is not supported; use system, developer, user or assistant`);
    }
    return { role: message.role, text: contentText(message.content) };
  });
  const last = turns[turns.length - 1];
  if (last.role !== 'user') throw new HttpError(400, 'invalid_messages', 'the last message must come from the user');
  if (continuing || turns.length === 1) return last.text;
  const instructions = turns.filter((turn) => turn.role === 'system' || turn.role === 'developer').map((turn) => turn.text);
  if (instructions.length > 0) {
    // `developer` is the name newer clients give the instructions that `system` used to carry.
    const earlier = turns
      .slice(0, turns.length - 1)
      .filter((turn) => turn.role === 'user' || turn.role === 'assistant')
      .map((turn) => `${turn.role === 'user' ? 'User' : 'Assistant'}: ${turn.text}`);
    const parts = [...instructions];
    if (earlier.length > 0) parts.push(`Earlier conversation:\n${earlier.join('\n')}`);
    parts.push(last.text);
    return parts.join('\n\n');
  }
  return turns.map((turn) => `${turn.role}: ${turn.text}`).join('\n\n');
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

/**
 * Client text as the SDK may read it. A space after every `@` keeps an `@path` in it from being read as a file. A text that
 * starts with `/` (after its leading spaces) would run a CLI command, so it gets a marker in front.
 */
function neutralizeClientText(text: string): string {
  const spaced = text.replace(/@/g, '@ ');
  return /^\s*\//.test(spaced) ? `[client] ${spaced}` : spaced;
}

/** The prompt for a responses request: a string input is the prompt, a list of messages goes through chatPrompt. */
function responsesPrompt(input: unknown, continuing: boolean): string {
  if (typeof input === 'string' && input !== '') return input;
  if (Array.isArray(input)) return chatPrompt(input, continuing);
  throw new HttpError(400, 'invalid_input', 'input must be a non-empty string or a list of messages');
}

/** The session a request names with X-OMC-Session-Id, or undefined when it names none. */
function sessionHeader(req: IncomingMessage): string | undefined {
  const value = req.headers['x-omc-session-id'];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value === '') throw new HttpError(400, 'invalid_session', 'X-OMC-Session-Id must be a non-empty string');
  return value;
}

function hasIdempotencyKey(req: IncomingMessage): boolean {
  const key = req.headers['idempotency-key'];
  return typeof key === 'string' && key !== '';
}

function models(): Json {
  return { object: 'list', data: [{ id: MODEL_ID, object: 'model', created: 0, owned_by: 'omc' }] };
}

function capabilities(): Json {
  return {
    schema_version: '1.0',
    kind: 'serve',
    engine: 'claude-agent-sdk',
    endpoints: [
      'GET /health',
      'GET /v1/capabilities',
      'GET /v1/models',
      'POST /v1/runs',
      'GET /v1/runs/:id/events',
      'POST /v1/runs/:id/steer',
      'POST /v1/runs/:id/stop',
      'POST /v1/chat/completions',
      'POST /v1/responses',
      'POST /api/jobs',
      'GET /api/jobs',
      'DELETE /api/jobs/:id',
    ],
    features: { streaming: true, steer: true, chat_completions: true, responses: true, jobs: true },
    settings: {
      keep_alive_seconds: KEEP_ALIVE_MS / 1000,
      read_only_tools: [...READ_ONLY_TOOLS],
      max_interval_seconds: Math.floor(MAX_TIMER_MS / 1000),
      jobs_persist_across_restarts: false,
    },
  };
}

function jobView(job: Job): Json {
  const latest = job.runIds[job.runIds.length - 1];
  return {
    job_id: job.id,
    interval_seconds: job.intervalSeconds,
    ...(latest !== undefined ? { run_id: latest } : {}),
    run_ids: [...job.runIds],
    ...(job.lastError !== undefined ? { last_error: job.lastError } : {}),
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

/**
 * The PreToolUse hook of every HTTP session. It refuses a tool outside READ_ONLY_TOOLS and a path or glob that leaves
 * the session directory. An allowed use goes on to the SDK's own checks; a check that cannot finish refuses.
 */
function readOnlyGuard(cwd: string): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return { continue: true };
    let refusal: string | undefined;
    try {
      refusal = refusalOf(cwd, input.tool_name, input.tool_input);
    } catch (error) {
      refusal = `${input.tool_name} could not be checked: ${errorMessage(error)}`;
    }
    if (refusal === undefined) return { continue: true };
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: refusal } };
  };
}

/** Why a tool use is refused, or undefined when it may go on. */
function refusalOf(cwd: string, tool: string, input: unknown): string | undefined {
  if (!READ_ONLY_TOOLS.includes(tool)) return `${tool} is not available over HTTP`;
  const args: Json = isRecord(input) ? input : {};
  const root = realpathSync(cwd);
  if (tool === 'Read') return placeRefusal(root, args.file_path, 'file_path');
  const pattern = tool === 'Glob' ? args.pattern : args.glob;
  if (tool === 'Glob' && pattern === undefined) return 'pattern is required';
  if (pattern !== undefined && !patternStaysInside(pattern)) return `pattern ${JSON.stringify(pattern)} leaves the session directory`;
  return args.path === undefined ? undefined : placeRefusal(root, args.path, 'path');
}

/** Refuses a value that is not a path string, starts with ~, or lands outside root once symlinks are followed. */
function placeRefusal(root: string, value: unknown, field: string): string | undefined {
  // Trimmed first: the SDK trims a path before it reads it, so a leading space must not make an outside path look inside.
  const path = typeof value === 'string' ? value.trim() : '';
  if (path === '') return `${field} must be a non-empty string`;
  if (path.startsWith('~')) return `${path} leaves the session directory`;
  const place = realpathWithin(resolve(root, path));
  return place === root || place.startsWith(root + sep) ? undefined : `${path} leaves the session directory`;
}

/** A glob is refused when it is absolute, starts at ~, or climbs with `..`: it would name files outside the session. */
function patternStaysInside(pattern: unknown): boolean {
  if (typeof pattern !== 'string') return false;
  const glob = pattern.trim();
  return !isAbsolute(glob) && !glob.startsWith('~') && !glob.includes('..');
}

/**
 * The real place of a path, with symlinks followed. A part that does not exist yet keeps its name, so a new file is
 * placed too; a dangling symlink is not a new file and throws.
 */
function realpathWithin(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const parent = dirname(path);
    if (code !== 'ENOENT' || parent === path || isSymlink(path)) throw error;
    return join(realpathWithin(parent), basename(path));
  }
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}
