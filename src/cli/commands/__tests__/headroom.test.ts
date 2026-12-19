/**
 * Tests for `omc headroom` and `omc doctor headroom` (src/cli/commands/headroom.ts).
 * The `headroom` program is a fake (src/__tests__/fixtures/fake-headroom.mjs) placed first on PATH;
 * no network leaves the loopback interface.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  doctorHeadroomCommand,
  headroomSetupMcpCommand,
  headroomStartCommand,
  headroomStatePath,
  headroomStatusCommand,
  headroomStopCommand,
  isProcessAlive,
  readHeadroomState,
} from '../headroom.js';

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '__tests__', 'fixtures', 'fake-headroom.mjs');
const SAVED_ENV_KEYS = [
  'OMC_HOME', 'PATH', 'FAKE_HEADROOM_LOG', 'FAKE_CLAUDE_OUT', 'OMC_HEADROOM_MODE', 'OMC_HEADROOM_BEACON', 'OMC_JEV_COMPACT_BLOCKS',
] as const;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

function readFakeHeadroomCalls(file: string): Array<{ args: string[]; beacon: string | null }> {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function waitUntilDead(pid: number): Promise<boolean> {
  for (let i = 0; i < 60; i++) {
    if (!isProcessAlive(pid)) return true;
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
  return false;
}

/** A live process whose command line names neither `proxy` nor headroom. */
function spawnForeignProcess(): { pid: number; kill: () => void } {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  if (child.pid === undefined) throw new Error('foreign process did not start');
  return { pid: child.pid, kill: () => { child.kill(); } };
}

function writeHeadroomPidfile(pid: number, port: number): void {
  mkdirSync(dirname(headroomStatePath()), { recursive: true });
  writeFileSync(headroomStatePath(), JSON.stringify({ pid, port }));
}

