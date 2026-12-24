/**
 * One conversation with the Claude Agent SDK. A single long-lived query() reads user messages from
 * a queue, so a running turn can be interrupted (interrupt() needs streaming input) and steered.
 * SDK messages become AgentEvents for the turn that is running; the protocol layers (ACP, HTTP)
 * only translate those events.
 */
import type {
  McpServerConfig,
  Options,
  PermissionMode,
  PermissionResult,
  Query,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { AcpError } from '../jsonrpc.js';

/**
 * The SDK and the OMC session factory load when a session starts, not when this module does. bridge/cli.cjs reaches this
 * module through `omc acp agent` and `omc serve`; a static import here would put the SDK's require() into the bundle.
 */
interface SessionDeps {
  query: typeof import('@anthropic-ai/claude-agent-sdk').query;
  createOmcSession: typeof import('../../index.js').createOmcSession;
  createOmcToolsServer: typeof import('../../index.js').createOmcToolsServer;
}

async function loadSessionDeps(): Promise<SessionDeps> {
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const { createOmcSession, createOmcToolsServer } = await import('../../index.js');
  return { query, createOmcSession, createOmcToolsServer };
}

export type StopReason = 'end_turn' | 'cancelled' | 'max_turn_requests';

/** A steered text the turn ended before the SDK received it, reported once for each, before the turn's final event. */
export type AgentEvent =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: unknown }
  | { type: 'tool_call_update'; id: string; status: 'completed' | 'failed'; output?: string }
  | { type: 'steer_dropped'; text: string };

export interface PermissionRequest {
  toolUseId: string;
  toolName: string;
  input: Record<string, unknown>;
}

export interface TurnHandlers {
  onEvent(event: AgentEvent): void;
  /** Resolves true to let the tool run, false to deny it. */
  onPermission(request: PermissionRequest): Promise<boolean>;
}

export interface AgentSessionOptions {
  cwd: string;
  /** Claude session id to continue (session/load). */
  resume?: string;
  mcpServers?: Record<string, McpServerConfig>;
  /** Called once the SDK reports the Claude session id of this conversation. */
  onSessionId?: (sessionId: string) => void;
}

/**
 * Built-in tools that only read. The SDK runs a tool listed in allowedTools without asking the client, so this set is the
 * whole pre-approval. WebSearch, WebFetch, TodoWrite, external MCP tools, Bash, Edit, Write, Task and every OMC tool go
 * through canUseTool and the client decides.
 */
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep']);

function preApprovedTools(allowedTools: string[] = []): string[] {
  return allowedTools.filter(tool => READ_TOOLS.has(tool));
}

interface Turn {
  handlers: TurnHandlers;
  resolve(stopReason: StopReason): void;
  reject(error: Error): void;
}

type Block = Record<string, unknown>;

export class AgentSession {
  private readonly queue = new PromptQueue();
  private readonly query: Query;
  private readonly onSessionId: ((sessionId: string) => void) | undefined;
  private turn: Turn | undefined;
  private cancelling = false;
  /** User messages sent to the SDK whose result has not arrived: the prompt, or the message being answered. */
  private pendingResults = 0;
  /** Steered texts not yet sent to the SDK, in order. Each goes out after the result of the message before it. */
  private readonly steers: string[] = [];
  private ended: Error | undefined;
  private sdkSessionId: string | undefined;

  /** Loads the SDK and the session factory, then starts the conversation. */
  static async start(options: AgentSessionOptions): Promise<AgentSession> {
    return new AgentSession(options, await loadSessionDeps());
  }

  private constructor(options: AgentSessionOptions, deps: SessionDeps) {
    this.onSessionId = options.onSessionId;
    const base = deps.createOmcSession({ workingDirectory: options.cwd }).queryOptions.options;
    // The SDK connects a server to the query that uses it, and a connect() replaces the previous transport. The server
    // cached per directory would send one session's tool results over another session's channel, so each session owns one.
    const tools = { t: deps.createOmcToolsServer({ workingDirectory: options.cwd }) };
    const sdkOptions = {
      ...base,
      allowedTools: preApprovedTools(base.allowedTools),
      permissionMode: 'default' as const,
      includePartialMessages: true,
      canUseTool: (toolName: string, input: Block, extra: { toolUseID: string }) =>
        this.permit(toolName, input, extra.toolUseID),
      mcpServers: { ...base.mcpServers, ...tools, ...options.mcpServers },
      ...(options.resume !== undefined ? { resume: options.resume } : {}),
    } as Options;
    this.query = deps.query({ prompt: this.queue, options: sdkOptions });
    void this.pump();
  }

  /** True while a prompt is running. */
  get busy(): boolean {
    return this.turn !== undefined;
  }

  /** True once the conversation has ended; every later prompt is refused. */
  get finished(): boolean {
    return this.ended !== undefined;
  }

  /** Sends a prompt and resolves with its stop reason when the SDK reports the result. */
  prompt(text: string, handlers: TurnHandlers): Promise<StopReason> {
    if (this.ended) return Promise.reject(this.ended);
    if (this.turn) return Promise.reject(new AcpError('ACP_SESSION_BUSY', 'a prompt is already running in this session'));
    return new Promise<StopReason>((resolve, reject) => {
      this.turn = { handlers, resolve, reject };
      this.cancelling = false;
      this.pendingResults += 1;
      this.queue.push(this.userMessage(text));
    });
  }

  /**
   * Adds text to the running turn. It is held until the result of the message before it: a message queued
   * while a tool runs is folded into that turn by the SDK and gets no result of its own.
   */
  steer(text: string): void {
    if (!this.turn) throw new AcpError('ACP_NOT_RUNNING', 'no prompt is running to steer');
    this.steers.push(text);
  }

