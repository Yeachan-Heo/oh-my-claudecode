/**
 * Host side of the VM channels. The round bundle is streamed from `git bundle create -` into a private temporary
 * file and promoted only after its size, device and inode, and SHA-256 agree with what was streamed.
 * The bundle names two refs, `refs/omc/vm/base` and `refs/omc/vm/head`; they exist only while the bundle is written.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, createReadStream, createWriteStream, existsSync, fstatSync, lstatSync, openSync, readSync, renameSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CHANNEL_IDLE_MS, MAX_BUNDLE_BYTES, MAX_OUTPUT_BYTES, OUTPUT_SCHEMA } from './plan.js';

const BASE_REF = 'refs/omc/vm/base';
const HEAD_REF = 'refs/omc/vm/head';
const DIAGNOSTIC_BYTES = 64 * 1024;
const READ_CHUNK = 256 * 1024;
const HEADER_MAX = 32;

export interface StagedBundle {
  path: string;
  bytes: number;
  sha256: string;
}

function gitOk(clone: string, args: string[]): void {
  const result = spawnSync('git', ['-C', clone, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
}

/** Streams the bundle into `file`, refusing as soon as the stream passes `budget` bytes. */
async function streamBundle(clone: string, file: string, budget: number): Promise<{ bytes: number; sha256: string }> {
  const child = spawn('git', ['-C', clone, 'bundle', 'create', '-', BASE_REF, HEAD_REF], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    if (stderr.length < DIAGNOSTIC_BYTES) stderr += chunk.slice(0, DIAGNOSTIC_BYTES - stderr.length);
  });
  const exited = new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 1));
  });
  const hash = createHash('sha256');
  let bytes = 0;
  const guard = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > budget) {
        done(new Error(`bundle exceeds the ${budget}-byte budget`));
        return;
      }
      hash.update(chunk);
      done(null, chunk);
    },
  });
  try {
    await pipeline(child.stdout, guard, createWriteStream(file, { flags: 'wx', mode: 0o600 }));
  } catch (error) {
    child.kill('SIGKILL');
    await exited.catch(() => undefined);
    throw error;
  }
  const code = await exited;
  if (code !== 0) throw new Error(`git bundle create failed: ${stderr.trim() || `exit ${code}`}`);
  return { bytes, sha256: hash.digest('hex') };
}

/** Re-reads the written file through a descriptor and checks it against the streamed size and digest. */
function verifyWritten(file: string, bytes: number, sha256: string): void {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    const named = lstatSync(file);
    if (opened.dev !== named.dev || opened.ino !== named.ino) throw new Error('bundle file was replaced while it was written');
    if (opened.nlink !== 1) throw new Error('bundle file has more than one link');
    if (opened.size !== bytes) throw new Error('bundle size on disk does not match the stream');
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(READ_CHUNK);
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
    }
    if (hash.digest('hex') !== sha256) throw new Error('bundle SHA-256 on disk does not match the stream');
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes the round bundle to `dest`. The base and head OIDs are named by temporary refs in the round clone,
 * which are deleted in every case. A failed write removes only its own temporary file.
 */
