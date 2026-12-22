/**
 * ListTools reads a tool's description on each request when the tool has `describe`. With the ssh group on, the
 * standalone server declares listChanged and tells the client when either host registry file changes, so the next
 * ListTools shows the new hosts. With the group off it declares nothing and ssh_exec is not listed.
 */
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/server';
import { TASKS_EXTENSION_ID } from '@modelcontextprotocol/server/ext/tasks';
import { ServerClient } from '../../__tests__/helpers/standalone-client.js';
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

  beforeEach(() => {
    root = mkdtempSync(join(homedir(), '.omc-sdk2-standalone-'));
    repo = join(root, 'repo');
    mkdirSync(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
  });

  afterEach(() => {
    client?.close();
    client = undefined;
    rmSync(root, { recursive: true, force: true });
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

  it('cancels a running python execute of a task, so the code writes no trace after its sleep', async () => {
    const started = join(root, 'started.txt');
    const finished = join(root, 'finished.txt');
    const code = [
      'import pathlib, time',
      `pathlib.Path(${JSON.stringify(started)}).write_text('started')`,
      'time.sleep(3)',
      `pathlib.Path(${JSON.stringify(finished)}).write_text('finished')`,
    ].join('\n');
    const server = new ServerClient(
      { OMC_MCP_SDK: '2', OMC_HOME: join(root, 'omc-home'), HOME: root, CLAUDE_CONFIG_DIR: join(root, 'claude') },
      repo,
    );
    client = server;

    const created = await call(server, 1, 'tools/call', {
      name: 'python_repl',
      arguments: { action: 'execute', researchSessionID: 'standalone-cancel', code },
      _meta: envelope(tasksExtension),
    });
    expect(created.result?.resultType).toBe('task');

    // Cancel once the code runs, so the cancel reaches an execute that is running.
    for (let i = 0; i < 600 && !existsSync(started); i++) await sleep(100);
    expect(existsSync(started)).toBe(true);
    const cancelled = await call(server, 2, 'tasks/cancel', { taskId: created.result.taskId, _meta: envelope(tasksExtension) });
    expect(cancelled.result?.resultType).toBe('complete');

    // The sleep ends 3 s after the code started. Code that was not stopped would have written its trace by now.
    await sleep(5000);
    expect(existsSync(finished)).toBe(false);
  }, 150_000);
});
