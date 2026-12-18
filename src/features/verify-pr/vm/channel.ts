/**
 * Host side of the VM channels. The round bundle is streamed from `git bundle create -` into a private temporary
 * file and promoted only after its size, device and inode, and SHA-256 agree with what was streamed.
 * The bundle names two refs, `refs/omc/vm/base` and `refs/omc/vm/head`; they exist only while the bundle is written.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, createWriteStream, existsSync, fstatSync, lstatSync, openSync, readSync, renameSync, rmSync } from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { MAX_BUNDLE_BYTES } from './plan.js';

const BASE_REF = 'refs/omc/vm/base';
const HEAD_REF = 'refs/omc/vm/head';
const DIAGNOSTIC_BYTES = 64 * 1024;
const READ_CHUNK = 256 * 1024;

export interface StagedBundle {
  path: string;
  bytes: number;
  sha256: string;
}

function gitOk(clone: string, args: string[]): void {
  const result = spawnSync('git', ['-C', clone, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
}

/** Streams the bundle into `file`, refusing as soon as the stream passes `budget` bytes. */
async function streamBundle(clone: string, file: string, budget: number): Promise<{ bytes: number; sha256: string }> {
  const child = spawn('git', ['-C', clone, 'bundle', 'create', '-', BASE_REF, HEAD_REF], { stdio: ['ignore', 'pipe', 'pipe'] });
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
    for (const ref of [BASE_REF, HEAD_REF]) spawnSync('git', ['-C', options.clone, 'update-ref', '-d', ref], { stdio: 'ignore' });
  }
}
