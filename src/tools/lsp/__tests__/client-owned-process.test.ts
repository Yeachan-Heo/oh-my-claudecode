import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { EventEmitter, once } from 'events';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PassThrough } from 'stream';
import { listOwned } from '../../../../scripts/lib/owned-processes.mjs';
import { LspClient } from '../client.js';
import type { DevContainerContext } from '../devcontainer.js';
import type { LspServerConfig } from '../servers.js';

// The spawned child is replaced by an event emitter whose pid is a real process started here, so the registry reads a real
// process start identity. The emitter's exit and error events are fired by the test.
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: vi.fn(),
}));

vi.mock('../servers.js', () => ({
  getServerForFile: vi.fn(),
  commandExistsAsync: vi.fn(async () => true),
}));

const mockSpawn = vi.mocked(spawn);

const serverConfig: LspServerConfig = {
  name: 'test-server',
  command: 'test-language-server',
  args: ['--stdio'],
  extensions: ['.ts'],
  installHint: 'install test-language-server',
};

const liveChildren: ChildProcess[] = [];

async function liveChildPid(): Promise<number> {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  const child = actual.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  liveChildren.push(child);
  return child.pid as number;
}

function fakeChild(pid: number | undefined) {
  return Object.assign(new EventEmitter(), {
    pid,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
  });
}

function startClient(devContainerContext: DevContainerContext | null = null): { client: LspClient; pending: Promise<unknown> } {
  const client = new LspClient(workspace, serverConfig, devContainerContext);
  return { client, pending: connectOf(client) };
}

function connectOf(client: LspClient): Promise<unknown> {
  return client.connect().then(() => null, (error: unknown) => error);
}

function registeredPids(): number[] {
  return listOwned().processes.map((p) => p.pid).sort((a, b) => a - b);
}

let home: string;
let workspace: string;
let previousHome: string | undefined;
let previousSwitch: string | undefined;
let consoleError: { mockRestore(): void };

const registryDir = () => join(home, 'state', 'processes');

