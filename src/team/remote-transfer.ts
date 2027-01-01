/**
 * The transfer of one file or bundle between the leader and a remote host, for worker_put and worker_get. The request goes to
 * the host's ssh command as one JSON line. An upload then sends the bytes of `source` after it. A download reads the header
 * line of the reply and then `size` bytes into `sink`; the bytes reach the target only when their sha256 matches, so a failed
 * download leaves no file there. Bytes are streamed, never held whole in memory.
 */
import { spawn } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import { closeSync, createReadStream, openSync, renameSync, rmSync, statSync, writeSync, type Stats } from 'fs';
import { pipeline } from 'stream';
import { RemoteError } from '../../scripts/lib/remote-runs.mjs';
import { sshTargetArgs, type SshHost } from '../lib/ssh-hosts.js';

/** ssh options that keep the connection alive and end it after three missed keepalives. */
export const SSH_LIFE_ARGS: readonly string[] = ['-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3'];

/** The most bytes of the reply line. A reply is one JSON line; a longer one is not the host's. */
const REPLY_LINE_MAX_BYTES = 64 * 1024;
const LINE_END = 0x0a;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const STDERR_CAP_CHARS = 2048;

export interface TransferOptions {
  /** A file whose bytes follow the request line, for worker_put. Its size must be the size of the request. */
  source?: string;
  /** A file the bytes of a download go to, for worker_get. Without it the bytes after the header are not read. */
  sink?: string;
  /** The most bytes the transfer may move in either direction. A larger file is refused before any byte is written. */
  maxBytes: number;
  /** The most milliseconds the whole call may take. */
  timeoutMs: number;
}

/** The reply line of the host: an `error` event, a `stored` event, or the header of a file. */
export interface TransferReply {
  event: string;
  [field: string]: unknown;
}

interface FileHeader {
  size: number;
  sha256: string;
}

/**
 * Sends `request` to the host and moves the bytes of the transfer. It resolves with the reply line of the host. An `error`
 * reply resolves too, so the caller reports the host's code. It rejects with a RemoteError when the transfer itself fails.
 */
export async function transfer(host: SshHost, request: Record<string, unknown>, options: TransferOptions): Promise<TransferReply> {
  if (options.source !== undefined && options.sink !== undefined) {
    throw new RemoteError('bad_request', 'a transfer uploads a source or downloads to a sink, not both');
  }
  if (options.source !== undefined) checkSource(options.source, request, options.maxBytes);
  return moveBytes(host, request, options);
}

function moveBytes(host: SshHost, request: Record<string, unknown>, options: TransferOptions): Promise<TransferReply> {
  const source = options.source;
  const sink = options.sink;
  return new Promise<TransferReply>((resolve, reject) => {
    const child = spawn('ssh', [...SSH_LIFE_ARGS, ...sshTargetArgs(host)], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let head: Buffer = Buffer.alloc(0);
    let reply: TransferReply | undefined;
    let file: DownloadFile | undefined;
    let stderr = '';
    let uploadError = '';
    let settled = false;

    const timer = setTimeout(() => {
      fail(new RemoteError('transfer_timeout', `the transfer took more than ${options.timeoutMs} ms`));
    }, options.timeoutMs);

    function stop(): void {
      settled = true;
      clearTimeout(timer);
      child.stdin.end();
      child.kill();
    }
    function succeed(result: TransferReply): void {
      if (settled) return;
      stop();
      resolve(result);
    }
    function fail(error: Error): void {
      if (settled) return;
      file?.discard();
      stop();
      reject(error);
    }

    /** Takes bytes of a download. The file is committed once its last byte is in. */
    const feed = (bytes: Buffer): void => {
      if (file === undefined) return;
      file.write(bytes);
      if (file.done && reply !== undefined) {
        file.commit();
        succeed(reply);
      }
    };

    /** Reads the reply line from the first bytes of the host's output, then the bytes that follow it, when there are any. */
    const readHeader = (chunk: Buffer): void => {
      const bytes = head.length === 0 ? chunk : Buffer.concat([head, chunk]);
      const newline = bytes.indexOf(LINE_END);
      if (newline === -1) {
        if (bytes.length > REPLY_LINE_MAX_BYTES) throw new RemoteError('bad_reply', 'the host reply line is too long');
        head = bytes;
        return;
      }
      head = Buffer.alloc(0);
      const result = parseReply(bytes.subarray(0, newline));
      reply = result;
      if (source !== undefined || sink === undefined || result.event !== 'file' || result.missing === true) {
        succeed(result);
        return;
      }
      const header = fileHeader(result);
      if (header.size > options.maxBytes) {
        throw new RemoteError('too_large', `the file is larger than ${options.maxBytes} bytes`);
      }
      file = new DownloadFile(sink, header);
      feed(bytes.subarray(newline + 1));
    };

    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      try {
        if (reply === undefined) readHeader(chunk);
        else feed(chunk);
      } catch (error) {
        fail(toError(error));
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < STDERR_CAP_CHARS) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => fail(new RemoteError('transfer_failed', error.message)));
    child.on('close', (code) => {
      if (file !== undefined) {
        fail(new RemoteError('short_transfer', 'the host ended the file before its size'));
        return;
      }
      const exit = code === null ? 'no exit code' : `exit code ${code}`;
      const detail = [stderr.trim(), uploadError].filter((text) => text !== '').join('; ');
      fail(new RemoteError('transfer_failed', `ssh ended with ${exit} before the reply${detail === '' ? '' : `: ${detail}`}`));
    });

    child.stdin.write(`${JSON.stringify(request)}\n`);
    if (source !== undefined) {
      pipeline(createReadStream(source), child.stdin, (error) => {
        if (error) uploadError = error.message;
      });
    }
  });
}

