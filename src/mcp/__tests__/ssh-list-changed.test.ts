/**
 * ListTools reads a tool's description on each request when the tool has `describe`. With the ssh group on, the
 * standalone server declares listChanged and tells the client when either host registry file changes, so the next
 * ListTools shows the new hosts. With the group off it declares nothing and ssh_exec is not listed.
 */
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/server';
import { TASKS_EXTENSION_ID } from '@modelcontextprotocol/server/ext/tasks';
import { ServerClient } from '../../__tests__/helpers/standalone-client.js';
import { findLiveBridge, killBridgeWithEscalation } from '../../tools/python-repl/bridge-manager.js';
import { getBridgeSocketPath } from '../../tools/python-repl/paths.js';
import { notifySshHostsChanged, onSshHostsChanged } from '../../lib/ssh-hosts.js';
import { buildListToolsResponse, type ToolDef } from '../tool-registry.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('ListTools reads describe() on each request', () => {
  it('shows the description that describe() returns at the time of the request', () => {
    let current = 'first';
    const tool = {
      name: 'probe_tool',
      description: 'fixed part',
      describe: () => current,
      schema: z.object({}),
      handler: async () => ({ content: [{ type: 'text' as const, text: '' }] }),
    } as ToolDef;
    expect(buildListToolsResponse('', [tool]).tools[0].description).toBe('first');
    current = 'second';
    expect(buildListToolsResponse('', [tool]).tools[0].description).toBe('second');
  });

  it('falls back to the static description for a tool without describe', () => {
    const tool = {
      name: 'static_tool',
      description: 'static part',
      schema: z.object({}),
      handler: async () => ({ content: [{ type: 'text' as const, text: '' }] }),
    } as ToolDef;
    expect(buildListToolsResponse('', [tool]).tools[0].description).toBe('static part');
  });
});

describe('standalone server with the ssh group', () => {
  let root: string;
  let repo: string;
  let omcHome: string;
  let client: ServerClient | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-ssh-list-changed-'));
    repo = join(root, 'repo');
    omcHome = join(root, 'omc-home');
    mkdirSync(repo);
    mkdirSync(omcHome);
    execFileSync('git', ['init', '-q'], { cwd: repo });
  });

  afterEach(() => {
    client?.close();
    client = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  it('declares listChanged on the SDK 2.x path and notices a registry change', async () => {
    client = new ServerClient({ OMC_MCP_SDK: '2', OMC_ENABLE_TOOLS: 'ssh', OMC_HOME: omcHome, HOME: root }, repo);
    const initialized = await client.initialize('2025-11-25');
    expect(initialized.result?.capabilities?.tools).toEqual({ listChanged: true });

    writeFileSync(join(omcHome, 'ssh-hosts.json'), JSON.stringify([{ name: 'prod', host: 'example.com' }]));
    await client.waitFor((message) => message.method === 'notifications/tools/list_changed');

    const after = await client.listTools(2);
    expect(after.find((tool) => tool.name === 'ssh_exec')?.description).toContain('- prod (example.com) | unknown');
  }, 150_000);

  it('declares listChanged, notices a registry change and lists the new host', async () => {
    client = new ServerClient({ OMC_ENABLE_TOOLS: 'ssh', OMC_HOME: omcHome, HOME: root }, repo);
    const initialized = await client.initialize();
    expect(initialized.result?.capabilities?.tools).toEqual({ listChanged: true });

    const before = await client.listTools(2);
    const sshBefore = before.find((tool) => tool.name === 'ssh_exec');
    expect(sshBefore?.description).toContain('No hosts are registered');

    writeFileSync(join(omcHome, 'ssh-hosts.json'), JSON.stringify([{ name: 'prod', host: 'example.com' }]));
    await client.waitFor((message) => message.method === 'notifications/tools/list_changed');

    const after = await client.listTools(3);
    const sshAfter = after.find((tool) => tool.name === 'ssh_exec');
    expect(sshAfter?.description).toContain('- prod (example.com) | unknown');

    // The project registry is watched too: a second notification follows a change to it.
    const notificationsBefore = client.count('notifications/tools/list_changed');
    mkdirSync(join(repo, '.omc'), { recursive: true });
    writeFileSync(join(repo, '.omc', 'ssh-hosts.json'), JSON.stringify([{ name: 'staging', host: 'staging.example.com' }]));
    await client.waitFor(() => (client?.count('notifications/tools/list_changed') ?? 0) > notificationsBefore);

    const final = await client.listTools(4);
    const sshFinal = final.find((tool) => tool.name === 'ssh_exec');
    expect(sshFinal?.description).toContain('- prod (example.com) | unknown');
    expect(sshFinal?.description).toContain('- staging (staging.example.com) | unknown [project]');
  }, 150_000);
});

