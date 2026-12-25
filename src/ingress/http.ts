/**
 * Local ingress receiver. It listens on 127.0.0.1 only. A route is a method and a path with a handler that returns a status.
 * Only the routes given by the caller are served, so each feature registers its own path. A route authenticates with the
 * receiver token (`bearer`, the default) or verifies its own provider signature (`signature`), and reads a JSON body
 * (default) or a urlencoded form. An upgrade handler takes WebSocket connections that do not fit a route.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const MIN_TOKEN_LENGTH = 16;

/** What a route sees of the request besides its body. */
export interface IngressRequest {
  /** Path and query string as sent. A signature check adds the public host in front of it. */
  target: string;
  headers: IncomingMessage['headers'];
}

export interface IngressResult {
  status: number;
  /** Response body and its media type, for routes that answer with a document such as TwiML. */
  body?: string;
  contentType?: string;
}

export interface IngressRoute {
  method: string;
  path: string;
  /** `bearer` (default): the receiver token is required. `signature`: the route checks its own provider signature. */
  auth?: 'bearer' | 'signature';
  /**
   * `json` (default): the body is parsed as JSON. `form`: a urlencoded body, given as a record of strings. `raw`: the body
   * text as it arrived, for a signature over the exact bytes.
   */
  body?: 'json' | 'form' | 'raw';
  handle: (body: unknown, request: IngressRequest) => Promise<IngressResult>;
}

export interface IngressOptions {
  port: number;
  /** Required when a route uses bearer auth. It is never logged. */
  token?: string;
  maxBodyBytes?: number;
  routes: readonly IngressRoute[];
  /** Takes a WebSocket upgrade. It owns the socket: it accepts it or destroys it. */
  upgrade?: (pathname: string, request: IncomingMessage, socket: Duplex, head: Buffer) => void;
}

export interface IngressServer {
  readonly port: number;
  close(): Promise<void>;
}

export async function startIngress(options: IngressOptions): Promise<IngressServer> {
  // Only a receiver whose every route checks its own signature starts without a token.
  const signatureOnly = options.routes.length > 0 && options.routes.every((route) => route.auth === 'signature');
  let expected: Buffer | undefined;
  if (!signatureOnly) {
    if (options.token === undefined || options.token.length < MIN_TOKEN_LENGTH) {
      throw new Error(`ingress token must be at least ${MIN_TOKEN_LENGTH} characters`);
    }
    expected = Buffer.from(`Bearer ${options.token}`);
  }
  const maxBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const server = createServer((request, response) => {
    // A rejection means the client broke off mid-request. The socket is dropped and the server keeps running.
    serve(request, response, options.routes, expected, maxBytes).catch(() => response.destroy());
  });
  if (options.upgrade !== undefined) {
    const upgrade = options.upgrade;
    server.on('upgrade', (request, socket, head) => {
      const path = pathOf(request.url ?? '/');
      if (path === undefined) {
        const status = badPathStatus(request, expected) === 401 ? '401 Unauthorized\r\nWWW-Authenticate: Bearer' : '400 Bad Request';
        // The http server no longer listens on an upgraded socket, so a reset by the client is handled here.
        socket.on('error', () => socket.destroy());
        socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
        return;
      }
      // A failing upgrade closes that one socket; the server keeps running.
      try {
        upgrade(path, request, socket, head);
      } catch {
        socket.destroy();
      }
    });
  }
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

/** The path of a request target, or undefined when the target is not a valid URL (`//`). */
function pathOf(target: string): string | undefined {
  try {
    return new URL(target, 'http://127.0.0.1').pathname;
  } catch {
    return undefined;
  }
}

/** The answer to a target without a path. A request without the receiver token learns nothing about its path. */
function badPathStatus(request: IncomingMessage, expected: Buffer | undefined): 400 | 401 {
  return expected !== undefined && !sameToken(request.headers.authorization ?? '', expected) ? 401 : 400;
}

async function serve(
  request: IncomingMessage,
  response: ServerResponse,
  routes: readonly IngressRoute[],
  expected: Buffer | undefined,
  maxBytes: number,
): Promise<void> {
  const target = request.url ?? '/';
  const path = pathOf(target);
  if (path === undefined) {
    request.resume();
    const status = badPathStatus(request, expected);
    send(response, status, status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {});
    return;
  }
  }
  const onPath = routes.filter((route) => route.path === path);
  const needsBearer =
    onPath.length === 0 ? expected !== undefined : onPath.some((route) => (route.auth ?? 'bearer') === 'bearer');
  if (needsBearer && (expected === undefined || !sameToken(request.headers.authorization ?? '', expected))) {
    request.resume();
    send(response, 401, { 'WWW-Authenticate': 'Bearer' });
    return;
  }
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
    if (route.body === 'raw') parsed = body;
    else if (route.body === 'form') parsed = Object.fromEntries(new URLSearchParams(body));
    else parsed = JSON.parse(body);
  } catch {
    send(response, 400);
    return;
  }
  try {
    const result = await route.handle(parsed, { target, headers: request.headers });
    send(response, result.status, result.contentType ? { 'Content-Type': result.contentType } : {}, result.body);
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

function send(response: ServerResponse, status: number, headers: Record<string, string> = {}, body?: string): void {
  response.writeHead(status, headers);
  response.end(body);
}
