/**
 * One conversation with the Claude Agent SDK. A single long-lived query() reads user messages from
 * a queue, so a running turn can be interrupted (interrupt() needs streaming input).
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
import type { ReadEditorFile } from './editor.js';
import { omcPluginRoot } from './plugin-root.js';
import type { SessionProfile } from './profile.js';

/**
 * The SDK and the OMC session factory load when a session starts, not when this module does. bridge/cli.cjs reaches this
 * module through `omc acp agent` and `omc serve`; a static import here would put the SDK's require() into the bundle.
 */
interface SessionDeps {
  sdk: typeof import('@anthropic-ai/claude-agent-sdk');
  createOmcSession: typeof import('../../index.js').createOmcSession;
  createOmcToolsServer: typeof import('../../index.js').createOmcToolsServer;
  EDITOR_SERVER: typeof import('./editor.js').EDITOR_SERVER;
  editorServer: typeof import('./editor.js').editorServer;
}

async function loadSessionDeps(): Promise<SessionDeps> {
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const { createOmcSession, createOmcToolsServer } = await import('../../index.js');
  const { EDITOR_SERVER, editorServer } = await import('./editor.js');
  return { sdk, createOmcSession, createOmcToolsServer, EDITOR_SERVER, editorServer };
}

export type StopReason = 'end_turn' | 'cancelled' | 'max_turn_requests';

