import { spawn } from 'child_process';
import { existsSync } from 'fs';
import { constants as osConstants } from 'os';
import { delimiter, join } from 'path';
import { StringDecoder } from 'string_decoder';
import { decodeValue, encodeValue, type TermMatcher } from './codec.js';

/**
 * stdio proxy between an MCP client and a real MCP server.
 *
 * Server to client, every payload field is encoded: `result` and `error` of a
 * response, and `params` of a request or notification. Client to server, the same
 * fields are decoded, so a tool name, a schema key, a resource uri or an argument
 * that the client sends back is restored. JSON-RPC ids and methods are never
 * changed. A JSON-RPC batch is filtered message by message. A line that is not JSON is not an MCP message and is
 * forwarded unchanged, in both directions. Without a matcher the proxy forwards every line unchanged, and so does a line
 * that no term changes. A line that a term changes is written again, and its numbers beyond 2^53 may lose digits.
 */

export interface McpPayloadFilterProxyOptions {
  command: string;
  args: string[];
  matcher: TermMatcher | null;
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  errorOutput: NodeJS.WritableStream;
}

const FORWARDED_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

type Message = Record<string, unknown>;

function isMessage(value: unknown): value is Message {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Applies `transform` to the payload fields of one JSON-RPC line: the params of a
 * request or notification, and the result and error of a response.
 */
function transformMessage(
  message: Message,
  matcher: TermMatcher,
  transform: (value: unknown, matcher: TermMatcher) => unknown,
): void {
  if ('method' in message) {
    if (message.params !== undefined) message.params = transform(message.params, matcher);
  } else {
    if ('result' in message) message.result = transform(message.result, matcher);
    if ('error' in message) message.error = transform(message.error, matcher);
  }
}

/**
 * Applies `transform` to every message of one line: a single message, or each message of a JSON-RPC batch.
 * A line that is not JSON, or holds no message, is returned unchanged.
 */
function transformLine(
  line: string,
  matcher: TermMatcher,
  transform: (value: unknown, matcher: TermMatcher) => unknown,
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return line;
  }
  const messages = Array.isArray(parsed) ? parsed.filter(isMessage) : isMessage(parsed) ? [parsed] : [];
  if (messages.length === 0) return line;
  const before = JSON.stringify(parsed);
  for (const message of messages) transformMessage(message, matcher, transform);
  const after = JSON.stringify(parsed);
  // A line that the transform leaves as it is is forwarded as it came, so only the lines a term changes are written again.
  return after === before ? line : after;
}

function encodeServerLine(line: string, matcher: TermMatcher | null): string {
  if (matcher === null) return line;
  return transformLine(line, matcher, encodeValue);
}

function decodeClientLine(line: string, matcher: TermMatcher | null): string {
  if (matcher === null) return line;
  return transformLine(line, matcher, decodeValue);
}

/** Splits a byte stream into lines, keeping UTF-8 sequences that span chunks intact. */
class LineReader {
  private readonly decoder = new StringDecoder('utf8');
  private pending = '';

  constructor(private readonly onLine: (line: string) => void) {}

  push(chunk: Buffer | string): void {
    this.pending += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    let index = this.pending.indexOf('\n');
    while (index !== -1) {
      this.onLine(this.pending.slice(0, index));
      this.pending = this.pending.slice(index + 1);
      index = this.pending.indexOf('\n');
    }
  }

  /** Returns the unterminated remainder, if any. */
  finish(): string {
    const rest = this.pending + this.decoder.end();
    this.pending = '';
    return rest;
  }
}

function exitCodeOf(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  if (signal !== null) return 128 + (osConstants.signals[signal] ?? 0);
  return 1;
}

/**
 * The .cmd or .bat shim that a server command on Windows resolves to, or null. A bare name is looked up in PATH; a command
 * that already names a .cmd or .bat file is that shim.
 */
function windowsShimOf(command: string, env: NodeJS.ProcessEnv): string | null {
  const shimName = /\.(cmd|bat)$/i.test(command);
  if (/[\\/]/.test(command)) return shimName && existsSync(command) ? command : null;
  const names = shimName ? [command] : [`${command}.cmd`, `${command}.bat`];
  const pathValue = Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  for (const dir of pathValue.split(delimiter)) {
    if (dir === '') continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * The line that reports a server command which could not be started. On Windows a bare name such as npx can resolve only
 * to a .cmd or .bat shim, and Node does not start a shim without cmd.exe: the line then names that shim and asks for the
 * full path of the executable it runs. Every server keeps the full-path requirement; no command goes through cmd.exe.
 */
export function startFailureNotice(
  command: string,
  error: NodeJS.ErrnoException,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const notice = `mcp-filter: cannot start ${command}: ${error.message}`;
  if (platform !== 'win32' || (error.code !== 'ENOENT' && error.code !== 'EINVAL')) return notice;
  const shim = windowsShimOf(command, env);
  if (shim === null) return notice;
  return `${notice}. ${command} resolves to the shim ${shim}, and Node does not start a .cmd or .bat file without cmd.exe: set the server command to the full path of the executable that the shim runs.`;
}

/**
 * Runs the server command behind the proxy and resolves with the exit code:
 * the server's own code, 128 + signal number when it died from a signal, 127 or
 * 126 when it could not be started.
 */
export function runMcpPayloadFilterProxy(options: McpPayloadFilterProxyOptions): Promise<number> {
  const { matcher } = options;
  return new Promise((resolve) => {
    const child = spawn(options.command, options.args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const forwarders = FORWARDED_SIGNALS.map((signal) => {
      const forward = (): void => {
        child.kill(signal);
      };
      process.on(signal, forward);
      return { signal, forward };
    });

    const clientReader = new LineReader((line) => {
      child.stdin.write(`${decodeClientLine(line, matcher)}\n`);
    });
    const onInput = (chunk: Buffer | string): void => clientReader.push(chunk);
    const onInputEnd = (): void => {
      const rest = clientReader.finish();
      if (rest !== '') child.stdin.write(`${decodeClientLine(rest, matcher)}\n`);
      child.stdin.end();
    };
    // The server may exit before the client finishes writing; the resulting EPIPE is
    // reported through the exit code, not here.
    child.stdin.on('error', () => undefined);
    options.input.on('data', onInput);
    options.input.on('end', onInputEnd);

    let settled = false;
    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      for (const { signal, forward } of forwarders) process.off(signal, forward);
      options.input.off('data', onInput);
      options.input.off('end', onInputEnd);
      options.input.pause();
      resolve(code);
    };

    const serverReader = new LineReader((line) => {
      options.output.write(`${encodeServerLine(line, matcher)}\n`);
    });
    child.stdout.on('data', (chunk: Buffer) => serverReader.push(chunk));
    child.stdout.on('end', () => {
      const rest = serverReader.finish();
      if (rest !== '') options.output.write(encodeServerLine(rest, matcher));
    });
    child.stderr.pipe(options.errorOutput, { end: false });

    child.on('error', (error: NodeJS.ErrnoException) => {
      options.errorOutput.write(`${startFailureNotice(options.command, error, process.platform)}\n`);
      finish(error.code === 'ENOENT' ? 127 : 126);
    });
    child.on('close', (code, signal) => finish(exitCodeOf(code, signal)));
  });
}