describe('standalone server without the ssh group', () => {
  let root: string;
  let client: ServerClient | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-no-ssh-list-changed-'));
    execFileSync('git', ['init', '-q'], { cwd: root });
  });

  afterEach(() => {
    client?.close();
    client = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  it('declares no listChanged and does not list ssh_exec', async () => {
    client = new ServerClient({ OMC_HOME: join(root, 'omc-home'), HOME: root }, root);
    const initialized = await client.initialize();
    expect(initialized.result?.capabilities?.tools).toEqual({});
    const tools = await client.listTools(2);
    expect(tools.map((tool) => tool.name)).not.toContain('ssh_exec');
  }, 150_000);
});

describe('onSshHostsChanged', () => {
  it('calls each subscribed listener on notify, and no listener after its unsubscribe', () => {
    const kept = vi.fn();
    const removed = vi.fn();
    const unsubscribeKept = onSshHostsChanged(kept);
    const unsubscribeRemoved = onSshHostsChanged(removed);
    notifySshHostsChanged();
    expect(kept).toHaveBeenCalledTimes(1);
    expect(removed).toHaveBeenCalledTimes(1);
    unsubscribeRemoved();
    notifySshHostsChanged();
    expect(kept).toHaveBeenCalledTimes(2);
    expect(removed).toHaveBeenCalledTimes(1);
    unsubscribeKept();
  });

  it('keeps calling the other listeners when one throws, and does not throw to the caller', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const throwing = onSshHostsChanged(() => {
      throw new Error('boom');
    });
    const after = vi.fn();
    const unsubscribeAfter = onSshHostsChanged(after);
    expect(() => notifySshHostsChanged()).not.toThrow();
    expect(after).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalledWith('ssh host registry listener failed: boom');
    throwing();
    unsubscribeAfter();
    errors.mockRestore();
  });
});

