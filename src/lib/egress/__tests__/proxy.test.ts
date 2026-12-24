/**
 * The loopback CONNECT proxy. Resolver, address filter and dialer are injected, so nothing resolves a real name and no
 * public address is dialed. The echo server is a local TCP server that stands in for the target.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { request } from 'http';
import { connect as connectTcp, createServer, Socket, type Server } from 'net';
import { startEgressProxy, type EgressProxy, type ResolvedAddress } from '../proxy.js';

interface LocalServer {
  server: Server;
  sockets: Set<Socket>;
}

const localServers: LocalServer[] = [];
let proxy: EgressProxy | undefined;

afterEach(async () => {
  await proxy?.close();
  proxy = undefined;
  for (const { server, sockets } of localServers.splice(0)) {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((done) => server.close(() => done()));
  }
});

function echoServer(): Promise<number> {
  return new Promise((resolve) => {
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.pipe(socket);
    });
    localServers.push({ server, sockets });
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
  });
}

function dialLoopback(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connectTcp({ host: '127.0.0.1', port });
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

function connectVia(port: number, authority: string): Promise<{ status: number; socket: Socket; head: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: 'CONNECT', path: authority });
    req.once('connect', (response, socket, head) => resolve({ status: response.statusCode ?? 0, socket, head }));
    req.once('error', reject);
    req.end();
  });
}

/** A raw CONNECT whose client keeps its side open after the proxy ends it, which the client must do to send after the FIN. */
function connectHalfOpen(port: number, authority: string): Promise<{ status: number; socket: Socket; head: Buffer }> {
  return new Promise((resolve, reject) => {
    const socket = connectTcp({ host: '127.0.0.1', port, allowHalfOpen: true });
    let buffered = Buffer.alloc(0);
    socket.on('error', reject);
    socket.on('data', function onHeaders(chunk: Buffer) {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf('\r\n\r\n');
      if (end === -1) return;
      socket.off('data', onHeaders);
      socket.pause();
      resolve({ status: Number(buffered.toString('latin1', 9, 12)), socket, head: buffered.subarray(end + 4) });
    });
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
  });
}

function plainGet(port: number, url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: 'GET', path: url });
    req.once('response', (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    req.once('error', reject);
    req.end();
  });
}

function firstData(socket: Socket): Promise<string> {
  return new Promise((resolve) => socket.once('data', (chunk: Buffer) => resolve(chunk.toString('utf8'))));
}

function neverDial(): Promise<Socket> {
  return Promise.reject(new Error('the proxy must not dial'));
}