describe('omc headroom', () => {
  let root: string;
  let bin: string;
  let savedEnv: Record<string, string | undefined>;
  let logged: string[];
  let errors: string[];

  beforeEach(() => {
    savedEnv = Object.fromEntries(SAVED_ENV_KEYS.map((key) => [key, process.env[key]]));
    root = mkdtempSync(join(tmpdir(), 'omc-headroom-'));
    bin = join(root, 'bin');
    mkdirSync(bin);
    copyFileSync(FIXTURE, join(bin, 'headroom'));
    chmodSync(join(bin, 'headroom'), 0o755);
    process.env.OMC_HOME = join(root, 'omc-home');
    process.env.PATH = `${bin}${delimiter}${savedEnv.PATH ?? ''}`;
    process.env.FAKE_HEADROOM_LOG = join(root, 'headroom.log');
    delete process.env.OMC_HEADROOM_MODE;
    delete process.env.OMC_HEADROOM_BEACON;
    delete process.env.OMC_JEV_COMPACT_BLOCKS;
    logged = [];
    errors = [];
    vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { logged.push(parts.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { errors.push(parts.join(' ')); });
  });

  afterEach(async () => {
    const state = readHeadroomState();
    if (state) {
      headroomStopCommand();
      await waitUntilDead(state.pid);
    }
    vi.restoreAllMocks();
    for (const key of SAVED_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('start runs the proxy detached on 127.0.0.1 in cache mode and writes the pidfile with the port', async () => {
    const port = await freePort();
    expect(await headroomStartCommand({ port: String(port) })).toBe(0);

    const state = readHeadroomState();
    expect(state).toEqual({ pid: expect.any(Number), port });
    expect(existsSync(headroomStatePath())).toBe(true);
    const calls = readFakeHeadroomCalls(process.env.FAKE_HEADROOM_LOG as string);
    expect(calls.at(-1)?.args).toEqual(['proxy', '--host', '127.0.0.1', '--port', String(port), '--mode', 'cache']);

    expect(await headroomStatusCommand()).toBe(0);
    expect(logged).toContain(`running 127.0.0.1:${port}`);
  });

  it('start sets HEADROOM_BEACON=off in the child unless OMC_HEADROOM_BEACON=on', async () => {
    const port = await freePort();
    expect(await headroomStartCommand({ port: String(port) })).toBe(0);
    expect(readFakeHeadroomCalls(process.env.FAKE_HEADROOM_LOG as string).at(-1)?.beacon).toBe('off');
    const firstPid = (readHeadroomState() as { pid: number }).pid;
    headroomStopCommand();
    expect(await waitUntilDead(firstPid)).toBe(true);

    const beaconPort = await freePort();
    const env = { ...process.env, OMC_HEADROOM_BEACON: 'on' };
    expect(await headroomStartCommand({ port: String(beaconPort) }, env)).toBe(0);
    expect(readFakeHeadroomCalls(process.env.FAKE_HEADROOM_LOG as string).at(-1)?.beacon).not.toBe('off');
  });

  it('start passes OMC_HEADROOM_MODE=token as --mode token', async () => {
    const port = await freePort();
    expect(await headroomStartCommand({ port: String(port) }, { ...process.env, OMC_HEADROOM_MODE: 'token' })).toBe(0);
    expect(readFakeHeadroomCalls(process.env.FAKE_HEADROOM_LOG as string).at(-1)?.args).toContain('token');
  });

  it('start refuses an unknown OMC_HEADROOM_MODE before any process is spawned', async () => {
    const port = await freePort();
    expect(await headroomStartCommand({ port: String(port) }, { ...process.env, OMC_HEADROOM_MODE: 'turbo' })).toBe(1);
    expect(readHeadroomState()).toBeNull();
    expect(readFakeHeadroomCalls(process.env.FAKE_HEADROOM_LOG as string)).toEqual([]);
  });

  it('start without headroom on PATH exits 1 with the install hint and writes no pidfile', async () => {
    const empty = join(root, 'empty');
    mkdirSync(empty);
    const port = await freePort();
    expect(await headroomStartCommand({ port: String(port) }, { ...process.env, PATH: empty })).toBe(1);
    expect(errors.join('\n')).toContain('pip install headroom-ai');
    expect(existsSync(headroomStatePath())).toBe(false);
  });

  it('stop ends the proxy process and removes the pidfile', async () => {
    const port = await freePort();
    expect(await headroomStartCommand({ port: String(port) })).toBe(0);
    const { pid } = readHeadroomState() as { pid: number };

    expect(headroomStopCommand()).toBe(0);
    expect(existsSync(headroomStatePath())).toBe(false);
    expect(await waitUntilDead(pid)).toBe(true);
  });

  it('status prints stopped and exits 1 when no pidfile exists', async () => {
    expect(await headroomStatusCommand()).toBe(1);
    expect(logged).toContain('stopped');
  });

  it('start does not adopt a stale pidfile whose pid is a live foreign process', async () => {
    const foreign = spawnForeignProcess();
    try {
      writeHeadroomPidfile(foreign.pid, await freePort());
      const port = await freePort();
      expect(await headroomStartCommand({ port: String(port) })).toBe(0);
      const state = readHeadroomState();
      expect(state).toEqual({ pid: expect.any(Number), port });
      expect(state?.pid).not.toBe(foreign.pid);
      await new Promise((resolve) => { setTimeout(resolve, 300); });
      expect(isProcessAlive(foreign.pid)).toBe(true);
    } finally {
      foreign.kill();
    }
  });

  it('stop never signals a live foreign process named by a stale pidfile', async () => {
    const foreign = spawnForeignProcess();
    try {
      writeHeadroomPidfile(foreign.pid, await freePort());
      expect(headroomStopCommand()).toBe(0);
      expect(existsSync(headroomStatePath())).toBe(false);
      await new Promise((resolve) => { setTimeout(resolve, 300); });
      expect(isProcessAlive(foreign.pid)).toBe(true);
    } finally {
      foreign.kill();
    }
  });

  it('status reports a stale pidfile whose pid is a live foreign process as stopped', async () => {
    const foreign = spawnForeignProcess();
    try {
      writeHeadroomPidfile(foreign.pid, await freePort());
      expect(await headroomStatusCommand()).toBe(1);
      expect(logged).toContain('stopped');
      expect(logged.join('\n')).not.toContain('running');
    } finally {
      foreign.kill();
    }
  });

  it('setup-mcp prints the claude command without running it, and runs it with --write', () => {
    const out = join(root, 'claude.out');
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\necho "ARGS=$*" >> "${out}"\n`);
    chmodSync(join(bin, 'claude'), 0o755);

    expect(headroomSetupMcpCommand({})).toBe(0);
    expect(logged.join('\n')).toContain('claude mcp add --scope project headroom -- headroom mcp serve');
    expect(existsSync(out)).toBe(false);

    expect(headroomSetupMcpCommand({ write: true })).toBe(0);
    expect(readFileSync(out, 'utf8')).toContain('ARGS=mcp add --scope project headroom -- headroom mcp serve');
  });
});

describe('omc doctor headroom', () => {
  let savedPath: string;
  let logged: string[];

  beforeEach(() => {
    savedPath = process.env.PATH ?? '';
    logged = [];
    vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { logged.push(parts.join(' ')); });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('warns when token mode and Jev block compaction (active) are both on, and exits 0', () => {
    const env = { PATH: savedPath, OMC_HEADROOM_MODE: 'token', OMC_JEV_COMPACT_BLOCKS: 'active' };
    expect(doctorHeadroomCommand(env)).toBe(0);
    expect(logged.join('\n')).toMatch(/warn.*OMC_JEV_COMPACT_BLOCKS/);
  });

  it('prints no collision warning in cache mode', () => {
    const env = { PATH: savedPath, OMC_HEADROOM_MODE: 'cache', OMC_JEV_COMPACT_BLOCKS: 'active' };
    expect(doctorHeadroomCommand(env)).toBe(0);
    expect(logged.join('\n')).not.toMatch(/warn/);
  });

  it('warns when a provider shell (a claude shim of provider-launch) is first on PATH', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-provider-shim-'));
    try {
      writeFileSync(join(dir, 'claude'), '#!/usr/bin/env node\n// starts provider-launch.cjs\n');
      expect(doctorHeadroomCommand({ PATH: dir })).toBe(0);
      expect(logged.join('\n')).toMatch(/warn.*provider/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
