import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emitWatchEvent, type NotifyLike, type WatchNotifyData } from '../../features/event-watch/emit.js';
import type { WatchEventName } from '../../features/event-watch/types.js';
import { type ListenerConfig, startListener, stopListener } from '../listener.js';

// The default sink reaches the real notification path; the mock records what it would send.
const { notifyMock } = vi.hoisted(() => ({ notifyMock: vi.fn(async () => ({ anySuccess: true })) }));
vi.mock('../../notifications/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../notifications/index.js')>()),
  notify: notifyMock,
}));

const SECRET = 'test-secret';
const PR_BODY = JSON.stringify({
  action: 'closed',
  repository: { full_name: 'x/y' },
  pull_request: { number: 7, state: 'closed', merged: true, title: 'Add thing' },
});

let root: string;
let previous: Record<string, string | undefined>;
let calls: Array<{ event: WatchEventName; data: WatchNotifyData }>;
let servers: Server[];

const notifyFake: NotifyLike = async (event, data) => {
  calls.push({ event, data });
  return { anySuccess: true };
};

function sign(body: string, secret = SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

function config(): ListenerConfig {
  const cwd = join(root, 'cwd');
  mkdirSync(cwd, { recursive: true });
  return { port: 0, secret: SECRET, whitelist: ['x/y'], cwd };
}

async function start(): Promise<{ port: number; server: Server }> {
  const cfg = config();
  const server = await startListener(cfg, {
    audit: () => {},
    emitWatch: (event) => emitWatchEvent(event, notifyFake),
  });
  servers.push(server);
  return { port: (server.address() as AddressInfo).port, server };
}

async function post(port: number, body: string, signature: string, eventName = 'pull_request'): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${port}/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-github-event': eventName, 'x-hub-signature-256': signature },
    body,
  });
  return response.status;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-event-watch-listener-'));
  calls = [];
  servers = [];
  previous = { OMC_HOME: process.env.OMC_HOME, OMC_EVENT_WATCH: process.env.OMC_EVENT_WATCH };
  process.env.OMC_HOME = join(root, 'omc-home');
});

afterEach(() => {
  for (const server of servers) stopListener(server, config().cwd);
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('factory listener with OMC_EVENT_WATCH=1', () => {
  it('forwards a signed merged pull_request as one github-pr event, and a polled copy of the same state adds none', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const { port } = await start();
    expect(await post(port, PR_BODY, sign(PR_BODY))).toBe(204);

    expect(calls).toHaveLength(1);
    expect(calls[0].event).toBe('github-pr');
    expect(calls[0].data.eventId).toBe('gh:x/y:pr:7:MERGED');

    const polled = await emitWatchEvent(
      { event: 'github-pr', eventId: 'gh:x/y:pr:7:MERGED', projectName: 'x/y', detail: '#7 Add thing MERGED' },
      notifyFake,
    );
    expect(polled).toBe('duplicate');
    expect(calls).toHaveLength(1);
  });

  it('forwards nothing for a bad signature', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const { port } = await start();
    expect(await post(port, PR_BODY, sign(PR_BODY, 'wrong-secret'))).toBe(401);
    expect(calls).toEqual([]);
  });

  it('answers GitHub before the notification finishes', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const cfg = config();
    const server = await startListener(cfg, {
      audit: () => {},
      emitWatch: () => new Promise<boolean>(() => {}),
    });
    servers.push(server);
    expect(await post((server.address() as AddressInfo).port, PR_BODY, sign(PR_BODY))).toBe(204);
  });

  it('forwards nothing for a repository outside the whitelist', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const { port } = await start();
    const body = JSON.stringify({
      action: 'closed',
      repository: { full_name: 'x/other' },
      pull_request: { number: 7, state: 'closed', merged: true, title: 'Other repo' },
    });
    expect(await post(port, body, sign(body))).toBe(204);
    expect(calls).toEqual([]);
  });

  it('sends the github-pr event through the default notification sink when no emitWatch is injected', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    notifyMock.mockClear();
    const server = await startListener(config(), { audit: () => {} });
    servers.push(server);
    expect(await post((server.address() as AddressInfo).port, PR_BODY, sign(PR_BODY))).toBe(204);
    await vi.waitFor(() =>
      expect(notifyMock).toHaveBeenCalledWith('github-pr', expect.objectContaining({ eventId: 'gh:x/y:pr:7:MERGED' })),
    );
  });

  it('forwards nothing when OMC_EVENT_WATCH is not 1', async () => {
    delete process.env.OMC_EVENT_WATCH;
    const { port } = await start();
    expect(await post(port, PR_BODY, sign(PR_BODY))).toBe(204);
    expect(calls).toEqual([]);
  });
});
