/**
 * Local ingress receiver. It listens on 127.0.0.1 only and needs the bearer token on every request. The body is limited in
 * size and must be JSON. A route is a method and a path with a handler that returns a status. Only the routes given by the
 * caller are served, so each feature registers its own path.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const MIN_TOKEN_LENGTH = 16;

export interface IngressResult {
  status: number;
}

export interface IngressRoute {
  method: string;
  path: string;
  handle: (body: unknown) => Promise<IngressResult>;
}

export interface IngressOptions {
  port: number;
  token: string;
  maxBodyBytes?: number;
  routes: readonly IngressRoute[];
}

export interface IngressServer {
  readonly port: number;
  close(): Promise<void>;
}

export async function startIngress(options: IngressOptions): Promise<IngressServer> {
  if (options.token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`ingress token must be at least ${MIN_TOKEN_LENGTH} characters`);
  }
  const expected = Buffer.from(`Bearer ${options.token}`);
  const maxBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const server = createServer((request, response) => {
    // A rejection means the client broke off mid-request. The socket is dropped and the server keeps running.
    serve(request, response, options.routes, expected, maxBytes).catch(() => response.destroy());
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '127.0.0.1', () => {
      server.off('error', reject);
      const { port } = server.address() as AddressInfo;
      resolve({
        port,
        close: () =>
          new Promise<void>((done, fail) => {
            server.close((error) => (error ? fail(error) : done()));
            server.closeAllConnections();
          }),
      });
    });
  });
}

async function serve(
  request: IncomingMessage,
  response: ServerResponse,
  routes: readonly IngressRoute[],
  expected: Buffer,
  maxBytes: number,
): Promise<void> {
  if (!sameToken(request.headers.authorization ?? '', expected)) {
    request.resume();
    send(response, 401, { 'WWW-Authenticate': 'Bearer' });
    return;
  }
  let path: string;
  try {
    path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
  } catch {
    request.resume();
    send(response, 400);
    return;
  }
  const onPath = routes.filter((route) => route.path === path);
  if (onPath.length === 0) {
    request.resume();
    send(response, 404);
    return;
  }
  const route = onPath.find((candidate) => candidate.method === request.method);
  if (route === undefined) {
    request.resume();
    send(response, 405);
    return;
  }
  const body = await readBody(request, maxBytes);
  if (body === 'too-large') {
    send(response, 413, { Connection: 'close' });
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    send(response, 400);
    return;
  }
  try {
    const result = await route.handle(parsed);
    send(response, result.status);
  } catch {
    send(response, 500);
  }
}

/** Reads the whole body, or gives up with `too-large` once it passes the limit. The rest of the body is drained. */
function readBody(request: IncomingMessage, maxBytes: number): Promise<string | 'too-large'> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(tooLarge ? 'too-large' : Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function sameToken(header: string, expected: Buffer): boolean {
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function send(response: ServerResponse, status: number, headers: Record<string, string> = {}): void {
  response.writeHead(status, headers);
  response.end();
}