describe('egress proxy', () => {
  it('refuses a CONNECT to a private address without resolving it', async () => {
    const resolve = vi.fn(async (): Promise<ResolvedAddress[]> => []);
    const dial = vi.fn(neverDial);
    proxy = await startEgressProxy({ port: 0, resolve, dial });
    const refused = await connectVia(proxy.port, '10.0.0.5:443');
    refused.socket.destroy();
    expect(refused.status).toBe(502);
    expect(resolve).not.toHaveBeenCalled();
    expect(dial).not.toHaveBeenCalled();
  });

  it('refuses a CONNECT to any port other than 443', async () => {
    const resolve = vi.fn(async (): Promise<ResolvedAddress[]> => [{ address: '1.1.1.1', family: 4 }]);
    const dial = vi.fn(neverDial);
    proxy = await startEgressProxy({ port: 0, resolve, dial });
    const refused = await connectVia(proxy.port, 'example.test:8080');
    refused.socket.destroy();
    expect(refused.status).toBe(502);
    expect(resolve).not.toHaveBeenCalled();
    expect(dial).not.toHaveBeenCalled();
  });

  it.each(['127.0.0.1', '10.1.2.3'])(
    'refuses a name that resolves to %s with the default filter, without dialing',
    async (address) => {
      const dial = vi.fn(neverDial);
      proxy = await startEgressProxy({ port: 0, resolve: async () => [{ address, family: 4 }], dial });
      const refused = await connectVia(proxy.port, 'internal.corp:443');
      refused.socket.destroy();
      expect(refused.status).toBe(502);
      expect(dial).not.toHaveBeenCalled();
    },
  );

  it('dials only the public address when a name resolves to a mixed answer', async () => {
    const echoPort = await echoServer();
    const attempts: string[] = [];
    const dial = vi.fn(async (address: string): Promise<Socket> => {
      attempts.push(address);
      return dialLoopback(echoPort);
    });
    proxy = await startEgressProxy({
      port: 0,
      resolve: async () => [
        { address: '10.1.2.3', family: 4 },
        { address: '1.1.1.1', family: 4 },
      ],
      dial,
    });

    const { status, socket } = await connectVia(proxy.port, 'mixed.example:443');
    socket.destroy();

    expect(status).toBe(200);
    expect(attempts).toEqual(['1.1.1.1']);
  });

  it('tunnels a CONNECT host:443 through the injected resolver, filter and dialer', async () => {
    const echoPort = await echoServer();
    const resolve = vi.fn(async (): Promise<ResolvedAddress[]> => [{ address: '127.0.0.1', family: 4 }]);
    const isAllowed = vi.fn((address: string) => address === '127.0.0.1');
    const dial = vi.fn((_address: string, _port: number) => dialLoopback(echoPort));
    proxy = await startEgressProxy({ port: 0, resolve, isAllowedAddress: isAllowed, dial });

    const { status, socket } = await connectVia(proxy.port, 'example.test:443');
    expect(status).toBe(200);
    socket.write('ping');
    const echoed = await firstData(socket);
    socket.destroy();

    expect(echoed).toBe('ping');
    expect(resolve).toHaveBeenCalledWith('example.test');
    expect(isAllowed).toHaveBeenCalledWith('127.0.0.1');
    expect(dial).toHaveBeenCalledWith('127.0.0.1', 443);
  });

  it('tries IPv4 addresses before IPv6 and falls back to IPv6 when the IPv4 dial fails', async () => {
    const echoPort = await echoServer();
    const attempts: string[] = [];
    const dial = vi.fn(async (address: string): Promise<Socket> => {
      attempts.push(address);
      if (address === '1.1.1.1') throw new Error('refused');
      return dialLoopback(echoPort);
    });
    proxy = await startEgressProxy({
      port: 0,
      resolve: async () => [
        { address: '2606:4700:4700::1111', family: 6 },
        { address: '1.1.1.1', family: 4 },
      ],
      dial,
    });

    const { status, socket } = await connectVia(proxy.port, 'example.test:443');
    socket.destroy();
    expect(status).toBe(200);
    expect(attempts).toEqual(['1.1.1.1', '2606:4700:4700::1111']);
  });

  it('answers 502 when every address refuses the connection', async () => {
    proxy = await startEgressProxy({
      port: 0,
      resolve: async () => [{ address: '1.1.1.1', family: 4 }],
      dial: vi.fn(neverDial),
    });
    const refused = await connectVia(proxy.port, 'example.test:443');
    refused.socket.destroy();
    expect(refused.status).toBe(502);
  });

  it('answers the health host locally and never resolves it', async () => {
    const resolve = vi.fn(async (): Promise<ResolvedAddress[]> => []);
    proxy = await startEgressProxy({ port: 0, resolve, dial: vi.fn(neverDial) });

    expect(await plainGet(proxy.port, 'http://reverse-proxy-health.invalid/')).toBe(204);
    const health = await connectVia(proxy.port, 'reverse-proxy-health.invalid:443');
    health.socket.destroy();
    expect(health.status).toBe(502);
    expect(await plainGet(proxy.port, 'http://example.test/')).toBe(502);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('stops listening on close', async () => {
    proxy = await startEgressProxy({ port: 0 });
    const { port } = proxy;
    await proxy.close();
    proxy = undefined;
    const error = await new Promise<{ code?: string }>((resolve, reject) => {
      const socket = connectTcp({ host: '127.0.0.1', port });
      socket.once('connect', () => {
        socket.destroy();
        reject(new Error('still listening'));
      });
      socket.once('error', resolve);
    });
    expect(error.code).toBe('ECONNREFUSED');
  });

  it('delivers the queued tail to a client that reads late, before it closes the client', async () => {
    const total = 8 * 1024 * 1024;
    const sockets = new Set<Socket>();
    const upstream = createServer((socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.end(Buffer.alloc(total, 'x'));
    });
    localServers.push({ server: upstream, sockets });
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', () => done()));
    const upstreamPort = (upstream.address() as { port: number }).port;
    proxy = await startEgressProxy({
      port: 0,
      resolve: async () => [{ address: '127.0.0.1', family: 4 }],
      isAllowedAddress: () => true,
      dial: () => dialLoopback(upstreamPort),
    });

    const { status, socket, head } = await connectVia(proxy.port, 'example.test:443');
    expect(status).toBe(200);
    socket.pause();
    await new Promise((done) => setTimeout(done, 300));

    // Bytes that arrive in the same read as the 200 response are handed over as `head`, not as socket data.
    let received = head.length;
    await new Promise<void>((done) => {
      socket.on('data', (chunk: Buffer) => {
        received += chunk.length;
      });
      socket.once('end', done);
      socket.once('close', done);
      socket.resume();
    });
    socket.destroy();

    expect(received).toBe(total);
  }, 30_000);

  it('reads and drops an upload larger than the buffers, then closes once the client closes', async () => {
    const sockets = new Set<Socket>();
    const upstream = createServer((socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.end('reply');
    });
    localServers.push({ server: upstream, sockets });
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', () => done()));
    const upstreamPort = (upstream.address() as { port: number }).port;
    proxy = await startEgressProxy({
      port: 0,
      resolve: async () => [{ address: '127.0.0.1', family: 4 }],
      isAllowedAddress: () => true,
      dial: () => dialLoopback(upstreamPort),
    });

    const { status, socket, head } = await connectHalfOpen(proxy.port, 'example.test:443');
    expect(status).toBe(200);

    // The upstream closed first, so the proxy ends this side after the queued reply and this side stays open.
    const replied = await new Promise<number>((done) => {
      let bytes = head.length;
      socket.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
      });
      socket.once('end', () => done(bytes));
      socket.resume();
    });
    expect(replied).toBe('reply'.length);

    // The client sends more than the kernel and stream buffers hold after the proxy's FIN. Its write finishes and its
    // socket closes only once the proxy reads and drops the bytes. Without that read, neither event comes and the test
    // times out.
    const uploaded = new Promise<void>((done, fail) => {
      socket.once('error', fail);
      socket.once('finish', () => done());
    });
    const closed = new Promise<void>((done, fail) => {
      socket.once('error', fail);
      socket.once('close', () => done());
    });
    socket.end(Buffer.alloc(64 * 1024 * 1024, 'z'));
    await Promise.all([uploaded, closed]);
  }, 60_000);

  it('arms the client idle timeout again after the upstream closed, when the client then stays silent', async () => {
    const sockets = new Set<Socket>();
    const upstream = createServer((socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      // Replies and closes only after the client's first bytes, so the timer is armed after the spy is set.
      socket.once('data', () => socket.end('reply'));
    });
    localServers.push({ server: upstream, sockets });
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', () => done()));
    const upstreamPort = (upstream.address() as { port: number }).port;
    proxy = await startEgressProxy({
      port: 0,
      resolve: async () => [{ address: '127.0.0.1', family: 4 }],
      isAllowedAddress: () => true,
      dial: () => dialLoopback(upstreamPort),
    });

    const { status, socket } = await connectHalfOpen(proxy.port, 'example.test:443');
    expect(status).toBe(200);

    // Installed before the first byte is sent: the upstream replies and closes only after that byte.
    const setTimeoutSpy = vi.spyOn(Socket.prototype, 'setTimeout');
    try {
      const ended = new Promise<void>((done) => {
        socket.once('end', () => done());
      });
      socket.resume();
      socket.write('x');
      // The client reads the reply to its end and then stays silent, with its socket still open.
      await ended;
      expect(setTimeoutSpy).toHaveBeenCalledWith(30_000);
      expect(socket.destroyed).toBe(false);
    } finally {
      setTimeoutSpy.mockRestore();
      socket.destroy();
    }
  });
});
