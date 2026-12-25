/**
 * A loopback-only HTTPS CONNECT proxy. A client on this machine sends `CONNECT host:443`. The proxy resolves the host,
 * keeps only the addresses that pass the filter (globally routable by default), and tunnels to the first one that
 * accepts a connection, IPv4 before IPv6. Plain requests are refused, except a GET for the local health host, which
 * gets 204 without any network access. Log lines name the error class only, never headers or bodies.
 *
 * Ported from examples/ssh_reverse_proxy_supervisor.py of LoopX (Apache-2.0); see the NOTICE file.
 */

import { lookup } from 'dns/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'http';
import { connect as connectTcp, isIP, type AddressInfo, type Socket } from 'net';
import { isGlobalAddress } from './public-address.js';

/** The name the proxy answers itself. It is never resolved, so no query leaves the machine for it. */
export const EGRESS_HEALTH_HOST = 'reverse-proxy-health.invalid';

const LOOPBACK_HOST = '127.0.0.1';
const TUNNEL_PORT = 443;
const CLIENT_TIMEOUT_MS = 30_000;
const UPSTREAM_CONNECT_TIMEOUT_MS = 6_000;
const HOST_PATTERN = /^[a-z0-9.-]+$/;

export interface ResolvedAddress {
  address: string;
  family: number;
}

export interface EgressProxyOptions {
  /** Loopback port to listen on. 0 picks a free port. */
  port: number;
  /** Resolves a host name. The default is the system resolver. */
  resolve?: (host: string) => Promise<ResolvedAddress[]>;
  /** Decides whether a resolved address may be dialed. The default accepts only globally routable addresses. */
  isAllowedAddress?: (address: string) => boolean;
  /** Opens a TCP connection to an address and port. The default connects directly with a timeout. */
  dial?: (address: string, port: number) => Promise<Socket>;
  /** Receives one line per refused or failed connection, and per server error. */
  log?: (line: string) => void;
}

export interface EgressProxy {
  port: number;
  /** Stops listening and destroys every open connection. */
  close(): Promise<void>;
}

interface ConnectTarget {
  host: string;
  port: number;
}

