/**
 * Test doubles for the ACP agent: a JSON-RPC client over in-memory streams, and a stand-in for the
 * Claude Agent SDK query() that the tests script message by message.
 */
import { PassThrough } from 'node:stream';
import { expect } from 'vitest';
import { runAcpAgent } from '../../protocol.js';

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

  constructor(env: NodeJS.ProcessEnv = {}) {
    this.output.on('data', (chunk: Buffer) => this.onChunk(chunk));
    this.done = runAcpAgent({ input: this.input, output: this.output, env });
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
        if (handler) this.send({ id: message.id, result: handler(message.params) });
      }
    }
  }
}

export async function waitFor<T>(find: () => T | undefined, label: string): Promise<T> {
  for (let attempt = 0; attempt < 1000; attempt++) {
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
  /** Permission modes the agent set with setPermissionMode(). */
  modes: string[];
  /** Resolves when interrupt() is called. */
  readonly interrupted: Promise<void>;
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
  const control: QueryControl = {
    options: params.options,
    interruptCalls: 0,
    failInterrupt: false,
    modes: [],
    interrupted,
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
  async function* run(): AsyncGenerator<Message, void> {
    for (;;) {
      while (waiting.length === 0 && !ended) await new Promise<void>((resolve) => {
        wake = resolve;
      });
      const message = waiting.shift();
      if (message === undefined) return;
      inTurn = true;
      for await (const out of respond(userText(message), control)) {
        // The turn is over once its result is yielded: a message sent from then on starts the next turn.
        if (out.type === 'result') inTurn = false;
        yield out;
      }
      inTurn = false;
    }
  }
  return Object.assign(run(), {
    interrupt: async () => {
      control.interruptCalls += 1;
      if (control.failInterrupt) throw new Error('interrupt refused');
      release();
    },
    setPermissionMode: async (mode: string) => {
      control.modes.push(mode);
    },
  });
}

export function assistantText(sessionId: string, text: string): Message {
  return { type: 'stream_event', session_id: sessionId, event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } };
}

export function resultMessage(sessionId: string, subtype: 'success' | 'error_during_execution' | 'error_max_turns' = 'success'): Message {
  return { type: 'result', subtype, session_id: sessionId, is_error: subtype !== 'success', result: '' };
}

export function expectNoError(response: Message): void {
  expect(response.error, JSON.stringify(response.error)).toBeUndefined();
}
