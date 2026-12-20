import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { ensureBridge, killBridgeWithEscalation, spawnBridgeServer } from '../bridge-manager.js';
import {
  getBridgeMetaPath,
  getBridgePortPath,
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
});