/** Starts the proxy on 127.0.0.1 and resolves once it listens. Rejects when the port cannot be bound. */
export async function startEgressProxy(options: EgressProxyOptions): Promise<EgressProxy> {
  const resolve = options.resolve ?? resolveWithSystem;
  const isAllowed = options.isAllowedAddress ?? isGlobalAddress;
  const dial = options.dial ?? dialDirect;
  const log = options.log ?? (() => {});
  const sockets = new Set<Socket>();

  const openTunnel = async (authority: string, client: Socket, head: Buffer): Promise<void> => {
    const target = parseConnectTarget(authority);
    if (target.port !== TUNNEL_PORT) throw new Error('CONNECT is restricted to port 443');
    if (target.host === EGRESS_HEALTH_HOST) throw new Error('the health host is not a tunnel target');
    const addresses = await allowedAddresses(target.host, resolve, isAllowed);
    const upstream = await dialFirst(addresses, target.port, dial);
    if (client.destroyed) {
      upstream.destroy();
      return;
    }
    upstream.on('error', () => upstream.destroy());
    sockets.add(upstream);
    upstream.once('close', () => sockets.delete(upstream));
    client.setTimeout(0);
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length > 0) upstream.write(head);
    client.pipe(upstream);
    upstream.pipe(client);
    client.once('close', () => upstream.destroy());
    // A clean close can leave bytes queued for the client, so it ends the client instead of destroying it. end() sends
    // those bytes before the FIN. The client may still send after that (TLS close_notify). Nothing reads it once the pipe
    // to upstream is gone, so the bytes are read and dropped, and the idle timer applies again until the client closes.
    upstream.once('close', (hadError) => {
      if (hadError) {
        client.destroy();
        return;
      }
      if (client.destroyed) return;
      if (!client.writableEnded) client.end();
      client.resume();
      // The idle listener set on connection destroys the socket when it stays quiet.
      client.setTimeout(CLIENT_TIMEOUT_MS);
    });
  };

  const server = createServer(answerPlainRequest);
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.setTimeout(CLIENT_TIMEOUT_MS, () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('connect', (request, socket, head) => {
    // The socket of a CONNECT request is a net.Socket; the typings only promise a Duplex.
    const client = socket as Socket;
    client.on('error', () => client.destroy());
    openTunnel(request.url ?? '', client, head).catch((error: unknown) => {
      log(`proxy_connection_error:${errorLabel(error)}`);
      if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(options.port, LOOPBACK_HOST, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  server.on('error', (error) => log(`proxy_server_error:${errorLabel(error)}`));
  const { port } = server.address() as AddressInfo;

  return {
    port,
    close: () =>
      new Promise<void>((done) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => done());
      }),
  };
}

function answerPlainRequest(request: IncomingMessage, response: ServerResponse): void {
  if (request.method === 'GET' && requestHost(request) === EGRESS_HEALTH_HOST) {
    response.writeHead(204, { Connection: 'close' }).end();
    return;
  }
  response.writeHead(502, { Connection: 'close', 'Content-Length': '0' }).end();
}

function requestHost(request: IncomingMessage): string {
  try {
    return new URL(request.url ?? '').hostname;
  } catch {
    return (request.headers.host ?? '').split(':')[0] ?? '';
  }
}

/** Splits a CONNECT authority into host and port. The port defaults to 443 and the host must be a name or an IP. */
function parseConnectTarget(authority: string): ConnectTarget {
  const match = /^(?:\[([^\]]+)\]|([^:]+))(?::(\d{1,5}))?$/.exec(authority);
  const raw = match?.[1] ?? match?.[2];
  if (raw === undefined) throw new Error('CONNECT target is not host:port');
  const host = raw.toLowerCase();
  if (isIP(host) === 0 && !HOST_PATTERN.test(host)) throw new Error('CONNECT target has an invalid host');
  const port = match?.[3];
  return { host, port: port === undefined ? TUNNEL_PORT : Number(port) };
}

/** The addresses the host may be dialed at: IP literals are used as they are, names are resolved. IPv4 comes first. */
async function allowedAddresses(
  host: string,
  resolve: (host: string) => Promise<ResolvedAddress[]>,
  isAllowed: (address: string) => boolean,
): Promise<string[]> {
  const literal = isIP(host);
  const found = literal === 0 ? await resolve(host) : [{ address: host, family: literal }];
  return found
    .filter((item) => isAllowed(item.address))
    .sort((a, b) => Number(b.family === 4) - Number(a.family === 4))
    .map((item) => item.address);
}

async function resolveWithSystem(host: string): Promise<ResolvedAddress[]> {
  return (await lookup(host, { all: true })).map(({ address, family }) => ({ address, family }));
}

/** Dials the addresses in order and returns the first connection that opens. The last error is thrown when none does. */
async function dialFirst(
  addresses: readonly string[],
  port: number,
  dial: (address: string, port: number) => Promise<Socket>,
): Promise<Socket> {
  let lastError: unknown = new Error('CONNECT target has no allowed address');
  for (const address of addresses) {
    try {
      return await dial(address, port);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

function dialDirect(address: string, port: number): Promise<Socket> {
  return new Promise((resolveDial, rejectDial) => {
    const socket = connectTcp({ host: address, port });
    socket.setTimeout(UPSTREAM_CONNECT_TIMEOUT_MS, () => socket.destroy(new Error('connect timed out')));
    socket.once('connect', () => {
      socket.setTimeout(0);
      resolveDial(socket);
    });
    socket.once('error', (error) => {
      socket.destroy();
      rejectDial(error);
    });
  });
}

/** The error class and code only. The message can carry a host name or an address, so it is never logged. */
function errorLabel(error: unknown): string {
  if (!(error instanceof Error)) return 'Error';
  const code = (error as NodeJS.ErrnoException).code;
  return code === undefined ? error.name : `${error.name}:${code}`;
}
