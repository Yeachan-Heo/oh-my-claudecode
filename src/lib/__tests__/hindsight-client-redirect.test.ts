import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { retainMemory, type HindsightConfig } from '../hindsight-client.js';

let server: Server;
let config: HindsightConfig;
let requests: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push(req.url ?? '');
    // The redirect points at this same server, so a followed redirect shows up as a second request.
    res.writeHead(307, { location: `http://${req.headers.host}/redirected` });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  config = { baseUrl: `http://127.0.0.1:${port}`, apiKey: undefined, bank: 'omc', timeoutMs: 5_000 };
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  requests = [];
});

describe('hindsight client redirects', () => {
  it('fails on a redirect and sends no second request to the redirect target', async () => {
    await expect(retainMemory(config, 'secret memory body')).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });
});
