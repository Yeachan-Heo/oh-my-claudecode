import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

import { ensureBridge, killBridgeWithEscalation, spawnBridgeServer } from '../bridge-manager.js';
import {
  getBridgeMetaPath,
  getBridgePortPath,
  getBridgeSocketPath,
  getRuntimeDir,
  getSessionDir,
} from '../paths.js';
import type { BridgeMeta } from '../types.js';

describe('bridge-manager hardening', () => {
  let tmpRuntimeRoot: string;
  let originalXdgRuntimeDir: string | undefined;
  let originalBridgeScript: string | undefined;
  const children: ChildProcess[] = [];

  beforeEach(() => {
    originalXdgRuntimeDir = process.env.XDG_RUNTIME_DIR;
    originalBridgeScript = process.env.OMC_BRIDGE_SCRIPT;
    tmpRuntimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-bridge-hardening-'));
    fs.chmodSync(tmpRuntimeRoot, 0o700);
    process.env.XDG_RUNTIME_DIR = tmpRuntimeRoot;
    fs.mkdirSync(getRuntimeDir(), { recursive: true });
  });

  afterEach(() => {
    for (const child of children.splice(0)) {
      child.kill('SIGKILL');
    }
    if (originalXdgRuntimeDir === undefined) {
      delete process.env.XDG_RUNTIME_DIR;
    } else {
      process.env.XDG_RUNTIME_DIR = originalXdgRuntimeDir;
    }
    if (originalBridgeScript === undefined) {
      delete process.env.OMC_BRIDGE_SCRIPT;
    } else {
      process.env.OMC_BRIDGE_SCRIPT = originalBridgeScript;
    }
    fs.rmSync(tmpRuntimeRoot, { recursive: true, force: true });
  });

  /** Start a live process owned by this test, so the PID check passes without touching real bridges. */
  function startLiveChild(): number {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    children.push(child);
    return child.pid as number;
  }

  it.skipIf(process.platform === 'win32')(
    'does not accept tcp: metadata outside the TCP fallback (anti-hijack)',
    async () => {
      const sessionId = 'hijack-tcp-session';
      fs.mkdirSync(getSessionDir(sessionId), { recursive: true });

      const meta: BridgeMeta = {
        pid: startLiveChild(),
        socketPath: 'tcp:9999',
        startedAt: new Date().toISOString(),
        sessionId,
        pythonEnv: { pythonPath: 'python3', type: 'venv' },
      };
      fs.writeFileSync(getBridgeMetaPath(sessionId), JSON.stringify(meta), 'utf-8');
      fs.writeFileSync(getBridgePortPath(sessionId), '9999', 'utf-8');

      // A missing bridge script makes the respawn fail before any process starts,
      // so the only way to succeed is to return the hijacked metadata.
      process.env.OMC_BRIDGE_SCRIPT = path.join(tmpRuntimeRoot, 'missing', 'gyoshu_bridge.py');

      await expect(ensureBridge(sessionId)).rejects.toThrow(/OMC_BRIDGE_SCRIPT file not found/);
    }
  );

  /** Run killBridgeWithEscalation on a live process whose metadata names socketPath. */
  async function killWithSocketPath(sessionId: string, socketPath: string): Promise<void> {
    fs.mkdirSync(getSessionDir(sessionId), { recursive: true });
    const meta: BridgeMeta = {
      pid: startLiveChild(),
      socketPath,
      startedAt: new Date().toISOString(),
      sessionId,
      pythonEnv: { pythonPath: 'python3', type: 'venv' },
    };
    fs.writeFileSync(getBridgeMetaPath(sessionId), JSON.stringify(meta), 'utf-8');
    await killBridgeWithEscalation(sessionId, {
      gracePeriodMs: 200,
      sigtermGraceMs: 200,
      finalWaitMs: 200,
    });
  }

  it('does not unlink a file in a sibling of the session directory named by metadata', async () => {
    const sessionId = 'sibling-victim-session';
    const sessionDir = getSessionDir(sessionId);
    const victim = path.join(`${sessionDir}-other`, 'victim.txt');
    fs.mkdirSync(path.dirname(victim), { recursive: true });
    fs.writeFileSync(victim, 'keep me', 'utf-8');

    await killWithSocketPath(sessionId, victim);

    expect(fs.existsSync(victim)).toBe(true);
  });

  it('does not unlink a file reached through .. segments in the metadata socketPath', async () => {
    const sessionId = 'traversal-victim-session';
    const sessionDir = getSessionDir(sessionId);
    const victim = path.resolve(`${sessionDir}/../../victim.txt`);
    fs.mkdirSync(path.dirname(victim), { recursive: true });
    fs.writeFileSync(victim, 'keep me', 'utf-8');

    await killWithSocketPath(sessionId, `${sessionDir}/../../victim.txt`);

    expect(fs.existsSync(victim)).toBe(true);
  });

  it('accepts tcp: metadata only on the TCP fallback and only for the port the port file holds', async () => {
    const sessionId = 'tcp-accept-session';
    fs.mkdirSync(getSessionDir(sessionId), { recursive: true });
    const meta: BridgeMeta = {
      pid: startLiveChild(),
      socketPath: 'tcp:9999',
      startedAt: new Date().toISOString(),
      sessionId,
      pythonEnv: { pythonPath: 'python3', type: 'venv' },
    };
    fs.writeFileSync(getBridgeMetaPath(sessionId), JSON.stringify(meta), 'utf-8');

    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      // The TCP fallback flag is read when the module loads, so load a copy that runs as win32.
      vi.resetModules();
      const tcpBridge = await import('../bridge-manager.js');

      fs.writeFileSync(getBridgePortPath(sessionId), '9999', 'utf-8');
      await expect(tcpBridge.ensureBridge(sessionId)).resolves.toMatchObject({ socketPath: 'tcp:9999', pid: meta.pid });

      // A port file that holds another port does not confirm this bridge: the orphan is killed and the respawn fails.
      fs.writeFileSync(getBridgePortPath(sessionId), '9998', 'utf-8');
      process.env.OMC_BRIDGE_SCRIPT = path.join(tmpRuntimeRoot, 'missing', 'gyoshu_bridge.py');
      await expect(tcpBridge.ensureBridge(sessionId)).rejects.toThrow(/OMC_BRIDGE_SCRIPT file not found/);
    } finally {
      if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
      vi.resetModules();
    }
  });

  it.skipIf(process.platform === 'win32')('removes the session own socket on kill', async () => {
    const sessionId = 'own-socket-session';
    fs.mkdirSync(getSessionDir(sessionId), { recursive: true });
    const ownSocket = getBridgeSocketPath(sessionId);
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(ownSocket, () => resolve()));
    try {
      await killWithSocketPath(sessionId, ownSocket);

      expect(fs.existsSync(ownSocket)).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(ownSocket, { force: true });
    }
  });

  it('leaves a regular file at the session own socket path alone on kill', async () => {
    const sessionId = 'own-regular-file-session';
    fs.mkdirSync(getSessionDir(sessionId), { recursive: true });
    const ownSocket = getBridgeSocketPath(sessionId);
    fs.writeFileSync(ownSocket, 'keep me', 'utf-8');

    await killWithSocketPath(sessionId, ownSocket);

    expect(fs.existsSync(ownSocket)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'rejects with the spawn error instead of crashing when the interpreter is not executable',
    async () => {
      const projectDir = fs.mkdtempSync(path.join(tmpRuntimeRoot, 'project-'));
      const venvBin = path.join(projectDir, '.venv', 'bin');
      fs.mkdirSync(venvBin, { recursive: true });
      const python = path.join(venvBin, 'python');
      fs.writeFileSync(python, '#!/bin/sh\nexit 0\n', 'utf-8');
      fs.chmodSync(python, 0o644);

      await expect(spawnBridgeServer('spawn-eacces-session', projectDir)).rejects.toThrow(/EACCES/);
    }
  );

  it.skipIf(process.platform === 'win32')(
    'starts the gyoshu_bridge.py beside the module, not a bridge/ copy that was not rebuilt',
    async () => {
      delete process.env.OMC_BRIDGE_SCRIPT;
      const projectDir = fs.mkdtempSync(path.join(tmpRuntimeRoot, 'project-'));
      const venvBin = path.join(projectDir, '.venv', 'bin');
      fs.mkdirSync(venvBin, { recursive: true });
      // A fake interpreter that records the script it is given and exits, so the spawn fails at once.
      const recorded = path.join(projectDir, 'script-argument.txt');
      const python = path.join(venvBin, 'python');
      fs.writeFileSync(python, `#!/bin/sh\nprintf '%s' "$1" > '${recorded}'\nexit 1\n`, 'utf-8');
      fs.chmodSync(python, 0o755);

      await expect(spawnBridgeServer('module-bridge-session', projectDir)).rejects.toThrow();

      const moduleBridge = fileURLToPath(new URL('../gyoshu_bridge.py', import.meta.url));
      expect(fs.readFileSync(recorded, 'utf-8')).toBe(moduleBridge);
    }
  );
});
