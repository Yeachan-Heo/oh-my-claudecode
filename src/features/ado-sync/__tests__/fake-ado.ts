/**
 * A fake Azure DevOps service on the loopback interface for the tests of src/features/ado-sync. It records every request it gets
 * and answers with what the route returns; a request no route answers gets 404. The client under test talks to it over plain HTTP,
 * which the client accepts for 127.0.0.1 only.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeRequest {
  method: string;
  /** The path without the query string. */
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
  /** The body parsed as JSON, or undefined when the request had none. */
  body: unknown;
}

export interface FakeResponse {
  status: number;
  json?: unknown;
  headers?: Record<string, string>;
}

export type FakeRoute = (request: FakeRequest) => FakeResponse | undefined;

export interface FakeAdo {
  /** The base URL the client is given, without a trailing slash. */
  url: string;
  requests: FakeRequest[];
  close(): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res: ServerResponse, response: FakeResponse | undefined): void {
  const status = response?.status ?? 404;
  const text = response?.json === undefined ? '' : JSON.stringify(response.json);
  res.writeHead(status, { 'content-type': 'application/json', ...(response?.headers ?? {}) });
  res.end(text);
}

export async function startFakeAdo(route: FakeRoute): Promise<FakeAdo> {
  const requests: FakeRequest[] = [];
  const server: Server = createServer((req, res) => {
    void (async () => {
      const raw = await readBody(req);
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const request: FakeRequest = {
        method: req.method ?? 'GET',
        path: url.pathname,
        query: url.searchParams,
        headers: req.headers,
        body: raw === '' ? undefined : JSON.parse(raw),
      };
      requests.push(request);
      send(res, route(request));
    })().catch(() => send(res, { status: 500 }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}