describe('standalone server on the SDK 2.x path (OMC_MCP_SDK=2)', () => {
  let root: string;
  let repo: string;
  let client: ServerClient | undefined;
  let originalXdgRuntimeDir: string | undefined;
  let runtime: string;

  beforeEach(() => {
    root = mkdtempSync(join(homedir(), '.omc-sdk2-standalone-'));
    repo = join(root, 'repo');
    mkdirSync(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    // The server's bridges use this runtime dir, so afterEach can stop a bridge that a failed test left running. The
    // socket path must fit sun_path (108 bytes), so the dir goes in tmpdir(), not under the long test HOME.
    runtime = mkdtempSync(join(tmpdir(), 'omc-sdk2-xdg-'));
    originalXdgRuntimeDir = process.env.XDG_RUNTIME_DIR;
    process.env.XDG_RUNTIME_DIR = runtime;
  });

  afterEach(async () => {
    client?.close();
    client = undefined;
    for (const sessionId of ['standalone-task', 'standalone-cancel']) {
      await killBridgeWithEscalation(sessionId, { gracePeriodMs: 200, sigtermGraceMs: 200, finalWaitMs: 200 }).catch(
        () => undefined,
      );
    }
    if (originalXdgRuntimeDir === undefined) {
      delete process.env.XDG_RUNTIME_DIR;
    } else {
      process.env.XDG_RUNTIME_DIR = originalXdgRuntimeDir;
    }
    // A cancelled task can still be starting its bridge after tasks/cancel returns: retry removal while that
    // background work creates its socket and lock files, instead of failing the cleanup with ENOTEMPTY.
    rmSync(runtime, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  const envelope = (extensions?: Record<string, unknown>): Record<string, unknown> => ({
    [PROTOCOL_VERSION_META_KEY]: '2026-07-28',
    [CLIENT_CAPABILITIES_META_KEY]: extensions ? { extensions } : {},
    [CLIENT_INFO_META_KEY]: { name: 'standalone-test-client', version: '1.0.0' },
  });
  // Each request carries its own envelope; the reply is read by id.
  const call = async (server: ServerClient, id: number, method: string, params: Record<string, unknown>) => {
    server.send({ id, method, params });
    return (await server.waitFor((message) => message.id === id)) as unknown as {
      result?: any;
      error?: unknown;
    };
  };
  const tasksExtension = { [TASKS_EXTENSION_ID]: {} };
  /** The bridge socket path must be shorter than the 108 bytes of sun_path, the NUL terminator included. */
  const expectSocketPathFits = (sessionId: string): void => {
    expect(Buffer.byteLength(getBridgeSocketPath(sessionId))).toBeLessThan(108);
  };

  it('answers a 2026-07-28 client with discovery, session resources and a python execute as a task', async () => {
    const server = new ServerClient(
      {
        OMC_MCP_SDK: '2',
        OMC_SESSION_RESOURCES: '1',
        OMC_HOME: join(root, 'omc-home'),
        HOME: root,
        CLAUDE_CONFIG_DIR: join(root, 'claude'),
      },
      repo,
    );
    client = server;
    expectSocketPathFits('standalone-task');

    const discovered = await call(server, 1, 'server/discover', { _meta: envelope() });
    expect(discovered.result?.capabilities).toHaveProperty('resources');

    const resources = await call(server, 2, 'resources/list', { _meta: envelope() });
    expect(resources.result?.resources).toEqual([]);

    const created = await call(server, 3, 'tools/call', {
      name: 'python_repl',
      arguments: { action: 'execute', researchSessionID: 'standalone-task', code: 'print(7)' },
      _meta: envelope(tasksExtension),
    });
    expect(created.result?.resultType).toBe('task');

    // Cancel the task, so the bridge it may start is stopped with this test.
    const cancelled = await call(server, 4, 'tasks/cancel', { taskId: created.result.taskId, _meta: envelope(tasksExtension) });
    expect(cancelled.result?.resultType).toBe('complete');
  }, 150_000);

  it('cancels a running python execute of a task, and the session then runs a new execute', async () => {
    const server = new ServerClient(
      { OMC_MCP_SDK: '2', OMC_HOME: join(root, 'omc-home'), HOME: root, CLAUDE_CONFIG_DIR: join(root, 'claude') },
      repo,
    );
    client = server;
    expectSocketPathFits('standalone-cancel');

    const created = await call(server, 1, 'tools/call', {
      name: 'python_repl',
      arguments: { action: 'execute', researchSessionID: 'standalone-cancel', code: 'while True: pass' },
      _meta: envelope(tasksExtension),
    });
    expect(created.result?.resultType).toBe('task');

    // A live bridge means the execute holds the session lock. Wait for it, then give the code time to start, as the
    // cancel cases in cancel-task.test.ts do, so the cancel reaches an execute that is running.
    for (let i = 0; i < 600 && !(await findLiveBridge('standalone-cancel')); i++) await sleep(100);
    expect(await findLiveBridge('standalone-cancel')).not.toBeNull();
    await sleep(1000);
    const cancelled = await call(server, 2, 'tasks/cancel', { taskId: created.result.taskId, _meta: envelope(tasksExtension) });
    expect(cancelled.result?.resultType).toBe('complete');

    // The cancel stops the bridge, which frees the session lock. A new execute in the session then completes; without
    // the stop it would wait for the lock until its queue timeout, and the task would not complete.
    const next = await call(server, 3, 'tools/call', {
      name: 'python_repl',
      arguments: { action: 'execute', researchSessionID: 'standalone-cancel', code: 'print(1)' },
      _meta: envelope(tasksExtension),
    });
    expect(next.result?.resultType).toBe('task');
    let status: any;
    for (let id = 4; id < 604; id++) {
      status = await call(server, id, 'tasks/get', { taskId: next.result.taskId, _meta: envelope(tasksExtension) });
      if (status.result?.status !== 'working') break;
      await sleep(100);
    }
    expect(status.result?.status).toBe('completed');
    expect(status.result.result.content[0].text).toMatch(/^1$/m);
  }, 150_000);
});