export type AgentEvent =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: unknown }
  | { type: 'tool_call_update'; id: string; status: 'completed' | 'failed'; output?: string };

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
  /** Claude session id to continue (session/load, session/resume, session/fork). */
  resume?: string;
  /** With resume: start a new Claude session from the resumed one instead of continuing it (session/fork). */
  forkSession?: boolean;
  /** Tools the SDK runs without asking, in place of the default pre-approved set. Other tools go to canUseTool. */
  allowedTools?: readonly string[];
  /** The built-in tools the SDK offers at all. Unset keeps the SDK's default set. */
  tools?: readonly string[];
  /** Hooks the SDK runs before each tool use; a hook can refuse the use. */
  hooks?: Options['hooks'];
  /** Environment of the SDK child process. Unset keeps the SDK's default. */
  env?: Record<string, string | undefined>;
  /** Starts with no MCP servers at all: neither the OMC ones nor those in mcpServers. The OMC plugin is not loaded either. */
  withoutMcpServers?: boolean;
  mcpServers?: Record<string, McpServerConfig>;
  /** Called once the SDK reports the Claude session id of this conversation. */
  onSessionId?: (sessionId: string) => void;
  /** Called with the slash command names the SDK reports at startup (system/init). */
  onCommands?: (names: string[]) => void;
  /** Reads a file as the editor shows it. Given only when the client can read files (editor_read). */
  readEditorFile?: ReadEditorFile;
  /** Model, permission mode and role of the session, from `omc acp agent --profile`. Unset fields keep the defaults. */
  profile?: SessionProfile;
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
  private readonly onCommands: ((names: string[]) => void) | undefined;
  private turn: Turn | undefined;
  private cancelling = false;

  private ended: Error | undefined;
  private sdkSessionId: string | undefined;

  /** Loads the SDK and the session factory, then starts the conversation. */
  static async start(options: AgentSessionOptions): Promise<AgentSession> {
    return new AgentSession(options, await loadSessionDeps());
  }

  private constructor(options: AgentSessionOptions, deps: SessionDeps) {
    this.onSessionId = options.onSessionId;
    this.onCommands = options.onCommands;
    const base = deps.createOmcSession({ workingDirectory: options.cwd }).queryOptions.options;
    // The SDK connects a server to the query that uses it, and a connect() replaces the previous transport. A server
    // shared by two sessions in one directory would send one session's tool results over the other's channel, so each
    // conversation owns its tool server.
    const tools = { t: deps.createOmcToolsServer({ workingDirectory: base.cwd }) };
    const profile = options.profile ?? {};
    const editor = options.readEditorFile === undefined ? {} : { [deps.EDITOR_SERVER]: deps.editorServer(deps.sdk, options.readEditorFile) };
    const sdkOptions = {
      ...base,
      allowedTools: options.allowedTools !== undefined ? [...options.allowedTools] : preApprovedTools(base.allowedTools),
      permissionMode: 'default' as const,
      includePartialMessages: true,
      canUseTool: (toolName: string, input: Block, extra: { toolUseID: string }) =>
        this.permit(toolName, input, extra.toolUseID),
      mcpServers: options.withoutMcpServers ? {} : { ...base.mcpServers, ...tools, ...editor, ...options.mcpServers },
      // createOmcSession() does not load the plugin; without it the session has no OMC hooks or skills. The plugin brings
      // MCP servers of its own, so a session without MCP servers does not load it.
      ...(options.withoutMcpServers ? {} : { plugins: [{ type: 'local', path: omcPluginRoot() }] }),
      ...(options.tools !== undefined ? { tools: [...options.tools] } : {}),
      ...(options.hooks !== undefined ? { hooks: options.hooks } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.withoutMcpServers ? { strictMcpConfig: true } : {}),
      ...(options.resume !== undefined ? { resume: options.resume } : {}),
      ...(options.forkSession === true ? { forkSession: true } : {}),
      ...(profile.model !== undefined ? { model: profile.model } : {}),
      ...(profile.permissionMode !== undefined ? { permissionMode: profile.permissionMode } : {}),
      ...(profile.rolePrompt !== undefined ? { systemPrompt: `${base.systemPrompt}\n\n## Role\n\n${profile.rolePrompt}` } : {}),
    } as Options;
    this.query = deps.sdk.query({ prompt: this.queue, options: sdkOptions });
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

  /** The Claude session id the SDK reported for this conversation; undefined until the first message. */
  get sessionId(): string | undefined {
    return this.sdkSessionId;
  }

  /** Sends a prompt and resolves with its stop reason when the SDK reports the result. */
  prompt(text: string, handlers: TurnHandlers): Promise<StopReason> {
    if (this.ended) return Promise.reject(this.ended);
    if (this.turn) return Promise.reject(new AcpError('ACP_SESSION_BUSY', 'a prompt is already running in this session'));
    return new Promise<StopReason>((resolve, reject) => {
      this.turn = { handlers, resolve, reject };
      this.cancelling = false;
      this.queue.push(this.userMessage(text));
    });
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

  /** Selects the model for the following turns. */
  async setModel(model: string): Promise<void> {
    await this.query.setModel(model);
  }

  /** Sets the thinking budget in tokens; null restores the SDK default. */
  async setThinkingTokens(tokens: number | null): Promise<void> {
    await this.query.setMaxThinkingTokens(tokens);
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
      case 'system': {
        if (message.subtype === 'init' && Array.isArray(message.slash_commands)) {
          this.onCommands?.(message.slash_commands.filter((name): name is string => typeof name === 'string'));
        }
        return;
      }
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
        // A turn is one prompt and ends at its result.
        this.finishTurn(message);
        return;
    }
  }

  private finishTurn(message: Block): void {
    const turn = this.turn;
    if (!turn) return;
    this.turn = undefined;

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

  private fail(error: Error): void {
    this.ended = error;
    const turn = this.turn;
    if (!turn) return;
    this.turn = undefined;
    this.cancelling = false;
    turn.reject(error);
  }

  /** Tool permission: the running turn decides; with no turn running the tool is denied. */
  private async permit(toolName: string, input: Block, toolUseId: string): Promise<PermissionResult> {
    // The editor has no question dialog yet, so an answer could never reach the model: the question goes back to it as text.
    if (toolName === 'AskUserQuestion') {
      return {
        behavior: 'deny',
        message:
          'AskUserQuestion is not available in this editor. Ask the question in plain text in your reply, then end your turn and wait for the user to answer. Do not call AskUserQuestion again.',
      };
    }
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