export async function stageBundle(options: {
  clone: string;
  baseOid: string;
  headOid: string;
  dest: string;
  budgetBytes: number;
}): Promise<StagedBundle> {
  const budget = Math.min(options.budgetBytes, MAX_BUNDLE_BYTES);
  if (!Number.isSafeInteger(budget) || budget <= 0) throw new Error('bundle budget must be a positive integer');
  const tmp = `${options.dest}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    gitOk(options.clone, ['update-ref', BASE_REF, options.baseOid]);
    gitOk(options.clone, ['update-ref', HEAD_REF, options.headOid]);
    const streamed = await streamBundle(options.clone, tmp, budget);
    verifyWritten(tmp, streamed.bytes, streamed.sha256);
    renameSync(tmp, options.dest);
    return { path: options.dest, bytes: streamed.bytes, sha256: streamed.sha256 };
  } catch (error) {
    if (existsSync(tmp)) rmSync(tmp, { force: true });
    throw error;
  } finally {
    // A ref that was never written makes `update-ref -d` fail; that is expected and ignored.
    for (const ref of [BASE_REF, HEAD_REF]) spawnSync('git', ['-C', options.clone, 'update-ref', '-d', ref], { stdio: 'ignore', windowsHide: true });
  }
}

const FRAME_HEADER = /^OK (\d{1,12})$/;

/** One frame: the `OK <length>` line, then the payload. */
export function frame(payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`OK ${payload.length}\n`), payload]);
}

export type ChannelServer = Listener;

interface Listener {
  close(): Promise<void>;
}

/** Listens on a UDS path. `close` destroys every open connection, so a stuck peer cannot hold the round open. */
function listen(socketPath: string, onConnection: (socket: Socket) => void): Promise<Listener> {
  const sockets = new Set<Socket>();
  const server: Server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    onConnection(socket);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve({
        close: () => new Promise<void>((done) => {
          for (const socket of sockets) socket.destroy();
          server.close(() => {
            rmSync(socketPath, { force: true });
            done();
          });
        }),
      });
    });
  });
}

export interface InputSource {
  /** Canonical manifest bytes. */
  manifest: Buffer;
  scenario: Buffer;
  bundlePath: string;
  bundleBytes: number;
}

/**
 * Serves the round inputs to each connecting guest: manifest, scenario, then the bundle, then a half-close.
 * A connection that makes no progress for `idleMs` is destroyed, so a peer that stops reading cannot hold it.
 */
export function serveInputs(socketPath: string, source: InputSource, idleMs: number = CHANNEL_IDLE_MS): Promise<ChannelServer> {
  return listen(socketPath, (socket) => {
    socket.setTimeout(idleMs, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.write(frame(source.manifest));
    socket.write(frame(source.scenario));
    socket.write(`OK ${source.bundleBytes}\n`);
    pipeline(createReadStream(source.bundlePath), socket).catch(() => socket.destroy());
  });
}

export interface GuestLog {
  exitCode: number;
  log: string;
}

export interface GuestOutput {
  schemaVersion: typeof OUTPUT_SCHEMA;
  head: GuestLog;
  base: GuestLog;
}

function parseOutput(payload: Buffer): GuestOutput {
  let value: unknown;
  try {
    value = JSON.parse(payload.toString('utf8'));
  } catch {
    throw new Error('output frame is not valid JSON');
  }
  const fields = value as Partial<Record<keyof GuestOutput, unknown>> | null;
  if (typeof fields !== 'object' || fields === null || fields.schemaVersion !== OUTPUT_SCHEMA) {
    throw new Error(`output frame schema must be ${OUTPUT_SCHEMA}`);
  }
  const log = (name: 'head' | 'base'): GuestLog => {
    const entry = fields[name] as { exitCode?: unknown; log?: unknown } | undefined;
    if (!entry || typeof entry.exitCode !== 'number' || !Number.isSafeInteger(entry.exitCode) || typeof entry.log !== 'string') {
      throw new Error(`output frame needs ${name} with an integer exitCode and a log`);
    }
    return { exitCode: entry.exitCode, log: entry.log };
  };
  return { schemaVersion: OUTPUT_SCHEMA, head: log('head'), base: log('base') };
}

/** Reads exactly one frame from a connection; bytes after it are refused. */
function readFrame(socket: Socket, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let header = Buffer.alloc(0);
    let length = -1;
    const parts: Buffer[] = [];
    let received = 0;
    const cleanup = (): void => {
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('error', onError);
    };
    const fail = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onEnd = (): void => fail(new Error('connection closed before the output frame ended'));
    const onError = (error: Error): void => fail(error);
    const onData = (chunk: Buffer): void => {
      let rest = chunk;
      if (length < 0) {
        header = Buffer.concat([header, chunk]);
        const newline = header.indexOf(0x0a);
        if (newline < 0) {
          if (header.length > HEADER_MAX) fail(new Error('frame header is too long'));
          return;
        }
        const match = FRAME_HEADER.exec(header.subarray(0, newline).toString('latin1'));
        if (!match) {
          fail(new Error('bad frame header'));
          return;
        }
        length = Number(match[1]);
        if (length > maxBytes) {
          fail(new Error(`frame of ${length} bytes exceeds the ${maxBytes}-byte limit`));
          return;
        }
        rest = header.subarray(newline + 1);
        header = Buffer.alloc(0);
      }
      if (rest.length > 0) {
        parts.push(rest);
        received += rest.length;
      }
      if (received > length) {
        fail(new Error('trailing bytes after the frame'));
      } else if (received === length) {
        cleanup();
        resolve(Buffer.concat(parts, length));
      }
    };
    socket.on('data', onData);
    socket.on('end', onEnd);
    socket.on('error', onError);
  });
}

export interface OutputChannel {
  /** Resolves with the guest logs from the first output frame. */
  result: Promise<GuestOutput>;
  close(): Promise<void>;
}

/** Listens for the guest's single output frame. A connection idle for `idleMs` is destroyed. */
export async function listenForOutput(socketPath: string, idleMs: number = CHANNEL_IDLE_MS): Promise<OutputChannel> {
  let settle: (output: GuestOutput) => void = () => undefined;
  let fail: (error: Error) => void = () => undefined;
  const result = new Promise<GuestOutput>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  const listener = await listen(socketPath, (socket) => {
    socket.setTimeout(idleMs, () => socket.destroy(new Error('output channel idle')));
    readFrame(socket, MAX_OUTPUT_BYTES)
      .then((payload) => {
        settle(parseOutput(payload));
        socket.end();
      })
      .catch((error: Error) => {
        fail(error);
        socket.destroy();
      });
  });
  return { result, close: listener.close };
}
