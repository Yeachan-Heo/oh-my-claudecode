/**
 * Tests of the ssh transfer of worker_put and worker_get. A fake ssh script first on PATH plays the host's side of the two
 * operations, with the behaviour FAKE_SSH_MODE names. Each test runs with HOME, USERPROFILE and OMC_HOME set to a temporary
 * directory, and none of them depends on the speed of the machine: every timeout is a parameter.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { sshTargetArgs, type SshHost } from '../../lib/ssh-hosts.js';
import { sha256Of } from '../remote-files.js';
import { REMOTE_FILE_MAX_BYTES } from '../remote-protocol.js';
import { SSH_LIFE_ARGS, transfer } from '../remote-transfer.js';

const SKIP_ON_WINDOWS = process.platform === 'win32';
const ENV_KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME', 'PATH', 'FAKE_SSH_MODE', 'FAKE_SSH_ARGS', 'FAKE_SSH_SERVE', 'FAKE_SSH_STORE'] as const;
const WORKER_ID = 'build-worker-0123456789abcdef';
const HOST: SshHost = { scope: 'user', name: 'build', host: 'build.example.invalid' };
const MIB = 1024 * 1024;
const LONG_WAIT_MS = 60_000;

/**
 * The fake ssh. It reads the request line from stdin, then plays the host: a worker_get writes a file header and the bytes of
 * FAKE_SSH_SERVE; a worker_put takes `size` bytes and stores them at FAKE_SSH_STORE when their sha256 is the requested one.
 */
const FAKE_SSH = [
  '#!/usr/bin/env node',
  "const fs = require('fs');",
  "const crypto = require('crypto');",
  '',
  'const mode = process.env.FAKE_SSH_MODE;',
  'fs.writeFileSync(process.env.FAKE_SSH_ARGS, JSON.stringify(process.argv.slice(2)));',
  "if (mode === 'hang') setInterval(() => {}, 60000);",
  '',
  'function sha256(bytes) {',
  "  return crypto.createHash('sha256').update(bytes).digest('hex');",
  '}',
  'function reply(event) {',
  "  process.stdout.write(JSON.stringify(event) + '\\n');",
  '}',
  '',
  'function serve() {',
  "  if (mode === 'missing') {",
  "    reply({ event: 'file', size: 0, sha256: null, missing: true });",
  '    return;',
  '  }',
  '  const bytes = fs.readFileSync(process.env.FAKE_SSH_SERVE);',
  "  reply({ event: 'file', size: bytes.length, sha256: mode === 'wrong-hash' ? 'f'.repeat(64) : sha256(bytes) });",
  "  process.stdout.write(mode === 'cut' ? bytes.subarray(0, Math.floor(bytes.length / 2)) : bytes);",
  '}',
  '',
  'let pending = Buffer.alloc(0);',
  'let request = null;',
  'const received = [];',
  'let receivedBytes = 0;',
  '',
  'function takeBody(bytes) {',
  '  received.push(bytes);',
  '  receivedBytes += bytes.length;',
  '  if (receivedBytes < request.size) return;',
  '  const all = Buffer.concat(received).subarray(0, request.size);',
  '  const digest = sha256(all);',
  '  if (digest === request.sha256) {',
  '    fs.writeFileSync(process.env.FAKE_SSH_STORE, all);',
  "    reply({ event: 'stored', sha256: digest });",
  '  } else {',
  "    reply({ event: 'error', code: 'hash_mismatch', message: 'the bytes do not match their sha256' });",
  '  }',
  '  process.stdin.destroy();',
  '}',
  '',
  "process.stdin.on('data', (chunk) => {",
  '  if (request === null) {',
  '    pending = Buffer.concat([pending, chunk]);',
  '    const end = pending.indexOf(10);',
  '    if (end === -1) return;',
  "    request = JSON.parse(pending.subarray(0, end).toString('utf8'));",
  '    const rest = pending.subarray(end + 1);',
  '    pending = Buffer.alloc(0);',
  "    if (request.op === 'worker_get') {",
  "      if (mode !== 'hang') serve();",
  '      process.stdin.destroy();',
  '      return;',
  '    }',
  "    if (mode !== 'hang' && rest.length > 0) takeBody(rest);",
  '    return;',
  '  }',
  "  if (request.op === 'worker_put' && mode !== 'hang') takeBody(chunk);",
  '});',
  '',
].join('\n');