/** Checks the file to upload before ssh starts: it must be a file, no larger than maxBytes, and as large as the request says. */
function checkSource(path: string, request: Record<string, unknown>, maxBytes: number): void {
  const stat = fileStat(path);
  if (!stat.isFile()) throw new RemoteError('transfer_failed', 'the file to upload is not a file');
  if (stat.size > maxBytes) throw new RemoteError('too_large', `the file is larger than ${maxBytes} bytes`);
  if (request.size !== stat.size) throw new RemoteError('size_mismatch', 'the file is not as large as the request says');
}

function fileStat(path: string): Stats {
  try {
    return statSync(path);
  } catch (error) {
    throw new RemoteError('transfer_failed', `the file to upload cannot be read: ${toError(error).message}`);
  }
}

function parseReply(bytes: Buffer): TransferReply {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new RemoteError('bad_reply', 'the host reply is not JSON');
  }
  const event = typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as { event?: unknown }).event : undefined;
  if (typeof event !== 'string') throw new RemoteError('bad_reply', 'the host reply has no event');
  return value as TransferReply;
}

/** The size and sha256 of a file header. A file that is missing has neither and is not read through this check. */
function fileHeader(reply: TransferReply): FileHeader {
  const { size, sha256 } = reply;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
    throw new RemoteError('bad_reply', 'the file header has no valid size');
  }
  if (typeof sha256 !== 'string' || !SHA256_PATTERN.test(sha256)) {
    throw new RemoteError('bad_reply', 'the file header has no valid sha256');
  }
  return { size, sha256 };
}

/**
 * The file a download fills. Its bytes go to a temporary file beside the target, which takes the target's name only when
 * their sha256 is the one the header named.
 */
class DownloadFile {
  private readonly target: string;
  private readonly temp: string;
  private readonly fd: number;
  private readonly hash = createHash('sha256');
  private readonly sha256: string;
  private left: number;
  private closed = false;

  constructor(target: string, header: FileHeader) {
    this.target = target;
    this.temp = `${target}.${randomUUID()}.tmp`;
    this.sha256 = header.sha256;
    this.left = header.size;
    this.fd = openSync(this.temp, 'wx', 0o600);
  }

  get done(): boolean {
    return this.left === 0;
  }

  /** Takes the next bytes of the file. Bytes past its size are not part of it. */
  write(bytes: Buffer): void {
    const part = bytes.length > this.left ? bytes.subarray(0, this.left) : bytes;
    writeAll(this.fd, part);
    this.hash.update(part);
    this.left -= part.length;
  }

  /** Moves the file to its target, when its sha256 is the one the header named. */
  commit(): void {
    this.close();
    if (this.hash.digest('hex') !== this.sha256) {
      throw new RemoteError('hash_mismatch', 'the bytes do not match their sha256');
    }
    renameSync(this.temp, this.target);
  }

  /** Removes the temporary file, so a failed download leaves nothing behind. */
  discard(): void {
    this.close();
    rmSync(this.temp, { force: true });
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    closeSync(this.fd);
  }
}

function writeAll(fd: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
