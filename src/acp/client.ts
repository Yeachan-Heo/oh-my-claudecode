/**
 * ACP client: starts one adapter process, runs the JSON-RPC session methods over its stdio, and
 * stops the adapter's whole process group when the turn ends.
 *
 * Process-group handling follows graph/runtime/executors/command.ts (detached spawn, group kill).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { getOmcRoot } from '../lib/worktree-paths.js';
import type { AcpAgentSpec } from './config.js';
import { PermissionGate, type PermissionContext, type PermissionParams } from './permissions.js';
import { AcpError, JsonRpcPeer, maxMessageBytes } from './jsonrpc.js';

const PROTOCOL_VERSION = 1;
const STDERR_TAIL_CHARS = 2000;
const KILL_ESCALATION_MS = 2000;

/** Base environment names passed to an adapter; LC_* and XDG_* prefixes pass too. */
const BASE_ENV_NAMES = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TZ', 'TMPDIR', 'TMP', 'TEMP'];
const BASE_ENV_PREFIXES = ['LC_', 'XDG_'];

/** Environment for an adapter: the base names, the prefixes and the alias's envAllow names only. */
export function adapterEnv(envAllow: string[], env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const base = BASE_ENV_NAMES.includes(key) || BASE_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
    if (base || envAllow.includes(key)) out[key] = value;
  }
  return out;
}

/** Signals the adapter's process group (POSIX) or the adapter alone where groups do not exist. */
export function signalAdapter(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(process.platform === 'win32' ? child.pid : -child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // The process is already gone.
    }
  }
}

export interface OpenOptions {
  spec: AcpAgentSpec;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  onUpdate(params: unknown): void;
  permission: PermissionContext;
}

interface InitializeResult {
  protocolVersion?: number;
  agentCapabilities?: { loadSession?: boolean };
}

export class AcpConnection {
  private constructor(
    private readonly child: ChildProcess,
    private readonly peer: JsonRpcPeer,
    private readonly gate: PermissionGate,
    readonly protocolVersion: number,
    readonly loadSession: boolean,
    private readonly stderrOf: () => string,
  ) {}

  static async open(options: OpenOptions): Promise<AcpConnection> {
    const env = options.env ?? process.env;
    const child = spawn(options.spec.command, options.spec.args, {
      cwd: options.cwd,
      env: adapterEnv(options.spec.envAllow, env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // Own process group, so close() can reach the adapter's children too.
      ...(process.platform === 'win32' ? {} : { detached: true }),
    });
    // A policy the run cannot answer ends the turn: the gate fails the peer with its error.
    const gate = new PermissionGate(options.permission, (error) => peer.fail(error));
    const peer = new JsonRpcPeer(
      child.stdout!,
      child.stdin!,
      {
        onRequest: async (method, params) => {
          if (method === 'session/request_permission') return gate.answer(params as PermissionParams);
          throw new Error(`unsupported client method ${method}`);
        },
        onNotification: (method, params) => {
          if (method === 'session/update') options.onUpdate(params);
        },
        onFatal: () => signalAdapter(child, 'SIGTERM'),
      },
      maxMessageBytes(env),
    );
    let stderrTail = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
    });
    try {
      const init = (await peer.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      })) as InitializeResult;
      return new AcpConnection(
        child,
        peer,
        gate,
        init.protocolVersion ?? PROTOCOL_VERSION,
        init.agentCapabilities?.loadSession === true,
        () => stderrTail,
      );
    } catch (error) {
      signalAdapter(child, 'SIGKILL');
      const reason = error instanceof Error ? error.message : String(error);
      const tail = stderrTail.trim();
      throw new AcpError('ACP_ADAPTER_FAILED', tail ? `${reason} (adapter stderr: ${tail})` : reason);
    }
  }

  async newSession(cwd: string): Promise<string> {
    const result = (await this.peer.request('session/new', { cwd, mcpServers: [] })) as { sessionId?: string };
    if (typeof result?.sessionId !== 'string') {
      throw new AcpError('ACP_PROTOCOL', 'session/new returned no sessionId');
    }
    return result.sessionId;
  }

  /** Reply text of one prompt turn; resolves with the stop reason when the turn ends. */
  async prompt(sessionId: string, text: string): Promise<string> {
    const result = (await this.peer.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text }],
    })) as { stopReason?: string };
    return result?.stopReason ?? 'end_turn';
  }

  async setModel(sessionId: string, modelId: string): Promise<void> {
    try {
      await this.peer.request('session/set_model', { sessionId, modelId });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new AcpError('ACP_MODEL_UNSUPPORTED', `Model option "${modelId}" is not supported by this agent: ${reason}`);
    }
  }

  /** Notification: the adapter answers the turn with stopReason "cancelled". Held permission requests are cancelled too. */
  cancel(sessionId: string): void {
    this.peer.notify('session/cancel', { sessionId });
    this.gate.cancelHeld();
  }

  /** Kills the adapter's process group and waits for the leader to exit. Safe to call twice. */
  async close(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const exited = once(this.child, 'exit');
    signalAdapter(this.child, 'SIGTERM');
    const escalation = setTimeout(() => signalAdapter(this.child, 'SIGKILL'), KILL_ESCALATION_MS);
    await exited;
    clearTimeout(escalation);
  }

  get stderr(): string {
    return this.stderrOf();
  }
}

export interface TurnOptions {
  spec: AcpAgentSpec;
  cwd: string;
  task: string;
  model?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  permission: PermissionContext;
}

export interface TurnResult {
  text: string;
  stopReason: string;
  sessionId: string;
  runId: string;
  eventsPath: string;
}

export function newRunId(): string {
  return `acp-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
}

/** Path of the JSON-lines stream for one run or session: .omc/state/acp/<id>.jsonl. */
export function eventsPathFor(cwd: string, id: string): string {
  const dir = join(getOmcRoot(cwd), 'state', 'acp');
  mkdirSync(dir, { recursive: true });
  return join(dir, `${id}.jsonl`);
}

/** Runs one prompt on a fresh session and stops the adapter when the turn ends. */
export async function runAcpTurn(options: TurnOptions): Promise<TurnResult> {
  const runId = newRunId();
  const eventsPath = eventsPathFor(options.cwd, runId);
  let text = '';
  const connection = await AcpConnection.open({
    spec: options.spec,
    cwd: options.cwd,
    ...(options.env ? { env: options.env } : {}),
    onUpdate: (params) => {
      appendFileSync(eventsPath, `${JSON.stringify({ method: 'session/update', params })}\n`);
      const update = (params as { update?: { sessionUpdate?: string; content?: { type?: string; text?: string } } })
        .update;
      if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        text += update.content.text ?? '';
      }
    },
    permission: options.permission,
  });
  try {
    const sessionId = await connection.newSession(options.cwd);
    if (options.model) await connection.setModel(sessionId, options.model);
    const stopReason = await withTurnTimeout(
      connection.prompt(sessionId, options.task),
      () => connection.cancel(sessionId),
      options.timeoutMs,
    );
    return { text, stopReason, sessionId, runId, eventsPath };
  } finally {
    await connection.close();
  }
}

async function withTurnTimeout<T>(turn: Promise<T>, onTimeout: () => void, timeoutMs: number | undefined): Promise<T> {
  if (!timeoutMs) return turn;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout();
      reject(new AcpError('ACP_TURN_TIMEOUT', `ACP turn exceeded ${timeoutMs} ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([turn, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