let base: string;
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-transfer-')));
  const binDir = join(base, 'bin');
  mkdirSync(binDir);
  const fake = join(binDir, 'ssh');
  writeFileSync(fake, FAKE_SSH);
  chmodSync(fake, 0o755);
  for (const key of ENV_KEYS) saved.set(key, process.env[key]);
  process.env.HOME = base;
  process.env.USERPROFILE = base;
  process.env.OMC_HOME = base;
  process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ''}`;
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
  rmSync(base, { recursive: true, force: true });
});

/** Points the fake host at a mode, the file it serves and the file it stores. */
function fakeHost(mode: string, paths: { serve?: string; store?: string } = {}): void {
  process.env.FAKE_SSH_MODE = mode;
  process.env.FAKE_SSH_ARGS = join(base, 'ssh-args.json');
  process.env.FAKE_SSH_SERVE = paths.serve ?? join(base, 'nothing-served');
  process.env.FAKE_SSH_STORE = paths.store ?? join(base, 'nothing-stored');
}

const putRequest = (size: number, sha256: string) => ({
  op: 'worker_put',
  worker_id: WORKER_ID,
  kind: 'file',
  path: 'report.pdf',
  size,
  sha256,
});

const getRequest = () => ({ op: 'worker_get', worker_id: WORKER_ID, kind: 'file', path: 'report.pdf' });

/** The temporary files a download left in the working folder of the test. */
function temporaryFiles(): string[] {
  return readdirSync(base).filter((name) => name.endsWith('.tmp'));
}

describe.skipIf(SKIP_ON_WINDOWS)('transfer', () => {
  it('moves 10 MiB of 0xff up to the host and back with the same sha256', async () => {
    const bytes = Buffer.alloc(10 * MIB, 0xff);
    const source = join(base, 'source.bin');
    const stored = join(base, 'stored.bin');
    const sink = join(base, 'downloaded.bin');
    writeFileSync(source, bytes);
    const digest = sha256Of(bytes);
    fakeHost('ok', { serve: source, store: stored });

    const up = await transfer(HOST, putRequest(bytes.length, digest), { source, maxBytes: REMOTE_FILE_MAX_BYTES, timeoutMs: LONG_WAIT_MS });
    expect(up).toEqual({ event: 'stored', sha256: digest });
    expect(sha256Of(readFileSync(stored))).toBe(digest);

    const down = await transfer(HOST, getRequest(), { sink, maxBytes: REMOTE_FILE_MAX_BYTES, timeoutMs: LONG_WAIT_MS });
    expect(down).toMatchObject({ event: 'file', size: bytes.length, sha256: digest });
    expect(readFileSync(sink).equals(bytes)).toBe(true);
    expect(temporaryFiles()).toEqual([]);
  });

  it('starts ssh with the life options and the host target', async () => {
    const source = join(base, 'small.bin');
    writeFileSync(source, 'abc');
    fakeHost('ok', { store: join(base, 'stored.bin') });

    await transfer(HOST, putRequest(3, sha256Of('abc')), { source, maxBytes: 1024, timeoutMs: LONG_WAIT_MS });

    const args = JSON.parse(readFileSync(join(base, 'ssh-args.json'), 'utf8')) as string[];
    expect(args).toEqual([...SSH_LIFE_ARGS, ...sshTargetArgs(HOST)]);
  });

  it('returns the host error for an upload the host refuses, and stores nothing', async () => {
    const source = join(base, 'small.bin');
    const stored = join(base, 'stored.bin');
    writeFileSync(source, 'abc');
    fakeHost('ok', { store: stored });

    const reply = await transfer(HOST, putRequest(3, 'a'.repeat(64)), { source, maxBytes: 1024, timeoutMs: LONG_WAIT_MS });

    expect(reply).toEqual({ event: 'error', code: 'hash_mismatch', message: 'the bytes do not match their sha256' });
    expect(existsSync(stored)).toBe(false);
  });

  it('refuses an upload above maxBytes before ssh starts', async () => {
    const source = join(base, 'eleven.bin');
    writeFileSync(source, 'abcdefghijk');
    fakeHost('ok');

    await expect(transfer(HOST, putRequest(11, sha256Of('abcdefghijk')), { source, maxBytes: 10, timeoutMs: LONG_WAIT_MS }))
      .rejects.toMatchObject({ code: 'too_large' });
    expect(existsSync(join(base, 'ssh-args.json'))).toBe(false);
  });

  it('refuses an upload whose file is not as large as the request says, before ssh starts', async () => {
    const source = join(base, 'small.bin');
    writeFileSync(source, 'abc');
    fakeHost('ok');

    await expect(transfer(HOST, putRequest(4, sha256Of('abc')), { source, maxBytes: 1024, timeoutMs: LONG_WAIT_MS }))
      .rejects.toMatchObject({ code: 'size_mismatch' });
    expect(existsSync(join(base, 'ssh-args.json'))).toBe(false);
  });

  it('leaves no file at the sink when the host ends the bytes early', async () => {
    const served = join(base, 'served.bin');
    const sink = join(base, 'downloaded.bin');
    writeFileSync(served, Buffer.alloc(MIB, 0x41));
    fakeHost('cut', { serve: served });

    await expect(transfer(HOST, getRequest(), { sink, maxBytes: REMOTE_FILE_MAX_BYTES, timeoutMs: LONG_WAIT_MS }))
      .rejects.toMatchObject({ code: 'short_transfer' });
    expect(existsSync(sink)).toBe(false);
    expect(temporaryFiles()).toEqual([]);
  });

  it('keeps no file when the bytes do not match the sha256 in the header', async () => {
    const served = join(base, 'served.bin');
    const sink = join(base, 'downloaded.bin');
    writeFileSync(served, 'payload');
    fakeHost('wrong-hash', { serve: served });

    await expect(transfer(HOST, getRequest(), { sink, maxBytes: REMOTE_FILE_MAX_BYTES, timeoutMs: LONG_WAIT_MS }))
      .rejects.toMatchObject({ code: 'hash_mismatch' });
    expect(existsSync(sink)).toBe(false);
    expect(temporaryFiles()).toEqual([]);
  });

  it('refuses a download above maxBytes before it writes anything', async () => {
    const served = join(base, 'served.bin');
    const sink = join(base, 'downloaded.bin');
    writeFileSync(served, Buffer.alloc(MIB, 0x42));
    fakeHost('ok', { serve: served });

    await expect(transfer(HOST, getRequest(), { sink, maxBytes: MIB - 1, timeoutMs: LONG_WAIT_MS }))
      .rejects.toMatchObject({ code: 'too_large' });
    expect(existsSync(sink)).toBe(false);
    expect(temporaryFiles()).toEqual([]);
  });

  it('returns a missing file as the header alone and creates no sink', async () => {
    const sink = join(base, 'downloaded.bin');
    fakeHost('missing');

    const reply = await transfer(HOST, getRequest(), { sink, maxBytes: REMOTE_FILE_MAX_BYTES, timeoutMs: LONG_WAIT_MS });

    expect(reply).toEqual({ event: 'file', size: 0, sha256: null, missing: true });
    expect(existsSync(sink)).toBe(false);
  });

  it('fails with a timeout when the host never answers', async () => {
    const source = join(base, 'small.bin');
    writeFileSync(source, 'abc');
    fakeHost('hang');

    await expect(transfer(HOST, putRequest(3, sha256Of('abc')), { source, maxBytes: 1024, timeoutMs: 300 }))
      .rejects.toMatchObject({ code: 'transfer_timeout' });
  });

  it('fails when ssh cannot be started', async () => {
    const sink = join(base, 'downloaded.bin');
    fakeHost('ok');
    process.env.PATH = join(base, 'empty');

    await expect(transfer(HOST, getRequest(), { sink, maxBytes: REMOTE_FILE_MAX_BYTES, timeoutMs: LONG_WAIT_MS }))
      .rejects.toMatchObject({ code: 'transfer_failed' });
    expect(existsSync(sink)).toBe(false);
  });

  it('refuses a call that both uploads a source and downloads to a sink', async () => {
    const source = join(base, 'small.bin');
    writeFileSync(source, 'abc');
    fakeHost('ok');

    const both = { source, sink: join(base, 'x.bin'), maxBytes: 1024, timeoutMs: LONG_WAIT_MS };
    await expect(transfer(HOST, putRequest(3, sha256Of('abc')), both)).rejects.toMatchObject({ code: 'bad_request' });
    expect(existsSync(join(base, 'ssh-args.json'))).toBe(false);
  });
});
