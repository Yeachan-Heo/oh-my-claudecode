/**
 * Test doubles for the ACP agent: a JSON-RPC client over in-memory streams, and a stand-in for the
 * Claude Agent SDK query() that the tests script message by message.
 */
import { PassThrough } from 'node:stream';
import { expect } from 'vitest';
import { type AcpAgentIo, runAcpAgent } from '../../protocol.js';

export type Message = Record<string, any>;

export class AgentHarness {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly messages: Message[] = [];
  /** Settles when the agent stops: input ended, or a fatal protocol error. */
  readonly done: Promise<void>;
  private buffer = '';
  private nextId = 100;
  private readonly handlers = new Map<string, (params: any) => unknown>();

  constructor(env: NodeJS.ProcessEnv = {}, settings: Pick<AcpAgentIo, 'profile' | 'graph'> = {}) {
    this.output.on('data', (chunk: Buffer) => this.onChunk(chunk));
    this.done = runAcpAgent({ input: this.input, output: this.output, env, ...settings });
    this.done.catch(() => undefined);
  }

  /** Answers the agent's requests for this method (e.g. session/request_permission). */
  answer(method: string, handler: (params: any) => unknown): void {
    this.handlers.set(method, handler);
  }

  send(message: Message): void {
    this.input.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  notify(method: string, params: unknown): void {
    this.send({ method, params });
  }

  /** Sends a request and waits for its response (result or error). */
  async request(method: string, params: unknown): Promise<Message> {
    const id = this.nextId++;
    this.send({ id, method, params });
    return waitFor(() => this.messages.find((m) => m.id === id && ('result' in m || 'error' in m)), method);
  }

  /** The `update` payloads the agent sent as session/update notifications. */
  updates(): Message[] {
    return this.messages.filter((m) => m.method === 'session/update').map((m) => m.params.update as Message);
  }

  waitForUpdate(predicate: (update: Message) => boolean): Promise<Message> {
    return waitFor(() => this.updates().find(predicate), 'session/update');
  }

  async close(): Promise<void> {
    this.input.end();
    await this.done;
  }

  /** Sends the handler's result, or a JSON-RPC error when the handler throws, as a client that refuses the request. */
  private reply(id: number, handler: (params: any) => unknown, params: unknown): void {
    try {
      this.send({ id, result: handler(params) });
    } catch (error) {
      this.send({ id, error: { code: -32000, message: String(error) } });
    }
  }

  private onChunk(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8');
    for (let newline = this.buffer.indexOf('\n'); newline !== -1; newline = this.buffer.indexOf('\n')) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.trim() === '') continue;
      const message = JSON.parse(line) as Message;
      this.messages.push(message);
      if (typeof message.method === 'string' && message.id !== undefined) {
        const handler = this.handlers.get(message.method);
        if (handler) this.reply(message.id, handler, message.params);
      }
    }
  }
}

export async function waitFor<T>(find: () => T | undefined, label: string): Promise<T> {
  // The first session of a file loads the whole session factory, which takes over 5 s on a busy runner. Below testTimeout (30 s).
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const found = find();
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Text of a user message the agent sent to the SDK. */
export function userText(message: Message): string {
  const content = message.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block: Message) => (block.type === 'text' ? String(block.text) : '')).join('');
}

export interface QueryControl {
  /** Options the agent passed to query(). */
  readonly options: Message;
  /** Number of times the agent called interrupt(). */
  interruptCalls: number;
  /** True once the prompt stream has been ended, after the SDK's input is closed. */
  readonly inputEnded: boolean;
  /** Permission modes the agent set with setPermissionMode(). */
  modes: string[];
  /** Model ids the agent set with setModel(). */
  models: string[];
  /** Thinking budgets the agent set with setMaxThinkingTokens(); null restores the SDK default. */
  thinking: Array<number | null>;
  /** Resolves when interrupt() is called. */
  readonly interrupted: Promise<void>;
  /** Set once the prompt input has ended (the agent closed the conversation). */
  inputClosed: boolean;
  /** When set, interrupt() fails with this error, as an SDK process that already exited does. */
  interruptError?: Error;
  /** When true, interrupt() rejects and the turn keeps running, as the SDK does when it cannot interrupt. */
  failInterrupt: boolean;
  /** Calls the canUseTool the agent registered, as the SDK does for a tool that needs a decision. */
  canUseTool(toolName: string, input: Message, toolUseID: string): Promise<Message>;
}

