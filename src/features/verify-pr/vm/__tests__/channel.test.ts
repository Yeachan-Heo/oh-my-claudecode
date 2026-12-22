import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createConnection, createServer, type Socket } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeOrigin, type GitOrigin } from '../../__tests__/fakes.js';
import { listenForOutput, serveInputs, stageBundle } from '../channel.js';
import { manifestText, parseManifest } from '../plan.js';

const GUEST = fileURLToPath(new URL('../../../../../scripts/verify-pr-vm-guest.py', import.meta.url));
const HAS_PYTHON = spawnSync('python3', ['--version']).status === 0;

// Socket paths must stay short, so the fixtures live under /tmp rather than the long macOS temp directory.
let root: string;
let origin: GitOrigin;

beforeEach(() => {
  root = mkdtempSync('/tmp/verify-vm-chan-');
  origin = makeOrigin(root);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** One frame of the input and output channels: `OK <length>` line, then the payload. */
const frame = (payload: Buffer | string): Buffer => {
  const body = Buffer.from(payload);
  return Buffer.concat([Buffer.from(`OK ${body.length}\n`), body]);
};

function cloneOrigin(): string {
  const clone = join(root, 'clone');
  execFileSync('git', ['clone', '-q', origin.url, clone], { stdio: 'ignore' });
  return clone;
}

describe('verify-pr VM bundle staging', () => {
  it('streams a git bundle with both OIDs and reports its size and SHA-256', async () => {
    const clone = cloneOrigin();
    const dest = join(root, 'round.bundle');
    const staged = await stageBundle({ clone, baseOid: origin.baseSha, headOid: origin.headSha, dest, budgetBytes: 1024 * 1024 });
    const bytes = readFileSync(dest);
    expect(staged).toEqual({ path: dest, bytes: bytes.length, sha256: sha256(bytes) });
    expect(statSync(dest).mode & 0o777).toBe(0o600);
    const heads = execFileSync('git', ['bundle', 'list-heads', dest], { encoding: 'utf8' });
    expect(heads).toContain(`${origin.baseSha} refs/omc/vm/base`);
    expect(heads).toContain(`${origin.headSha} refs/omc/vm/head`);
    expect(execFileSync('git', ['-C', clone, 'for-each-ref', 'refs/omc/vm'], { encoding: 'utf8' })).toBe('');
  });

  it('refuses a bundle above the budget, leaves no file and drops its refs', async () => {
    const clone = cloneOrigin();
    const dest = join(root, 'round.bundle');
    await expect(stageBundle({ clone, baseOid: origin.baseSha, headOid: origin.headSha, dest, budgetBytes: 64 })).rejects.toThrow(/budget/);
    expect(existsSync(dest)).toBe(false);
    expect(readdirSync(root).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect(execFileSync('git', ['-C', clone, 'for-each-ref', 'refs/omc/vm'], { encoding: 'utf8' })).toBe('');
  });

  it('refuses a non-positive budget', async () => {
    const clone = cloneOrigin();
    await expect(stageBundle({ clone, baseOid: origin.baseSha, headOid: origin.headSha, dest: join(root, 'x.bundle'), budgetBytes: 0 })).rejects.toThrow(/budget/);
  });
});

describe('verify-pr VM output channel', () => {
  const output = {
    schemaVersion: 'verify-pr-output-v1',
    head: { exitCode: 3, log: 'has-head\n' },
    base: { exitCode: 0, log: 'base-only\n' },
  };

  it('accepts one output frame and resolves with the guest logs', async () => {
    const path = join(root, 'out.sock');
    const channel = await listenForOutput(path);
    const client = createConnection({ path });
    client.on('error', () => undefined);
    client.end(frame(JSON.stringify(output)));
    await expect(channel.result).resolves.toEqual(output);
    await channel.close();
  });

  it('refuses an output frame with the wrong schema', async () => {
    const path = join(root, 'out.sock');
    const channel = await listenForOutput(path);
    const client = createConnection({ path });
    client.on('error', () => undefined);
    client.end(frame(JSON.stringify({ ...output, schemaVersion: 'verify-pr-output-v0' })));
    await expect(channel.result).rejects.toThrow(/schema/);
    await channel.close();
  });
});

describe('verify-pr VM host input server', () => {
  const scenario = Buffer.from('exit 0\n');

  it('closes a transfer whose peer stops reading once the idle limit passes', async () => {
    const bundlePath = join(root, 'big.bin');
    writeFileSync(bundlePath, Buffer.alloc(32 * 1024 * 1024, 0x2e));
    const socketPath = join(root, 'in.sock');
    const server = await serveInputs(socketPath, { manifest: Buffer.from('{}'), scenario, bundlePath, bundleBytes: 32 * 1024 * 1024 }, 200);
    try {
      const client = createConnection({ path: socketPath });
      client.pause();
      await new Promise((resolve) => setTimeout(resolve, 1500));
      let received = 0;
      const ended = new Promise<void>((resolve) => {
        client.on('data', (chunk: Buffer) => { received += chunk.length; });
        client.on('end', () => resolve());
        client.on('close', () => resolve());
        client.on('error', () => resolve());
      });
      client.resume();
      await Promise.race([ended, new Promise((_, reject) => setTimeout(() => reject(new Error('transfer was not reclaimed')), 3000))]);
      expect(received).toBeLessThan(32 * 1024 * 1024);
    } finally {
      await server.close();
    }
  });
});

describe.skipIf(!HAS_PYTHON)('verify-pr VM guest input fetch (python3)', () => {
  const bundle = Buffer.from('bundle-bytes-'.repeat(256));
  const scenario = Buffer.from('exit 0\n');
  const manifest = Buffer.from(JSON.stringify({
    schemaVersion: 'verify-pr-input-v1',
    runId: 'pr7-verify-test',
    repository: 'octo/repo',
    pr: 7,
    baseOid: 'a'.repeat(40),
    headOid: 'b'.repeat(40),
    bundleSha256: sha256(bundle),
    bundleBytes: bundle.length,
    entropyHex: 'c'.repeat(64),
    timeoutSec: 600,
  }));

  /** A scripted host: `write` runs for every connection and decides what the guest reads. */
  function scripted(write: (socket: Socket) => void): Promise<{ endpoint: string; connections: () => number; close: () => void }> {
    const path = join(root, 'scripted.sock');
    let count = 0;
    const server = createServer({ allowHalfOpen: true }, (socket) => {
      count += 1;
      socket.on('error', () => undefined);
      write(socket);
    });
    return new Promise((resolve) => {
      server.listen(path, () => resolve({
        endpoint: `unix:${path}`,
        connections: () => count,
        close: () => { server.close(); },
      }));
    });
  }

  function runGuest(args: string[]): Promise<{ code: number | null; stderr: string }> {
    return new Promise((resolve) => {
      const child = spawn('python3', [GUEST, ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
      child.on('close', (code) => resolve({ code, stderr }));
    });
  }

  let outCount = 0;
  const nextOut = (): string => join(root, `out-${outCount += 1}`);

  it('fetches manifest, scenario and bundle and promotes them after every check', async () => {
    const srv = await scripted((socket) => {
      socket.write(frame(manifest));
      socket.write(frame(scenario));
      socket.end(Buffer.concat([Buffer.from(`OK ${bundle.length}\n`), bundle]));
    });
    try {
      const out = nextOut();
      const run = await runGuest(['fetch-inputs', '--input', srv.endpoint, '--out', out]);
      expect(run.code, run.stderr).toBe(0);
      expect(readFileSync(join(out, 'round.bundle'))).toEqual(bundle);
      expect(readFileSync(join(out, 'scenario.sh'))).toEqual(scenario);
      expect(readFileSync(join(out, 'manifest.json'))).toEqual(manifest);
    } finally {
      srv.close();
    }
  });

  it('refuses a declared budget above the 512 MiB guest limit before connecting', async () => {
    const srv = await scripted(() => undefined);
    try {
      const run = await runGuest(['fetch-inputs', '--input', srv.endpoint, '--out', nextOut(), '--max-bundle-bytes', String(600 * 1024 * 1024)]);
      expect(run.code).not.toBe(0);
      expect(run.stderr).toMatch(/above the 512 MiB guest limit/);
      expect(srv.connections()).toBe(0);
    } finally {
      srv.close();
    }
  });

  const refusals: Array<[string, (socket: Socket) => void, RegExp]> = [
    [
      'a truncated bundle',
      (socket) => socket.end(Buffer.concat([Buffer.from(`OK ${bundle.length}\n`), bundle.subarray(0, bundle.length - 10)])),
      /truncated frame/,
    ],
    [
      'a malformed OK header',
      (socket) => socket.end(Buffer.concat([Buffer.from(`XX ${bundle.length}\n`), bundle])),
      /bad frame header/,
    ],
    [
      'bytes after the declared payload',
      (socket) => socket.end(Buffer.concat([Buffer.from(`OK ${bundle.length}\n`), bundle, Buffer.from('EXTRA')])),
      /trailing bytes/,
    ],
    [
      'a payload with the right length and a wrong SHA-256',
      (socket) => socket.end(Buffer.concat([Buffer.from(`OK ${bundle.length}\n`), Buffer.alloc(bundle.length, 0x41)])),
      /sha256 does not match/,
    ],
    [
      'a frame length that differs from the manifest',
      (socket) => socket.end(Buffer.concat([Buffer.from(`OK ${bundle.length + 1}\n`), bundle, Buffer.from('x')])),
      /does not match the manifest bundleBytes/,
    ],
  ];

  for (const [name, bundleFrame, pattern] of refusals) {
    it(`refuses ${name}, promotes no file and leaves no temporary behind`, async () => {
      const srv = await scripted((socket) => {
        socket.write(frame(manifest));
        socket.write(frame(scenario));
        bundleFrame(socket);
      });
      try {
        const out = nextOut();
        const run = await runGuest(['fetch-inputs', '--input', srv.endpoint, '--out', out]);
        expect(run.code).not.toBe(0);
        expect(run.stderr).toMatch(pattern);
        expect(existsSync(join(out, 'round.bundle'))).toBe(false);
        expect(readdirSync(out)).toEqual([]);
      } finally {
        srv.close();
      }
    });
  }

  it('refuses a manifest with an unknown field before any bundle is requested', async () => {
    const extended = Buffer.from(JSON.stringify({ ...JSON.parse(manifest.toString('utf8')), trustedInputDigest: 'e'.repeat(64) }));
    const srv = await scripted((socket) => socket.end(frame(extended)));
    try {
      const out = nextOut();
      const run = await runGuest(['fetch-inputs', '--input', srv.endpoint, '--out', out]);
      expect(run.code).not.toBe(0);
      expect(run.stderr).toMatch(/unknown field trustedInputDigest/);
      expect(readdirSync(out)).toEqual([]);
    } finally {
      srv.close();
    }
  });

  it('fetches a bundle that the host channel staged from a real repository', async () => {
    const clone = cloneOrigin();
    const bundlePath = join(root, 'staged.bundle');
    const staged = await stageBundle({ clone, baseOid: origin.baseSha, headOid: origin.headSha, dest: bundlePath, budgetBytes: 1024 * 1024 });
    const hostManifest = manifestText(parseManifest({
      schemaVersion: 'verify-pr-input-v1',
      runId: 'pr7-verify-test',
      repository: 'octo/repo',
      pr: 7,
      baseOid: origin.baseSha,
      headOid: origin.headSha,
      bundleSha256: staged.sha256,
      bundleBytes: staged.bytes,
      entropyHex: 'c'.repeat(64),
      timeoutSec: 600,
    }));
    const socketPath = join(root, 'host.sock');
    const server = await serveInputs(socketPath, { manifest: Buffer.from(hostManifest), scenario, bundlePath, bundleBytes: staged.bytes });
    try {
      const out = nextOut();
      const run = await runGuest(['fetch-inputs', '--input', `unix:${socketPath}`, '--out', out]);
      expect(run.code, run.stderr).toBe(0);
      expect(sha256(readFileSync(join(out, 'round.bundle')))).toBe(staged.sha256);
    } finally {
      await server.close();
    }
  });
});