describe('LspClient owned process registry', () => {
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-lsp-owned-process-'));
    workspace = join(home, 'workspace');
    previousHome = process.env.OMC_HOME;
    previousSwitch = process.env.OMC_PROCESS_REGISTRY;
    process.env.OMC_HOME = home;
    process.env.OMC_PROCESS_REGISTRY = '1';
    mockSpawn.mockReset();
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    for (const child of liveChildren.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    consoleError.mockRestore();
    if (previousHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = previousHome;
    if (previousSwitch === undefined) delete process.env.OMC_PROCESS_REGISTRY;
    else process.env.OMC_PROCESS_REGISTRY = previousSwitch;
    rmSync(home, { recursive: true, force: true });
  });

  it('start and exit: the record is listed while the server runs and removed when it exits', async () => {
    const pid = await liveChildPid();
    const child = fakeChild(pid);
    mockSpawn.mockReturnValue(child as unknown as ChildProcess);
    const { pending } = startClient();
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));

    expect(listOwned().processes).toEqual([expect.objectContaining({ pid, kind: 'lsp', group: false, state: 'running' })]);

    child.emit('exit', 0, null);
    expect(registeredPids()).toEqual([]);
    await expect(pending).resolves.toBeInstanceOf(Error);
  });

  it('normal shutdown: the record is removed when the server exits during disconnect', async () => {
    const pid = await liveChildPid();
    const child = fakeChild(pid);
    mockSpawn.mockReturnValue(child as unknown as ChildProcess);
    const { client, pending } = startClient();
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));
    expect(registeredPids()).toEqual([pid]);

    const shutdown = client.disconnect();
    child.emit('exit', 0, null);
    expect(registeredPids()).toEqual([]);
    await shutdown;
    await expect(pending).resolves.toBeInstanceOf(Error);
  });

  it('crash: a server that exits with an error code leaves no record', async () => {
    const pid = await liveChildPid();
    const child = fakeChild(pid);
    mockSpawn.mockReturnValue(child as unknown as ChildProcess);
    const { pending } = startClient();
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));
    expect(registeredPids()).toEqual([pid]);

    child.emit('exit', 1, null);
    expect(registeredPids()).toEqual([]);
    await expect(pending).resolves.toBeInstanceOf(Error);
  });

  it('forceKill: the record is removed when the killed server exits', async () => {
    const pid = await liveChildPid();
    const child = fakeChild(pid);
    child.kill.mockImplementation(() => {
      setImmediate(() => child.emit('exit', null, 'SIGKILL'));
      return true;
    });
    mockSpawn.mockReturnValue(child as unknown as ChildProcess);
    const { client, pending } = startClient();
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));
    expect(registeredPids()).toEqual([pid]);

    const exited = once(child, 'exit');
    client.forceKill();
    await exited;
    expect(registeredPids()).toEqual([]);
    await expect(pending).resolves.toBeInstanceOf(Error);
  });

  it('replaced child: the old child exit removes its own record and keeps the new one', async () => {
    const oldPid = await liveChildPid();
    const newPid = await liveChildPid();
    const oldChild = fakeChild(oldPid);
    const newChild = fakeChild(newPid);
    mockSpawn
      .mockReturnValueOnce(oldChild as unknown as ChildProcess)
      .mockReturnValueOnce(newChild as unknown as ChildProcess);
    const { client, pending: oldPending } = startClient();
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));

    client.forceKill();
    await expect(oldPending).resolves.toBeInstanceOf(Error);
    const newPending = connectOf(client);
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));
    expect(registeredPids()).toEqual([oldPid, newPid].sort((a, b) => a - b));

    oldChild.emit('exit', null, 'SIGKILL');
    expect(registeredPids()).toEqual([newPid]);

    newChild.emit('exit', 0, null);
    expect(registeredPids()).toEqual([]);
    await expect(newPending).resolves.toBeInstanceOf(Error);
  });

  it('spawn error: a failed start leaves no record', async () => {
    const pid = await liveChildPid();
    const child = fakeChild(pid);
    mockSpawn.mockReturnValue(child as unknown as ChildProcess);
    const { pending } = startClient();
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));
    expect(registeredPids()).toEqual([pid]);

    child.emit('error', new Error('spawn test-language-server ENOENT'));
    expect(registeredPids()).toEqual([]);
    await expect(pending).resolves.toBeInstanceOf(Error);
  });

  it('a spawn that gives no pid records nothing', async () => {
    const child = fakeChild(undefined);
    mockSpawn.mockReturnValue(child as unknown as ChildProcess);
    const { pending } = startClient();
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));

    expect(registeredPids()).toEqual([]);
    expect(existsSync(registryDir())).toBe(false);
    child.emit('error', new Error('spawn test-language-server ENOENT'));
    await expect(pending).resolves.toBeInstanceOf(Error);
  });

  it('switch off: nothing is recorded or written', async () => {
    delete process.env.OMC_PROCESS_REGISTRY;
    const pid = await liveChildPid();
    const child = fakeChild(pid);
    mockSpawn.mockReturnValue(child as unknown as ChildProcess);
    const { pending } = startClient();
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));

    expect(existsSync(registryDir())).toBe(false);
    child.emit('exit', 0, null);
    expect(existsSync(registryDir())).toBe(false);
    await expect(pending).resolves.toBeInstanceOf(Error);
  });

  it('dev container: the docker child is not recorded', async () => {
    const pid = await liveChildPid();
    const child = fakeChild(pid);
    mockSpawn.mockReturnValue(child as unknown as ChildProcess);
    const { pending } = startClient({
      containerId: 'omc-test-container',
      hostWorkspaceRoot: workspace,
      containerWorkspaceRoot: '/workspaces/app',
    });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));

    expect(mockSpawn.mock.calls[0][0]).toBe('docker');
    expect(registeredPids()).toEqual([]);
    child.emit('exit', 0, null);
    await expect(pending).resolves.toBeInstanceOf(Error);
  });
});
