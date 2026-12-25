import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { once } from 'events';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';

import { findLiveBridge } from '../bridge-manager.js';
import {
  getBridgeMetaPath,
  getBridgePortPath,
  getBridgeSocketPath,
  getRuntimeDir,
  getSessionDir,
} from '../paths.js';
import { pythonReplHandler } from '../tool.js';
import type { BridgeMeta } from '../types.js';

// Unix sockets are not used by the Windows bridge (TCP fallback), so these cases run on Unix only.
const itUnixSocket = it.skipIf(process.platform === 'win32');

describe('findLiveBridge and interrupt against a bridge that does not answer', () => {
  const servers: net.Server[] = [];
  const sockets: net.Socket[] = [];
  const children: ChildProcess[] = [];
  let tmpRuntimeRoot: string;
  let originalXdgRuntimeDir: string | undefined;

  beforeEach(() => {
    originalXdgRuntimeDir = process.env.XDG_RUNTIME_DIR;
    tmpRuntimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-repl-live-'));
    fs.chmodSync(tmpRuntimeRoot, 0o700);
    process.env.XDG_RUNTIME_DIR = tmpRuntimeRoot;
    fs.mkdirSync(getRuntimeDir(), { recursive: true });
  });

  afterEach(async () => {
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    for (const socket of sockets.splice(0)) socket.destroy();
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (originalXdgRuntimeDir === undefined) {
      delete process.env.XDG_RUNTIME_DIR;
    } else {
      process.env.XDG_RUNTIME_DIR = originalXdgRuntimeDir;
    }
    fs.rmSync(tmpRuntimeRoot, { recursive: true, force: true });
  });

  function writeMeta(sessionId: string, overrides: Partial<BridgeMeta> = {}): void {
    fs.mkdirSync(getSessionDir(sessionId), { recursive: true });
    const meta: BridgeMeta = {
      pid: process.pid,
      socketPath: getBridgeSocketPath(sessionId),
      startedAt: new Date().toISOString(),
      sessionId,
      pythonEnv: { pythonPath: 'python3', type: 'venv' },
      ...overrides,
    };
    fs.writeFileSync(getBridgeMetaPath(sessionId), JSON.stringify(meta), 'utf-8');
  }

  async function listenAt(socketPath: string): Promise<void> {
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      sockets.push(socket);
    });
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => resolve());
    });
  }

  it('returns null when no bridge metadata exists', async () => {
    expect(await findLiveBridge('live-none')).toBeNull();
  });

  itUnixSocket('returns the metadata when the process and its socket are live', async () => {
    const sessionId = 'live-ok';
    writeMeta(sessionId);
    await listenAt(getBridgeSocketPath(sessionId));

    const meta = await findLiveBridge(sessionId);

    expect(meta?.sessionId).toBe(sessionId);
    expect(meta?.socketPath).toBe(getBridgeSocketPath(sessionId));
  });

  it('accepts a TCP bridge whose port file exists', async () => {
    const sessionId = 'live-tcp';
    writeMeta(sessionId, { socketPath: 'tcp:45678' });
    fs.writeFileSync(getBridgePortPath(sessionId), '45678', 'utf-8');

    expect((await findLiveBridge(sessionId))?.socketPath).toBe('tcp:45678');
  });

  it('rejects a TCP bridge without its port file', async () => {
    const sessionId = 'live-no-port';
    writeMeta(sessionId, { socketPath: 'tcp:45679' });

    expect(await findLiveBridge(sessionId)).toBeNull();
  });

  it('rejects a unix bridge without its socket file', async () => {
    const sessionId = 'live-no-socket';
    writeMeta(sessionId);

    expect(await findLiveBridge(sessionId)).toBeNull();
  });

  itUnixSocket('rejects metadata that names another session and never deletes it', async () => {
    const sessionId = 'live-foreign';
    writeMeta(sessionId, { sessionId: 'someone-else' });
    await listenAt(getBridgeSocketPath(sessionId));

    expect(await findLiveBridge(sessionId)).toBeNull();
    expect(fs.existsSync(getBridgeMetaPath(sessionId))).toBe(true);
  });

  itUnixSocket('rejects a live socket that is not the canonical session socket', async () => {
    const sessionId = 'live-path';
    const otherSocket = path.join(getSessionDir(sessionId), 'other.sock');
    writeMeta(sessionId, { socketPath: otherSocket });
    await listenAt(otherSocket);

    expect(await findLiveBridge(sessionId)).toBeNull();
  });

  itUnixSocket('rejects metadata whose process is not alive', async () => {
    const sessionId = 'live-dead';
    writeMeta(sessionId, { pid: 999_999 });
    await listenAt(getBridgeSocketPath(sessionId));

    expect(await findLiveBridge(sessionId)).toBeNull();
  });

  itUnixSocket('interrupt on a bridge that never answers force-kills it after the grace period', async () => {
    const sessionId = 'live-stalled';
    // A stand-in for a bridge whose single accept loop is busy with a running execute:
    // the socket accepts connections but never replies, so interrupt times out.
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    children.push(child);
    writeMeta(sessionId, { pid: child.pid! });
    await listenAt(getBridgeSocketPath(sessionId));

    const output = await pythonReplHandler({ action: 'interrupt', researchSessionID: sessionId });

    expect(output).toContain('Status: force_killed');
    expect(output).toContain('Terminated By: SIGINT');
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
    expect(child.signalCode).toBe('SIGINT');
    expect(fs.existsSync(getBridgeMetaPath(sessionId))).toBe(false);
  }, 20_000);

  // Answers every request with the given interrupt status, as a live bridge does.
  async function listenAnswering(socketPath: string, status: string): Promise<void> {
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      sockets.push(socket);
      socket.on('data', (chunk) => {
        for (const line of chunk.toString('utf-8').split('\n')) {
          if (!line.trim()) continue;
          const request = JSON.parse(line) as { id: number | string };
          socket.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { status } }) + '\n');
        }
      });
    });
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => resolve());
    });
  }

  itUnixSocket('interrupt escalates to signals when the bridge reports still_running', async () => {
    const sessionId = 'live-still-running';
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    children.push(child);
    writeMeta(sessionId, { pid: child.pid! });
    await listenAnswering(getBridgeSocketPath(sessionId), 'still_running');

    const output = await pythonReplHandler({ action: 'interrupt', researchSessionID: sessionId });

    expect(output).toContain('Status: force_killed');
    expect(output).toContain('Terminated By: SIGINT');
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
    expect(child.signalCode).toBe('SIGINT');
    expect(fs.existsSync(getBridgeMetaPath(sessionId))).toBe(false);
  }, 20_000);

  itUnixSocket('interrupted execute reports graceful termination and the interrupt footer, without killing the bridge', async () => {
    const sessionId = 'live-interrupted';
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    children.push(child);
    writeMeta(sessionId, { pid: child.pid! });
    await listenAnswering(getBridgeSocketPath(sessionId), 'interrupted');

    const output = await pythonReplHandler({ action: 'interrupt', researchSessionID: sessionId });

    expect(output).toContain('Status: interrupted');
    expect(output).toContain('Terminated By: graceful');
    expect(output).toContain('=== Execution Interrupted ===');
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
    expect(fs.existsSync(getBridgeMetaPath(sessionId))).toBe(true);
  }, 20_000);

  itUnixSocket('interrupt with nothing running reports idle, keeps the bridge and prints no interrupt footer', async () => {
    const sessionId = 'live-idle';
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    children.push(child);
    writeMeta(sessionId, { pid: child.pid! });
    await listenAnswering(getBridgeSocketPath(sessionId), 'idle');

    const output = await pythonReplHandler({ action: 'interrupt', researchSessionID: sessionId });

    expect(output).toContain('Status: idle');
    expect(output).not.toContain('Terminated By');
    expect(output).not.toContain('=== Execution Interrupted ===');
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
    expect(fs.existsSync(getBridgeMetaPath(sessionId))).toBe(true);
  }, 20_000);
});