export type Responder = (text: string, control: QueryControl) => AsyncIterable<Message>;

/** Every query() double created in the current test, in order. */
export const queryControls: QueryControl[] = [];

/**
 * Stand-in for query(): one scripted reply per user message read from the prompt stream. The
 * reply is produced by `respond`, which may wait for interrupt() through `control.interrupted`.
 */
export function makeQuery(params: { prompt: AsyncIterable<Message>; options: Message }, respond: Responder): any {
  let release!: () => void;
  const interrupted = new Promise<void>((resolve) => {
    release = resolve;
  });
  // Like the CLI with attachments off: a message that reaches the prompt stream during a turn is read and dropped, so it
  // gets no result. Between turns the next message waits here until the generator takes it.
  const waiting: Message[] = [];
  let inTurn = false;
  let ended = false;
  let wake: (() => void) | undefined;
  void (async () => {
    for await (const message of params.prompt) {
      if (inTurn) continue;
      waiting.push(message);
      wake?.();
      wake = undefined;
    }
    ended = true;
    wake?.();
    wake = undefined;
  })();
  const control: QueryControl = {
    options: params.options,
    interruptCalls: 0,
    get inputEnded() {
      return ended;
    },
    failInterrupt: false,
    modes: [],
    models: [],
    thinking: [],
    interrupted,
    inputClosed: false,
    canUseTool: async (toolName, input, toolUseID) => {
      const canUseTool = params.options.canUseTool as (
        name: string,
        input: Message,
        options: Message,
      ) => Promise<Message>;
      return canUseTool(toolName, input, { toolUseID, signal: new AbortController().signal });
    },
  };
  queryControls.push(control);
  async function* run(): AsyncGenerator<Message, void> {
    for (;;) {
      while (waiting.length === 0 && !ended) await new Promise<void>((resolve) => {
        wake = resolve;
      });
      const message = waiting.shift();
      if (message === undefined) break;
      inTurn = true;
      for await (const out of respond(userText(message), control)) {
        // The turn is over once its result is yielded: a message sent from then on starts the next turn.
        if (out.type === 'result') inTurn = false;
        yield out;
      }
      inTurn = false;
    }
    control.inputClosed = true;
  }
  return Object.assign(run(), {
    interrupt: async () => {
      control.interruptCalls += 1;
      if (control.failInterrupt) throw new Error('interrupt refused');
      release();
      if (control.interruptError !== undefined) throw control.interruptError;
    },
    setPermissionMode: async (mode: string) => {
      control.modes.push(mode);
    },
    setModel: async (model?: string) => {
      control.models.push(model ?? '');
    },
    setMaxThinkingTokens: async (tokens: number | null) => {
      control.thinking.push(tokens);
    },
  });
}

export function assistantText(sessionId: string, text: string): Message {
  return { type: 'stream_event', session_id: sessionId, event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } };
}

/**
 * A result as the SDK sends it. is_error is true only for an API error, which keeps subtype "success" and carries the
 * error text in result; other failures (error_during_execution, error_max_turns) have is_error false.
 */
export function resultMessage(
  sessionId: string,
  subtype: 'success' | 'error_during_execution' | 'error_max_turns' = 'success',
  overrides: Message = {},
): Message {
  return { type: 'result', subtype, session_id: sessionId, is_error: false, result: '', ...overrides };
}

/** The SDK's system/init message: it lists the slash commands the session offers. */
export function systemInit(sessionId: string, slashCommands: string[]): Message {
  return { type: 'system', subtype: 'init', session_id: sessionId, slash_commands: slashCommands };
}

export function expectNoError(response: Message): void {
  expect(response.error, JSON.stringify(response.error)).toBeUndefined();
}