  private sendSteer(): void {
    const text = this.steers.shift();
    if (text === undefined) return;
    this.pendingResults += 1;
    this.queue.push(this.userMessage(text));
  }

  /** Interrupts the running turn. Its prompt then resolves as cancelled. Resolves false when nothing runs. */
  async cancel(): Promise<boolean> {
    if (!this.turn) return false;
    this.cancelling = true;
    try {
      await this.query.interrupt();
    } catch (error) {
      this.cancelling = false;
      throw error;
    }
    return true;
  }

  async setMode(mode: PermissionMode): Promise<void> {
    await this.query.setPermissionMode(mode);
  }

  /** Ends the input; the SDK closes the conversation once its turns finish. */
  close(): void {
    this.queue.close();
  }

  private userMessage(text: string): SDKUserMessage {
    return {
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      session_id: this.sdkSessionId ?? '',
    };
  }

  private async pump(): Promise<void> {
    try {
      for await (const message of this.query) this.dispatch(message);
      this.fail(new AcpError('ACP_SESSION_ENDED', 'the Claude session ended'));
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private dispatch(raw: unknown): void {
    const message = raw as Block;
    const sessionId = message.session_id;
    if (typeof sessionId === 'string' && sessionId !== '' && sessionId !== this.sdkSessionId) {
      this.sdkSessionId = sessionId;
      this.onSessionId?.(sessionId);
    }
    const turn = this.turn;
    switch (message.type) {
      case 'stream_event': {
        const event = message.event as { type?: string; delta?: { type?: string; text?: unknown } } | undefined;
        if (turn && event?.type === 'content_block_delta' && event.delta?.type === 'text_delta' && typeof event.delta.text === 'string') {
          turn.handlers.onEvent({ type: 'text', text: event.delta.text });
        }
        return;
      }
      case 'assistant':
        for (const block of contentBlocks(message)) {
          if (turn && block.type === 'tool_use') {
            turn.handlers.onEvent({ type: 'tool_call', id: String(block.id), name: String(block.name), input: block.input });
          }
        }
        return;
      case 'user':
        for (const block of contentBlocks(message)) {
          if (turn && block.type === 'tool_result') {
            const output = outputText(block.content);
            turn.handlers.onEvent({
              type: 'tool_call_update',
              id: String(block.tool_use_id),
              status: block.is_error === true ? 'failed' : 'completed',
              ...(output !== undefined ? { output } : {}),
            });
          }
        }
        return;
      case 'result':
        // One result comes per user message sent to the SDK. The turn ends at a result with no steer left to send.
        this.pendingResults = Math.max(0, this.pendingResults - 1);
        if (this.cancelling || message.is_error === true || message.subtype !== 'success' || this.steers.length === 0) {
          this.finishTurn(message);
        } else {
          this.sendSteer();
        }
        return;
    }
  }

  private finishTurn(message: Block): void {
    const turn = this.turn;
    if (!turn) return;
    this.turn = undefined;
    this.pendingResults = 0;
    this.reportDroppedSteers(turn);
    const cancelled = this.cancelling;
    this.cancelling = false;
    if (cancelled) turn.resolve('cancelled');
    else if (message.subtype === 'error_max_turns') turn.resolve('max_turn_requests');
    else if (message.is_error === true || message.subtype !== 'success') {
      // An API error reports subtype "success" with the error text in result. Other failures report is_error false.
      const text = typeof message.result === 'string' ? message.result : '';
      turn.reject(new AcpError('ACP_TURN_FAILED', `the turn failed: ${text !== '' ? text : String(message.subtype)}`));
    } else turn.resolve('end_turn');
  }

  /** Reports each steered text the SDK never received. Steers exist only while a turn runs, so the turn is the one that ends. */
  private reportDroppedSteers(turn: Turn): void {
    for (const text of this.steers.splice(0)) turn.handlers.onEvent({ type: 'steer_dropped', text });
  }

  private fail(error: Error): void {
    this.ended = error;
    this.pendingResults = 0;
    const turn = this.turn;
    if (!turn) return;
    this.turn = undefined;
    this.cancelling = false;
    this.reportDroppedSteers(turn);
    turn.reject(error);
  }

  /** Tool permission: the running turn decides; with no turn running the tool is denied. */
  private async permit(toolName: string, input: Block, toolUseId: string): Promise<PermissionResult> {
    const turn = this.turn;
    if (!turn) return { behavior: 'deny', message: 'no prompt is running' };
    const allowed = await turn.handlers.onPermission({ toolUseId, toolName, input }).catch(() => false);
    return allowed ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'Denied by the client' };
  }
}

function contentBlocks(message: Block): Block[] {
  const content = (message.message as { content?: unknown } | undefined)?.content;
  return Array.isArray(content) ? (content as Block[]) : [];
}

function outputText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const text = (content as Block[])
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('\n');
  return text === '' ? undefined : text;
}

/** Messages waiting for the SDK to read them. The SDK reads with for await, so it is a pull queue. */
class PromptQueue implements AsyncIterable<SDKUserMessage> {
  private readonly items: SDKUserMessage[] = [];
  private wake: (() => void) | undefined;
  private closed = false;

  push(message: SDKUserMessage): void {
    this.items.push(message);
    this.wake?.();
    this.wake = undefined;
  }

  close(): void {
    this.closed = true;
    this.wake?.();
    this.wake = undefined;
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage, void> {
    for (;;) {
      const next = this.items.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }
}
