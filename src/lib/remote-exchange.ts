/**
 * The ssh call to a host's remote runner, and the reply it builds from completion parts. The runner is scripts/remote-serve.mjs,
 * the forced command of an authorized ssh key. The remote_task tool, the team remote workers and the computer overview use it.
 */

import { spawn } from 'child_process';
import { sshTargetArgs, type SshHost } from './ssh-hosts.js';

export const DETAIL_CAP_BYTES = 2048;
/** The longest line a runner may send without a line end. A longer one stops the call. */
const MAX_LINE_CHARS = 64 * 1024;

export type RemoteEvent = { event: string; [key: string]: unknown };

export interface Exchange {
  exitCode: number | null;
  stderr: string;
  timedOut: boolean;
  /** Why the call was stopped for a line that is not an event: the start of the line, or the size limit it passed. */
  badLine?: string;
}

function parseEvent(line: string): RemoteEvent | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as RemoteEvent) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One ssh call to a host. The request goes to stdin as one line, and stdin stays open while the events arrive. Each
 * event goes to `onEvent`; when it returns true the call closes stdin, so the remote run stops. The call ends when ssh
 * exits, or when the timeout stops it.
 */
export function exchange(
  host: SshHost,
  request: Record<string, unknown>,
  timeoutMs: number,
  onEvent: (event: RemoteEvent) => boolean,
): Promise<Exchange> {
  return new Promise((resolve) => {
    const child = spawn('ssh', sshTargetArgs(host), { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let stopped = false;
    let badLine: string | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    const done = (exitCode: number | null) => {
      clearTimeout(timer);
      resolve({ exitCode, stderr: stderr.slice(0, DETAIL_CAP_BYTES), timedOut, badLine });
    };
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      // Once the call is stopped, its remaining output is dropped instead of buffered.
      if (stopped || badLine !== undefined) return;
      stdout += chunk;
      let newline = stdout.indexOf('\n');
      while (newline !== -1 && !stopped && badLine === undefined) {
        const line = stdout.slice(0, newline);
        stdout = stdout.slice(newline + 1);
        newline = stdout.indexOf('\n');
        if (line.trim() === '') continue;
        // A complete line over the limit is refused here too: the length check below only sees an unterminated tail.
        if (line.length > MAX_LINE_CHARS) {
          badLine = `a line longer than ${MAX_LINE_CHARS} characters`;
          child.kill();
          break;
        }
        const event = parseEvent(line);
        if (event === undefined) {
          badLine = line.slice(0, 200);
          child.kill();
          break;
        }
        if (onEvent(event)) {
          stopped = true;
          child.stdin.end();
        }
      }
      if (!stopped && badLine === undefined && stdout.length > MAX_LINE_CHARS) {
        badLine = `a line longer than ${MAX_LINE_CHARS} characters`;
        stdout = '';
        child.kill();
      }
    });
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < DETAIL_CAP_BYTES) stderr += chunk;
    });
    child.on('error', (error) => {
      stderr += error.message;
      done(null);
    });
    child.on('close', (code) => done(code));
    child.stdin.write(`${JSON.stringify(request)}\n`);
  });
}

/** The reply of one run, joined from its completion parts. `completion` is set once the latest reply arrived whole. */
export interface ReplyParts {
  parts: string[];
  /** The number of parts the latest reply announced on its part 0. */
  total?: number;
  /** True once any completion part arrived. */
  started?: boolean;
  /** True when a part did not follow the one before it; the reply then never completes. */
  broken?: boolean;
  completion?: RemoteEvent;
}

/**
 * Adds one completion event to the reply. A part 0 starts a new reply and drops an earlier unfinished or superseded one,
 * so the last reply wins. A part that does not follow the previous one breaks the reply until the next part 0.
 */
export function addReplyPart(reply: ReplyParts, event: RemoteEvent): void {
  reply.started = true;
  reply.completion = undefined;
  if (event.part === 0) {
    reply.parts = [];
    reply.broken = false;
    reply.total = typeof event.parts === 'number' ? event.parts : undefined;
  } else if (reply.broken || event.part !== reply.parts.length) {
    reply.broken = true;
    return;
  }
  reply.parts.push(typeof event.text === 'string' ? event.text : '');
  if (event.parts === reply.parts.length) reply.completion = { ...event, text: reply.parts.join('') };
}
