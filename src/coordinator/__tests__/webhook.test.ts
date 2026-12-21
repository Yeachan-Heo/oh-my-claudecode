import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendCoordinatorEvent } from '../../../scripts/lib/coordinator-events.mjs';
import { deliverWebhookEvents, seedWebhookCursors } from '../webhook.js';

// A loopback receiver that records each POST and answers after a delay, so a delivery run can overlap the next one.
let root: string;
let savedOmcHome: string | undefined;
let server: Server;
let url: string;
let received: Array<Record<string, unknown>>;
let replyDelayMs = 0;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'coordinator-webhook-'));
  savedOmcHome = process.env.OMC_HOME;
  process.env.OMC_HOME = join(root, 'omc-home');
  server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = '';
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString();
    });
    request.on('end', () => {
      received.push(JSON.parse(body) as Record<string, unknown>);
      setTimeout(() => {
        response.writeHead(204);
        response.end();
      }, replyDelayMs);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
});

beforeAll(() => {
  received = [];
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (savedOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedOmcHome;
  rmSync(root, { recursive: true, force: true });
});

describe('webhook delivery', () => {
  it('two runs that overlap post each new row once', async () => {
    const key = 'webhook-overlap';
    appendCoordinatorEvent(key, { type: 'status', session_id: 's', note: 'one' });
    appendCoordinatorEvent(key, { type: 'status', session_id: 's', note: 'two' });
    received = [];
    replyDelayMs = 300;
    try {
      const [first, second] = await Promise.all([deliverWebhookEvents(url, [key]), deliverWebhookEvents(url, [key])]);
      expect(first + second).toBe(2);
      expect(received.map((row) => row.note)).toEqual(['one', 'two']);
    } finally {
      replyDelayMs = 0;
    }
  });

  it('a restart does not post the rows that were already in the log', async () => {
    const key = 'webhook-restart';
    appendCoordinatorEvent(key, { type: 'status', session_id: 's', note: 'old-1' });
    appendCoordinatorEvent(key, { type: 'status', session_id: 's', note: 'old-2' });
    received = [];
    seedWebhookCursors(url, [key]);
    expect(await deliverWebhookEvents(url, [key])).toBe(0);
    appendCoordinatorEvent(key, { type: 'status', session_id: 's', note: 'new' });
    expect(await deliverWebhookEvents(url, [key])).toBe(1);
    expect(received.map((row) => row.note)).toEqual(['new']);
  });
});
